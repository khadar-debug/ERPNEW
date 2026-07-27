// One-time export: dumps every row from the live SQLite DB into Postgres-ready
// INSERT statements, in FK-dependency order. Run on a host with Node >= 23.4
// (for node:sqlite), e.g. the sahana-erp EC2 instance:
//   node export-data-for-migration.js /home/ubuntu/.rooman-erp/rooman.db > data.sql

const { DatabaseSync } = require('node:sqlite');

const dbPath = process.argv[2];
if (!dbPath) {
  console.error('Usage: node export-data-for-migration.js <path-to-rooman.db>');
  process.exit(1);
}
const db = new DatabaseSync(dbPath);

// Same order as schema.sql — parents before children.
const TABLES = [
  'users', 'centers', 'courses', 'center_courses', 'trainers', 'batches',
  'students', 'sessions', 'attendance', 'leaves', 'installments',
  'assessments', 'submissions', 'certificates', 'leads', 'lead_activities',
  'syllabus_modules', 'syllabus_topics', 'app_settings',
  'notification_templates', 'audit_logs', 'holidays'
];

function escapeValue(v) {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number') return String(v);
  if (Buffer.isBuffer(v)) return `'\\x${v.toString('hex')}'`;
  return `'${String(v).replace(/'/g, "''")}'`;
}

function tableExists(name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

let out = [];
out.push('-- Auto-generated data export from SQLite. Apply after schema.sql.');
out.push('BEGIN;');

for (const table of TABLES) {
  if (!tableExists(table)) {
    out.push(`-- skipped: table "${table}" does not exist in source DB`);
    continue;
  }
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
  const rows = db.prepare(`SELECT * FROM ${table}`).all();
  out.push(`-- ${table}: ${rows.length} row(s)`);
  for (const row of rows) {
    const colList = cols.map(c => `"${c}"`).join(',');
    const valList = cols.map(c => escapeValue(row[c])).join(',');
    const hasId = cols.includes('id');
    const overriding = hasId ? ' OVERRIDING SYSTEM VALUE' : '';
    out.push(`INSERT INTO ${table} (${colList})${overriding} VALUES (${valList});`);
  }
  if (cols.includes('id')) {
    out.push(`SELECT setval(pg_get_serial_sequence('${table}','id'), COALESCE((SELECT MAX(id) FROM ${table}), 1));`);
  }
}

out.push('COMMIT;');
console.log(out.join('\n'));
