#!/usr/bin/env node
// Guard: creating a student / saving an admission / converting a lead must send NO email.
//
// This is a regression guard rather than a behaviour test, because the thing that can
// break is not logic — it is someone helpfully re-adding a `notify.…` call to a create
// path. Nothing would fail at that point: the server boots, the tests pass, and customers
// silently start receiving mail again. So the assertions are about the shipped source.
//
// All four historic senders on the admission path, and where each used to live:
//   1. POST /students             → notify.sendWelcomeCredentials (student)
//   2. POST /students             → notify.sendEmail             (guardian)
//   3. POST /students/bulk-import → notify.sendWelcomeCredentials (each imported row)
//   4. PUT /fees/installments/:id/pay → notify.notifyPaymentReceived (email + WhatsApp)
//   5. saveAdmissionAPI (frontend) → POST /students/email-docs   (invoice + receipt)

const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const students = fs.readFileSync(path.join(root, 'backend', 'routes', 'students.js'), 'utf8');
const fees = fs.readFileSync(path.join(root, 'backend', 'routes', 'fees.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'frontend', 'legacy', 'index.html'), 'utf8');

let pass = 0, fail = 0;
function ok(name, cond, detail) {
  if (cond) { pass++; console.log('PASS  ' + name); }
  else { fail++; console.log('FAIL  ' + name + (detail ? '\n      ' + detail : '')); }
}

// Slice out one route handler by its declaration, up to the next top-level `router.`
// declaration. Comments inside it are stripped so that a line merely *describing* a
// removed send is not mistaken for the send itself.
function routeBody(src, decl) {
  const at = src.indexOf(decl);
  if (at < 0) throw new Error('route not found: ' + decl);
  const rest = src.slice(at + decl.length);
  const next = rest.search(/\nrouter\.(get|post|put|delete|use)\(/);
  const body = next < 0 ? rest : rest.slice(0, next);
  return body
    .replace(/^[ \t]*\/\/.*$/gm, '')       // whole-line comments
    .replace(/\/\*[\s\S]*?\*\//g, '');     // block comments
}

// ── 1 & 2. POST /students sends nothing ──────────────────────────────────────
const createBody = routeBody(students, "router.post('/',");
ok('POST /students does not send welcome credentials',
  !/sendWelcomeCredentials/.test(createBody));
ok('POST /students does not send any email at all',
  !/notify\.send/.test(createBody),
  (createBody.match(/notify\.send\w*/g) || []).join(', '));
ok('POST /students reports that it sent nothing',
  /emails_sent:\s*false/.test(createBody));

// ── 3. Bulk import sends nothing ─────────────────────────────────────────────
const importBody = routeBody(students, "router.post('/bulk-import',");
ok('bulk import does not send welcome credentials',
  !/sendWelcomeCredentials/.test(importBody));
ok('bulk import does not send any email at all',
  !/notify\.send/.test(importBody),
  (importBody.match(/notify\.send\w*/g) || []).join(', '));

// ── 4. Recording a payment sends nothing ─────────────────────────────────────
const payBody = routeBody(fees, "router.put('/installments/:id/pay',");
ok('recording a payment does not notify',
  !/notifyPaymentReceived/.test(payBody) && !/notify\.send/.test(payBody),
  (payBody.match(/notify\.\w+/g) || []).join(', '));
ok('recording a payment reports notified:false',
  /notified:\s*false/.test(payBody));

// The student's OWN online payment is deliberately still automatic — they are waiting on
// the confirmation. If this assertion ever fails, someone "consistency-fixed" it.
const verifyBody = routeBody(fees, "router.post('/installments/:id/verify-payment',");
ok('the student-initiated online payment DOES still confirm automatically',
  /notifyPaymentReceived/.test(verifyBody));

// ── 5. The frontend save path sends nothing ──────────────────────────────────
const saveAt = html.indexOf('async function saveAdmissionAPI');
ok('saveAdmissionAPI exists', saveAt > 0);
const saveBody = (function () {
  const rest = html.slice(saveAt);
  const end = rest.search(/\n\/\/ Fetch a raised invoice/);
  return (end < 0 ? rest.slice(0, 20000) : rest.slice(0, end))
    .replace(/^[ \t]*\/\/.*$/gm, '');
})();
ok('saving an admission does not call /email-docs',
  !/email-docs/.test(saveBody),
  (saveBody.match(/.*email-docs.*/g) || []).join('\n      '));

// ── The manual replacements must all exist ───────────────────────────────────
ok('POST /:id/send-credentials route exists',
  /router\.post\('\/:id\/send-credentials'/.test(students));
ok('send-credentials resets the password before mailing it',
  /send-credentials[\s\S]{0,4000}?must_change_password=1/.test(students));
ok('send-credentials refuses when there is nowhere to send',
  /send-credentials[\s\S]{0,3000}?no email address on file/i.test(students));
ok('the profile renders a Send block', /function _renderSendRow\(/.test(html));
ok('the Send block is wired up', /_wireSendRow\(id, s\)/.test(html));
ok('the credentials button id matches between markup and wiring',
  (html.match(/'sv-send-cred'/g) || []).length >= 1
  && /id="sv-send-cred"/.test(html));

// The document button ids are BUILT ('sv-send-' + kind), so the markup and the wiring
// agree only as long as they are called with the same kind strings. A rename in one place
// leaves a button that renders perfectly and does nothing when pressed — no error, no
// clue. Compare the two call sites directly.
function kindsPassedTo(fnName) {
  const re = new RegExp(fnName + "\\(\\s*'([a-z]+)'", 'g');
  const out = [];
  let m;
  while ((m = re.exec(html)) !== null) out.push(m[1]);
  return out;
}
const rendered = kindsPassedTo('docPicker');
const wired = kindsPassedTo('wireDoc');
ok('document send kinds match between _renderSendRow and _wireSendRow',
  rendered.length === 2 && JSON.stringify(rendered) === JSON.stringify(wired),
  'rendered ' + JSON.stringify(rendered) + ' vs wired ' + JSON.stringify(wired));
ok('the Send block excludes cancelled invoices and voided receipts',
  /_renderSendRow[\s\S]{0,3000}?is_cancelled\) === 1[\s\S]{0,1500}?is_cancelled\) === 1/.test(html));
ok('the credentials button warns that the password is reset',
  /_wireSendRow[\s\S]{0,2500}?RESETS the password/.test(html));

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
