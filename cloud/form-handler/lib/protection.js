'use strict';

const { createHmac } = require('node:crypto');
const { isIP } = require('node:net');
const { domainToASCII } = require('node:url');

async function guardDeadline(promise, ms = 5000) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Protection timeout')), ms);
    })]);
  } finally { clearTimeout(timer); }
}

function positive(env, name, fallback, max = 10000) {
  const value = Number(env[name] || fallback);
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new Error('Invalid protection config');
  return value;
}

function protectionConfig(env = process.env) {
  const config = {
    endpoint: env.YDB_ENDPOINT || '', database: env.YDB_DATABASE || '',
    secret: env.FORM_HMAC_SECRET || '',
    ipLimit: positive(env, 'FORM_IP_LIMIT', 5),
    ipWindow: positive(env, 'FORM_IP_WINDOW_SECONDS', 600, 86400) * 1000,
    hourLimit: positive(env, 'FORM_HOUR_LIMIT', 20),
    hourWindow: positive(env, 'FORM_HOUR_WINDOW_SECONDS', 3600, 86400) * 1000,
    dayLimit: positive(env, 'FORM_DAY_LIMIT', 50),
    dayWindow: positive(env, 'FORM_DAY_WINDOW_SECONDS', 86400, 86400) * 1000,
    retention: positive(env, 'FORM_RETENTION_SECONDS', 604800, 2592000) * 1000,
  };
  if (!config.endpoint.startsWith('grpcs://') || !config.database.startsWith('/') || config.secret.length < 32
      || config.retention < 172800000) throw new Error('Protection configuration missing');
  return config;
}

// ID includes a creation time so deleting an expired tombstone can never re-enable old requests.
function validateAttempt(id, time) {
  if (typeof id !== 'string' || !/^\d{13}\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) return false;
  const created = Number(id.split('.')[0]);
  return created <= time + 60000 && time - created < 86400000;
}

function ipHash(event, secret) {
  const raw = event.requestContext?.identity?.sourceIp;
  if (typeof raw !== 'string' || !isIP(raw)) throw new Error('Trusted source IP missing');
  // URL serializes equivalent IPv6 spellings identically, including IPv4-mapped addresses.
  const normalized = isIP(raw) === 6 ? new URL(`http://[${raw}]/`).hostname : domainToASCII(raw);
  return createHmac('sha256', secret).update(normalized).digest('hex');
}

function createProtection(store, config) {
  return {
    claim: ({ id, ip, time, digest }) => store.transaction(async (tx) => {
      const previous = await tx.get(`attempt:${id}`);
      if (previous) return { status: previous.digest === digest ? previous.status : 'conflict' };
      const history = (await tx.get('rate:global'))?.events || [];
      const window = Math.max(config.ipWindow, config.hourWindow, config.dayWindow);
      const events = history.filter((e) => e.time > time - window);
      const limits = [
        [events.filter((e) => e.ip === ip && e.time > time - config.ipWindow), config.ipLimit, config.ipWindow],
        [events.filter((e) => e.time > time - config.hourWindow), config.hourLimit, config.hourWindow],
        [events.filter((e) => e.time > time - config.dayWindow), config.dayLimit, config.dayWindow],
      ];
      const blocked = limits.filter(([list, limit]) => list.length >= limit);
      if (blocked.length) return { status: 'limited', retryAfter: Math.max(...blocked.map(([list, limit, period]) =>
        Math.ceil((list[list.length - limit].time + period - time) / 1000))) };
      // The persisted sending state is deliberately never reclaimed, even after a crash.
      await tx.put('rate:global', { events: [...events, { time, ip }].sort((a, b) => a.time - b.time) }, time + window + 60000);
      await tx.put(`attempt:${id}`, { status: 'sending', digest }, time + config.retention);
      return { status: 'claimed' };
    }),
    finish: (id, status, time) => store.transaction(async (tx) => {
      const key = `attempt:${id}`;
      const row = await tx.get(key);
      if (!row || row.status !== 'sending') throw new Error('Invalid attempt state');
      await tx.put(key, { ...row, status }, time + config.retention);
    }),
  };
}

module.exports = { createProtection, protectionConfig, validateAttempt, ipHash, guardDeadline };
