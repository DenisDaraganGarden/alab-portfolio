'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomUUID } = require('node:crypto');
const { createHandler } = require('../index');
const { loadConfig } = require('../lib/config');
const { createProtection, protectionConfig, validateAttempt, ipHash } = require('../lib/protection');
const { YdbStore } = require('../lib/ydb-store');
const { StatusCode, TypedValues } = require('ydb-sdk');

const config = protectionConfig({ YDB_ENDPOINT: 'grpcs://example.test:2135', YDB_DATABASE: '/test', FORM_HMAC_SECRET: 'test-secret-with-more-than-32-characters' });
// Transactional reference double ONLY for tests. Production has no memory fallback.
class TestStore {
  rows = new Map();
  tail = Promise.resolve();
  transaction(work) {
    const task = this.tail.then(async () => {
      const copy = structuredClone(this.rows);
      const result = await work({ get: async (key) => copy.get(key)?.data,
        put: async (key, data, expires) => copy.set(key, { data, expires }) });
      this.rows = copy;
      return result;
    });
    this.tail = task.catch(() => {});
    return task;
  }
}
function setup(options = {}) {
  const store = new TestStore();
  let time = Date.now();
  const protection = createProtection(store, { ...config, ...options });
  const calls = [];
  const handler = createHandler({ loadConfig: () => loadConfig(), protectionConfig: () => config, protection,
    now: () => new Date(time), logger: { info() {} }, sendEmail: async (mail) => { calls.push(mail); },
    sendTelegram: async () => { throw new Error('Telegram must remain disabled'); } });
  const event = (id = `${time}.${randomUUID()}`, ip = '203.0.113.1') => ({ httpMethod: 'POST',
    headers: { origin: 'https://alabspace.com', 'content-type': 'application/json' },
    requestContext: { identity: { sourceIp: ip } },
    body: JSON.stringify({ attemptId: id, name: 'Test', email: 'test@example.test', message: 'Hello',
      consent: true, consentRevision: '12.10.2026', formName: 'contact' }) });
  return { store, protection, handler, calls, event, advance: (ms) => { time += ms; } };
}

test('30 parallel unique requests: only five SMTP calls for one IP, remainder HTTP 429', async () => {
  const h = setup();
  const results = await Promise.all(Array.from({ length: 30 }, () => h.handler(h.event())));
  assert.equal(h.calls.length, 5);
  assert.equal(results.filter((r) => r.statusCode === 429).length, 25);
  assert.ok(Number(results.find((r) => r.statusCode === 429).headers['Retry-After']) > 0);
});
test('global hourly limit across different IPs is atomic', async () => {
  const h = setup();
  const results = await Promise.all(Array.from({ length: 30 }, (_, i) => h.handler(h.event(undefined, `203.0.113.${i + 1}`))));
  assert.equal(h.calls.length, 20);
  assert.equal(results.filter((r) => r.statusCode === 429).length, 10);
});
test('global daily limit survives rolling hour changes', async () => {
  const h = setup();
  for (let hour = 0; hour < 3; hour++) {
    await Promise.all(Array.from({ length: 20 }, (_, i) => h.handler(h.event(undefined, `203.0.113.${i + 1}`))));
    h.advance(3600000);
  }
  assert.equal(h.calls.length, 50);
  assert.equal((await h.handler(h.event())).statusCode, 429);
  h.advance(86400000);
  assert.equal((await h.handler(h.event())).statusCode, 200);
});
test('IP rolling boundary has no fixed-window double burst', async () => {
  const h = setup();
  await Promise.all(Array.from({ length: 5 }, () => h.handler(h.event())));
  h.advance(599999);
  assert.equal((await h.handler(h.event())).statusCode, 429);
  h.advance(1);
  assert.equal((await h.handler(h.event())).statusCode, 200);
});
test('parallel identical requests and lost success response send one mail; replay bypasses full quota', async () => {
  const h = setup({ ipLimit: 1 }); const event = h.event();
  await Promise.all(Array.from({ length: 20 }, () => h.handler(event)));
  assert.equal(h.calls.length, 1);
  const replay = await h.handler(event);
  assert.equal(replay.statusCode, 200);
  assert.equal(JSON.parse(replay.body).accepted, true);
  assert.equal((await h.handler(h.event())).statusCode, 429);
});
test('changed payload under same ID is rejected', async () => {
  const h = setup(); const event = h.event();
  await h.handler(event);
  event.body = JSON.stringify({ ...JSON.parse(event.body), message: 'changed' });
  assert.equal(JSON.parse((await h.handler(event)).body).code, 'IDEMPOTENCY_CONFLICT');
  assert.equal(h.calls.length, 1);
});
test('YDB outage fails closed before SMTP', async () => {
  const h = setup(); h.store.transaction = async () => { throw new Error('private YDB credentials'); };
  const response = await h.handler(h.event());
  assert.equal(response.statusCode, 503);
  assert.equal(JSON.parse(response.body).code, 'PROTECTION_UNAVAILABLE');
  assert.equal(h.calls.length, 0);
  assert.doesNotMatch(response.body, /credentials/);
});
test('SMTP uncertainty and process restart never reclaims a sending row', async () => {
  const h = setup(); let sends = 0;
  const make = () => createHandler({ loadConfig, protectionConfig: () => config,
    protection: createProtection(h.store, config), logger: { info() {} },
    sendEmail: async () => { sends++; throw new Error('SMTP timeout'); } });
  const event = h.event();
  const response = await make()(event);
  assert.equal(response.statusCode, 503);
  assert.equal(JSON.parse(response.body).retryable, false);
  assert.equal((await make()(event)).statusCode, 409);
  assert.equal(sends, 1);
});
test('SMTP accepted then confirmation commit lost: no automatic second SMTP', async () => {
  const h = setup(); const event = h.event();
  h.protection.finish = async () => { throw new Error('YDB unavailable'); };
  assert.equal(JSON.parse((await h.handler(event)).body).code, 'DELIVERY_UNCERTAIN');
  assert.equal((await h.handler(event)).statusCode, 409);
  assert.equal(h.calls.length, 1);
});
test('claim commit applied but response lost: SMTP is never started on that request or its retry', async () => {
  const h = setup(); const event = h.event();
  const transaction = h.store.transaction.bind(h.store);
  h.store.transaction = async (work) => { await transaction(work); throw new Error('lost commit response'); };
  assert.equal((await h.handler(event)).statusCode, 503);
  h.store.transaction = transaction;
  assert.equal((await h.handler(event)).statusCode, 409);
  assert.equal(h.calls.length, 0);
});
test('in progress SMTP blocks concurrent request', async () => {
  const h = setup(); let started; let release;
  const wait = new Promise((resolve) => { release = resolve; });
  const entered = new Promise((resolve) => { started = resolve; });
  const handler = createHandler({ loadConfig, protectionConfig: () => config, protection: h.protection,
    logger: { info() {} }, sendEmail: async () => { started(); await wait; } });
  const event = h.event(); const first = handler(event); await entered;
  assert.equal((await handler(event)).statusCode, 409);
  release(); assert.equal((await first).statusCode, 200);
});
test('trusted IP required; forwarded headers cannot override it; IPv6 spellings normalize', async () => {
  assert.equal(ipHash({ requestContext: { identity: { sourceIp: '2001:0db8::1' } } }, config.secret),
    ipHash({ requestContext: { identity: { sourceIp: '2001:db8:0:0:0:0:0:1' } } }, config.secret));
  const h = setup(); const event = h.event(); delete event.requestContext.identity;
  event.headers['x-forwarded-for'] = '203.0.113.9';
  assert.equal((await h.handler(event)).statusCode, 503);
  assert.equal(h.calls.length, 0);
});
test('expired/future/malformed IDs cannot become fresh after TTL deletion', async () => {
  const time = Date.now();
  assert.equal(validateAttempt(`${time - 86400000}.${randomUUID()}`, time), false);
  assert.equal(validateAttempt(`${time + 60001}.${randomUUID()}`, time), false);
  const h = setup(); const event = h.event(`${time - 86400001}.${randomUUID()}`);
  assert.equal((await h.handler(event)).statusCode, 400);
  assert.equal(h.calls.length, 0);
});
test('YDB contains only technical data and expires every row', async () => {
  const h = setup(); await h.handler(h.event());
  const rows = [...h.store.rows.entries()];
  const dump = JSON.stringify(rows);
  assert.doesNotMatch(dump, /203\.0\.113|test@example|Hello|Test|consent|message|email|phone/);
  assert.ok(rows.every(([, row]) => row.expires > Date.now()));
});
test('limits validate; missing secret/endpoint prevents initialization', () => {
  assert.throws(() => protectionConfig({}));
  assert.throws(() => protectionConfig({ YDB_ENDPOINT: config.endpoint, YDB_DATABASE: '/test', FORM_HMAC_SECRET: config.secret, FORM_IP_LIMIT: '-1' }));
});
test('adapter uses one serializable transaction and actual SDK row conversion', async () => {
  let commits = 0; let queries = 0;
  const native = TypedValues.utf8('{"status":"accepted"}');
  const session = {
    beginTransaction: async (settings) => { assert.deepEqual(settings, { serializableReadWrite: {} }); return { id: 'tx-test' }; },
    executeQuery: async (query, params, control) => {
      queries++; assert.deepEqual(control, { txId: 'tx-test' });
      return { resultSets: [{ columns: [{ name: 'data', type: native.type }], rows: [{ items: [native.value] }] }] };
    },
    commitTransaction: async () => { commits++; }, rollbackTransaction: async () => {},
  };
  const store = new YdbStore({ tableClient: { withSession: (callback) => callback(session) } });
  const result = await store.transaction(async (tx) => { const row = await tx.get('attempt:test'); await tx.put('key', row, Date.now()); return row; });
  assert.deepEqual(result, { status: 'accepted' }); assert.equal(queries, 2); assert.equal(commits, 1);
});
test('adapter retries known ABORTED but never ambiguous commit errors', async () => {
  class Aborted extends Error { static status = StatusCode.ABORTED; }
  let calls = 0;
  const store = new YdbStore({ tableClient: { withSession: async () => { calls++; throw new Aborted(); } } });
  await assert.rejects(() => store.transaction(async () => {})); assert.equal(calls, 5);
  calls = 0;
  store.driver.tableClient.withSession = async () => { calls++; throw new Error('ambiguous commit'); };
  await assert.rejects(() => store.transaction(async () => {})); assert.equal(calls, 1);
});
