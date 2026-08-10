// Thin async adapter over `pg`, shaped to match node:sqlite's DatabaseSync API
// (`.prepare(sql).get/.all/.run()`, `.exec(sql)`) so existing call sites only
// need `await` + `async` added, not a full query rewrite.
require('dotenv').config();
const { Pool } = require('pg');
const { AsyncLocalStorage } = require('async_hooks');

const txStorage = new AsyncLocalStorage();

// Rooman operates entirely in India, and ~97 places stamp rows with
// `to_char(now(), 'YYYY-MM-DD HH24:MI:SS')` into plain TEXT columns that carry no
// timezone marker. RDS defaults its session timezone to UTC, so every one of those
// stamps used to land 5h30m behind Indian time and was then displayed verbatim —
// which is why the Audit Log read 06:34 while the wall clock said 12:04.
//
// Pinning the session timezone here fixes all of those call sites at once, without
// touching a single query: now() simply returns Indian time on every connection.
// It rides along in the connection startup packet, so it is already in effect for
// the first statement on a brand-new pooled client — verified against RDS across
// several fresh connections. Doing it instead via a pool.on('connect') query races
// with the query that opened the client ("client.query() when the client is already
// executing a query is deprecated"), so the startup option is the correct hook.
const DB_TIMEZONE = 'Asia/Kolkata';

const pool = new Pool({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT) || 5432,
  database: process.env.DB_NAME,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  ssl: process.env.DB_SSL === 'false' ? false : { rejectUnauthorized: false },
  options: `-c timezone=${DB_TIMEZONE}`,
});

// An IDLE pooled connection can die with no request in flight — RDS failover, a
// maintenance reboot, an admin terminating backends. `pg` reports that as an
// 'error' event on the pool, and an EventEmitter that emits 'error' with no
// listener makes Node throw, which kills the process:
//
//     node:events:487  throw er; // Unhandled 'error' event
//     error: terminating connection due to administrator command
//
// pm2 restarts the app, so this presented as an occasional unexplained blip
// rather than as a crash. Every in-flight request still died with it, and a
// database that stays unreachable turns it into a restart loop.
//
// Logging is the correct response: `pg` has already discarded the dead client,
// and the next query opens a fresh one. There is nothing to recover by hand.
pool.on('error', (err) => {
  console.error('[db] idle client dropped (pool will reconnect):', err.message);
});

const placeholderCache = new Map();
function translatePlaceholders(sql) {
  let cached = placeholderCache.get(sql);
  if (cached !== undefined) return cached;
  let i = 0;
  const translated = sql.replace(/\?/g, () => `$${++i}`);
  placeholderCache.set(sql, translated);
  return translated;
}

function rewriteDialect(sql) {
  const hasIgnore = /INSERT\s+OR\s+IGNORE\s+INTO/i.test(sql);
  let s = sql.replace(/INSERT\s+OR\s+IGNORE\s+INTO/i, 'INSERT INTO');
  if (hasIgnore) s = s.replace(/;?\s*$/, ' ON CONFLICT DO NOTHING');
  return s;
}

// Most tables use "id" as their PK, so INSERTs get an automatic "RETURNING id".
// These tables have NO "id" column (they use a natural/composite key instead),
// so RETURNING id would raise "column \"id\" does not exist". List them here so
// their INSERT/UPSERT statements are left untouched.
const NO_ID_TABLES = new Set([
  'app_settings',        // key TEXT PRIMARY KEY
  'role_permissions',    // UNIQUE(role, perm)
  'role_settings',       // role TEXT PRIMARY KEY
  'escalation_settings', // scope_key TEXT PRIMARY KEY
  'escalation_ladders',  // raiser_role TEXT PRIMARY KEY
  'call_number_users',   // PRIMARY KEY(virtual_number_id, user_id)
]);

function needsReturningId(sql) {
  const m = /^\s*insert\s+into\s+"?(\w+)"?/i.exec(sql);
  if (!m) return false;
  if (NO_ID_TABLES.has(m[1].toLowerCase())) return false;
  return !/returning/i.test(sql);
}

function currentClient() {
  const store = txStorage.getStore();
  return store ? store.client : undefined;
}

// Express middleware: gives each request its own isolated AsyncLocalStorage
// store (via `run`, which is genuinely isolated per call — unlike `enterWith`,
// it cannot leak across concurrent/overlapping requests). BEGIN/COMMIT/ROLLBACK
// then just mutate `.client` on this already-isolated store object.
function requestScope(req, res, next) {
  txStorage.run({ client: null }, next);
}

async function rawQuery(text, params) {
  const client = currentClient();
  if (client) return client.query(text, params);
  return pool.query(text, params);
}

function prepare(sql) {
  const dialectSql = rewriteDialect(sql);
  const isInsert = needsReturningId(dialectSql);
  const finalSql = isInsert ? dialectSql.replace(/;?\s*$/, ' RETURNING id') : dialectSql;
  const translated = translatePlaceholders(finalSql);

  return {
    async get(...params) {
      const res = await rawQuery(translated, params);
      return res.rows[0];
    },
    async all(...params) {
      const res = await rawQuery(translated, params);
      return res.rows;
    },
    async run(...params) {
      const res = await rawQuery(translated, params);
      return {
        lastInsertRowid: isInsert && res.rows[0] ? res.rows[0].id : undefined,
        changes: res.rowCount,
      };
    },
  };
}

async function exec(sql) {
  const trimmed = sql.trim();
  const upper = trimmed.toUpperCase();

  if (upper === 'BEGIN' || upper === 'BEGIN TRANSACTION') {
    const client = await pool.connect();
    await client.query('BEGIN');
    let store = txStorage.getStore();
    if (!store) { store = { client: null }; txStorage.enterWith(store); } // fallback for non-request contexts (scripts)
    store.client = client;
    return;
  }
  if (upper === 'COMMIT') {
    const store = txStorage.getStore();
    const client = store && store.client;
    await client.query('COMMIT');
    client.release();
    if (store) store.client = null;
    return;
  }
  if (upper === 'ROLLBACK') {
    const store = txStorage.getStore();
    const client = store && store.client;
    await client.query('ROLLBACK');
    client.release();
    if (store) store.client = null;
    return;
  }

  const dialectSql = rewriteDialect(sql);
  return rawQuery(dialectSql, undefined);
}

module.exports = { prepare, exec, pool, requestScope };
