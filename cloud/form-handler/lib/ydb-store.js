'use strict';

const { Driver, MetadataAuthService, TypedValues, TypedData, StatusCode } = require('ydb-sdk');

// Cache connections only. All rate/idempotency state lives in YDB.
let cached;
async function getStore(config) {
  if (!cached) {
    cached = (async () => {
      const driver = new Driver({ endpoint: config.endpoint, database: config.database,
        authService: new MetadataAuthService(), poolSettings: { minLimit: 0, maxLimit: 4 },
        logger: { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {} } });
      try {
        if (!await driver.ready(5000)) throw new Error('YDB not ready');
        return new YdbStore(driver);
      } catch (error) { await driver.destroy(); throw error; }
    })().catch((error) => { cached = undefined; throw error; });
  }
  return cached;
}

class YdbStore {
  constructor(driver) { this.driver = driver; }
  async transaction(work) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.driver.tableClient.withSession(async (session) => {
          const meta = await session.beginTransaction({ serializableReadWrite: {} });
          const control = { txId: meta.id };
          try {
            const result = await work({
              get: async (key) => {
                const result = await session.executeQuery(
                  'DECLARE $key AS Utf8; SELECT data FROM form_guard WHERE key = $key;',
                  { $key: TypedValues.utf8(key) }, control);
                const rows = TypedData.createNativeObjects(result.resultSets[0]);
                return rows.length ? JSON.parse(rows[0].data) : undefined;
              },
              put: async (key, data, expires) => {
                await session.executeQuery(`DECLARE $key AS Utf8; DECLARE $data AS Utf8;
                  DECLARE $expires AS Uint64;
                  UPSERT INTO form_guard (key, data, expires_at) VALUES ($key, $data, $expires);`,
                { $key: TypedValues.utf8(key), $data: TypedValues.utf8(JSON.stringify(data)),
                  $expires: TypedValues.uint64(Math.ceil(expires / 1000)) }, control);
              },
            });
            await session.commitTransaction(control);
            return result;
          } catch (error) {
            await session.rollbackTransaction(control).catch(() => {});
            throw error;
          }
        }, 5000);
      } catch (error) {
        // Only a known aborted transaction can be retried. Never retry SMTP or ambiguous commits.
        if (error.constructor.status !== StatusCode.ABORTED || attempt >= 4) throw error;
        await new Promise((resolve) => setTimeout(resolve, 10 + Math.random() * 40));
      }
    }
  }
}
module.exports = { getStore, YdbStore };
