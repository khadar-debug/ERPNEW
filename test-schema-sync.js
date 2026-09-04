#!/usr/bin/env node
/**
 * TEST-DB ONLY. Copies column definitions that exist on the live schema but are
 * missing from the scratch database, so the scratch DB can actually run the app.
 *
 * Production is opened READ-ONLY (information_schema queries only). Every write
 * goes to the scratch DB, and it refuses to run unless the scratch database name
 * matches /test/i.
 *
 * Reason this is needed: database.js only CREATEs the original column set for
 * many tables; columns added later (users.status, users.failed_attempts, ...)
 * were applied by hand on RDS and never turned into ALTER TABLE migrations. A
 * database built purely by initDb therefore cannot even serve a login.
 *
 * Delete this file when the reopen testing is finished.
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const { Pool } = require('pg');

const prod = new Pool({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT) || 5432,
  database: process.env.DB_NAME,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  ssl: process.env.DB_SSL === 'false' ? false : { rejectUnauthorized: false },
});

const test = new Pool({
  host: process.env.TEST_DB_HOST || '127.0.0.1',
  port: Number(process.env.TEST_DB_PORT) || 5433,
  database: process.env.TEST_DB_NAME || 'rooman_test',
  user: process.env.TEST_DB_USER || 'startupvarsity',
  password: process.env.TEST_DB_PASSWORD || 'startup-2026',
  ssl: false,
});

const COLS = `
  SELECT table_name, column_name, data_type, column_default
    FROM information_schema.columns
   WHERE table_schema = 'public'
`;

function typeOf(row) {
  // Only these appear in this schema; anything else is reported, not guessed.
  switch (row.data_type) {
    case 'text': return 'TEXT';
    case 'integer': return 'INTEGER';
    case 'bigint': return 'BIGINT';
    case 'boolean': return 'BOOLEAN';
    case 'numeric': return 'NUMERIC';
    case 'double precision': return 'DOUBLE PRECISION';
    case 'real': return 'REAL';
    case 'date': return 'DATE';
    case 'timestamp without time zone': return 'TIMESTAMP';
    case 'timestamp with time zone': return 'TIMESTAMPTZ';
    case 'jsonb': return 'JSONB';
    case 'json': return 'JSON';
    default: return null;
  }
}

(async () => {
  const who = await test.query('SELECT current_database() AS db');
  const db = who.rows[0].db;
  if (!/test/i.test(db)) {
    console.error(`REFUSING: scratch database is "${db}", which does not look like a test database.`);
    process.exit(1);
  }
  console.log('Syncing missing columns into:', db);
  console.log('Reading live schema from    :', process.env.DB_NAME, '(read-only)\n');

  const [pRes, tRes] = await Promise.all([prod.query(COLS), test.query(COLS)]);

  const testTables = new Set(tRes.rows.map(r => r.table_name));
  const testCols = new Set(tRes.rows.map(r => `${r.table_name}.${r.column_name}`));

  // Dedupe: information_schema can list a column more than once across roles.
  const seen = new Set();
  const missing = [];
  for (const r of pRes.rows) {
    const key = `${r.table_name}.${r.column_name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (!testTables.has(r.table_name)) continue;   // whole table absent -> not our problem here
    if (testCols.has(key)) continue;
    missing.push(r);
  }

  if (!missing.length) {
    console.log('Nothing missing — scratch schema already matches the live column set.');
    await Promise.all([prod.end(), test.end()]);
    return;
  }

  const unsupported = [];
  let added = 0;
  for (const r of missing.sort((a, b) => a.table_name.localeCompare(b.table_name))) {
    const type = typeOf(r);
    if (!type) { unsupported.push(`${r.table_name}.${r.column_name} (${r.data_type})`); continue; }
    // Carry the default across, but only literal/expression defaults — never a
    // sequence default, which would point at a sequence that does not exist here.
    const def = r.column_default && !/nextval\(/i.test(r.column_default)
      ? ` DEFAULT ${r.column_default}`
      : '';
    const sql = `ALTER TABLE "${r.table_name}" ADD COLUMN IF NOT EXISTS "${r.column_name}" ${type}${def}`;
    try {
      await test.query(sql);
      console.log(`  + ${r.table_name}.${r.column_name} ${type}${def}`);
      added++;
    } catch (e) {
      console.log(`  ! ${r.table_name}.${r.column_name} -> ${e.message}`);
    }
  }

  console.log(`\n${added} column(s) added.`);
  if (unsupported.length) {
    console.log('Not attempted (unmapped type):\n  ' + unsupported.join('\n  '));
  }
  await Promise.all([prod.end(), test.end()]);
})().catch(async (e) => {
  console.error('FAILED:', e.message);
  try { await Promise.all([prod.end(), test.end()]); } catch (_) {}
  process.exit(1);
});
