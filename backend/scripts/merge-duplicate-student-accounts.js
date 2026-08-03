#!/usr/bin/env node
/**
 * merge-duplicate-student-accounts.js
 *
 * Cleans up the duplicate `users` rows created by the Gmail dot-stripping bug in
 * POST /students (fixed: the route's normalizeEmail() used to rewrite
 * "vishal.ds.rymec@gmail.com" -> "vishaldsrymec@gmail.com" BEFORE the
 * returning-student lookup ran, so the lookup missed and a second account was
 * created instead of a second invoice on the existing record).
 *
 * Gmail ignores dots and "+tag" subaddresses, so those spellings are ONE mailbox
 * and therefore one person. This script finds users whose Gmail address collapses
 * to the same canonical mailbox, keeps the OLDEST account, and repoints the
 * younger ones' rows at it.
 *
 * What it deliberately does NOT do:
 *   - it does not touch invoices, installments, receipts or payments; those stay
 *     attached to their own students row, so no financial history moves or is
 *     recomputed. The Students list groups sibling students rows by user_id, so
 *     re-parenting alone is what collapses the duplicate into one person showing
 *     "N courses" (exactly how Sanvi Sinha / Khadar Basha already look).
 *   - it does not merge non-Gmail addresses, or addresses that merely look
 *     similar. Only true canonical-mailbox collisions.
 *   - it does not merge two accounts that are both non-students, or where the
 *     keeper and duplicate have different roles (that would need a human).
 *
 * Usage:
 *   node backend/scripts/merge-duplicate-student-accounts.js            # dry run
 *   node backend/scripts/merge-duplicate-student-accounts.js --apply    # commit
 *   node backend/scripts/merge-duplicate-student-accounts.js --apply --keep-logins
 *
 * By default --apply also DELETES the now-empty duplicate users row. Pass
 * --keep-logins to leave it in place (it will still be able to log in, but will
 * own no student records). Take a real DATABASE backup first either way — note
 * that backend/scripts/backup.js only snapshots index.html, NOT the database:
 *   pg_dump "postgresql://$DB_USER:$DB_PASSWORD@$DB_HOST:$DB_PORT/$DB_NAME?sslmode=require" \
 *     -f backups/db-$(date +%Y%m%d-%H%M%S).sql
 */

const { db } = require('../database');

const APPLY = process.argv.includes('--apply');
const KEEP_LOGINS = process.argv.includes('--keep-logins');

// Tables whose user_id/author_id must follow the person to the keeper account.
// Everything here is a "belongs to this person" link, never an audit fact.
const REPOINT = [
  { table: 'students',       column: 'user_id' },
  { table: 'student_notes',  column: 'user_id' },   // notes are stored per person
  { table: 'user_documents', column: 'user_id' },
  { table: 'user_centers',   column: 'user_id' },
];

// Tables that record "this account did something". We only REPORT these: rewriting
// them would falsify history. In practice a duplicate created minutes ago has none.
const AUDIT_ONLY = [
  { table: 'audit_logs',       column: 'user_id' },
  { table: 'student_notes',    column: 'author_id' },
  { table: 'tickets',          column: 'raised_by' },
  { table: 'ticket_followups', column: 'author_id' },
  { table: 'leads',            column: 'referred_by' },
  { table: 'call_agents',      column: 'user_id' },
];

async function countRows(table, column, userId) {
  try {
    const r = await db.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE ${column} = ?`).get(userId);
    return Number(r ? r.c : 0);
  } catch (e) {
    return null; // table absent on this deployment
  }
}

// Groups of Gmail accounts that resolve to the same real mailbox, oldest id first.
async function findDuplicateGroups() {
  const rows = await db.prepare(
    `SELECT REPLACE(SPLIT_PART(SPLIT_PART(LOWER(email),'@',1),'+',1),'.','') AS canonical,
            ARRAY_AGG(id ORDER BY id) AS ids
       FROM users
      WHERE SPLIT_PART(LOWER(email),'@',2) IN ('gmail.com','googlemail.com')
      GROUP BY 1
     HAVING COUNT(*) > 1`
  ).all();
  const groups = [];
  for (const r of rows) {
    const ids = (r.ids || []).map(Number);
    const users = await db.prepare(
      `SELECT id, name, email, role, created_at FROM users WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY id`
    ).all(...ids);
    groups.push({ canonical: r.canonical, users });
  }
  return groups;
}

(async () => {
  console.log(APPLY ? '=== MERGE (writing) ===' : '=== DRY RUN — no changes will be made ===');
  console.log('');

  const groups = await findDuplicateGroups();
  if (!groups.length) {
    console.log('No duplicate Gmail accounts found. Nothing to do.');
    process.exit(0);
  }

  const plan = [];
  for (const g of groups) {
    const keeper = g.users[0];
    const dupes = g.users.slice(1);

    console.log(`Mailbox ${g.canonical}@gmail.com`);
    console.log(`  KEEP  user ${keeper.id}  ${keeper.email}  (${keeper.role}, ${keeper.name}, created ${keeper.created_at})`);

    for (const d of dupes) {
      // Refuse to merge across roles — e.g. folding a trainer into a student.
      if (d.role !== keeper.role) {
        console.log(`  SKIP  user ${d.id}  ${d.email}  — role "${d.role}" differs from keeper's "${keeper.role}", needs a human`);
        continue;
      }
      console.log(`  MERGE user ${d.id}  ${d.email}  (${d.name}, created ${d.created_at})`);

      const moves = [];
      for (const t of REPOINT) {
        const n = await countRows(t.table, t.column, d.id);
        if (n === null) { console.log(`          ${t.table}.${t.column}: table not present, skipped`); continue; }
        if (n > 0) moves.push({ ...t, n });
        console.log(`          ${t.table}.${t.column}: ${n} row(s) -> user ${keeper.id}`);
      }
      for (const t of AUDIT_ONLY) {
        const n = await countRows(t.table, t.column, d.id);
        if (n) console.log(`          ${t.table}.${t.column}: ${n} row(s) LEFT AS-IS (history)`);
      }
      plan.push({ keeperId: keeper.id, dupeId: d.id, dupeEmail: d.email, moves });
    }
    console.log('');
  }

  if (!plan.length) { console.log('Nothing safely mergeable.'); process.exit(0); }

  if (!APPLY) {
    console.log(`${plan.length} account(s) would be merged. Re-run with --apply to commit.`);
    console.log('Take a backup first:  node backend/scripts/backup.js');
    process.exit(0);
  }

  // One transaction for the whole run: either every account merges or none does.
  await db.exec('BEGIN');
  try {
    for (const p of plan) {
      for (const m of p.moves) {
        await db.prepare(`UPDATE ${m.table} SET ${m.column} = ? WHERE ${m.column} = ?`).run(p.keeperId, p.dupeId);
      }
      if (KEEP_LOGINS) {
        console.log(`user ${p.dupeId} emptied, login kept (--keep-logins)`);
      } else {
        // Only delete once we know nothing "belongs to" it any more. Any remaining
        // audit reference would raise an FK error and roll the whole run back,
        // which is the behaviour we want rather than a silent cascade.
        const leftovers = [];
        for (const t of REPOINT) {
          const n = await countRows(t.table, t.column, p.dupeId);
          if (n) leftovers.push(`${t.table}.${t.column}=${n}`);
        }
        if (leftovers.length) throw new Error(`user ${p.dupeId} still has rows: ${leftovers.join(', ')}`);
        await db.prepare('DELETE FROM users WHERE id = ?').run(p.dupeId);
        console.log(`user ${p.dupeId} (${p.dupeEmail}) merged into ${p.keeperId} and deleted`);
      }
    }
    await db.exec('COMMIT');
    console.log('\nDone, committed.');
  } catch (e) {
    await db.exec('ROLLBACK');
    console.error('\nFAILED, rolled back — no changes were made:', e.message);
    process.exit(1);
  }
  process.exit(0);
})().catch(e => { console.error('ERROR:', e.message); process.exit(1); });
