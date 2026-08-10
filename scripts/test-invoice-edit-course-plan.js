#!/usr/bin/env node
// Guards "Edit Invoice shows the courses it bills — course locked, fee editable — and offers
// the same installment plan the creation form does".
//
// What went wrong: Edit Invoice opened with a single free-text "Course / Description" box
// holding whatever string happened to be in course_name. Three separate failures came out
// of that one box:
//   * a real course name could be typed over — that is how "CDNW" ended up on INV-2026-049;
//   * an invoice covering three courses (tick three at admission -> ONE invoice) showed them
//     glued as "A + B + C" with no fees, so the admin could not see what was being billed;
//   * changing the plan meant hand-typing rows, while the creation form has had a plan
//     dropdown all along.
//
// The rules this file holds down:
//   1. In EDIT mode the course NAMES are FIXED — no text box, no dropdown, and ri-course is
//      type="hidden" — while the FEE beside each course is an editable number. The base fee
//      is never typed on its own where a split exists: it is the sum of those boxes, and the
//      names in the payload come from the invoice, not from the DOM, so a fee correction can
//      never turn into a course change.
//   2. The fees OPEN as the fees the invoice RECORDED. The course master is consulted only
//      to annotate a difference (INV-2026-013 bills AI Foundation at 21,000 against a 30,000
//      master); it never feeds the total, so opening the form cannot move what is owed.
//      What the admin then types is a deliberate act, and it travels to the server as
//      course_items so the per-course split survives instead of being flattened.
//   3. Every live shape of course_items renders, and an unreadable one falls back rather
//      than billing fewer courses than the invoice lists.
//   4. REISSUE mode is untouched. That flow exists to correct a wrong course or a wrong fee,
//      so it keeps its editable fields and gets no plan control.
//   5. The plan control rebalances UNPAID rows only. Paid rows have receipts behind them.
//   6. A plan shorter than the number of paid rows is refused, not silently applied.
//   7. The dropdown label agrees with the server's derivePlanFromAmounts(), which is what
//      prints above the schedule on the invoice and the PDF.
//   8. One code path: the submit payload and the recalc listeners still read ri-course and
//      ri-base by id in both modes.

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
const eq = (name, got, want) =>
  ok(name, JSON.stringify(got) === JSON.stringify(want),
    'got  ' + JSON.stringify(got) + '\n      want ' + JSON.stringify(want));

// Take a function from its declaration to the line holding its lone closing brace at the
// SAME indentation, so what gets tested is what ships. renderInvoiceViewer's helpers are
// nested, so unlike the other suites this has to respect indentation.
function extractFn(src, name) {
  const lines = src.split('\n');
  const re = new RegExp('^([ \\t]*)(?:async )?function ' + name + '\\(');
  const start = lines.findIndex(l => re.test(l));
  if (start < 0) throw new Error('not found: ' + name);
  const indent = lines[start].match(re)[1];
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i] === indent + '}') return lines.slice(start, i + 1).join('\n');
  }
  throw new Error('no closing brace for ' + name);
}
const stripComments = s => s.replace(/^[ \t]*\/\/.*$/gm, '');

// The course block, bounded at the assignment that consumes it. An unbounded span would
// wander into the schedule markup and report the wrong branch as locked.
function region(from, to) {
  const a = html.indexOf(from);
  if (a < 0) throw new Error('region start not found: ' + from);
  const b = html.indexOf(to, a);
  if (b < 0) throw new Error('region end not found: ' + to);
  return html.slice(a, b);
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. courseLines() — run the shipped function against every shape in live data
// ─────────────────────────────────────────────────────────────────────────────
const courseLines = new Function('"use strict";'
  + extractFn(html, 'splitCourseName') + '\n'
  + extractFn(html, 'courseLines') + '\n'
  + 'return courseLines;')();

eq('itemised invoice keeps each course and the fee it billed',
  courseLines({ base_fee: 51000, course_name: 'AI Foundation + Python',
    course_items: [{ name: 'AI Foundation', fee: 21000 }, { name: 'Python', fee: 30000 }] }),
  { lines: [{ name: 'AI Foundation', fee: 21000 }, { name: 'Python', fee: 30000 }], itemised: true, total: 51000 });

ok('the total is the RECORDED base fee, not the sum of the items',
  courseLines({ base_fee: 45000, course_items: [{ name: 'A', fee: 21000 }, { name: 'B', fee: 30000 }] }).total === 45000,
  'a mismatch between base_fee and the items must show base_fee, which is what the student owes');

eq('course_items arriving as a JSON string is parsed',
  courseLines({ base_fee: 51000, course_items: '[{"name":"AI Foundation","fee":21000},{"name":"Python","fee":30000}]' }),
  { lines: [{ name: 'AI Foundation', fee: 21000 }, { name: 'Python', fee: 30000 }], itemised: true, total: 51000 });

eq('one glued item lists each course and refuses to show a per-course fee',
  courseLines({ base_fee: 51000, course_name: 'AI Foundation + Python',
    course_items: [{ name: 'AI Foundation + Python', fee: 51000 }] }),
  { lines: [{ name: 'AI Foundation', fee: null }, { name: 'Python', fee: null }], itemised: false, total: 51000 });

eq('a single course with no items shows the base fee against it',
  courseLines({ base_fee: 30000, course_name: 'Python' }),
  { lines: [{ name: 'Python', fee: 30000 }], itemised: true, total: 30000 });

eq('a glued course_name with no items lists the courses with no fees',
  courseLines({ base_fee: 51000, course_name: 'AI Foundation + Python + DevOps' }),
  { lines: [{ name: 'AI Foundation', fee: null }, { name: 'Python', fee: null }, { name: 'DevOps', fee: null }],
    itemised: false, total: 51000 });

eq('a partly unreadable items array falls back instead of billing fewer courses',
  courseLines({ base_fee: 51000, course_name: 'AI Foundation + Python',
    course_items: [{ name: 'AI Foundation', fee: 21000 }, { name: '', fee: 30000 }] }),
  { lines: [{ name: 'AI Foundation', fee: null }, { name: 'Python', fee: null }], itemised: false, total: 51000 });

eq('malformed course_items JSON does not throw',
  courseLines({ base_fee: 30000, course_name: 'Python', course_items: '{not json' }),
  { lines: [{ name: 'Python', fee: 30000 }], itemised: true, total: 30000 });

eq('an empty items array falls back to course_name',
  courseLines({ base_fee: 30000, course_name: 'Python', course_items: [] }),
  { lines: [{ name: 'Python', fee: 30000 }], itemised: true, total: 30000 });

eq('an invoice with no course at all still renders one line',
  courseLines({ base_fee: 5000 }),
  { lines: [{ name: 'Course Fee', fee: 5000 }], itemised: true, total: 5000 });

ok('every shape returns at least one line',
  [{}, { course_name: '' }, { course_items: [] }, { course_items: '[]' }, { course_name: ' + + ' }]
    .every(inv => courseLines(inv).lines.length >= 1),
  'the form must never open with an empty course list');

// ─────────────────────────────────────────────────────────────────────────────
// 2. The edit branch locks the COURSE and opens up the FEE
// ─────────────────────────────────────────────────────────────────────────────
const block = stripComments(region('var courseBlock;', "ov.innerHTML='<div style=\"background:#fff"));
const parts = block.split('} else {');
ok('the course block has an edit branch and a reissue branch', parts.length === 2);
// Which branch is which matters as much as what is in them: a mutation that swapped the
// condition for a constant left both branches intact and passed everything below.
ok('the locked branch is the one EDIT mode selects',
  /var courseBlock;[\s\S]{0,400}?\bif\(editing\)\{/.test(block)
  && block.indexOf('if(editing){') < block.indexOf('} else {'),
  'the branch must be chosen by the mode, not by a constant');
const editBranch = parts[0], reissueBranch = parts[1] || '';

ok('edit mode carries the course name in a hidden input',
  /id="ri-course" type="hidden"/.test(editBranch));
ok('edit mode has no text input for the course',
  !/id="ri-course"(?![^>]*type="hidden")/.test(editBranch),
  'a typeable course box is how "CDNW" replaced a real course name');
ok('edit mode offers no dropdown to switch course',
  !/<select/.test(editBranch),
  'the course on an invoice is fixed; only its fee can be corrected');
ok('edit mode says the course is fixed but the fee is not',
  /course fixed \\u2014 fee editable/.test(editBranch));
ok('edit mode gives every itemised course its own editable fee box',
  /<input data-cfee="'\+i\+'" type="number"/.test(editBranch),
  'the fee must be editable per course, not as one lump');
ok('the fee boxes open on the fee the invoice recorded',
  /data-cfee[\s\S]*?value="'\+Math\.round\(Number\(l\.fee\)\|\|0\)\+'"/.test(editBranch),
  'opening the form must not change what the student owes');
ok('the fee boxes refuse a negative fee at the input level',
  /data-cfee[^>]*min="0"/.test(editBranch));
// Two shapes, two controls. Where the split is trustworthy the base fee is the SUM of the
// boxes and so is hidden; where it was never stored there are no boxes and the total itself
// is the one editable figure. Emitting both, or neither, would break getElementById.
ok('an itemised invoice hides the base fee and carries it as the summed total',
  /cl\.itemised\?'<input id="ri-base" type="hidden"/.test(editBranch));
ok('edit mode emits exactly one base fee field per shape',
  (editBranch.match(/id="ri-base"/g) || []).length === 2
  && (editBranch.match(/id="ri-base" type="number"/g) || []).length === 1
  && (editBranch.match(/id="ri-base" type="hidden"/g) || []).length === 1,
  'two ri-base ids in one document would make getElementById read the wrong one');
ok('an invoice with no stored split gets one visible editable total',
  /Total course fee<\/span>'\s*\+'<input id="ri-base" type="number" min="1"/.test(editBranch),
  'with no per-course split the total is the only figure that can honestly be corrected');
ok('edit mode prints a total course fee line that the boxes can update',
  /Total course fee/.test(editBranch) && /id="ri-course-total"/.test(editBranch));
ok('edit mode still offers the invoice due date', /id="ri-due"/.test(editBranch));
ok('edit mode explains why a split-less invoice can only be corrected as one total',
  /cl\.itemised\?''/.test(editBranch.replace(/\s+/g, ''))
  && /can only be corrected as one total/.test(editBranch));

ok('reissue mode keeps its editable course field',
  /id="ri-course" style=/.test(reissueBranch) && !/id="ri-course" type="hidden"/.test(reissueBranch),
  'Reissue exists to correct a wrong course, so that field must stay editable');
ok('reissue mode keeps its editable base fee',
  /id="ri-base" type="number"/.test(reissueBranch));
ok('reissue mode still has the due date', /id="ri-due"/.test(reissueBranch));

// ─────────────────────────────────────────────────────────────────────────────
// 3. One code path — the ids the rest of the form reads are unchanged
// ─────────────────────────────────────────────────────────────────────────────
const viewer = stripComments(region('function renderInvoiceViewer(cfg) {', '\n  // Mirror of the server'))
  + stripComments(region('function doReissue(inv, mode)', '\n  load();'));
ok('the submit payload still reads the course by id',
  /course_name:G\('ri-course'\)\.value/.test(viewer),
  'both modes must feed one payload builder');
ok('the submit payload still reads the base fee by id',
  /var base=Number\(G\('ri-base'\)\.value\|\|0\)/.test(viewer));
// The base fee is hidden where the boxes exist, so every complaint about it has to point at
// a control the admin can actually see and fix.
ok('a zero total complains about the boxes when the boxes are what produce it',
  /if\(cItems\)\{ vAlert\('Check the course fees','The course fees must add up to more than/.test(viewer)
  && /feeBoxes\[0\]\.focus\(\)/.test(viewer),
  'focusing a hidden ri-base would be a dead end');
ok('a negative course fee is refused before the invoice is saved',
  /if\(cItems\[ci\]\.fee<0\)\{ badAt=ci; break; \}/.test(viewer)
  && /A course fee cannot be negative/.test(viewer)
  && /feeBoxes\[badAt\]\.focus\(\)/.test(viewer),
  'a negative line can still sum to a positive total, so the total check does not catch it');
ok('the fee boxes are wired to both input and change',
  /feeBoxes\[_fb\]\.addEventListener\('input',syncCourseFees\)/.test(viewer)
  && /feeBoxes\[_fb\]\.addEventListener\('change',syncCourseFees\)/.test(viewer));
// Executed rather than pattern-matched: the boxes are the only place the new breakdown
// exists, so what these two functions actually compute is the whole feature.
const feeSync = (boxValues, lines) => {
  const feeBoxes = boxValues.map((v, i) => ({
    value: v, getAttribute: a => (a === 'data-cfee' ? String(i) : null)
  }));
  const fields = { 'ri-base': { value: '0' }, 'ri-course-total': { textContent: '' } };
  let recalcs = 0;
  new Function('feeBoxes', 'cl', 'G', 'rupInt', 'recalc', '"use strict";'
    + extractFn(html, 'feeBoxItems') + '\n'
    + extractFn(html, 'syncCourseFees') + '\n'
    + 'return syncCourseFees;')(
    feeBoxes, { lines }, id => fields[id], n => '\u20B9' + n, () => { recalcs++; }
  )();
  const items = new Function('feeBoxes', 'cl', '"use strict";'
    + extractFn(html, 'feeBoxItems') + '\nreturn feeBoxItems;')(feeBoxes, { lines })();
  return { base: fields['ri-base'].value, shown: fields['ri-course-total'].textContent, recalcs, items };
};
const twoLines = [{ name: 'CCNA', fee: 15000 }, { name: 'Cyber Security', fee: 10000 }];

eq('the boxes are summed into the base fee the payload reads',
  feeSync(['15000', '12000'], twoLines).base, 27000);
eq('the total on screen is the sum of the boxes, not the fee the invoice opened with',
  feeSync(['15000', '12000'], twoLines).shown, '\u20B927000');
eq('the schedule is rechecked by hand, because a hidden input fires no input event',
  feeSync(['15000', '12000'], twoLines).recalcs, 1);
eq('a blank box counts as zero rather than making the total NaN',
  feeSync(['', '12000'], twoLines).base, 12000);
eq('a fractional fee is summed in whole rupees',
  feeSync(['15000.6', '12000'], twoLines).base, 27001);
eq('a negative box is summed as typed, so the lines always add up to the total shown',
  feeSync(['-5000', '12000'], twoLines).base, 7000);
eq('the course name sent is the one on the invoice, not one read back out of the markup',
  feeSync(['15000', '12000'], twoLines).items,
  [{ name: 'CCNA', fee: 15000 }, { name: 'Cyber Security', fee: 12000 }]);
ok('the course name in the payload is taken from cl.lines by index',
  /var line=cl\.lines\[idx\];/.test(viewer)
  && /name:\(line&&line\.name\)\|\|''/.test(viewer),
  'reading the name back out of the markup would let a fee edit become a course rename');
ok('the edited split is sent to the server',
  /if\(cItems\) payload\.course_items = cItems;/.test(viewer),
  "without it the server's carry-forward discards the split and flattens the courses");
ok('nothing is sent for an invoice that never had a split',
  /var cItems = feeBoxes\.length \? feeBoxItems\(\) : null;/.test(viewer),
  'inventing a per-course fee that was never recorded would be a guess presented as a fact');
ok('the recalc listeners still include the base fee',
  /\['ri-base','ri-disc','ri-disc-type','ri-gst'\]/.test(viewer),
  'a hidden input never fires input, but dropping it from this list would be a silent divergence');
ok('the course block is rendered from one variable',
  /\+courseBlock\n/.test(html), 'both branches must reach the same insertion point');

// ─────────────────────────────────────────────────────────────────────────────
// 4. The plan control exists in edit mode only, and is optional everywhere else
// ─────────────────────────────────────────────────────────────────────────────
const planMarkup = stripComments(region("'> Apply GST (18%)</label>'", "+'<div id=\"ri-rows\"></div>'"));
ok('the plan control is gated on edit mode', /\+\(editing\?/.test(planMarkup));
['ri-plan', 'ri-resplit', 'ri-plan-hint'].forEach(id => {
  const at = planMarkup.indexOf('id="' + id + '"');
  ok(id + ' is inside the edit-only branch',
    at > planMarkup.indexOf('+(editing?') && at < planMarkup.indexOf(":'')"),
    'Reissue must not grow a plan control');
});
['full', '3-installment', '6-installment', 'custom'].forEach(v => {
  ok('the plan dropdown offers ' + v, planMarkup.includes('value="' + v + '"'));
});
// Anchored on the handler that follows it, because the same guard also appears inside
// recalc — matching either one let an unconditional `if(true)` through.
ok('the plan wiring is guarded so reissue mode cannot throw',
  /if\(G\('ri-plan'\)\)\{\s*\n\s*G\('ri-plan'\)\.onchange=/.test(viewer),
  'the element is absent in reissue mode, so the wiring must test for it');
ok('recalc refreshes the plan label from the rows',
  /if\(G\('ri-plan'\)\)\{ G\('ri-plan'\)\.value=planOfRows\(\); updatePlanHint\(\); \}/.test(viewer),
  'a hand-typed amount must be able to move the dropdown to Custom');
ok('choosing Custom leaves the rows alone',
  /if\(v!=='custom'\)\{/.test(viewer));

// ─────────────────────────────────────────────────────────────────────────────
// 5. Execute the plan helpers
// ─────────────────────────────────────────────────────────────────────────────
function harness(seedRows, total, due) {
  const alerts = [];
  const src = ['paidCount', 'paidSum', 'resplitRemaining', 'addMonths', 'applyPlan', 'planOfRows']
    .map(n => extractFn(html, n)).join('\n');
  return new Function('CTX', '"use strict";'
    + 'var rows=CTX.rows, vAlert=CTX.vAlert, G=CTX.G, invoiceTotal=CTX.invoiceTotal;\n'
    + src + '\n'
    + 'return { rows:function(){ return rows; }, alerts:CTX.alerts, paidCount:paidCount,'
    + ' paidSum:paidSum, resplit:resplitRemaining, applyPlan:applyPlan, planOfRows:planOfRows,'
    + ' addMonths:addMonths };')({
      rows: seedRows.map(r => Object.assign({}, r)),
      alerts,
      vAlert: (t, m) => { alerts.push(t + ': ' + m); },
      G: id => (id === 'ri-due' ? { value: due || '' } : null),
      invoiceTotal: () => total
    });
}
const amounts = h => h.rows().map(r => r.amount);
const paidFlags = h => h.rows().map(r => !!r.paid);

// A schedule that has been part-paid. 25,000 total, first slot settled.
let h = harness([{ amount: 8333, due: '2026-01-10', paid: true },
                 { amount: 8333, due: '2026-02-10', paid: false },
                 { amount: 8334, due: '2026-03-10', paid: false }], 25000, '2026-01-10');
ok('paidCount counts only paid rows', h.paidCount() === 1);
ok('paidSum adds only paid rows', h.paidSum() === 8333);

// Re-split after a discount drops the total from 25,000 to 20,000: the paid 8,333 stands,
// 11,667 is spread over the two unpaid rows.
h = harness([{ amount: 8333, due: '2026-01-10', paid: true },
             { amount: 8333, due: '2026-02-10', paid: false },
             { amount: 8334, due: '2026-03-10', paid: false }], 20000, '2026-01-10');
ok('re-split returns true when there is an unpaid row', h.resplit() === true);
eq('re-split leaves the paid row untouched and spreads the balance', amounts(h), [8333, 5834, 5833]);
ok('re-split reconciles to the invoice total exactly',
  amounts(h).reduce((s, a) => s + a, 0) === 20000);
eq('re-split changes no paid flags', paidFlags(h), [true, false, false]);

h = harness([{ amount: 25000, due: '2026-01-10', paid: true }], 25000, '2026-01-10');
ok('re-split refuses when every row is paid', h.resplit() === false);
eq('a fully paid schedule is left exactly as it was', amounts(h), [25000]);

h = harness([{ amount: 20000, due: '2026-01-10', paid: true },
             { amount: 5000, due: '2026-02-10', paid: false }], 15000, '2026-01-10');
h.resplit();
ok('an over-collected invoice never produces a negative installment',
  amounts(h).every(a => a >= 0) && amounts(h)[1] === 0, JSON.stringify(amounts(h)));

// applyPlan
h = harness([{ amount: 25000, due: '2026-01-10', paid: false }], 25000, '2026-01-10');
ok('applyPlan(3) succeeds on an unpaid schedule', h.applyPlan(3) === true);
eq('3 installments split 25,000 with the remainder on the last', amounts(h), [8333, 8333, 8334]);
eq('the new slots are monthly from the invoice due date',
  h.rows().map(r => r.due), ['2026-01-10', '2026-02-10', '2026-03-10']);
ok('the round trip agrees: applyPlan(3) then planOfRows() is 3-installment',
  h.planOfRows() === '3-installment');

h = harness([{ amount: 25000, due: '2026-01-10', paid: false }], 25000, '2026-01-10');
h.applyPlan(6);
ok('6 installments reconcile', amounts(h).reduce((s, a) => s + a, 0) === 25000);
ok('applyPlan(6) then planOfRows() is 6-installment', h.planOfRows() === '6-installment');
ok('6 installments produce 6 rows', h.rows().length === 6);

h = harness([{ amount: 8333, due: '2026-01-10', paid: true },
             { amount: 8333, due: '2026-02-10', paid: false },
             { amount: 8334, due: '2026-03-10', paid: false }], 25000, '2026-01-10');
ok('applyPlan(1) is refused when one installment is already paid', h.applyPlan(1) === false);
eq('a refused plan changes nothing', amounts(h), [8333, 8333, 8334]);
ok('the refusal is explained to the admin', h.alerts.length === 1 && /already been paid/.test(h.alerts[0]),
  JSON.stringify(h.alerts));

h = harness([{ amount: 8333, due: '2026-01-10', paid: true },
             { amount: 8333, due: '2026-02-10', paid: false },
             { amount: 8334, due: '2026-03-10', paid: false }], 25000, '2026-01-10');
ok('applyPlan(6) with one paid row succeeds', h.applyPlan(6) === true);
ok('the paid row keeps its amount', h.rows()[0].amount === 8333 && h.rows()[0].paid === true);
eq('only the paid row stays locked', paidFlags(h), [true, false, false, false, false, false]);
ok('the balance is spread over the five unpaid rows',
  h.rows().slice(1).reduce((s, r) => s + r.amount, 0) === 25000 - 8333);
eq('dates already on screen are kept, new slots continue monthly',
  h.rows().map(r => r.due),
  ['2026-01-10', '2026-02-10', '2026-03-10', '2026-04-10', '2026-05-10', '2026-06-10']);

// Deliberately NON-monthly dates. With neatly monthly ones, "keep what is on screen" and
// "generate monthly" produce identical output, so dropping the reuse passed unnoticed —
// silently resetting due dates the admin had set by hand.
h = harness([{ amount: 5000, due: '2026-01-10', paid: true },
             { amount: 10000, due: '2026-02-25', paid: false },
             { amount: 10000, due: '2026-06-01', paid: false }], 25000, '2026-01-10');
ok('applyPlan(4) succeeds', h.applyPlan(4) === true);
eq('hand-set due dates survive a plan change; only the new slot is generated',
  h.rows().map(r => r.due), ['2026-01-10', '2026-02-25', '2026-06-01', '2026-04-10']);
ok('the balance is still spread over the three unpaid rows',
  h.rows().slice(1).reduce((s, r) => s + r.amount, 0) === 20000, JSON.stringify(amounts(h)));

h = harness([{ amount: 8333, due: '2026-01-10', paid: true },
             { amount: 8333, due: '2026-02-10', paid: true },
             { amount: 8334, due: '2026-03-10', paid: false }], 25000, '2026-01-10');
ok('applyPlan(2) is refused when two rows are paid', h.applyPlan(2) === false);

// A fully collected invoice: nothing is owed, so the "no row left for the balance" guard is
// silent and only the shorter-than-paid guard can refuse. Without a case here, deleting that
// guard passed the whole suite.
h = harness([{ amount: 8333, due: '2026-01-10', paid: true },
             { amount: 8333, due: '2026-02-10', paid: true },
             { amount: 8334, due: '2026-03-10', paid: true }], 25000, '2026-01-10');
ok('a shorter plan is refused even when the invoice is fully collected', h.applyPlan(1) === false);
eq('the three paid rows are left exactly as they were', amounts(h), [8333, 8333, 8334]);
ok('that refusal is explained too, not silent',
  h.alerts.length === 1 && /already been paid/.test(h.alerts[0]), JSON.stringify(h.alerts));

// The balance-carrying guard has its own wording, so it too must be shown and not swallowed.
h = harness([{ amount: 8333, due: '2026-01-10', paid: true },
             { amount: 16667, due: '2026-02-10', paid: false }], 25000, '2026-01-10');
ok('a plan with no unpaid row left is refused', h.applyPlan(1) === false);
ok('the refusal names the balance that would have nowhere to go',
  h.alerts.length === 1 && /16,667/.test(h.alerts[0]) && /no installment left/.test(h.alerts[0]),
  JSON.stringify(h.alerts));
// A fully collected invoice has no balance to spread, so a longer plan could only add rows
// of zero. INV-2026-049 is exactly this shape: one installment, paid in full.
h = harness([{ amount: 10000, due: '2026-08-04', paid: true }], 10000, '2026-08-04');
ok('a longer plan is refused on a fully collected invoice', h.applyPlan(3) === false);
eq('no zero-value installments are created', amounts(h), [10000]);
ok('the refusal explains that there is nothing to spread',
  h.alerts.length === 1 && /no balance to spread/.test(h.alerts[0]), JSON.stringify(h.alerts));

// Which refusal fires matters, because the two say different things. When the plan already
// matches the paid rows AND the invoice is settled, the truthful reason is "nothing left to
// schedule" — telling the admin a balance has nowhere to go would be false, there is none.
h = harness([{ amount: 8333, due: '2026-01-10', paid: true },
             { amount: 8333, due: '2026-02-10', paid: true },
             { amount: 8334, due: '2026-03-10', paid: true }], 25000, '2026-01-10');
ok('re-picking the current plan on a settled invoice is refused', h.applyPlan(3) === false);
ok('and it is refused for the right reason',
  h.alerts.length === 1 && /no balance to spread/.test(h.alerts[0])
  && !/carry the balance/.test(h.alerts[0]), JSON.stringify(h.alerts));

// The same guard on a waived invoice, where nothing has been paid because nothing is due.
h = harness([{ amount: 0, due: '2026-08-04', paid: false }], 0, '2026-08-04');
ok('a plan change is refused when the invoice totals nothing', h.applyPlan(3) === false);
eq('a waived invoice keeps its single row', amounts(h), [0]);

ok('addMonths survives a missing date', /^\d{4}-\d{2}-\d{2}$/.test(harness([], 0, '').addMonths('', 1)));
ok('addMonths survives a junk date', /^\d{4}-\d{2}-\d{2}$/.test(harness([], 0, '').addMonths('not-a-date', 2)));

// ─────────────────────────────────────────────────────────────────────────────
// 6. planOfRows() agrees with the server's derivePlanFromAmounts()
//    The server's label is what prints above the schedule on the invoice and the PDF, so a
//    dropdown that disagrees is a heading contradicting the rows underneath it.
// ─────────────────────────────────────────────────────────────────────────────
const derivePlan = new Function('"use strict";'
  + students.match(/^const _PLAN_COUNTS = \{[^}]*\};$/m)[0] + '\n'
  + extractFn(students, 'derivePlanFromAmounts') + '\n'
  + 'return derivePlanFromAmounts;')();

const cases = [
  [[25000]], [[8333, 8333, 8334]], [[4167, 4167, 4167, 4167, 4167, 4165]],
  [[5000, 20000]], [[12500, 12500]], [[1, 2, 3, 4]],
  [[10000, 10000, 10000]], [[0, 0, 0]], [[0, 0]], [[8333, 8334, 8333]],
  [[1000, 1000, 1000, 1000, 1000, 1000]]
];
let agree = true, disagreement = '';
cases.forEach(([list]) => {
  const a = derivePlan(list), b = harness(list.map(x => ({ amount: x, due: '', paid: false })), 0, '').planOfRows();
  if (a !== b) { agree = false; disagreement += '\n      ' + JSON.stringify(list) + ' server=' + a + ' viewer=' + b; }
});
ok('the viewer plan label matches the server for every shape tested', agree, disagreement);
ok('an empty schedule is Custom in the viewer, where the dropdown must show something',
  harness([], 0, '').planOfRows() === 'custom');
ok('the server returns null for an empty schedule, leaving the stored plan alone',
  derivePlan([]) === null);

// ─────────────────────────────────────────────────────────────────────────────
// 7. The course master is used to ANNOTATE only
// ─────────────────────────────────────────────────────────────────────────────
const feeFn = stripComments(extractFn(html, 'loadCourseFees'));
ok('the course master is read from /settings/courses', /apiGet\('\/settings\/courses'\)/.test(feeFn));
ok('a failed lookup cannot stop the form opening',
  /\.catch\(function\(\)\s*\{\s*_courseFees\s*=\s*\{\}/.test(feeFn),
  'the annotation is optional; a 500 from /settings/courses must not block Edit Invoice');
ok('the master fee is read from fee_amount', /fee_amount/.test(feeFn));
ok('course names are matched case- and space-insensitively',
  /trim\(\)\.toLowerCase\(\)/.test(feeFn));

const annot = stripComments(region('loadCourseFees().then(function(map){', "G('ri-disc-reason').onchange"));
ok('the annotation writes text only', /textContent=/.test(annot));
ok('the annotation never touches the base fee',
  !/ri-base/.test(annot),
  'pulling the master fee into ri-base would change what the student owes just by opening the form');
ok('the annotation never touches the schedule rows',
  !/rows\[/.test(annot) && !/rows=/.test(annot));
ok('the annotation only speaks when the fees actually differ',
  /Math\.round\(m\)!==Math\.round\(l\.fee\)/.test(annot));
ok('a line with no recorded fee is not annotated with a false difference',
  /l\.fee!=null/.test(annot));
ok('the annotation gives up if the form was closed first',
  /if\(!ov\.parentNode\) return;/.test(annot));

// ─────────────────────────────────────────────────────────────────────────────
// 8. The backend carries course_items forward instead of flattening them
// ─────────────────────────────────────────────────────────────────────────────
// Bounded at the NEXT route declaration rather than by a character count: a fixed-length
// slice silently stopped short of the code it was meant to be checking.
const reissueStart = students.indexOf("router.post('/invoice/:invoiceNumber/reissue'");
ok('the reissue route exists', reissueStart > 0);
const reissueEnd = students.indexOf('\nrouter.', reissueStart + 1);
ok('the reissue route is bounded by the next route', reissueEnd > reissueStart);
const reissue = stripComments(students.slice(reissueStart, reissueEnd));
ok('a reissue reuses the original items when the course is unchanged',
  /const prev = origItems;/.test(reissue) && /courseItemsJson = JSON\.stringify\(kept\)/.test(reissue),
  'flattening them destroyed the per-course split on INV-2026-013 and INV-2026-050');
ok('items are only carried forward when the course name is identical',
  /String\(newCourse \|\| ''\)\.trim\(\) === String\(orig\.course_name \|\| ''\)\.trim\(\)/.test(reissue));
ok('items are only carried forward when they still add up to the base fee',
  /sum === Math\.round\(fb\.base\)/.test(reissue));
ok('a partly unreadable array is rejected rather than billing fewer courses',
  /kept\.length === prev\.length/.test(reissue));
ok('the saved revision is labelled from the schedule it actually has',
  /const newPlan = \(cleanInst && derivePlanFromAmounts\(cleanInst\.map\(r => r\.amount\)\)\) \|\| orig\.fee_plan/.test(reissue));

// ─────────────────────────────────────────────────────────────────────────────
// 9. The backend accepts an EDITED split, and only an honest one
// ─────────────────────────────────────────────────────────────────────────────
// The client is where the new per-course fees are typed, so the server has to take them —
// but taking them on trust would let a bad payload write a breakdown that contradicts the
// invoice it is on, which is exactly the class of damage this whole thread is about.
ok('the reissue route reads course_items off the body',
  /manual_discount_note, course_items \} = req\.body/.test(reissue),
  'destructured but unused is how the edited split was being dropped');
// Both positions are asserted to EXIST first: a missing needle is indexOf -1, which is less
// than any real position, so an ordering check alone silently passes when the line it is
// ordering has been deleted outright.
const atSaveSplit = reissue.indexOf('courseItemsJson = JSON.stringify(v.items)');
const atCarryFwd = reissue.indexOf('} else if (String(newCourse');
ok('a supplied split is preferred over the carry-forward',
  atSaveSplit > 0 && atCarryFwd > 0 && atSaveSplit < atCarryFwd,
  'the carry-forward is the fallback for when nothing was supplied');
ok('an undefined course_items leaves the existing behaviour alone',
  /course_items !== undefined && course_items !== null/.test(reissue),
  'Reissue Corrected Invoice sends none, and must keep working exactly as it did');
ok('a rejected split is a 400, never a silent fallback',
  /if \(v\.error\) return res\.status\(400\)\.json\(\{ error: v\.error \}\)/.test(reissue),
  'falling back would flatten the courses, which is the bug being fixed');
ok('the split is validated against the base fee the invoice will actually bill',
  /validateCourseItems\(course_items, fb\.base, origItems\)/.test(reissue),
  'validating against the raw request body would let a discount rule change the base underneath it');

// Executed, not read: this is the one gate between a typed number and a stored breakdown.
const validateCourseItems = new Function('"use strict";'
  + extractFn(students, 'validateCourseItems') + '\n'
  + 'return validateCourseItems;')();
const CCNA = [{ name: 'CCNA', fee: 15000 }, { name: 'Cyber Security', fee: 10000 }];
const err = (name, got, wantRe) =>
  ok(name, got && got.error && wantRe.test(got.error) && !got.items,
    'got ' + JSON.stringify(got));

eq('an honest split is accepted and normalised',
  validateCourseItems([{ name: ' CCNA ', fee: '15000' }, { name: 'Cyber Security', fee: 10000.4 }], 25000, CCNA),
  { items: CCNA });
err('a split that adds up to less than the base fee is refused',
  validateCourseItems([{ name: 'CCNA', fee: 15000 }, { name: 'Cyber Security', fee: 9000 }], 25000, CCNA),
  /add up to 24000 but the invoice base fee is 25000/);
err('a split that adds up to more than the base fee is refused',
  validateCourseItems([{ name: 'CCNA', fee: 20000 }, { name: 'Cyber Security', fee: 10000 }], 25000, CCNA),
  /add up to 30000/);
err('a missing fee is refused rather than summed as NaN',
  validateCourseItems([{ name: 'CCNA' }, { name: 'Cyber Security', fee: 10000 }], 25000, CCNA),
  /negative or blank/);
err('a negative fee is refused even when the total still reconciles',
  validateCourseItems([{ name: 'CCNA', fee: 30000 }, { name: 'Cyber Security', fee: -5000 }], 25000, CCNA),
  /cannot be negative/);
err('an unnamed line is refused', validateCourseItems([{ name: '', fee: 25000 }], 25000, null),
  /must have a name/);
err('an empty array is refused', validateCourseItems([], 25000, CCNA), /non-empty array/);
err('a non-array is refused', validateCourseItems({ name: 'CCNA', fee: 25000 }, 25000, CCNA),
  /non-empty array/);
err('a renamed course is refused',
  validateCourseItems([{ name: 'CCNP', fee: 15000 }, { name: 'Cyber Security', fee: 10000 }], 25000, CCNA),
  /must match the invoice being corrected/);
err('a dropped course is refused even when the money adds up',
  validateCourseItems([{ name: 'CCNA', fee: 25000 }], 25000, CCNA),
  /must match the invoice being corrected/);
err('an added course is refused',
  validateCourseItems([{ name: 'CCNA', fee: 15000 }, { name: 'Cyber Security', fee: 5000 }, { name: 'Extra', fee: 5000 }], 25000, CCNA),
  /must match the invoice being corrected/);
eq('the course comparison ignores order, case and padding',
  validateCourseItems([{ name: 'cyber security', fee: 10000 }, { name: '  CCNA', fee: 15000 }], 25000, CCNA).items.length, 2);
eq('a fee of zero on one course is allowed',
  validateCourseItems([{ name: 'CCNA', fee: 25000 }, { name: 'Cyber Security', fee: 0 }], 25000, CCNA).items,
  [{ name: 'CCNA', fee: 25000 }, { name: 'Cyber Security', fee: 0 }]);
ok('an invoice with no readable split of its own can still be corrected',
  !!validateCourseItems([{ name: 'Anything', fee: 25000 }], 25000, null).items
  && !!validateCourseItems([{ name: 'Anything', fee: 25000 }], 25000, []).items,
  'there are no names to match against, and the fee must still be fixable');
eq('the base fee is compared in whole rupees',
  validateCourseItems([{ name: 'Anything', fee: 25000 }], 24999.6, null).items,
  [{ name: 'Anything', fee: 25000 }]);

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
