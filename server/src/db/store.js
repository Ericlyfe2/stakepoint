/**
 * Key-value store with two backends:
 *
 *  - Postgres (production)  → enabled when DATABASE_URL is set.
 *    Single `kv_store` table keyed on (store_name, key) with a JSONB
 *    `data` column.  In-memory cache for synchronous reads; writes
 *    are debounced and flushed in the background.
 *
 *  - JSON files (dev)       → fallback when DATABASE_URL is unset.
 *    One file per store under server/data/<name>.json.  Atomic
 *    tmp+rename, debounced flush.  Lets you `npm run dev` with no
 *    external database.
 *
 * Public API matches the original file-only store, so callers in
 * server/src/db/*.js don't change.  `initStores()` MUST be awaited
 * once at startup before the HTTP server begins accepting traffic.
 */
import fs from 'fs';
import path from 'path';
import pg from 'pg';
import { PATHS as ENV_PATHS } from '../config/env.js';

// Allow override via process.env.PATHS (used in tests)
const PATHS = (() => {
  if (process.env.PATHS) {
    try { return JSON.parse(process.env.PATHS); } catch { /* ignore */ }
  }
  return ENV_PATHS;
})();
import { log } from '../utils/logger.js';

const { Pool } = pg;

const useDb = !!process.env.DATABASE_URL;
const stores = new Map();

// ---- Postgres backend ------------------------------------------------------

let pool = null;
function getPool() {
  if (pool) return pool;
  pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    // Neon (and most managed Postgres) requires SSL.  Render -> Neon traffic
    // works fine with rejectUnauthorized: false.
    ssl: { rejectUnauthorized: false },
    max: 4,
    idleTimeoutMillis: 30_000,
  });
  pool.on('error', (e) => log.error('pg pool error:', e.message));
  return pool;
}

async function ensureSchema() {
  await getPool().query(`
    CREATE TABLE IF NOT EXISTS kv_store (
      store_name TEXT NOT NULL,
      key        TEXT NOT NULL,
      data       JSONB NOT NULL DEFAULT '{}',
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (store_name, key)
    );
  `);
  // Performance indexes — CREATE INDEX CONCURRENTLY can't be used inside
  // a multi-statement txn, so we issue them separately. IF NOT EXISTS
  // makes them idempotent.
  await getPool().query('CREATE INDEX IF NOT EXISTS idx_kv_store_updated_at ON kv_store (updated_at DESC);');
  await getPool().query('CREATE INDEX IF NOT EXISTS idx_kv_store_store_name ON kv_store (store_name);');
  // GIN index on data JSONB for queries against fields inside the JSON document.
  await getPool().query('CREATE INDEX IF NOT EXISTS idx_kv_store_data_gin ON kv_store USING GIN (data);');
}

async function loadFromPg(name) {
  const { rows } = await getPool().query(
    'SELECT key, data FROM kv_store WHERE store_name = $1',
    [name]
  );
  const out = {};
  for (const r of rows) out[r.key] = r.data;
  return out;
}

async function upsertPg(name, key, data) {
  await getPool().query(
    `INSERT INTO kv_store (store_name, key, data, updated_at)
       VALUES ($1, $2, $3::jsonb, NOW())
     ON CONFLICT (store_name, key)
     DO UPDATE SET data = EXCLUDED.data, updated_at = NOW();`,
    [name, key, JSON.stringify(data)]
  );
}

/** Serialises a value entry by entry, so two versions can be compared cheaply. */
function entriesOf(value) {
  if (Array.isArray(value)) return value.map((v) => JSON.stringify(v) ?? 'null');
  if (!value || typeof value !== 'object') return null;
  const out = new Map();
  for (const [k, v] of Object.entries(value)) {
    const json = JSON.stringify(v);
    if (json !== undefined) out.set(k, json);
  }
  return out;
}

/**
 * Sends only the difference between two versions of a row. Handles the two
 * shapes our big rows have: an id → entry map, and a newest-first list that is
 * capped at the tail. Returns false when the row must be written whole.
 */
async function patchPg(name, key, prev, next) {
  if (prev instanceof Map && next instanceof Map) {
    const changed = [...next].filter(([k, json]) => prev.get(k) !== json);
    const removed = [...prev.keys()].filter((k) => !next.has(k));
    if (!changed.length && !removed.length) return true;
    const { rowCount } = await getPool().query(
      `UPDATE kv_store SET data = (data - $3::text[]) || $4::jsonb, updated_at = NOW()
         WHERE store_name = $1 AND key = $2 AND jsonb_typeof(data) = 'object'`,
      [name, key, removed, `{${changed.map(([k, json]) => `${JSON.stringify(k)}:${json}`).join(',')}}`]
    );
    return rowCount > 0;
  }
  if (Array.isArray(prev) && Array.isArray(next) && prev.length) {
    const added = next.indexOf(prev[0]);
    const kept = next.length - added;
    if (added < 0 || kept > prev.length) return false;
    for (let i = 0; i < kept; i++) if (next[added + i] !== prev[i]) return false;
    if (!added && kept === prev.length) return true;
    const { rowCount } = await getPool().query(
      `UPDATE kv_store SET data = jsonb_path_query_array($3::jsonb || data, '$[0 to $last]', jsonb_build_object('last', $4::int)), updated_at = NOW()
         WHERE store_name = $1 AND key = $2 AND jsonb_typeof(data) = 'array'`,
      [name, key, `[${next.slice(0, added).join(',')}]`, next.length - 1]
    );
    return rowCount > 0;
  }
  return false;
}

async function deletePg(name, key) {
  await getPool().query('DELETE FROM kv_store WHERE store_name = $1 AND key = $2', [name, key]);
}

// ---- File backend (unchanged behaviour) -----------------------------------

if (!useDb) {
  if (!fs.existsSync(PATHS.data)) fs.mkdirSync(PATHS.data, { recursive: true });
}

function loadFromFile(file, fallback) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    return JSON.parse(raw);
  } catch {
    return structuredClone(fallback);
  }
}

// On Windows, renaming over an existing file can fail transiently (EPERM /
// EBUSY / EACCES) when antivirus, the search indexer, or a just-closed handle
// still has the destination open. That is not a real failure — retry briefly.
const TRANSIENT_RENAME_ERRORS = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RENAME_RETRIES = 6;
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function persistFile(file, data) {
  const tmp = `${file}.tmp`;
  const json = JSON.stringify(data, null, 2);
  fs.writeFileSync(tmp, json, 'utf8');
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (e) {
      if (!TRANSIENT_RENAME_ERRORS.has(e?.code)) throw e;
      if (attempt >= RENAME_RETRIES) {
        // Still locked: fall back to writing the destination directly rather
        // than losing the write (this can't be atomic, but it isn't lost).
        fs.writeFileSync(file, json, 'utf8');
        try { fs.unlinkSync(tmp); } catch { /* best effort */ }
        return;
      }
      sleepSync(5 * (attempt + 1));
    }
  }
}

// ---- Public createStore() --------------------------------------------------

/**
 * `patchRows` is for stores that keep a large collection under a single key:
 * Postgres is then sent only the entries that changed instead of the whole row
 * (outbound traffic is billed). Such stores must be written through set().
 */
export function createStore(name, fallback = {}, { patchRows = false } = {}) {
  if (stores.has(name)) return stores.get(name);

  const file = useDb ? null : path.join(PATHS.data, `${name}.json`);
  // dirtyKeys tracks per-key writes when using Postgres so we don't
  // re-serialize the entire store on every change.
  const state = {
    data: useDb ? null : loadFromFile(file, fallback),
    fallback,
    loaded: !useDb,
    dirty: false,
    dirtyKeys: new Set(),
    deletedKeys: new Set(),
    timer: null,
    pendingFlush: null,
  };

  const ensureLoaded = () => {
    if (!state.loaded) {
      throw new Error(`Store "${name}" used before initStores() resolved. Add a hop into initStores().`);
    }
  };

  let flushInProgress = false;

  // key → entriesOf() what Postgres is known to hold. No entry = unknown, write whole.
  const persisted = useDb && patchRows ? new Map() : null;

  const writeRow = async (k) => {
    const value = state.data[k]; // read once: it can change while a write is in flight
    if (!persisted) return upsertPg(name, k, value);
    const next = entriesOf(value);
    const prev = persisted.get(k);
    persisted.delete(k); // unknown again until this write is confirmed
    if (!prev || !next || !(await patchPg(name, k, prev, next))) await upsertPg(name, k, value);
    if (next) persisted.set(k, next);
  };

  const flushPg = async () => {
    if (!state.dirty || flushInProgress) return;
    flushInProgress = true;
    state.dirty = false;
    const keys    = [...state.dirtyKeys];   state.dirtyKeys.clear();
    const deletes = [...state.deletedKeys]; state.deletedKeys.clear();
    try {
      const ops = [];
      for (const k of keys)    ops.push(writeRow(k));
      for (const k of deletes) { persisted?.delete(k); ops.push(deletePg(name, k)); }
      await Promise.all(ops);
    } catch (e) {
      keys.forEach((k) => state.dirtyKeys.add(k));
      deletes.forEach((k) => state.deletedKeys.add(k));
      state.dirty = true;
      log.error(`kv_store flush failed for "${name}":`, e.message);
    } finally {
      flushInProgress = false;
    }
  };

  const flushFile = () => {
    if (!state.dirty) return;
    state.dirty = false;
    persistFile(file, state.data);
  };

  const flush = () => {
    if (state.timer) { clearTimeout(state.timer); state.timer = null; }
    if (useDb) {
      state.pendingFlush = flushPg();
      return state.pendingFlush;
    }
    flushFile();
    return undefined;
  };

  const markDirty = (key, deleted = false) => {
    state.dirty = true;
    if (useDb) {
      if (deleted) {
        state.deletedKeys.add(key);
        state.dirtyKeys.delete(key);
      } else {
        state.dirtyKeys.add(key);
        state.deletedKeys.delete(key);
      }
    }
    if (state.timer) return;
    const debounceMs = useDb ? 50 : 20;
    state.timer = setTimeout(() => {
      state.timer = null;
      flush();
    }, debounceMs);
  };

  const api = {
    all() { ensureLoaded(); return state.data; },
    get(k) { ensureLoaded(); return state.data[k]; },
    set(k, v) { ensureLoaded(); state.data[k] = v; markDirty(k); return v; },
    delete(k) { ensureLoaded(); delete state.data[k]; markDirty(k, true); },
    update(k, fn) {
      ensureLoaded();
      state.data[k] = fn(state.data[k]);
      markDirty(k);
      return state.data[k];
    },
    list() { ensureLoaded(); return Object.values(state.data); },
    flush,

    /** Critical write — flushes immediately and awaits the result. No debounce. */
    async setCritical(k, v) {
      ensureLoaded();
      state.data[k] = v;
      if (useDb) {
        await upsertPg(name, k, v);
      } else {
        try {
          state.data[k] = v;
          persistFile(file, state.data);
        } catch (e) {
          log.error(`persist failed for "${name}"/"${k}":`, e.message);
          throw e;
        }
      }
      return v;
    },

    /** Critical delete — flushes immediately and awaits the result. */
    async deleteCritical(k) {
      ensureLoaded();
      delete state.data[k];
      if (useDb) {
        await deletePg(name, k);
      } else {
        try {
          delete state.data[k];
          persistFile(file, state.data);
        } catch (e) {
          log.error(`persist delete failed for "${name}"/"${k}":`, e.message);
          throw e;
        }
      }
    },

    // Internal: called by initStores() to populate the in-memory cache.
    async _load() {
      if (!useDb) { state.loaded = true; return; }
      const fromPg = await loadFromPg(name);
      state.data = fromPg;
      if (persisted) for (const [k, v] of Object.entries(fromPg)) persisted.set(k, entriesOf(v));
      state.loaded = true;
    },
  };

  stores.set(name, api);
  return api;
}

/**
 * Must be awaited at startup, before any HTTP traffic.  Creates the
 * Postgres schema if needed and pre-loads every registered store into
 * its in-memory cache so read operations stay synchronous.
 */
export async function initStores() {
  if (useDb) {
    await ensureSchema();
    log.info(`kv_store: using Postgres (${stores.size} stores registered).`);
  } else {
    log.info(`kv_store: using JSON files at ${PATHS.data} (${stores.size} stores).`);
  }
  for (const s of stores.values()) await s._load();
}

// ---- Graceful shutdown -----------------------------------------------------

async function flushAll() {
  for (const s of stores.values()) {
    try { await s.flush(); } catch { /* logged inside */ }
  }
  if (pool) await pool.end().catch(() => {});
}
process.on('SIGINT',  () => { flushAll().finally(() => process.exit(0)); });
process.on('SIGTERM', () => { flushAll().finally(() => process.exit(0)); });
process.on('beforeExit', () => { flushAll(); });
