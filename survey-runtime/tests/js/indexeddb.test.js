// Tests for survey-runtime/inst/www/indexeddb.js against an in-memory
// IndexedDB fake (./fake-indexeddb.js). No dependencies: run with
//   node --test survey-runtime/tests/js/

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { FakeIDBFactory } = require('./fake-indexeddb');

const MODULE = path.join(__dirname, '..', '..', 'inst', 'www', 'indexeddb.js');

let online = true;
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  get: () => ({ onLine: online })
});

// Keep test output readable.
console.log = () => {};
console.error = () => {};

async function freshDB() {
  globalThis.indexedDB = new FakeIDBFactory();
  delete require.cache[require.resolve(MODULE)];
  const NomadFormsDB = require(MODULE);
  const db = new NomadFormsDB();
  await db.init();
  return db;
}

function mockFetch(handler) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return handler(url, init, calls.length);
  };
  return calls;
}

const ok = () => ({ ok: true, status: 200, json: async () => ({ success: true }) });
const fail = (status = 500) => ({ ok: false, status, json: async () => ({}) });

test('fake models the raw API: requests are not promises, tx has no .complete', async () => {
  const db = await freshDB();
  const tx = db.db.transaction(['drafts'], 'readwrite');
  const req = tx.objectStore('drafts').put({ session_id: 's1' });
  assert.equal(typeof req.then, 'undefined');
  assert.equal(tx.complete, undefined);
  // Booleans are not valid keys (the old getUnsyncedResponses relied on this).
  const tx2 = db.db.transaction(['responses'], 'readonly');
  assert.throws(() => tx2.objectStore('responses').index('synced').getAll(false),
    { name: 'DataError' });
});

test('saveResponse persists the response and queues it in one transaction', async () => {
  const db = await freshDB();
  const id = await db.saveResponse({ survey_id: 'demo', session_id: 's1', answers: { q1: 'yes' } });

  assert.match(id, /^[0-9a-f-]{36}$/);
  const unsynced = await db.getUnsyncedResponses();
  assert.equal(unsynced.length, 1);
  assert.equal(unsynced[0].response_id, id);
  assert.deepEqual(unsynced[0].answers, { q1: 'yes' });
  assert.equal(unsynced[0].synced, false);

  const queue = await db.getSyncQueue();
  assert.equal(queue.length, 1);
  assert.equal(queue[0].action, 'save_response');
  assert.equal(queue[0].data.response_id, id);
  assert.equal(queue[0].retries, 0);

  assert.deepEqual(await db.getStats(), {
    total_responses: 1, synced_responses: 0, unsynced_responses: 1, drafts: 0, sync_queue: 1
  });
});

test('saveResponse is atomic: a failed queue write leaves no orphan response', async () => {
  const db = await freshDB();
  globalThis.indexedDB.failNextWrite('sync_queue');
  await assert.rejects(db.saveResponse({ response_id: 'r1', survey_id: 'demo' }));
  assert.deepEqual(await db.getUnsyncedResponses(), []);
  assert.deepEqual(await db.getSyncQueue(), []);

  // And the database is still usable afterwards.
  await db.saveResponse({ response_id: 'r2', survey_id: 'demo' });
  assert.equal((await db.getUnsyncedResponses()).length, 1);
});

test('saveResponse rejects (instead of silently succeeding) when the write fails', async () => {
  const db = await freshDB();
  globalThis.indexedDB.failNextWrite('responses');
  await assert.rejects(db.saveResponse({ response_id: 'r1' }), { name: 'QuotaExceededError' });
});

test('drafts: save, get, list, delete', async () => {
  const db = await freshDB();
  assert.equal(await db.getDraft('missing'), null);

  await db.saveDraft({ session_id: 's1', answers: { q1: 'a' } });
  await db.saveDraft({ session_id: 's2', answers: { q1: 'b' } });
  await db.saveDraft({ session_id: 's1', answers: { q1: 'c' } });

  const d1 = await db.getDraft('s1');
  assert.deepEqual(d1.answers, { q1: 'c' });
  assert.ok(d1.saved_at);

  const all = await db.getAllDrafts();
  assert.deepEqual(all.map((d) => d.session_id).sort(), ['s1', 's2']);

  await db.deleteDraft('s1');
  assert.equal(await db.getDraft('s1'), null);
  assert.equal((await db.getStats()).drafts, 1);
});

test('processSyncQueue uploads in order, dequeues and marks responses synced', async () => {
  const db = await freshDB();
  const r1 = await db.saveResponse({ response_id: 'r1', survey_id: 'demo' });
  const r2 = await db.saveResponse({ response_id: 'r2', survey_id: 'demo' });
  await db.addToSyncQueue({ action: 'other', data: { x: 1 } });

  const calls = mockFetch(ok);
  await db.processSyncQueue('https://example.test');

  assert.deepEqual(calls.map((c) => c.url), [
    'https://example.test/api/responses',
    'https://example.test/api/responses',
    'https://example.test/api/sync'
  ]);
  assert.deepEqual(calls.map((c) => c.body.response_id), [r1, r2, undefined]);
  assert.deepEqual(await db.getSyncQueue(), []);
  assert.deepEqual(await db.getUnsyncedResponses(), []);

  const stats = await db.getStats();
  assert.equal(stats.synced_responses, 2);
  assert.equal(stats.unsynced_responses, 0);
  assert.equal(stats.sync_queue, 0);
});

test('failed uploads stay queued with a retry count and error', async () => {
  const db = await freshDB();
  await db.saveResponse({ response_id: 'r1' });
  await db.saveResponse({ response_id: 'r2' });

  mockFetch((url, init, n) => (n === 1 ? fail(503) : ok()));
  await db.processSyncQueue('https://example.test');

  const queue = await db.getSyncQueue();
  assert.equal(queue.length, 1);
  assert.equal(queue[0].data.response_id, 'r1');
  assert.equal(queue[0].retries, 1);
  assert.equal(queue[0].last_error, 'Server error: 503');

  const unsynced = await db.getUnsyncedResponses();
  assert.deepEqual(unsynced.map((r) => r.response_id), ['r1']);

  // Network error on the retry, then success.
  globalThis.fetch = async () => { throw new TypeError('Failed to fetch'); };
  await db.processSyncQueue('https://example.test');
  assert.equal((await db.getSyncQueue())[0].retries, 2);
  assert.equal((await db.getSyncQueue())[0].last_error, 'Failed to fetch');

  mockFetch(ok);
  await db.processSyncQueue('https://example.test');
  assert.deepEqual(await db.getSyncQueue(), []);
  assert.deepEqual(await db.getUnsyncedResponses(), []);
});

test('concurrent sync calls do not upload the same item twice', async () => {
  const db = await freshDB();
  await db.saveResponse({ response_id: 'r1' });
  await db.saveResponse({ response_id: 'r2' });

  const calls = mockFetch(async () => {
    await new Promise((r) => setTimeout(r, 5));
    return ok();
  });
  await Promise.all([
    db.processSyncQueue('https://example.test'),
    db.processSyncQueue('https://example.test')
  ]);
  assert.equal(calls.length, 2);
  assert.deepEqual(await db.getSyncQueue(), []);
});

test('offline: sync is skipped and nothing is lost', async () => {
  const db = await freshDB();
  await db.saveResponse({ response_id: 'r1' });
  const calls = mockFetch(ok);
  online = false;
  try {
    await db.processSyncQueue('https://example.test');
  } finally {
    online = true;
  }
  assert.equal(calls.length, 0);
  assert.equal((await db.getSyncQueue()).length, 1);
});

test('markAsSynced on a missing response is a no-op; removeFromSyncQueue works', async () => {
  const db = await freshDB();
  await db.markAsSynced('nope');
  await db.addToSyncQueue({ action: 'other', data: {} });
  const [item] = await db.getSyncQueue();
  await db.removeFromSyncQueue(item.id);
  assert.deepEqual(await db.getSyncQueue(), []);
});

test('clearAll empties every store', async () => {
  const db = await freshDB();
  await db.saveResponse({ response_id: 'r1' });
  await db.saveDraft({ session_id: 's1' });
  await db.clearAll();
  assert.deepEqual(await db.getStats(), {
    total_responses: 0, synced_responses: 0, unsynced_responses: 0, drafts: 0, sync_queue: 0
  });
});
