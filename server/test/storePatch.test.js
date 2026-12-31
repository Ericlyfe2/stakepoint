// The Postgres store must not re-upload a whole row when one entry changed:
// outbound traffic to the database is billed bandwidth on Render.
import { test, describe, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL = 'postgres://unused/test';
process.env.NODE_ENV = 'test';

const { default: pg } = await import('pg');

const queries = [];
let rowsByStore = {};
let failNext = false;
let updateRowCount = 1;
let onUpdate = null;
pg.Pool.prototype.query = async function query(sql, params = []) {
  if (/^\s*SELECT/.test(sql)) return { rows: rowsByStore[params[0]] || [] };
  if (!/^\s*(INSERT|UPDATE|DELETE)/.test(sql)) return { rows: [] };
  if (failNext) { failNext = false; throw new Error('connection lost'); }
  const op = sql.trim().split(/\s/)[0];
  queries.push({ op, params, bytes: params.reduce((n, p) => n + String(p).length, 0) });
  if (op === 'UPDATE') { onUpdate?.(); onUpdate = null; }
  return { rows: [], rowCount: op === 'UPDATE' ? updateRowCount : 1 };
};

const { createStore } = await import('../src/db/store.js');

const entry = (i) => ({ id: `aud-${i}`, action: 'fixture.update', meta: { note: 'x'.repeat(200) } });
const bigMap = () => Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`m${i}`, entry(i)]));

describe('patched Postgres rows', () => {
  let store;
  before(async () => {
    store = createStore('patched', {}, { patchRows: true });
    await store._load();
  });
  beforeEach(async () => {
    updateRowCount = 1;
    store.set('map', bigMap());
    store.set('log', Array.from({ length: 200 }, (_, i) => entry(i)));
    await store.flush();
    queries.length = 0;
  });

  test('sends only the changed and removed entries of a map', async () => {
    const { m0: _gone, ...rest } = store.get('map');
    store.set('map', { ...rest, m5: { id: 'changed' } });
    await store.flush();
    assert.equal(queries.length, 1);
    assert.equal(queries[0].op, 'UPDATE');
    assert.deepEqual(queries[0].params, ['patched', 'map', ['m0'], '{"m5":{"id":"changed"}}']);
  });

  test('sends only the new entries of a capped newest-first list', async () => {
    store.set('log', [entry('new'), ...store.get('log')].slice(0, 200));
    await store.flush();
    assert.equal(queries.length, 1);
    assert.equal(queries[0].op, 'UPDATE');
    assert.deepEqual(queries[0].params, ['patched', 'log', JSON.stringify([entry('new')]), 199]);
    assert.ok(queries[0].bytes < 400, `sent ${queries[0].bytes} bytes`);
  });

  test('sends nothing when the value did not change', async () => {
    store.set('map', { ...store.get('map') });
    store.set('log', [...store.get('log')]);
    await store.flush();
    assert.equal(queries.length, 0);
  });

  test('rewrites the row when a list changed in the middle', async () => {
    const next = [...store.get('log')];
    next[50] = { id: 'edited' };
    store.set('log', next);
    await store.flush();
    assert.equal(queries[0].op, 'INSERT');
    assert.equal(queries[0].params[2], JSON.stringify(next));
  });

  test('rewrites the whole row after a failed write, so nothing is lost', async () => {
    failNext = true;
    store.set('map', { ...store.get('map'), a: { v: 1 } });
    await store.flush();
    store.set('map', { ...store.get('map'), b: { v: 2 } });
    await store.flush();
    assert.deepEqual(queries.map((q) => q.op), ['INSERT']);
    assert.equal(queries[0].params[2], JSON.stringify(store.get('map')));
  });

  test('rewrites the whole row when it is missing from the database', async () => {
    updateRowCount = 0;
    store.set('map', { ...store.get('map'), a: { v: 1 } });
    await store.flush();
    assert.deepEqual(queries.map((q) => q.op), ['UPDATE', 'INSERT']);
    assert.equal(queries[1].params[2], JSON.stringify(store.get('map')));
  });

  test('a change that lands during a write goes out with the next one', async () => {
    updateRowCount = 0;
    store.set('log', [entry('first'), ...store.get('log')]);
    onUpdate = () => store.set('log', [entry('second'), ...store.get('log')]);
    await store.flush();
    updateRowCount = 1;
    await store.flush();
    assert.deepEqual(queries.map((x) => x.op), ['UPDATE', 'INSERT', 'UPDATE']);
    assert.equal(queries[2].params[2], JSON.stringify([entry('second')]));
  });

  test('patches against what was loaded at boot', async () => {
    rowsByStore = { booted: [{ key: 'map', data: bigMap() }] };
    const booted = createStore('booted', {}, { patchRows: true });
    await booted._load();
    booted.set('map', { ...booted.get('map'), m1: { id: 'x' } });
    await booted.flush();
    assert.deepEqual(queries[0].params, ['booted', 'map', [], '{"m1":{"id":"x"}}']);
  });

  test('stores without the option still write whole rows', async () => {
    const plain = createStore('plain', {});
    await plain._load();
    plain.set('u1', { balance: 5 });
    await plain.flush();
    plain.set('u1', { balance: 6 });
    await plain.flush();
    assert.deepEqual(queries.map((q) => q.op), ['INSERT', 'INSERT']);
  });
});
