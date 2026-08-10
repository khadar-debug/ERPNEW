#!/usr/bin/env node
// FUNCTIONAL verification of "create a student with no invoice, on purpose".
//
// test-no-plan-no-invoice.js reads the source and checks that the right conditions are
// written. This file actually RUNS POST /students against a real PostgreSQL database and
// looks at the rows that come out, because "the code says the right thing" and "the code
// does the right thing" are different claims and only the second one matters to the admin.
//
// It mounts ONLY the students router (server.js pulls in syllabus.js → pdf-parse, which
// will not load on Node 18 here) behind a stub that injects an admin req.user.
//
// REQUIRES a throwaway database. It refuses to run against anything that is not localhost,
// because it creates and deletes student records:
//   docker run -d --name erp-verify -e POSTGRES_PASSWORD=verify -e POSTGRES_DB=erpverify \
//     -p 55432:5432 postgres:15
//   DB_HOST=127.0.0.1 DB_PORT=55432 DB_NAME=erpverify DB_USER=postgres \
//     DB_PASSWORD=verify node scripts/verify-no-plan-no-invoice.js

const host = String(process.env.DB_HOST || '');
if (!/^(127\.0\.0\.1|localhost|::1)$/.test(host)) {
  console.error('REFUSING TO RUN: DB_HOST is "' + host + '". This script writes and deletes '
    + 'student rows and must only ever point at a throwaway localhost database.');
  process.exit(2);
}

const express = require('express');
const { initDb, db } = require('../backend/database');

let pass = 0, fail = 0;
function ok(name, cond, detail) {
  if (cond) { pass++; console.log('PASS  ' + name); }
  else { fail++; console.log('FAIL  ' + name + (detail !== undefined ? '\n      ' + detail : '')); }
}

// One live admin, so req.user and the permission middleware have something real to read.
async function adminUser() {
  const u = await db.prepare("SELECT id, email, role FROM users WHERE role='admin' ORDER BY id LIMIT 1").get();
  if (!u) throw new Error('no admin user seeded');
  return { id: u.id, email: u.email, role: 'admin', name: 'verify' };
}

// The router calls authenticate() itself (students.js line 16), so req.user cannot simply
// be injected — and it should not be. Signing a real token means the permission middleware
// runs for real, which is the part most likely to reject a new field.
function adminToken(user) {
  const jwt = require('jsonwebtoken');
  return jwt.sign({ id: user.id, email: user.email, role: 'admin', name: user.name },
    require('../backend/lib/secret'), { expiresIn: '15m' });
}

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/students', require('../backend/routes/students'));
  return app;
}

function listen(app) {
  return new Promise(resolve => {
    const srv = app.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }));
  });
}

let TOKEN = '';
async function post(port, path, body) {
  const r = await fetch('http://127.0.0.1:' + port + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + TOKEN },
    body: JSON.stringify(body)
  });
  return { status: r.status, body: await r.json().catch(() => null) };
}
async function get(port, path) {
  const r = await fetch('http://127.0.0.1:' + port + path, {
    headers: { authorization: 'Bearer ' + TOKEN }
  });
  return { status: r.status, body: await r.json().catch(() => null) };
}

const created = [];
async function cleanup() {
  for (const id of created) {
    try {
      const s = await db.prepare('SELECT user_id FROM students WHERE id=?').get(id);
      await db.prepare('DELETE FROM installments WHERE student_id=?').run(id);
      await db.prepare('DELETE FROM invoices WHERE student_id=?').run(id);
      await db.prepare('DELETE FROM enrollments WHERE student_id=?').run(id);
      await db.prepare('DELETE FROM students WHERE id=?').run(id);
      if (s && s.user_id) await db.prepare('DELETE FROM users WHERE id=?').run(s.user_id);
    } catch (e) { console.log('  (cleanup warning for ' + id + ': ' + e.message + ')'); }
  }
}

(async () => {
  let srv;
  try {
    await initDb();
    TOKEN = adminToken(await adminUser());
    const app = makeApp();
    ({ srv } = await listen(app));
    const port = srv.address().port;
    const stamp = Date.now();

    const base = name => ({
      name, email: 'verify.' + name.toLowerCase() + '.' + stamp + '@example.com',
      phone: '90000' + String(stamp).slice(-5),
      total_fee: 25000, guardian_name: 'G', guardian_email: 'g.' + stamp + '@example.com',
      course_name: 'Verify Course ' + stamp,
      course_items: [{ name: 'Verify Course ' + stamp, fee: 25000 }]
    });

    // ── A. no plan + skip_invoice → unbilled, fee preserved ────────────────────
    const a = await post(port, '/api/students', { ...base('SkipA'), fee_plan: '', skip_invoice: true });
    ok('POST with skip_invoice succeeds', a.status === 201, JSON.stringify(a.body));
    if (a.status !== 201) throw new Error('cannot continue');
    created.push(a.body.id);

    ok('the response says no invoice was raised',
      a.body.invoice_skipped === true && !a.body.invoice, JSON.stringify(a.body.invoice));

    const rowA = await db.prepare('SELECT total_fee, fee_plan FROM students WHERE id=?').get(a.body.id);
    ok('the typed Total Fee is stored untouched', Math.round(Number(rowA.total_fee)) === 25000, JSON.stringify(rowA));
    ok('the stored plan is blank, not 3-installment',
      !rowA.fee_plan || String(rowA.fee_plan).trim() === '', JSON.stringify(rowA.fee_plan));

    const instA = await db.prepare('SELECT COUNT(*) AS n FROM installments WHERE student_id=?').get(a.body.id);
    ok('NO installments were generated', Number(instA.n) === 0, 'found ' + instA.n);

    const invA = await db.prepare('SELECT COUNT(*) AS n FROM invoices WHERE student_id=?').get(a.body.id);
    ok('NO invoice was raised', Number(invA.n) === 0, 'found ' + invA.n);

    // ── B. the record is findable as unbilled ─────────────────────────────────
    const one = await get(port, '/api/students/' + a.body.id);
    ok('GET /students/:id reports live_invoice_count 0',
      Number(one.body && one.body.live_invoice_count) === 0,
      JSON.stringify(one.body && one.body.live_invoice_count));

    const list = await get(port, '/api/students');
    const listed = (list.body || []).find(r => r.id === a.body.id);
    ok('the students list reports live_invoice_count 0 for it',
      listed && Number(listed.live_invoice_count) === 0, JSON.stringify(listed && listed.live_invoice_count));
    ok('the list still carries the fee, so the UI can flag fee-with-no-invoice',
      listed && Math.round(Number(listed.total_fee)) === 25000, JSON.stringify(listed && listed.total_fee));

    // ── C. the way back: + Add Invoice ────────────────────────────────────────
    const inv = await post(port, '/api/students/' + a.body.id + '/course-invoice', {
      course_name: 'Verify Course ' + stamp, base_fee: 25000, fee_plan: '3-installment'
    });
    ok('+ Add Invoice raises an invoice on the unbilled record', inv.status === 200, JSON.stringify(inv.body));
    if (inv.status === 200) {
      const after = await db.prepare('SELECT total_fee, fee_plan FROM students WHERE id=?').get(a.body.id);
      ok('the plan is filled in from the invoice', String(after.fee_plan || '') === '3-installment',
        JSON.stringify(after));
      const instAfter = await db.prepare('SELECT COUNT(*) AS n FROM installments WHERE student_id=?').get(a.body.id);
      ok('the installment schedule is built', Number(instAfter.n) === 3, 'found ' + instAfter.n);
      const oneAfter = await get(port, '/api/students/' + a.body.id);
      ok('live_invoice_count is now 1, so the badge clears',
        Number(oneAfter.body.live_invoice_count) === 1, JSON.stringify(oneAfter.body.live_invoice_count));
    }

    // ── D. NOTHING CHANGED for the normal path ────────────────────────────────
    // The whole point of an opt-in flag: a caller that does not send it must behave
    // exactly as before.
    const c = await post(port, '/api/students', { ...base('NormalC'), fee_plan: '3-installment' });
    ok('a normal create still succeeds', c.status === 201, JSON.stringify(c.body));
    if (c.status === 201) {
      created.push(c.body.id);
      ok('a normal create still raises an invoice',
        !!(c.body.invoice && c.body.invoice.invoice_number) && c.body.invoice_skipped === false,
        JSON.stringify(c.body.invoice));
      const instC = await db.prepare('SELECT COUNT(*) AS n FROM installments WHERE student_id=?').get(c.body.id);
      ok('a normal create still builds 3 installments', Number(instC.n) === 3, 'found ' + instC.n);
    }

    // ── E. blank plan WITHOUT the flag keeps the old default ──────────────────
    // An API client that has never heard of skip_invoice must be unaffected. This is the
    // old behaviour, deliberately preserved: blank plan → 3-installment → invoice.
    const d = await post(port, '/api/students', { ...base('LegacyD'), fee_plan: '' });
    ok('a blank plan with no skip_invoice still succeeds', d.status === 201, JSON.stringify(d.body));
    if (d.status === 201) {
      created.push(d.body.id);
      const rowD = await db.prepare('SELECT fee_plan FROM students WHERE id=?').get(d.body.id);
      const instD = await db.prepare('SELECT COUNT(*) AS n FROM installments WHERE student_id=?').get(d.body.id);
      ok('it still defaults to 3-installment for callers that do not opt in',
        String(rowD.fee_plan || '') === '3-installment' && Number(instD.n) === 3,
        JSON.stringify(rowD) + ' installments=' + instD.n);
      ok('and it still raises an invoice', !!(d.body.invoice && d.body.invoice.invoice_number));
    }

    // ── F. a voided invoice makes the record unbilled again ──────────────────
    // live_invoice_count excludes cancelled invoices, so voiding the only invoice must
    // bring the record back into "needs an invoice" — the count and the fee sync have to
    // agree about what "live" means.
    if (c.status === 201) {
      await db.prepare('UPDATE invoices SET is_cancelled=1 WHERE student_id=?').run(c.body.id);
      const voided = await get(port, '/api/students/' + c.body.id);
      ok('voiding the only invoice returns live_invoice_count to 0',
        Number(voided.body.live_invoice_count) === 0, JSON.stringify(voided.body.live_invoice_count));
    }
    // ── G. filling in a plan must not OVER-claim ──────────────────────────────
    // The plan is derived by asking "is this the schedule a 3/6-installment plan would
    // have produced" — and that test had to be loosened, because the builders give the
    // last slot the rounding remainder (25000/3 = 8333/8333/8334, not three equal slots).
    // Loosened is not the same as blind: a genuinely uneven schedule is still 'custom'.
    const g = await post(port, '/api/students', { ...base('SkipG'), fee_plan: '', skip_invoice: true });
    ok('a second unbilled student is created', g.status === 201, JSON.stringify(g.body));
    if (g.status === 201) {
      created.push(g.body.id);
      const gi = await post(port, '/api/students/' + g.body.id + '/course-invoice', {
        course_name: 'Verify Course ' + stamp, base_fee: 25000, fee_plan: '3-installment',
        installments: [{ amount: 15000, due_date: '2026-09-01' },
                       { amount: 6000, due_date: '2026-10-01' },
                       { amount: 4000, due_date: '2026-11-01' }]
      });
      ok('+ Add Invoice accepts an explicit uneven schedule', gi.status === 200, JSON.stringify(gi.body));
      if (gi.status === 200) {
        const rowG = await db.prepare('SELECT fee_plan FROM students WHERE id=?').get(g.body.id);
        ok('an uneven 3-row schedule is labelled custom, NOT 3-installment',
          String(rowG.fee_plan || '') === 'custom', JSON.stringify(rowG));
      }
    }

    // ── H. a stored custom plan is never rewritten ────────────────────────────
    // 22 live records are on deliberately irregular schedules. The sync must not touch a
    // plan that is already stored and makes no claim about the row count.
    const h = await post(port, '/api/students', {
      ...base('CustomH'), fee_plan: 'custom',
      custom_installments: [{ amount: 20000, due_date: '2026-09-01' },
                            { amount: 5000, due_date: '2026-10-01' }]
    });
    ok('a custom-plan student is created', h.status === 201, JSON.stringify(h.body));
    if (h.status === 201) {
      created.push(h.body.id);
      const rowH = await db.prepare('SELECT fee_plan FROM students WHERE id=?').get(h.body.id);
      ok('the custom plan survives the fee sync untouched',
        String(rowH.fee_plan || '') === 'custom', JSON.stringify(rowH));
      const instH = await db.prepare(`SELECT amount FROM installments WHERE student_id=?
        ORDER BY installment_number`).all(h.body.id);
      ok('the uneven schedule it asked for is the schedule it got',
        instH.map(r => Math.round(Number(r.amount))).join(',') === '20000,5000',
        JSON.stringify(instH));
    }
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
