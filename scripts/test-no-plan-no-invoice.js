#!/usr/bin/env node
// Guards "a student can be created with NO invoice, on purpose, and it shows".
//
// What went wrong: leaving Installment Plan blank on Add Student was indistinguishable
// from choosing a plan. POST /students fell through to `fee_plan || '3-installment'`, so
// the student silently acquired a three-slot schedule, and the invoice block below it is
// gated on the FEE rather than on the plan — so an invoice went out built on a plan
// nobody had picked. The admin was never told either way.
//
// The rules this file holds down:
//   1. Blank plan is now a QUESTION. The form warns, names the consequence, and the
//      admin chooses: go back and pick a plan, or create the student unbilled.
//   2. "Unbilled" means unbilled. No installments, no invoice, and the typed Total Fee
//      left alone on the record — not zeroed, not re-derived.
//   3. It is CREATE ONLY. On Edit the plan select is disabled and frozen server-side,
//      and it is legitimately blank for everyone created this way, so warning there
//      would block Save on every one of them. That is the batch-assignment bug again:
//      an edit blocked by a check meant for creates. 21 of 27 live students were
//      unsaveable last time this line was got wrong.
//   4. skip_invoice is opt-in and sent by ONE caller. The Admissions form, bulk import
//      and the API keep the old default untouched.
//   5. An unbilled fee stays VISIBLE — on the lists and on the profile — and there is a
//      way back: "+ Add Invoice" (POST /:id/course-invoice), which takes the plan from
//      its own form and re-derives the fee columns.
//   6. The first-payment block on Add Student cannot act when there is no invoice,
//      because there is no installment to pay.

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

// POST /students, bounded at the NEXT route declaration. An unbounded [\s\S]* span would
// happily match something from PUT /:id 800 lines later and report the create path as
// correct when it is not.
function extractRoute(src, decl) {
  const start = src.indexOf(decl);
  if (start < 0) throw new Error('route not found: ' + decl);
  const rest = src.slice(start + decl.length);
  const next = rest.search(/\nrouter\.(get|post|put|patch|delete)\(/);
  return stripComments(decl + (next < 0 ? rest : rest.slice(0, next)));
}

const save = stripComments(extractFn(html, 'saveStudentAPI'));
const openForm = stripComments(extractFn(html, 'openStudentFormAPI'));
const locks = stripComments(extractFn(html, 'applyStudentFormLocks'));
const availability = stripComments(extractFn(html, 'syncStudentPaymentAvailability'));
const unbilled = stripComments(extractFn(html, 'unbilledBadge'));
const postStudents = extractRoute(students, "router.post('/',");
const feeSync = stripComments(extractFn(students, 'syncStudentFeesFromInvoices'));
const courseSection = stripComments(extractFn(html, '_renderStudentCourseSection'));

// ── 1. Blank plan is a question, not a silent default ───────────────────────────
ok('saveStudentAPI warns when no Installment Plan was selected',
  /if\(!editId && !fee_plan\)/.test(save),
  'the warning must be reached from a blank fee_plan on the create path');

ok('the warning says no invoice will be generated',
  /if\(!editId && !fee_plan\)[\s\S]{0,900}?no invoice will be generated for this student/.test(save),
  'the admin has to be told the consequence, not just that something is missing');

ok('the warning offers going back to pick a plan',
  /if\(!editId && !fee_plan\)[\s\S]{0,900}?cancelText:\s*'Go back and select a plan'/.test(save),
  'Cancel must read as the fix, not as "abandon this student"');

ok('Cancel aborts the save',
  /if\(!ok\)\s*\{[^}]*return;\s*\}/.test(save),
  'declining the warning must not fall through and create the student anyway');

// ── 2. THE ONE THAT MATTERS: create-only ────────────────────────────────────────
// A bare `!fee_plan` here would fire on every Edit of a student created without a plan —
// the plan select is disabled on Edit so it posts blank — and Save would be unreachable
// for exactly the students this feature creates.
ok('the no-plan warning is gated on CREATE',
  !/if\(\s*!fee_plan\s*\)/.test(save),
  'must be !editId && !fee_plan; a bare !fee_plan blocks editing every student created '
  + 'without a plan, including assigning them a batch');

ok('skip_invoice starts false and is only set inside the create-only branch',
  /let skip_invoice = false;[\s\S]{0,1200}?if\(!editId && !fee_plan\)[\s\S]{0,900}?skip_invoice = true;/.test(save),
  'nothing outside the warning may set it');

const putCall = (save.match(/api\('PUT', '\/students\/'\+editId[^;]*/) || [''])[0];
const postCall = (save.match(/api\('POST', '\/students'[^;]*/) || [''])[0];
ok('POST /students sends skip_invoice', /skip_invoice/.test(postCall), postCall || 'POST call not found');
ok('PUT /students/:id does NOT send skip_invoice',
  !!putCall && !/skip_invoice/.test(putCall), putCall || 'PUT call not found');

// ── 3. Unbilled means unbilled, on the server ───────────────────────────────────
ok('the create route reads skip_invoice from the body',
  /const skipInvoice = req\.body\.skip_invoice === true \|\| req\.body\.skip_invoice === 'true';/.test(postStudents),
  postStudents.slice(0, 200));

ok('a skipped invoice stores a BLANK plan instead of defaulting',
  /const plan = skipInvoice \? '' : \(fee_plan \|\| '3-installment'\);/.test(postStudents),
  "the '3-installment' fallback must survive for every other caller");

ok('no installments are generated without a plan',
  /if \(total_fee && plan && plan !== 'no-fee'\)/.test(postStudents),
  'a schedule with no invoice behind it is the drift syncStudentFeesFromInvoices exists '
  + 'to prevent');

ok('no invoice is raised when skipped',
  /if \(!skipInvoice && feeBreakup\.base > 0\)/.test(postStudents),
  'the invoice block is gated on the FEE, so skipping needs its own condition');

// The typed fee must survive. syncStudentFeesFromInvoices() re-derives total_fee from
// live invoices; running it with none would be asking it to explain a fee that has no
// invoice. It already bails on a zero count, but the call stays behind `if (invoice)`.
ok('the fee sync still only runs when an invoice exists',
  /if \(invoice\) await syncStudentFeesFromInvoices\(stuId\);/.test(postStudents),
  'the typed Total Fee must be left on the row untouched');

ok('the response reports that no invoice was raised',
  /invoice_skipped: skipInvoice/.test(postStudents),
  'the UI must not show an "invoice raised" toast for a record with no invoice');

// ── 4. Every other caller is untouched ──────────────────────────────────────────
// Comments elsewhere in the file legitimately mention skip_invoice by name to explain
// where the unbilled state comes from, so both sides of this count have to be stripped —
// otherwise the assertion fails on documentation.
ok('nothing but the Add Student create path sends skip_invoice',
  (stripComments(html).match(/skip_invoice/g) || []).length === (save.match(/skip_invoice/g) || []).length,
  'found skip_invoice in code outside saveStudentAPI — the Admissions form and bulk '
  + 'import must keep the old default');

ok('the add-course path on PUT keeps its own plan fallback',
  /const plan = \(fee_plan && fee_plan !== ''\) \? fee_plan : \(stu\.fee_plan \|\| '3-installment'\);/.test(students),
  'adding a course to an existing student creates a new record WITH an invoice; that '
  + 'default is deliberate and must not be collateral damage');

ok('bulk import still generates installments from its own plan',
  /if \(total_fee && plan !== 'no-fee'\) \{/.test(students),
  'the importer parses its own Fee Plan column and must be unaffected');

ok('the frozen-field guard still covers the Installment Plan',
  /_frozen\.push\('Installment Plan'\)/.test(students)
  && /_frozen\.push\('Total Fee'\)/.test(students)
  && /_frozen\.push\('Admission Date'\)/.test(students),
  'a blank stored plan must not become an excuse to unfreeze these');

ok('the create-only custom-installment gate still stands',
  /if\(!editId && fee_plan === 'custom'\)/.test(save),
  'see test-student-edit-guard.js — this is the line that made 21 of 27 students '
  + 'unsaveable');

ok('the returning-student reuse and duplicate-course 409 are still in place',
  /reusedStudent = true;/.test(postStudents)
  && /already enrolled in: /.test(postStudents));

// ── 5. The way back, and staying visible ────────────────────────────────────────
ok('+ Add Invoice takes its plan from its own form, so a blank plan is recoverable',
  /router\.post\('\/:id\/course-invoice'/.test(students)
  && /const plan = String\(\(req\.body && req\.body\.fee_plan\) \|\| ''\)\.trim\(\) \|\| 'full';/.test(students),
  'without this a student created with no plan could never be billed — the frozen-field '
  + 'guard blocks setting it from Edit Student');

// Being billable again is not enough — the record has to READ correctly afterwards. The
// blank plan the skip_invoice path stores is only correct while nothing is billed; once an
// invoice exists there is a real schedule and the plan cell would otherwise show '--'
// forever on a student who is plainly on a 3-installment plan.
ok('the fee sync fills in a plan when none is stored',
  /const planUnset = !String\(stu\.fee_plan \|\| ''\)\.trim\(\);/.test(feeSync)
  && /if \(schedTrustworthy && \(planUnset \|\| \(expected != null && expected !== inst\.length\)\)\) \{/
    .test(feeSync),
  feeSync);

ok('a stored custom/no-fee plan is still left alone',
  !/planUnset \|\| expected == null/.test(feeSync)
  && /expected != null && expected !== inst\.length/.test(feeSync),
  'custom and no-fee have a stored plan and no expected row count; adopting a derived '
  + 'label for them would rewrite the 22 deliberately irregular schedules');

ok('a plan is still never derived from a schedule that does not add up',
  /const schedTrustworthy = inst\.length > 0 && schedTotal === invTotal;/.test(feeSync)
  && /if \(schedTrustworthy && \(/.test(feeSync),
  'a duplicated installment row would otherwise be recorded as a second wrong answer');

// The rounding convention used to live inline in syncStudentFeesFromInvoices. It now lives
// in derivePlanFromAmounts, because the INVOICE's fee_plan is derived by the same rule (it
// is printed above the schedule on the PDF) and two copies would drift apart.
//
// So the assertions moved with it — and got stronger on the way. Rather than matching the
// source, the shipped helper is EXTRACTED AND EXECUTED against real schedules. A regex can
// be satisfied by code that computes the wrong answer; running it cannot.
const planFn = extractFn(students, 'derivePlanFromAmounts');
const derivePlan = new Function(
  '"use strict";'
  + students.match(/^const _PLAN_COUNTS = \{[^}]*\};$/m)[0] + '\n'
  + planFn + '\n'
  + 'return derivePlanFromAmounts;'
)();

ok('both callers share ONE plan-labelling rule',
  /plan = derivePlanFromAmounts\(inst\.map\(r => r\.amount\)\) \|\| plan;/.test(feeSync)
  && /const newPlan = \(cleanInst && derivePlanFromAmounts\(cleanInst\.map\(r => r\.amount\)\)\) \|\| orig\.fee_plan;/
    .test(students),
  'the student fee sync and the invoice reissue must label a schedule identically, or the '
  + '"Installment Schedule (3-installment)" heading starts contradicting the rows under it');

ok('the plan is derived the way the schedule builders actually build',
  derivePlan([8333, 8333, 8334]) === '3-installment',
  'every builder gives the LAST slot the rounding remainder, so an exact-equality test '
  + 'labels an ordinary 3-installment plan custom. Got: ' + derivePlan([8333, 8333, 8334]));

ok('a six-slot schedule with the remainder on the last is 6-installment',
  derivePlan([4167, 4167, 4167, 4167, 4167, 4165]) === '6-installment',
  'got: ' + derivePlan([4167, 4167, 4167, 4167, 4167, 4165]));

ok('a single slot is full payment',
  derivePlan([25000]) === 'full', 'got: ' + derivePlan([25000]));

ok('an irregular schedule still falls through to custom',
  derivePlan([5000, 20000]) === 'custom' && derivePlan([1, 2, 3, 4]) === 'custom',
  'got: ' + derivePlan([5000, 20000]) + ' / ' + derivePlan([1, 2, 3, 4]));

ok('the row count is still part of the regularity test',
  derivePlan([12500, 12500]) === 'custom',
  'two equal halves are NOT a 3-installment plan; without the length check a 2-row '
  + 'schedule could be labelled one. Got: ' + derivePlan([12500, 12500]));

// A zero-value schedule is where the length check actually earns its keep: every amount
// equals round(total/n) for ANY n once the total is zero, so with the check removed a
// two-row waived schedule gets labelled '3-installment' and prints that above two rows.
// The 12,500 case above passes either way, which is why it was not enough on its own.
ok('a waived two-row schedule is not labelled by an unrelated plan',
  derivePlan([0, 0]) === 'custom',
  'got: ' + derivePlan([0, 0]));
ok('a waived three-row schedule is still a 3-installment shape',
  derivePlan([0, 0, 0]) === '3-installment',
  'got: ' + derivePlan([0, 0, 0]));

ok('an empty schedule yields no label rather than a wrong one',
  derivePlan([]) === null,
  'the reissue path falls back to the original plan on null; a bogus label would print');

ok('a student with no live invoice is still left completely untouched',
  /if \(!agg \|\| Number\(agg\.n\) === 0\) return null;/.test(feeSync),
  'this early return is what keeps the typed Total Fee on an unbilled record');

ok('the students API reports how many LIVE invoices each record holds',
  /\(SELECT COUNT\(\*\) FROM invoices iv WHERE iv\.student_id = s\.id AND COALESCE\(iv\.is_cancelled,0\)=0\) AS live_invoice_count/
    .test(students));

ok('the count excludes voided invoices, matching the fee sync',
  /FROM invoices WHERE student_id=\? AND COALESCE\(is_cancelled,0\)=0/.test(students),
  'the count and the fee columns must never disagree about which invoices exist');

ok('live_invoice_count is selected on the list AND the single-student route',
  (students.match(/LIVE_INVOICE_COUNT_SQL/g) || []).length >= 4,
  'declaration plus the student-role list, the staff list and GET /:id');

ok('the lists mark a fee with no invoice behind it',
  /Number\(r\.total_fee\|\|0\) > 0 && Number\(r\.live_invoice_count\|\|0\) === 0/.test(unbilled),
  unbilled);

ok('the badge is rendered on both the Students and Admissions tables',
  (html.match(/\+unbilledBadge\(g\)/g) || []).length === 2,
  'one list quietly dropping it is how the fee gets forgotten');

ok('the profile explains the unbilled state',
  /No invoice raised for this course/.test(courseSection), courseSection.slice(0, 200));

ok('the profile banner is suppressed when the course is billed on another record',
  /!_liveInvs\.length && Number\(s\.total_fee\|\|0\) > 0 && !opts\.dupOf/.test(courseSection),
  'the dupOf case already shows "Already billed on INV-…"; two contradicting notes is '
  + 'worse than one');

// ── 6. First payment on Add Student ─────────────────────────────────────────────
ok('the Add Student form has the record-payment block',
  /id="as-record-payment"/.test(html) && /id="as-payment-fields"/.test(html)
  && /id="as-pay-mode"/.test(html) && /id="as-pay-ref"/.test(html)
  && /id="as-pay-date"/.test(html) && /id="as-pay-amount"/.test(html));

ok('the Admissions form keeps its own payment block',
  /id="adm-record-payment"/.test(html) && /id="adm-pay-mode"/.test(html),
  'the two forms own separate ids; reusing one would couple them');

ok('the payment fields are reset every time the modal opens',
  /_payChk\) _payChk\.checked = false/.test(openForm)
  && /_payMode\) _payMode\.value = ''/.test(openForm),
  'the modal is reused — a ticked box left from an earlier Add Student would point at a '
  + 'different person');

ok('the reset runs before the create/edit branch, so it covers BOTH paths',
  openForm.indexOf('_payChk') < openForm.indexOf('if(editId) {'),
  openForm.slice(0, 400));

ok('no plan disables the payment checkbox',
  /const usable = !!plan;/.test(availability) && /chk\.disabled = !usable;/.test(availability)
  && /if\(!usable\) chk\.checked = false;/.test(availability),
  'with no invoice there is no installment to pay against');

ok('the whole block is hidden on Edit',
  /if\(_stuLockEnrolment\) \{ sec\.style\.display = 'none'; return; \}/.test(availability),
  "an existing student's schedule is already built and #1 may already be paid");

ok('applyStudentFormLocks keeps the payment block in step',
  /syncStudentPaymentAvailability\(\);/.test(locks), locks);

ok('the Add path re-syncs after clearing the plan select',
  /custCount\.value = '3';\s*syncStudentPaymentAvailability\(\);/.test(openForm),
  'applyStudentFormLocks runs BEFORE the select is cleared, so it saw the previous '
  + "student's plan");

ok('the payment is never attempted when no invoice was raised',
  /if\(recordPayment && !res\.invoice_skipped\)/.test(save),
  'there is no installment to pay');

ok('the earliest UNPAID installment is chosen by number, not by list order',
  /sort\(\(a,b\) => \(Number\(a\.installment_number\)\|\|0\) - \(Number\(b\.installment_number\)\|\|0\)\)/.test(save)
  && /find\(x => x\.status !== 'paid'\)/.test(save),
  '/fees/installments returns due_date DESC, so index 0 is the LAST slot');

ok('the payment is scoped to THIS admission\'s invoice',
  /installments\.filter\(x => x\.invoice_number === invNo\)/.test(save),
  'a RETURNING student already holds lower-numbered slots for an earlier course; '
  + 'paying one of those puts the money against the wrong course');

ok('the receipt is opened after the payment',
  /openReceiptByInstallmentId\(firstInst\.id\)/.test(save));

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
