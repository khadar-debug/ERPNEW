// codegen.js — shared auto-code generator for entity identifiers.
// Format: PREFIX + YYMMDD + zero-padded running count, e.g. INDBAN260714003.
// Additive/compatibility helper: never throws to the caller path — callers wrap
// in try/catch and fall back gracefully. Table/column names are whitelisted to
// avoid any possibility of SQL injection (they can't be parameterized).
const { db } = require('./database');

// Only these table/column pairs may be targeted by the generator.
const ALLOWED = {
  centers:  'code',
  courses:  'code',
  modules:  'code',
  batches:  'batch_code',
  students: 'student_code',
  trainers: 'trainer_code',
  users:    'user_code',
};

// YYMM for "now" in the server's local time (e.g. July 2026 -> "2607").
function yymm(d) {
  d = d || new Date();
  const yy = String(d.getFullYear()).slice(-2);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  return yy + mm;
}

// Derive a 2-letter prefix from a name: the first two letters (e.g.
// "Rajajinagar" -> "RA", "Rooman" -> "RO"). Non-letters/spaces are ignored.
// Falls back to padding with 'X' / 'GN' when the name has too few letters.
function deriveNamePrefix(name) {
  const letters = String(name || '').toUpperCase().replace(/[^A-Z]/g, '');
  if (letters.length >= 2) return letters.slice(0, 2);
  if (letters.length === 1) return letters + 'X';
  return 'GN';
}

async function codeExists(table, col, code) {
  const row = await db.prepare(`SELECT 1 AS x FROM ${table} WHERE ${col}=? LIMIT 1`).get(code);
  return !!row;
}

// Build the next free code for a table. Sequence starts at (row count + 1) and
// increments until a collision-free code is found (handles deleted rows / same
// prefix+date reuse). Sequence is zero-padded to at least 3 digits.
async function generateCode(table, prefix) {
  const col = ALLOWED[table];
  if (!col) throw new Error('codegen: table not allowed: ' + table);
  const base = (prefix || 'GN') + yymm();
  const countRow = await db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get();
  let seq = (Number(countRow && countRow.c) || 0) + 1;
  for (let i = 0; i < 10000; i++) {
    const code = base + String(seq).padStart(3, '0');
    if (!(await codeExists(table, col, code))) return code;
    seq++;
  }
  // Extremely unlikely fallback: timestamp suffix guarantees uniqueness.
  return base + Date.now();
}

// Resolve a final code for a create route.
//  - table:     one of ALLOWED keys
//  - prefix:    fixed prefix (e.g. 'STU') OR pass name to derive one
//  - provided:  optional user-supplied override from the form
//  - fromName:  if true, derive the prefix from `prefix` (treated as a name)
// Rule: a provided, unique code is respected (manual override). A provided code
// that collides, or no code at all, triggers server-side generation.
async function resolveCode({ table, prefix, provided, fromName }) {
  const col = ALLOWED[table];
  if (!col) throw new Error('codegen: table not allowed: ' + table);
  const clean = String(provided || '').trim().toUpperCase();
  if (clean) {
    if (!(await codeExists(table, col, clean))) return clean; // honor manual override
  }
  const px = fromName ? deriveNamePrefix(prefix) : (prefix || 'GEN');
  return generateCode(table, px);
}

module.exports = { generateCode, resolveCode, deriveNamePrefix, yymm, ALLOWED };
