import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../cloudflare/gd-preflight-relay/worker.js';

function makeDb({ failBatch = false } = {}) {
  const calls = [];
  const db = {
    prepare(sql) {
      const statement = {
        sql,
        values: [],
        bind(...values) { this.values = values; return this; },
        async first() { calls.push({ method: 'first', sql }); return { total: 4 }; },
        async all() {
          calls.push({ method: 'all', sql });
          if (sql.includes('issue_totals')) return { results: [{ code: 'GD006', occurrences: 3 }] };
          return { results: [{ bucket: 'under_10k', reports: 2 }] };
        },
      };
      calls.push({ method: 'prepare', sql });
      return statement;
    },
    async batch(statements) {
      calls.push({ method: 'batch', statements: statements.map((item) => ({ sql: item.sql, values: item.values })) });
      if (failBatch) throw new Error('mock D1 failure');
      return [];
    },
  };
  return { db, calls };
}

const jsonRequest = (path, payload, headers = {}) => new Request(`https://relay.example${path}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...headers },
  body: JSON.stringify(payload),
});
const valid = {
  status: 'REVIEW',
  objectCount: 12_345,
  issueCounts: [
    { code: 'GD006', severity: 'warning' },
    { code: 'GD006', severity: 'error' },
    { code: 'GD010', severity: 'note' },
  ],
};

test('W01 health endpoint reports database and report-token configuration', async () => {
  const response = await worker.fetch(new Request('https://relay.example/health'), { INSIGHTS: {}, REPORT_TOKEN: 'configured' });
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.service, 'gd-preflight-relay');
  assert.equal(body.storageConfigured, true);
  assert.equal(body.reportingConfigured, true);
});

test('W02 health endpoint does not claim reporting is configured for placeholder token', async () => {
  const response = await worker.fetch(new Request('https://relay.example/health'), { INSIGHTS: {}, REPORT_TOKEN: 'SET_ME_IN_CLOUDFLARE' });
  assert.equal((await response.json()).reportingConfigured, false);
});

test('W03 unknown paths return a structured 404', async () => {
  const response = await worker.fetch(new Request('https://relay.example/nope'), {});
  assert.equal(response.status, 404);
  assert.match((await response.json()).error, /Not found/);
});

test('W04 rejects browser origins not explicitly allowed', async () => {
  const response = await worker.fetch(new Request('https://relay.example/health', { headers: { Origin: 'https://attacker.example' } }), { ALLOWED_ORIGIN: 'https://gdex.example' });
  assert.equal(response.status, 403);
});

test('W05 responds to preflight requests for an explicitly allowed origin', async () => {
  const response = await worker.fetch(new Request('https://relay.example/health', { method: 'OPTIONS', headers: { Origin: 'https://gdex.example' } }), { ALLOWED_ORIGIN: 'https://gdex.example' });
  assert.equal(response.status, 204);
  assert.equal(response.headers.get('access-control-allow-origin'), 'https://gdex.example');
});

test('W06 insights endpoint returns only aggregate rows', async () => {
  const { db, calls } = makeDb();
  const response = await worker.fetch(new Request('https://relay.example/v1/insights'), { INSIGHTS: db });
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.reports, 4);
  assert.deepEqual(body.issueTotals, [{ code: 'GD006', occurrences: 3 }]);
  assert.deepEqual(body.objectBuckets, [{ bucket: 'under_10k', reports: 2 }]);
  assert.equal(calls.filter((call) => call.method === 'all').length, 2);
});

test('W07 insights endpoint reports a missing D1 binding without throwing', async () => {
  const response = await worker.fetch(new Request('https://relay.example/v1/insights'), {});
  assert.equal(response.status, 503);
});

test('W08 report endpoint refuses to run until owner configures a token', async () => {
  const response = await worker.fetch(jsonRequest('/v1/report', valid), { INSIGHTS: {} });
  assert.equal(response.status, 503);
  assert.match((await response.json()).error, /not been configured/);
});

test('W09 report endpoint rejects missing or incorrect Bearer token', async () => {
  const response = await worker.fetch(jsonRequest('/v1/report', valid), { INSIGHTS: {}, REPORT_TOKEN: 'secret' });
  assert.equal(response.status, 401);
});

test('W10 report endpoint rejects invalid status/object count/issues', async () => {
  const { db } = makeDb();
  const bad = { ...valid, status: 'UNKNOWN' };
  const response = await worker.fetch(jsonRequest('/v1/report', bad, { Authorization: 'Bearer secret' }), { INSIGHTS: db, REPORT_TOKEN: 'secret' });
  assert.equal(response.status, 400);
});

test('W11 report endpoint rejects non-object and malformed JSON bodies', async () => {
  const env = { INSIGHTS: makeDb().db, REPORT_TOKEN: 'secret' };
  const nonObject = await worker.fetch(jsonRequest('/v1/report', ['not', 'an', 'object'], { Authorization: 'Bearer secret' }), env);
  assert.equal(nonObject.status, 400);
  const invalidJson = new Request('https://relay.example/v1/report', { method: 'POST', headers: { Authorization: 'Bearer secret', 'content-type': 'application/json' }, body: '{broken' });
  const malformed = await worker.fetch(invalidJson, env);
  assert.equal(malformed.status, 400);
});

test('W12 successful contribution batches aggregate counters with deduplicated issue codes', async () => {
  const { db, calls } = makeDb();
  const response = await worker.fetch(jsonRequest('/v1/report', valid, { Authorization: 'Bearer secret' }), { INSIGHTS: db, REPORT_TOKEN: 'secret' });
  const body = await response.json();
  assert.equal(response.status, 201);
  assert.equal(body.recorded, true);
  const batch = calls.find((call) => call.method === 'batch');
  assert.equal(batch.statements.length, 5); // total, status, bucket, GD006, GD010
  const gd006 = batch.statements.find((item) => item.sql.includes('issue_totals') && item.values[0] === 'GD006');
  assert.equal(gd006.values[1], 'error'); // highest-severity duplicate wins
  assert.ok(!JSON.stringify(batch).includes('creator name'));
});

test('W13 aggregate buckets are based on coarse object-count ranges', async () => {
  const { db, calls } = makeDb();
  const payload = { status: 'PASS', objectCount: 99_999, issueCounts: [] };
  const response = await worker.fetch(jsonRequest('/v1/report', payload, { Authorization: 'Bearer secret' }), { INSIGHTS: db, REPORT_TOKEN: 'secret' });
  assert.equal(response.status, 201);
  const bucket = calls.find((call) => call.method === 'batch').statements.find((item) => item.sql.includes('object_buckets'));
  assert.equal(bucket.values[0], '50k_100k');
});

test('W14 D1 write failures are surfaced as a controlled 502', async () => {
  const { db } = makeDb({ failBatch: true });
  const response = await worker.fetch(jsonRequest('/v1/report', valid, { Authorization: 'Bearer secret' }), { INSIGHTS: db, REPORT_TOKEN: 'secret' });
  assert.equal(response.status, 502);
});

test('W15 optional Discord report does not include mentions or identifying level metadata', async () => {
  const { db } = makeDb();
  const originalFetch = globalThis.fetch;
  let posted;
  globalThis.fetch = async (_url, options) => {
    posted = JSON.parse(options.body);
    return new Response('ok', { status: 200 });
  };
  try {
    const enriched = { ...valid, levelName: 'Private test name', creator: 'Private author', levelId: '999' };
    const response = await worker.fetch(jsonRequest('/v1/report', enriched, { Authorization: 'Bearer secret' }), { INSIGHTS: db, REPORT_TOKEN: 'secret', DISCORD_WEBHOOK_URL: 'https://discord.example/webhook' });
    const body = await response.json();
    assert.equal(response.status, 201);
    assert.equal(body.discord, 'sent');
    assert.deepEqual(posted.allowed_mentions, { parse: [] });
    assert.doesNotMatch(posted.content, /Private test name|Private author|999/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('W16 no-origin server-to-server calls remain supported without opening browser CORS', async () => {
  const { db } = makeDb();
  const response = await worker.fetch(new Request('https://relay.example/v1/insights'), { INSIGHTS: db, ALLOWED_ORIGIN: 'https://gdex.example' });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('access-control-allow-origin'), null);
});
