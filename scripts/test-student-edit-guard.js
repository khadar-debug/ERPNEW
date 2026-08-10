#!/usr/bin/env node
// Guards the rule that a student who already exists can be EDITED.
//
// The bug this exists to prevent: saveStudentAPI() validated the custom-installment
// schedule whenever fee_plan was 'custom', on both the create and the edit path. But the
// schedule editor is deliberately HIDDEN on edit — three separate places say so, because
// PUT /students/:id does not accept custom_installments; by then the schedule already
// exists as installment rows. So on edit the rows container was empty, the validation
// fired, and the save died on "Each custom installment needs an amount" — an error about
// a field the admin could not see, describing a schedule that was already built and often
// already paid.
//
// The visible symptom was nothing to do with fees: assigning a student to a batch simply
// would not save. 21 of 27 live students are on the custom plan, so this was almost
// everybody.
//
// The rule: validate the payload that is actually SENT. If a future change starts sending
// custom_installments on PUT, the first assertion below is the one to revisit — the rest
// of the file explains why it is currently create-only.

const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'frontend', 'legacy', 'index.html'), 'utf8');
const students = fs.readFileSync(path.join(root, 'backend', 'routes', 'students.js'), 'utf8');

let pass = 0, fail = 0;
function ok(name, cond, detail) {
  if (cond) { pass++; console.log('PASS  ' + name); }
  else { fail++; console.log('FAIL  ' + name + (detail ? '\n      ' + detail : '')); }
}

// Take a function from its declaration to the line holding the lone closing brace, so the
// thing tested is the thing that ships. Comments are stripped, because an earlier suite in
// this project passed a route whose only match was inside a comment describing its removal.
function extractFn(src, name) {
  const lines = src.split('\n');
  const start = lines.findIndex(l => l.startsWith('async function ' + name + '(')
    || l.startsWith('function ' + name + '('));
  if (start < 0) throw new Error('not found: ' + name);
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i] === '}') return lines.slice(start, i + 1).join('\n');
  }
  throw new Error('no closing brace for ' + name);
}
const stripComments = s => s.replace(/^[ \t]*\/\/.*$/gm, '');

const save = stripComments(extractFn(html, 'saveStudentAPI'));
const openForm = stripComments(extractFn(html, 'openStudentFormAPI'));
const planChange = stripComments(extractFn(html, 'onStudentFeePlanChange'));
const locks = stripComments(extractFn(html, 'applyStudentFormLocks'));

// ── THE ONE THAT MATTERS ────────────────────────────────────────────────────────
// If this regresses, every custom-plan student becomes unsaveable again and the reported
// symptom is "I cannot put this student in a batch", which points nowhere near fee code.
ok('the custom-installment check runs on CREATE only',
  /if\s*\(\s*!editId\s*&&\s*fee_plan === 'custom'\s*\)/.test(save),
  "must be gated on !editId — a bare fee_plan === 'custom' blocks every edit of a "
  + 'custom-plan student, including assigning a batch');

// Match from the GATE ITSELF to the toast, not from any earlier `!editId` in the function
// (there is one, around the guardian fields). Otherwise removing the gate still passes.
ok('the amount check is the thing being gated',
  /if\s*\(\s*!editId\s*&&\s*fee_plan === 'custom'\s*\)[\s\S]{0,400}?Each custom installment needs an amount/
    .test(save),
  'the toast must sit inside the create-only branch');

// ── Why create-only is correct: the payloads ────────────────────────────────────
const putCall = (save.match(/api\('PUT', '\/students\/'\+editId[^;]*/) || [''])[0];
const postCall = (save.match(/api\('POST', '\/students'[^;]*/) || [''])[0];
ok('PUT /students/:id is called and does NOT send custom_installments',
  !!putCall && !/custom_installments/.test(putCall), putCall || 'PUT call not found');
ok('POST /students DOES send custom_installments',
  /custom_installments/.test(postCall), postCall || 'POST call not found');
ok('the backend PUT does not read custom_installments either',
  !/router\.put\('\/:id'[\s\S]{0,1200}?custom_installments/.test(students),
  'if the route starts accepting it, the create-only gate needs revisiting');

// ── The editor really is hidden on edit, so its rows cannot be filled in ────────
ok('onStudentFeePlanChange hides the schedule editor while enrolment is locked',
  /plan === 'custom' && !_stuLockEnrolment/.test(planChange), planChange);
ok('applyStudentFormLocks also force-hides the schedule editor',
  /_stuLockEnrolment\)\s*box\.style\.display = 'none'/.test(locks), locks);

// ── The reused modal must not carry one student's amounts into another ──────────
// Without this, opening Add Student, typing a schedule, cancelling, then editing somebody
// else left those amounts in the DOM. Harmless now that nothing reads them on the edit
// path, but it is how the error message became the misleading "must add up to the Total
// Fee" for some users and "needs an amount" for others.
ok('the Edit path clears the custom rows',
  /as-custom-rows[\s\S]{0,120}?innerHTML = ''/.test(openForm.slice(0, openForm.indexOf('} else {'))),
  'the edit branch must empty #as-custom-rows');
ok('the Add path still clears the custom rows',
  /as-custom-rows'\);\s*if\(custRows\) custRows\.innerHTML = ''/.test(openForm));

// ── Batch assignment on edit must actually be wired ────────────────────────────
ok('the edit payload carries the full ticked batch list',
  /batch_id,\s*batch_ids/.test(putCall), putCall);
ok('the backend PUT accepts batch_ids',
  /router\.put\('\/:id'[\s\S]{0,400}?batch_ids/.test(students));

// ── The fields that ARE frozen must stay frozen ────────────────────────────────
// The fix must not become "let edit do whatever it likes". total_fee, admission_date and
// fee_plan are what the invoice and schedule were generated from, and the backend rejects
// changes to them for every role including admin.
ok('total_fee, admission_date and fee_plan are still locked in the form',
  /\['as-fee', 'readonly'\][\s\S]{0,120}?\['as-fee-plan', 'disabled'\]/.test(locks), locks);
ok('the backend still refuses to change Total Fee / Admission Date / Installment Plan',
  /_frozen\.push\('Total Fee'\)/.test(students)
  && /_frozen\.push\('Admission Date'\)/.test(students)
  && /_frozen\.push\('Installment Plan'\)/.test(students));

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
