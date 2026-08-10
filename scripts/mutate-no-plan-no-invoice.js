#!/usr/bin/env node
// Mutation harness for test-no-plan-no-invoice.js.
//
// A regression suite that passes on broken code is worse than no suite: it certifies the
// bug. So every assertion has to be shown to FAIL when the thing it guards is broken.
// Each mutation below is a plausible future edit — a gate dropped, a default restored, a
// call removed — and the suite must go red for it.
//
// The two source files are backed up to /tmp and restored in a finally block, because the
// working tree has unrelated uncommitted work and git is not available as an undo here.
//
// Run: node scripts/mutate-no-plan-no-invoice.js

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.join(__dirname, '..');
const HTML = path.join(root, 'frontend', 'legacy', 'index.html');
const ROUTES = path.join(root, 'backend', 'routes', 'students.js');
const SUITE = path.join(__dirname, 'test-no-plan-no-invoice.js');

const backups = new Map();
for (const f of [HTML, ROUTES]) backups.set(f, fs.readFileSync(f, 'utf8'));
const restore = () => { for (const [f, c] of backups) fs.writeFileSync(f, c); };

// Each mutation: [description, file, find, replace]. `find` must appear EXACTLY once, so a
// mutation can never silently no-op and report a false green.
const mutations = [
  ['restore the silent 3-installment default', ROUTES,
    "const plan = skipInvoice ? '' : (fee_plan || '3-installment');",
    "const plan = fee_plan || '3-installment';"],

  ['generate installments even with no plan', ROUTES,
    "if (total_fee && plan && plan !== 'no-fee') {",
    "if (total_fee && plan !== 'no-fee') {"],

  ['raise an invoice even when skipped', ROUTES,
    'if (!skipInvoice && feeBreakup.base > 0) {',
    'if (feeBreakup.base > 0) {'],

  ['stop reading skip_invoice from the body', ROUTES,
    "const skipInvoice = req.body.skip_invoice === true || req.body.skip_invoice === 'true';",
    'const skipInvoice = false;'],

  ['stop reporting invoice_skipped', ROUTES,
    'invoice_skipped: skipInvoice,', ''],

  ['run the fee sync even with no invoice', ROUTES,
    'if (invoice) await syncStudentFeesFromInvoices(stuId);',
    'await syncStudentFeesFromInvoices(stuId);'],

  ['drop live_invoice_count from GET /:id', ROUTES,
    'ctr.name as center_name,\n      ${LIVE_INVOICE_COUNT_SQL}',
    'ctr.name as center_name'],

  ['let the live-invoice count include voided invoices', ROUTES,
    'WHERE iv.student_id = s.id AND COALESCE(iv.is_cancelled,0)=0',
    'WHERE iv.student_id = s.id'],

  // THE ONE THAT MATTERS. Ungating the warning makes every student created without a plan
  // permanently unsaveable — the batch-assignment bug all over again.
  ['ungate the no-plan warning so it fires on Edit too', HTML,
    'if(!editId && !fee_plan) {', 'if(!fee_plan) {'],

  ['stop sending skip_invoice on create', HTML,
    'guardian_name,guardian_email,skip_invoice});',
    'guardian_name,guardian_email});'],

  ['send skip_invoice on the EDIT path too', HTML,
    'course_name,course_items,guardian_name,guardian_email});',
    'course_name,course_items,guardian_name,guardian_email,skip_invoice});'],

  ['let Cancel fall through and create the student anyway', HTML,
    "if(!ok) { const fp = document.getElementById('as-fee-plan'); if(fp) fp.focus(); return; }",
    "if(!ok) { const fp = document.getElementById('as-fee-plan'); if(fp) fp.focus(); }"],

  ['drop the Not-invoiced badge from the Admissions list', HTML,
    "+cbCell+'<td><strong>'+(s.name||'--')+'</strong>'+courseBadge+unbilledBadge(g)+'</td>'",
    "+cbCell+'<td><strong>'+(s.name||'--')+'</strong>'+courseBadge+'</td>'"],

  // The Admissions anchor above CONTAINS this one as a substring (it only differs by the
  // leading +cbCell+), so the next line has to come along to make it unique — otherwise
  // the harness silently mutates the wrong list and the result means nothing.
  ['drop the Not-invoiced badge from the Students list', HTML,
    "+'<td><strong>'+(s.name||'--')+'</strong>'+courseBadge+unbilledBadge(g)+'</td>'\n        +'<td>'+codeCell+'</td>'",
    "+'<td><strong>'+(s.name||'--')+'</strong>'+courseBadge+'</td>'\n        +'<td>'+codeCell+'</td>'"],

  ['flag records that DO have an invoice', HTML,
    'Number(r.total_fee||0) > 0 && Number(r.live_invoice_count||0) === 0',
    'Number(r.total_fee||0) > 0'],

  ['show the unbilled banner on a duplicate that IS billed elsewhere', HTML,
    "!_liveInvs.length && Number(s.total_fee||0) > 0 && !opts.dupOf",
    "!_liveInvs.length && Number(s.total_fee||0) > 0"],

  ['try to take a payment when no invoice was raised', HTML,
    'if(recordPayment && !res.invoice_skipped) {', 'if(recordPayment) {'],

  ['pay the earliest unpaid slot across ALL courses', HTML,
    'const mine = invNo ? installments.filter(x => x.invoice_number === invNo) : [];',
    'const mine = [];'],

  ['pay whatever the API happens to return first', HTML,
    'const _sorted = pool.slice().sort((a,b) => (Number(a.installment_number)||0) - (Number(b.installment_number)||0));',
    'const _sorted = pool.slice();'],

  ['leave the payment checkbox enabled with no plan', HTML,
    'if(!usable) chk.checked = false;', ''],

  ['show the payment block on Edit', HTML,
    "if(_stuLockEnrolment) { sec.style.display = 'none'; return; }", ''],

  ['stop re-syncing the payment block after the Add path clears the plan', HTML,
    "custCount.value = '3';\n    // The plan select was only just cleared above, and applyStudentFormLocks() ran\n    // BEFORE that — so it saw the previous student's plan. Re-read it now, or the\n    // first-payment block opens enabled on a form with no plan selected.\n    syncStudentPaymentAvailability();",
    "custCount.value = '3';"],

  ['stop resetting the payment fields when the modal opens', HTML,
    "const _payChk = document.getElementById('as-record-payment'); if(_payChk) _payChk.checked = false;",
    ''],

  // The recovery path has to leave the record READING correctly, not just billed.
  ['stop adopting a plan when none is stored', ROUTES,
    'if (schedTrustworthy && (planUnset || (expected != null && expected !== inst.length))) {',
    'if (schedTrustworthy && expected != null && expected !== inst.length) {'],

  ['adopt a plan for stored custom/no-fee too', ROUTES,
    'if (schedTrustworthy && (planUnset || (expected != null && expected !== inst.length))) {',
    'if (schedTrustworthy && (expected == null || expected !== inst.length)) {'],

  ['treat a whitespace plan as a real plan', ROUTES,
    "const planUnset = !String(stu.fee_plan || '').trim();",
    'const planUnset = stu.fee_plan === null;'],

  ['derive a plan from a schedule that does not add up', ROUTES,
    'const schedTrustworthy = inst.length > 0 && schedTotal === invTotal;',
    'const schedTrustworthy = inst.length > 0;'],

  ['let the fee sync zero out an unbilled record', ROUTES,
    'if (!agg || Number(agg.n) === 0) return null;',
    'if (!agg) return null;'],

  // These three used to point at the rounding rule inlined in syncStudentFeesFromInvoices.
  // It now lives in the shared derivePlanFromAmounts(), which also labels the schedule
  // printed on the invoice and the PDF — so a drift here is visible in two places, not one.
  // Re-anchored rather than dropped.
  ['go back to demanding exactly equal installments', ROUTES,
    'return list.every((a, i) => a === (i === n - 1 ? total - each * (n - 1) : each));',
    'return list.every(a => a === each);'],

  ['drop the row-count check from the regularity test', ROUTES,
    'if (list.length !== n) return false;', ''],

  ['label any multi-row schedule 3-installment', ROUTES,
    "  if (regular(_PLAN_COUNTS['3-installment'])) return '3-installment';",
    "  return '3-installment';"],

  ['break the + Add Invoice recovery path', ROUTES,
    "const plan = String((req.body && req.body.fee_plan) || '').trim() || 'full';",
    "const plan = '3-installment';"],

  ['unfreeze the Installment Plan on edit', ROUTES,
    "if (!_same(fee_plan, stu.fee_plan)) _frozen.push('Installment Plan');", ''],

  ['collateral damage: change the add-course plan fallback', ROUTES,
    "const plan = (fee_plan && fee_plan !== '') ? fee_plan : (stu.fee_plan || '3-installment');",
    "const plan = fee_plan || '';"],

  ['collateral damage: change the bulk-import installment gate', ROUTES,
    "if (total_fee && plan !== 'no-fee') {\n            const numInst = planCounts[plan] || 1;",
    "if (total_fee && plan && plan !== 'no-fee') {\n            const numInst = planCounts[plan] || 1;"],

  ['collateral damage: ungate the custom-installment check', HTML,
    "if(!editId && fee_plan === 'custom') {", "if(fee_plan === 'custom') {"],
];

function suitePasses() {
  try { execFileSync(process.execPath, [SUITE], { stdio: 'pipe' }); return true; }
  catch (e) { return false; }
}

let caught = 0, missed = 0, broken = 0;
try {
  if (!suitePasses()) {
    console.log('ABORT  the suite does not pass on the UNMUTATED source — fix that first');
    process.exit(1);
  }
  console.log('baseline: suite passes on clean source\n');

  for (const [desc, file, find, replace] of mutations) {
    const clean = backups.get(file);
    const hits = clean.split(find).length - 1;
    if (hits !== 1) {
      broken++;
      console.log('BROKEN MUTATION  ' + desc + '\n                 anchor found ' + hits
        + ' times, expected exactly 1 — the mutation cannot be trusted either way');
      continue;
    }
    fs.writeFileSync(file, clean.replace(find, replace));
    const stillPasses = suitePasses();
    restore();
    if (stillPasses) { missed++; console.log('NOT CAUGHT  ' + desc); }
    else { caught++; console.log('caught      ' + desc); }
  }
} finally {
  restore();
}

console.log('\n' + caught + ' caught, ' + missed + ' NOT caught, ' + broken + ' broken mutations');
console.log('source restored: '
  + [HTML, ROUTES].every(f => fs.readFileSync(f, 'utf8') === backups.get(f)));
process.exit((missed || broken) ? 1 : 0);
