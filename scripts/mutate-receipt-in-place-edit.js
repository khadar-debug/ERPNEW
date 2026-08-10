#!/usr/bin/env node
// Mutation harness for test-receipt-in-place-edit.js.
//
// A green suite proves nothing on its own. Each mutation below is a plausible future edit —
// the receipt number creeping into the UPDATE, the revision gate inverted, the overpayment
// guard weakened, a contact field appearing on the form — and the suite must go red for
// every single one, or it is decoration.
//
// Mutations span three files (the route, the frontend, the PDF renderer), so each one names
// its target. All three are backed up to memory and restored in a finally block; git is not
// usable as an undo because the working tree holds unrelated uncommitted work.
//
// Run: node scripts/mutate-receipt-in-place-edit.js

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.join(__dirname, '..');
const FILES = {
  html: path.join(root, 'frontend', 'legacy', 'index.html'),
  fees: path.join(root, 'backend', 'routes', 'fees.js'),
  pdf: path.join(root, 'backend', 'pdf-docs.js'),
};
const SUITE = path.join(__dirname, 'test-receipt-in-place-edit.js');

const clean = {};
Object.keys(FILES).forEach(k => { clean[k] = fs.readFileSync(FILES[k], 'utf8'); });
const restore = () => Object.keys(FILES).forEach(k => fs.writeFileSync(FILES[k], clean[k]));

// [target, description, find, replace]. `find` must appear EXACTLY once, so a mutation can
// never silently no-op and report a false green.
const mutations = [

  // ══ THE RECEIPT NUMBER MUST NOT CHANGE ═══════════════════════════════════════════
  // The load-bearing promise: "after editing dont change the reciept number".
  ['fees', 'let an edit change the receipt number',
    "    vals.push(req.params.id);",
    "    sets.push('receipt_number=?'); vals.push('REC-CHANGED');\n    vals.push(req.params.id);"],

  ['fees', 'let an edit draw a fresh receipt number the way Reissue does',
    "    const stamp = (await db.prepare(\"SELECT to_char(now(),'YYYY-MM-DD HH24:MI:SS') AS t\").get()).t;",
    "    sets.push('receipt_number=?'); vals.push(await nextReceiptNumber());\n    const stamp = (await db.prepare(\"SELECT to_char(now(),'YYYY-MM-DD HH24:MI:SS') AS t\").get()).t;"],

  // ══ THE EDIT MUST NOT LOOK LIKE A CANCELLATION ═══════════════════════════════════
  // Copying the invoice's new-row model would import the bug fixed the same morning: an
  // edited document showing up under a red "cancelled" notice.
  ['fees', 'stamp the edited receipt cancelled, the way an invoice revision does',
    "    sets.push('edited_at=?'); vals.push(stamp);",
    "    sets.push('is_cancelled=?'); vals.push(1);\n    sets.push('edited_at=?'); vals.push(stamp);"],

  // ══ THE REVISION GATE: SENT vs UNSENT ════════════════════════════════════════════
  // "if the mail is send then we need to maintain the rev1,rev2...etc if not no"
  ['fees', 'always cut a revision, even for a receipt nobody has received',
    '    const alreadySent = await receiptChainSent(inst.id);',
    '    const alreadySent = true;'],

  ['fees', 'never cut a revision, even for a receipt the student is holding',
    '    const alreadySent = await receiptChainSent(inst.id);',
    '    const alreadySent = false;'],

  ['fees', 'invert the sent test',
    '    const alreadySent = await receiptChainSent(inst.id);',
    '    const alreadySent = !(await receiptChainSent(inst.id));'],

  // The chain matters: a receipt that replaced an emailed one is already public.
  ['fees', 'judge delivery on this row alone instead of the whole reissue chain',
    '    const alreadySent = await receiptChainSent(inst.id);',
    '    const alreadySent = inst.first_sent_at != null;'],

  // ══ WHAT THE SNAPSHOT RECORDS ════════════════════════════════════════════════════
  ['fees', 'snapshot the NEW revision number instead of the one being replaced',
    '      ).run(inst.id, cur, inst.receipt_number, inst.amount, inst.payment_mode,',
    '      ).run(inst.id, cur + 1, inst.receipt_number, inst.amount, inst.payment_mode,'],

  ['fees', 'snapshot the new amount instead of the old one',
    '      ).run(inst.id, cur, inst.receipt_number, inst.amount, inst.payment_mode,',
    '      ).run(inst.id, cur, inst.receipt_number, Number(amount), inst.payment_mode,'],

  ['fees', 'forget the receipt number in the snapshot',
    '      ).run(inst.id, cur, inst.receipt_number, inst.amount, inst.payment_mode,',
    '      ).run(inst.id, cur, null, inst.amount, inst.payment_mode,'],

  ['fees', 'drop the reason from the snapshot',
    "        (reason != null && String(reason).trim()) ? String(reason).trim() : null);",
    "        null);"],

  // An empty reason must stay legal or a correction made in a hurry fails at the database.
  ['fees', 'store a whitespace-only reason verbatim instead of as NULL',
    "        (reason != null && String(reason).trim()) ? String(reason).trim() : null);",
    "        reason);"],

  ['fees', 'advance the revision by two',
    "      sets.push('revision=?'); vals.push(cur + 1);",
    "      sets.push('revision=?'); vals.push(cur + 2);"],

  ['fees', 'reset the revision to 1 on every correction',
    "      sets.push('revision=?'); vals.push(cur + 1);",
    "      sets.push('revision=?'); vals.push(1);"],

  ['fees', 'let the snapshot and the row stamp drift to two different timestamps',
    "    sets.push('edited_at=?'); vals.push(stamp);",
    "    sets.push('edited_at=?'); vals.push((await db.prepare(\"SELECT to_char(now(),'YYYY-MM-DD HH24:MI:SS') AS t\").get()).t);"],

  // ══ THE SILENT AUDIT STAMP ═══════════════════════════════════════════════════════
  // The user chose "log who and when, silently" for unsent edits. Silent is not untraceable.
  ['fees', 'stop recording who edited the receipt',
    "    sets.push('edited_by=?'); vals.push(editor);",
    "    sets.push('edited_at=?'); vals.push(stamp);"],

  ['fees', 'stamp who and when only when a revision is cut',
    "    sets.push('edited_at=?'); vals.push(stamp);\n    sets.push('edited_by=?'); vals.push(editor);",
    "    if (alreadySent) { sets.push('edited_at=?'); vals.push(stamp);\n    sets.push('edited_by=?'); vals.push(editor); }"],

  // ══ NO PHANTOM REVISIONS ═════════════════════════════════════════════════════════
  // Opening the form and pressing Save unchanged must not put a meaningless Rev 2 on a
  // document the customer is holding.
  ['fees', 'treat every submitted field as a change whether it differs or not',
    "    if (payment_mode != null && String(payment_mode) !== String(inst.payment_mode || '')) {",
    "    if (payment_mode != null) {"],

  ['fees', 'let an unchanged save through as a no-op UPDATE',
    "    if (!changes.length) return res.status(400).json({ error: 'Nothing to update' });",
    "    if (false) return res.status(400).json({ error: 'Nothing to update' });"],

  // A stored timestamp on paid_date must not read as a change against a date-only form value.
  ['fees', 'compare paid_date whole instead of on the date part',
    "    if (paid_date && String(paid_date).slice(0, 10) !== String(inst.paid_date || '').slice(0, 10)) {",
    "    if (paid_date && String(paid_date) !== String(inst.paid_date || '')) {"],

  // ══ THE STATES THAT CANNOT BE EDITED ═════════════════════════════════════════════
  ['fees', 'allow an in-place edit of a cancelled receipt',
    "    if (Number(inst.is_cancelled) === 1) {\n      return res.status(400).json({ error: 'This receipt is cancelled. Use Reissue Receipt to issue a corrected one.' });\n    }",
    ""],

  ['fees', 'allow an edit of a refunded receipt',
    "    if (Number(inst.is_refunded) === 1) return res.status(400).json({ error: 'A refunded receipt cannot be edited' });",
    ""],

  ['fees', 'allow an unpaid installment to be edited as a receipt',
    "    if (inst.status !== 'paid') return res.status(400).json({ error: 'Only a paid receipt can be edited' });",
    ""],

  // Anchored on the two lines TOGETHER: the 404 line alone appears in six routes, so a
  // single-line anchor is ambiguous and the harness rightly refuses it.
  ['fees', 'return 200 with a null row instead of 404 for a missing receipt',
    "    if (!inst) return res.status(404).json({ error: 'Receipt not found' });\n    if (inst.status !== 'paid') return res.status(400).json({ error: 'Only a paid receipt can be edited' });",
    "    if (!inst) return res.json({ installment: null });\n    if (inst && inst.status !== 'paid') return res.status(400).json({ error: 'Only a paid receipt can be edited' });"],

  ['fees', 'stop naming Reissue when refusing to edit a cancelled receipt',
    "error: 'This receipt is cancelled. Use Reissue Receipt to issue a corrected one.' });",
    "error: 'Cannot edit this receipt.' });"],

  // ══ AMOUNT VALIDATION ════════════════════════════════════════════════════════════
  ['fees', 'accept a non-numeric amount',
    "      if (!isFinite(n)) return res.status(400).json({ error: 'Amount must be a number' });",
    ""],

  ['fees', 'accept zero and negative amounts',
    "      if (newAmt <= 0) return res.status(400).json({ error: 'Amount must be greater than zero' });",
    ""],

  ['fees', 'treat an empty amount field as a zero rather than as "not supplied"',
    "    if (amount != null && String(amount).trim() !== '') {",
    "    if (amount != null) {"],

  // ══ THE OVERPAYMENT GUARD ════════════════════════════════════════════════════════
  ['fees', 'remove the overpayment guard entirely',
    "        if (billed > 0 && newAmt > oldAmt) {",
    "        if (false) {"],

  ['fees', 'let collections exceed the billed total by any margin',
    "          if (others + newAmt > billed) {",
    "          if (others + newAmt > billed * 100) {"],

  ['fees', 'refuse collecting exactly the billed total',
    "          if (others + newAmt > billed) {",
    "          if (others + newAmt >= billed) {"],

  // Asymmetry: judging the total alone refuses the reduction that repairs an overpayment.
  ['fees', 'guard reductions as well as increases, locking an over-collected student',
    "        if (billed > 0 && newAmt > oldAmt) {",
    "        if (billed > 0) {"],

  ['fees', 'count the receipt being edited among the "other" payments, double-counting it',
    "AND COALESCE(is_cancelled,0)=0 AND id<>?\"\n          ).get(inst.student_id, inst.id)).t) || 0);",
    "AND COALESCE(is_cancelled,0)=0\"\n          ).get(inst.student_id)).t) || 0);"],

  ['fees', 'count cancelled invoices toward the amount billed',
    "'SELECT COALESCE(SUM(total),0) AS t FROM invoices WHERE student_id=? AND COALESCE(is_cancelled,0)=0'",
    "'SELECT COALESCE(SUM(total),0) AS t FROM invoices WHERE student_id=?'"],

  ['fees', 'stop telling the admin what the maximum allowed amount is',
    "                + 'The most this receipt can be is \\u20b9' + Math.max(0, billed - others).toLocaleString('en-IN') + '.'",
    "                + 'Too high.'"],

  // ══ ADMIN ONLY ═══════════════════════════════════════════════════════════════════
  ['fees', 'let a coordinator edit an issued receipt',
    "router.put('/installments/:id/payment-details', requireRole('admin'),",
    "router.put('/installments/:id/payment-details', requireRole('coordinator'),"],

  ['fees', 'let anyone read another receipt\'s revision history',
    "router.get('/installments/:id/revisions', requireRole('admin'),",
    "router.get('/installments/:id/revisions',"],

  // ══ NOTHING IS EMAILED AUTOMATICALLY ═════════════════════════════════════════════
  ['fees', 'fire off a corrected receipt without the admin looking at it',
    "      installment: row, revised: alreadySent, revision: alreadySent ? cur + 1 : cur,",
    "      installment: row, revised: alreadySent, revision: alreadySent ? cur + 1 : cur, sendReceipt: true,"],

  ['fees', 'report email_sent true',
    "      changed: changes, email_sent: false,",
    "      changed: changes, email_sent: true,"],

  // ══ CANCEL AND REISSUE MUST STAY AS IT IS ════════════════════════════════════════
  // "dont touch the cancel and reissue let it be same as like now".
  // Anchored on the revise route's own surroundings — `await nextReceiptNumber()` appears in
  // three routes, so the assignment line alone is ambiguous.
  ['fees', 'make Reissue keep the number instead of drawing a fresh one',
    "    const receipt = await nextReceiptNumber();\n    const today = paid_date || todayIST();\n    const newAmt =",
    "    const receipt = orig.receipt_number;\n    const today = paid_date || todayIST();\n    const newAmt ="],

  // ══ THE FRONTEND BUTTON ══════════════════════════════════════════════════════════
  ['html', 'remove the Edit button from the receipt viewer',
    '<button id="receipt-edit-btn" class="btn btn-outline" style="display:none;color:#4f46e5;border-color:#4f46e5" onclick="editReceiptFromModal()">\u270e Edit</button>',
    ''],

  ['html', 'show Edit to everyone, not just an admin',
    "      (!isCancelled && i.status === 'paid' && Number(i.is_refunded) !== 1 && isStaff) ? '' : 'none';",
    "      (!isCancelled && i.status === 'paid' && Number(i.is_refunded) !== 1) ? '' : 'none';"],

  ['html', 'offer Edit on a cancelled receipt',
    "      (!isCancelled && i.status === 'paid' && Number(i.is_refunded) !== 1 && isStaff) ? '' : 'none';",
    "      (i.status === 'paid' && Number(i.is_refunded) !== 1 && isStaff) ? '' : 'none';"],

  ['html', 'offer Edit on a refunded receipt',
    "      (!isCancelled && i.status === 'paid' && Number(i.is_refunded) !== 1 && isStaff) ? '' : 'none';",
    "      (!isCancelled && i.status === 'paid' && isStaff) ? '' : 'none';"],

  ['html', 'offer Edit on an unpaid installment',
    "      (!isCancelled && i.status === 'paid' && Number(i.is_refunded) !== 1 && isStaff) ? '' : 'none';",
    "      (!isCancelled && Number(i.is_refunded) !== 1 && isStaff) ? '' : 'none';"],

  // ══ IDENTITY MUST STAY OFF THE FORM ══════════════════════════════════════════════
  // "if you add dont allow to chnage the contact detail."
  ['html', 'add a phone field to the edit form',
    "    + '<label style=\"font-size:12px;color:#374151;display:block;margin-bottom:2px\">Payment Mode</label>'",
    "    + '<label style=\"font-size:12px;color:#374151;display:block;margin-bottom:2px\">Contact</label>'\n    + '<input id=\"ep-phone\" class=\"form-control\" style=\"margin-bottom:10px\" value=\"\">'\n    + '<label style=\"font-size:12px;color:#374151;display:block;margin-bottom:2px\">Payment Mode</label>'"],

  ['html', 'submit a changed student name alongside the payment details',
    "        {payment_mode:mode, reference_number:ref, paid_date:date, amount:Math.round(amtNum), reason:reason||null});",
    "        {payment_mode:mode, reference_number:ref, paid_date:date, amount:Math.round(amtNum), reason:reason||null, student_name:'X'});"],

  ['html', 'make the amount field read-only, so it cannot actually be corrected',
    '+ \'<input id="ep-amount" type="number" min="1" step="1" class="form-control" style="margin-bottom:4px" value="\'+curAmt+\'">\'',
    '+ \'<input id="ep-amount" type="number" readonly class="form-control" style="margin-bottom:4px" value="\'+curAmt+\'">\''],

  ['html', 'stop sending the amount to the server',
    "amount:Math.round(amtNum), reason:reason||null});",
    "reason:reason||null});"],

  ['html', 'restore the old copy claiming the amount cannot change',
    'Correcting receipt <b>\'+_attrEsc(i.receipt_number||\'\\u2014\')+\'</b> for <b>\'+_attrEsc(i.student_name||\'\')+\'</b>. The receipt number does not change.',
    'Correcting receipt <b>\'+_attrEsc(i.receipt_number||\'\\u2014\')+\'</b> for <b>\'+_attrEsc(i.student_name||\'\')+\'</b>. The amount stays the same.'],

  ['html', 'put an Edit button back on the Payment History rows',
    "      actions = _sentBadge(i)",
    "      actions = '<button onclick=\"openEditPaymentModal('+i.id+')\">Edit</button>' + _sentBadge(i)"],

  // ══ Rev N ON THE DOCUMENT ════════════════════════════════════════════════════════
  ['html', 'stop marking the revision on the receipt',
    "    const revLabel = revNum > 1 ? ' <span style=\"color:#6b7280;font-weight:600\">(Rev ' + revNum + ')</span>' : '';",
    "    const revLabel = '';"],

  ['html', 'mark every receipt as a revision, including untouched Rev 1 ones',
    "    const revLabel = revNum > 1 ? ' <span style=\"color:#6b7280;font-weight:600\">(Rev ' + revNum + ')</span>' : '';",
    "    const revLabel = ' <span style=\"color:#6b7280;font-weight:600\">(Rev ' + revNum + ')</span>';"],

  ['html', 'drop the revision label from the receipt body',
    'No: <span style="color:#4f46e5">${recNum}</span>${revLabel}',
    'No: <span style="color:#4f46e5">${recNum}</span>'],

  ['html', 'stop defaulting a missing revision to 1, so a legacy row reads NaN',
    '    const revNum = Number(i.revision) || 1;',
    '    const revNum = Number(i.revision);'],

  ['pdf', 'let the emailed PDF omit the revision the screen shows',
    '${Number(i.revision) > 1 ? ` <span style="color:#6b7280;font-weight:600">(Rev ${Number(i.revision)})</span>` : \'\'}',
    ''],

  ['pdf', 'mark Rev 1 on every emailed receipt',
    '${Number(i.revision) > 1 ? ` <span style="color:#6b7280;font-weight:600">(Rev ${Number(i.revision)})</span>` : \'\'}',
    '${` <span style="color:#6b7280;font-weight:600">(Rev ${Number(i.revision)})</span>`}'],

  // ══ THE HISTORY PANEL ════════════════════════════════════════════════════════════
  ['html', 'print the internal audit history on the receipt the student receives',
    '  <div id="receipt-revisions"></div>`;',
    '`;\n    document.getElementById(\'receipt-print-area\').innerHTML += \'<div id="receipt-revisions"></div>\';'],

  ['html', 'fetch the revision history for non-admins too, producing a 403',
    '    if (revNum > 1 && isStaff) _loadReceiptRevisions(id);',
    '    if (revNum > 1) _loadReceiptRevisions(id);'],

  ['html', 'let a late history response land under whichever receipt is now open',
    '    if (Number(_currentReceiptId) !== Number(id)) return;',
    '    if (false) return;'],

  ['html', 'render an admin-typed correction reason without escaping it',
    "        + '<td style=\"padding:6px 8px;color:#6b7280\">' + esc(r.reason || '\\u2014') + '</td>'",
    "        + '<td style=\"padding:6px 8px;color:#6b7280\">' + (r.reason || '\\u2014') + '</td>'"],

  ['html', 'bury the receipt behind an error toast when the audit panel fails',
    "  } catch (e) { /* audit panel only \u2014 never block or bury the receipt */ }",
    "  } catch (e) { toast('history failed', 'error'); }"],

  // ══ THE MODAL ROUND TRIP ═════════════════════════════════════════════════════════
  ['html', 'leave the user on a blank screen instead of the corrected receipt',
    '  openEditPaymentModal(backTo, i, function(){ openReceiptByInstallmentId(backTo); });',
    '  openEditPaymentModal(backTo, i);'],

  ['html', 'drop the stale-state re-check on a cancelled receipt',
    "  if (Number(i.is_cancelled) === 1) { toast('This receipt is cancelled \u2014 use Reissue Receipt to issue a corrected one', 'error'); return; }",
    ''],

  ['html', 'drop the stale-state re-check on a refunded receipt',
    "  if (Number(i.is_refunded) === 1) { toast('This payment was refunded and cannot be edited', 'error'); return; }",
    ''],

  ['html', 'stop accepting a row from the caller, so the receipt viewer cannot resolve it',
    '  const i = row || _histRow(id); if(!i){ toast(\'Payment not found\',\'error\'); return; }',
    '  const i = _histRow(id); if(!i){ toast(\'Payment not found\',\'error\'); return; }'],
];

function suitePasses() {
  try { execFileSync(process.execPath, [SUITE], { stdio: 'pipe' }); return true; }
  catch (e) { return false; }
}
// A mutation that breaks the parse would fail the suite for the wrong reason — that counts
// as "caught" while proving nothing about the assertions. Reported separately.
function parsesOk(target) {
  try {
    if (target === 'html') execFileSync(process.execPath, [path.join(__dirname, 'check-inline-js.js')], { stdio: 'pipe' });
    else execFileSync(process.execPath, ['--check', FILES[target]], { stdio: 'pipe' });
    return true;
  } catch (e) { return false; }
}

let caught = 0, missed = 0, broken = 0;
try {
  if (!suitePasses()) {
    console.log('ABORT  the suite does not pass on the UNMUTATED source \u2014 fix that first');
    process.exit(1);
  }
  console.log('baseline: suite passes on clean source\n');

  for (const [target, desc, find, replace] of mutations) {
    if (!clean[target]) { broken++; console.log('BROKEN MUTATION  ' + desc + '\n                 unknown target ' + target); continue; }
    const hits = clean[target].split(find).length - 1;
    if (hits !== 1) {
      broken++;
      console.log('BROKEN MUTATION  [' + target + '] ' + desc + '\n                 anchor found ' + hits
        + ' times, expected exactly 1 \u2014 the mutation cannot be trusted either way');
      continue;
    }
    fs.writeFileSync(FILES[target], clean[target].replace(find, replace));
    const parses = parsesOk(target);
    const stillPasses = suitePasses();
    restore();
    if (!parses) {
      broken++;
      console.log('BROKEN MUTATION  [' + target + '] ' + desc + '\n                 produced unparseable source \u2014 not a fair test');
    } else if (stillPasses) { missed++; console.log('NOT CAUGHT  [' + target + '] ' + desc); }
    else { caught++; console.log('caught      [' + target + '] ' + desc); }
  }
} finally {
  restore();
}

console.log('\n' + caught + ' caught, ' + missed + ' NOT caught, ' + broken + ' broken mutations');
const restored = Object.keys(FILES).every(k => fs.readFileSync(FILES[k], 'utf8') === clean[k]);
console.log('all sources restored: ' + restored);
process.exit((missed || broken || !restored) ? 1 : 0);
