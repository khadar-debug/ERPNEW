#!/usr/bin/env node
// FUNCTIONAL verification of the Leads "Follow-up Due" rules (2026-09-30).
//
// Runs the real leads router against a real PostgreSQL database and checks what comes out:
//   • Follow-up Due lists OPEN leads that HAVE a next follow-up date — overdue first, then
//     due today, then upcoming — with days overdue counted from that date (Indian days).
//   • A lead with no date is "Unscheduled": it stays on All Leads, not Follow-up Due.
//   • Converted and Not Interested leads never appear, whatever their dates say.
//   • Logging a follow-up on an open lead requires a next date; closing a lead clears it,
//     on every write path (follow-up, edit, bulk update, create).
//   • Editing a lead no longer pretends to be contact: last_contact is left alone.
//   • Excel import understands stage labels and rejects an unknown one.
//
// Dates are relative to today, so it passes on any day. Everything it creates carries a
// unique name prefix and is deleted at the end.
//
// REQUIRES a throwaway database — it refuses anything that is not localhost. With the
// local-dev .env at the repo root (DB_HOST=127.0.0.1):
//     node scripts/verify-lead-followup.js
// Migration 0010 must be applied, or the database booted once by this code (database.js
// widens the stage CHECK), so that 'not-interested' is an allowed stage.

require('dotenv').config();
const host = String(process.env.DB_HOST || '');
if (!/^(127\.0\.0\.1|localhost|::1)$/.test(host)) {
  console.error('REFUSING TO RUN: DB_HOST is "' + host + '". This script writes and deletes '
    + 'lead rows and must only ever point at a throwaway localhost database.');
  process.exit(2);
}

const express = require('express');
const jwt = require('jsonwebtoken');
const XLSX = require('xlsx');
const { initDb, db } = require('../backend/database');
const { todayIST, addDaysIST } = require('../backend/lib/ist');

let pass = 0, fail = 0;
function ok(name, cond, detail) {
  if (cond) { pass++; console.log('PASS  ' + name); }
  else { fail++; console.log('FAIL  ' + name + (detail !== undefined ? '\n      ' + detail : '')); }
}

const T = todayIST();
const day = n => addDaysIST(T, n);
const STAMP = 'VFU' + Date.now() + ' ';

function token(user) {
  return jwt.sign({ id: user.id, email: user.email, role: user.role, name: user.name },
    require('../backend/lib/secret'), { expiresIn: '15m' });
}

let PORT = 0;
async function call(tok, method, path, body) {
  const r = await fetch('http://127.0.0.1:' + PORT + '/api/leads' + path, {
    method,
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + tok },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, body: await r.json().catch(() => null) };
}
async function importSheet(tok, rows) {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), 'Leads');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  const fd = new FormData();
  fd.append('file', new Blob([buf]), 'leads.xlsx');
  const r = await fetch('http://127.0.0.1:' + PORT + '/api/leads/import', {
    method: 'POST', headers: { authorization: 'Bearer ' + tok }, body: fd,
  });
  return { status: r.status, body: await r.json().catch(() => null) };
}

const lead = id => db.prepare('SELECT * FROM leads WHERE id=?').get(id);
let phoneSeq = 0;
function phone() { return '7' + String(Date.now()).slice(-7) + String(++phoneSeq).padStart(2, '0'); }

async function insertLead(tag, stage, next, last, owner) {
  const r = await db.prepare(`INSERT INTO leads (name, phone, stage, next_contact, last_contact, assigned_to, source)
    VALUES (?,?,?,?,?,?,?)`).run(STAMP + tag, phone(), stage, next, last, owner, 'walk-in');
  return r.lastInsertRowid;
}

let counselorId = null;
async function cleanup() {
  try {
    const ids = (await db.prepare('SELECT id FROM leads WHERE name LIKE ?').all(STAMP + '%')).map(r => r.id);
    if (ids.length) {
      await db.exec('DELETE FROM lead_activities WHERE lead_id IN (' + ids.join(',') + ')');
      await db.exec('DELETE FROM leads WHERE id IN (' + ids.join(',') + ')');
    }
    if (counselorId) await db.prepare('DELETE FROM users WHERE id=?').run(counselorId);
  } catch (e) { console.log('  (cleanup warning: ' + e.message + ')'); }
}

(async () => {
  let srv;
  try {
    await initDb();
    const admin = await db.prepare("SELECT id, email, name FROM users WHERE role='admin' ORDER BY id LIMIT 1").get();
    if (!admin) throw new Error('no admin user seeded');
    const ADMIN = token({ ...admin, role: 'admin' });
    const c = await db.prepare("INSERT INTO users (name, email, password_hash, role) VALUES (?,?,?,'counselor')")
      .run(STAMP + 'Counsellor', 'vfu.' + Date.now() + '@rooman.local', 'x');
    counselorId = c.lastInsertRowid;
    const COUNSELOR = token({ id: counselorId, email: 'vfu@rooman.local', name: 'VFU', role: 'counselor' });

    const app = express();
    app.use(express.json());
    app.use('/api/leads', require('../backend/routes/leads'));
    await new Promise(res => { srv = app.listen(0, '127.0.0.1', res); });
    PORT = srv.address().port;

    // ── Fixture ────────────────────────────────────────────────────────────────
    const A = await insertLead('overdue20',   'hot-lead',       day(-20), day(-50), admin.id);
    const B = await insertLead('overdue5',    'lead',           day(-5),  day(-10), admin.id);
    const C = await insertLead('today',       'enquiry',        T,        day(-3),  counselorId);
    const D = await insertLead('upcoming3',   'lead',           day(3),   day(-1),  counselorId);
    const E = await insertLead('unscheduled', 'hot-lead',       null,     day(-68), admin.id);
    const F = await insertLead('notint-date', 'not-interested', day(-2),  day(-30), admin.id);
    const G = await insertLead('conv-date',   'converted',      day(-1),  day(-30), admin.id);
    const H = await insertLead('website-new', 'enquiry',        null,     T,        null);
    const I = await insertLead('bad-date',    'lead',           'someday', day(-2), admin.id);
    const J = await insertLead('resave',      'lead',           day(-4),  day(-9),  admin.id);

    const mineOf = rows => rows.filter(r => String(r.name).startsWith(STAMP));

    // ── 1. The list ───────────────────────────────────────────────────────────
    let r = await call(ADMIN, 'GET', '/overdue-followup');
    ok('GET /overdue-followup answers 200 with an array', r.status === 200 && Array.isArray(r.body), r.status);
    let rows = mineOf(r.body || []);
    ok('lists exactly the open leads WITH a date, most overdue → today → upcoming',
      rows.map(x => x.id).join(',') === [A, B, J, C, D].join(','),
      rows.map(x => x.name.replace(STAMP, '')).join(', '));
    ok('an open lead with no date (Unscheduled) is not listed', !rows.some(x => x.id === E || x.id === H));
    ok('Not Interested and Converted are not listed, even with a date', !rows.some(x => x.id === F || x.id === G));
    ok('an unreadable date is left out rather than guessed', !rows.some(x => x.id === I));
    const byId = Object.fromEntries(rows.map(x => [x.id, x]));
    ok('20 days late → overdue, 20 days, 50 days since contact',
      byId[A] && byId[A].followup_status === 'overdue' && byId[A].days_overdue === 20 && byId[A].days_since_contact === 50,
      JSON.stringify(byId[A] && { s: byId[A].followup_status, o: byId[A].days_overdue, c: byId[A].days_since_contact }));
    ok('5 days late → overdue, 5 days', byId[B] && byId[B].followup_status === 'overdue' && byId[B].days_overdue === 5);
    ok('today → due today', byId[C] && byId[C].followup_status === 'today' && byId[C].days_overdue === 0);
    ok('in 3 days → upcoming, 3 days', byId[D] && byId[D].followup_status === 'upcoming' && byId[D].days_until === 3);
    ok('rows carry followup_date as YYYY-MM-DD', byId[B] && byId[B].followup_date === day(-5));

    r = await call(COUNSELOR, 'GET', '/overdue-followup');
    ok('a counsellor sees only their own follow-ups',
      mineOf(r.body || []).map(x => x.id).join(',') === [C, D].join(','),
      JSON.stringify(mineOf(r.body || []).map(x => x.name)));

    r = await call(ADMIN, 'GET', '/pipeline');
    ok('pipeline reports not-interested and an open-only "active" count',
      r.status === 200 && 'not-interested' in r.body
        && r.body.active === r.body.enquiry + r.body.lead + r.body['hot-lead'],
      JSON.stringify(r.body));

    // ── 2. Logging a follow-up ────────────────────────────────────────────────
    const eBefore = await lead(E);
    r = await call(ADMIN, 'POST', '/' + E + '/followup', { notes: 'Called' });
    ok('follow-up on an open lead without a next date is refused', r.status === 400, JSON.stringify(r.body));
    r = await call(ADMIN, 'POST', '/' + E + '/followup', { notes: 'Called', next_contact: day(-1) });
    ok('a next date in the past is refused', r.status === 400, JSON.stringify(r.body));
    r = await call(ADMIN, 'POST', '/' + E + '/followup', { notes: 'Called', next_contact: '10/10/2026' });
    ok('a next date that is not YYYY-MM-DD is refused', r.status === 400, JSON.stringify(r.body));
    ok('refused follow-ups changed nothing', (await lead(E)).last_contact === eBefore.last_contact);
    r = await call(ADMIN, 'POST', '/' + E + '/followup', { notes: 'Called', next_contact: day(2) });
    ok('a follow-up with a future date is logged', r.status === 200, JSON.stringify(r.body));
    const e2 = await lead(E);
    ok('it stamps last_contact today and stores the date', e2.last_contact === T && e2.next_contact === day(2), JSON.stringify(e2));
    r = await call(ADMIN, 'GET', '/overdue-followup');
    const eRow = mineOf(r.body).find(x => x.id === E);
    ok('entering a date moves the Unscheduled lead onto Follow-up Due', eRow && eRow.followup_status === 'upcoming' && eRow.days_until === 2);

    r = await call(ADMIN, 'POST', '/' + B + '/followup', { notes: 'Not interested any more', stage: 'not-interested' });
    ok('closing via follow-up needs no date', r.status === 200, JSON.stringify(r.body));
    const b2 = await lead(B);
    ok('closing clears the date and sets the stage', b2.stage === 'not-interested' && b2.next_contact === null, JSON.stringify(b2));
    r = await call(ADMIN, 'GET', '/overdue-followup');
    ok('the closed lead leaves Follow-up Due at once', !mineOf(r.body).some(x => x.id === B));
    const act = await db.prepare("SELECT note FROM lead_activities WHERE lead_id=? AND type='stage_change'").get(B);
    ok('the follow-up route now records the stage change', act && /lead → not-interested/.test(act.note), JSON.stringify(act));

    r = await call(COUNSELOR, 'POST', '/' + A + '/followup', { notes: 'x', next_contact: day(1) });
    ok('a counsellor cannot log a follow-up on someone else\'s lead', r.status === 403, r.status);
    r = await call(ADMIN, 'POST', '/' + A + '/followup', { notes: 'x', stage: 'callback', next_contact: day(1) });
    ok('an unknown stage is refused', r.status === 400, JSON.stringify(r.body));

    // ── 3. Editing ────────────────────────────────────────────────────────────
    r = await call(ADMIN, 'PUT', '/' + A, { stage: 'converted' });
    const a2 = await lead(A);
    ok('Edit → Converted clears the follow-up date', r.status === 200 && a2.next_contact === null && a2.stage === 'converted', JSON.stringify(a2));
    ok('…and does not touch last_contact', a2.last_contact === day(-50), a2.last_contact);
    r = await call(ADMIN, 'PUT', '/' + J, { notes: 'typo fixed', next_contact: day(-4) });
    ok('re-saving a lead whose (unchanged) date is already overdue is allowed', r.status === 200, JSON.stringify(r.body));
    r = await call(ADMIN, 'PUT', '/' + J, { next_contact: day(-1) });
    ok('changing the date to a past day is refused', r.status === 400, JSON.stringify(r.body));
    r = await call(ADMIN, 'PUT', '/' + J, { phone: phone() });
    ok('editing the phone number leaves last_contact alone', (await lead(J)).last_contact === day(-9));
    r = await call(ADMIN, 'PUT', '/' + J, { stage: 'Hot Lead' });
    ok('a stage label is stored as its value', (await lead(J)).stage === 'hot-lead');

    // ── 4. Bulk update ────────────────────────────────────────────────────────
    r = await call(ADMIN, 'POST', '/bulk-update', { field: 'stage', value: 'Not Interested', ids: [J] });
    const j2 = await lead(J);
    ok('Mass Update → Not Interested clears the date', r.status === 200 && j2.stage === 'not-interested' && j2.next_contact === null, JSON.stringify(j2));
    ok('…and does not touch last_contact', j2.last_contact === day(-9), j2.last_contact);
    r = await call(ADMIN, 'POST', '/bulk-update', { field: 'stage', value: 'callback', ids: [D] });
    ok('Mass Update with an unknown stage is refused', r.status === 400, JSON.stringify(r.body));

    // ── 5. Creating ───────────────────────────────────────────────────────────
    r = await call(ADMIN, 'POST', '/', { name: STAMP + 'new-closed', phone: phone(), stage: 'not-interested', next_contact: day(3) });
    ok('a lead created as Not Interested stores no follow-up date', r.status === 201 && (await lead(r.body.id)).next_contact === null, JSON.stringify(r.body));
    r = await call(ADMIN, 'POST', '/', { name: STAMP + 'new-past', phone: phone(), next_contact: day(-3) });
    ok('creating with a past follow-up date is refused', r.status === 400, JSON.stringify(r.body));
    r = await call(ADMIN, 'POST', '/', { name: STAMP + 'new-bad', phone: phone(), stage: 'callback' });
    ok('creating with an unknown stage is refused', r.status === 400, JSON.stringify(r.body));
    r = await call(ADMIN, 'POST', '/', { name: STAMP + 'new-dated', phone: phone(), next_contact: day(1) });
    const nd = r.body && r.body.id;
    ok('a new lead defaults to Enquiry', nd && (await lead(nd)).stage === 'enquiry');
    r = await call(ADMIN, 'GET', '/overdue-followup');
    ok('a new Enquiry with a date is on Follow-up Due', mineOf(r.body).some(x => x.id === nd));

    // ── 6. Excel import ───────────────────────────────────────────────────────
    r = await importSheet(ADMIN, [
      { Name: STAMP + 'imp-ni', Phone: phone(), Stage: 'Not Interested' },
      { Name: STAMP + 'imp-hot', Phone: phone(), Stage: 'Hot Lead' },
      { Name: STAMP + 'imp-blank', Phone: phone(), Stage: '' },
    ]);
    ok('import with stage labels succeeds', r.status === 200 && r.body.created === 3, JSON.stringify(r.body));
    const imp = await db.prepare('SELECT name, stage FROM leads WHERE name LIKE ? ORDER BY id').all(STAMP + 'imp-%');
    ok('labels are stored as stages (Not Interested, Hot Lead, blank → Enquiry)',
      imp.map(x => x.stage).join(',') === 'not-interested,hot-lead,enquiry', JSON.stringify(imp));
    r = await importSheet(ADMIN, [
      { Name: STAMP + 'imp-ok', Phone: phone(), Stage: 'Lead' },
      { Name: STAMP + 'imp-x', Phone: phone(), Stage: 'callback' },
    ]);
    const nOk = await db.prepare('SELECT COUNT(*) AS n FROM leads WHERE name = ?').get(STAMP + 'imp-ok');
    ok('an unknown Stage rejects the whole file and imports nothing',
      r.status === 400 && /unknown Stage/.test(JSON.stringify(r.body)) && Number(nOk.n) === 0, JSON.stringify(r.body));
  } catch (e) {
    fail++;
    console.log('FAIL  harness error: ' + e.message + '\n' + e.stack);
  } finally {
    await cleanup();
    if (srv) srv.close();
  }
  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})();
