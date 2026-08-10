#!/usr/bin/env node
// Mutation harness for test-invoice-edit-course-plan.js.
//
// A green suite proves nothing on its own. Each mutation below is a plausible future edit —
// the free-text course box coming back, the master fee being pulled into the total, a fee box
// quietly renaming the course it sits beside, an edited split being dropped on the way to the
// server, the paid rows being re-split along with the unpaid ones, the plan label drifting
// from the server's — and the suite must go red for every one of them, or it is decoration.
//
// Two files are involved (the viewer inside index.html, and the reissue route), so each
// mutation names its target. Both are backed up to memory and restored in a finally block;
// git is not usable as an undo because the working tree holds unrelated uncommitted work.
//
// Run: node scripts/mutate-invoice-edit-course-plan.js

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.join(__dirname, '..');
const FILES = {
  html: path.join(root, 'frontend', 'legacy', 'index.html'),
  students: path.join(root, 'backend', 'routes', 'students.js'),
};
const SUITE = path.join(__dirname, 'test-invoice-edit-course-plan.js');

const clean = {};
Object.keys(FILES).forEach(k => { clean[k] = fs.readFileSync(FILES[k], 'utf8'); });
const restore = () => Object.keys(FILES).forEach(k => fs.writeFileSync(FILES[k], clean[k]));

// [target, description, find, replace]. `find` must appear EXACTLY once, so a mutation can
// never silently no-op and report a false green.
const mutations = [

  // ══ THE COURSES ARE FIXED ════════════════════════════════════════════════════════
  // "allow edit invoice not the course. make it fix." The free-text box is how a real
  // course name became "CDNW".
  ['html', 'bring the free-text course box back to edit mode',
    '+\'<input id="ri-course" type="hidden" value="\'+courseVal+\'">\'',
    '+\'<input id="ri-course" style="width:100%" value="\'+courseVal+\'">\''],

  ['html', 'let the base fee be typed directly instead of summed from the course boxes',
    '+(cl.itemised?\'<input id="ri-base" type="hidden" value="\'+Math.round(Number(inv.base_fee)||0)+\'">\':\'\')',
    '+\'<input id="ri-base" type="number" value="\'+Math.round(Number(inv.base_fee)||0)+\'">\''],

  ['html', 'take the fee boxes away, locking the fee again',
    '+\'<input data-cfee="\'+i+\'" type="number" min="0" step="1" value="\'+Math.round(Number(l.fee)||0)+\'" style="\'+feeStyle+\'">\'',
    '+\'<span>\'+rupInt(l.fee)+\'</span>\''],

  ['html', 'let a negative course fee be typed into the box',
    '<input data-cfee="\'+i+\'" type="number" min="0" step="1"',
    '<input data-cfee="\'+i+\'" type="number" step="1"'],

  ['html', 'open the fee boxes on the course MASTER fee instead of the fee this invoice billed',
    'type="number" min="0" step="1" value="\'+Math.round(Number(l.fee)||0)+\'"',
    'type="number" min="0" step="1" value="\'+Math.round(Number(l.masterFee||l.fee)||0)+\'"'],

  ['html', 'give a split-less invoice no way to correct its fee at all',
    '+\'<input id="ri-base" type="number" min="1" step="1" value="\'+Math.round(Number(inv.base_fee)||0)+\'" style="\'+feeStyle+\'"></div>\')',
    '+\'<span>\'+rupInt(inv.base_fee)+\'</span></div>\')'],

  ['html', 'use the editable-course reissue block for BOTH modes, undoing the course lock',
    '\n    if(editing){\n      courseBlock =\n',
    '\n    if(false){\n      courseBlock =\n'],

  ['html', 'give the REISSUE form the fixed-course block too, removing the only way to correct a wrong course',
    '    if(editing){\n      courseBlock =\n',
    '    if(true){\n      courseBlock =\n'],

  ['html', 'stop telling the admin which part of this is fixed and which is not',
    '(course fixed \\u2014 fee editable)',
    '(courses)'],

  ['html', 'drop the running total the fee boxes add up to',
    '<span>Total course fee</span><span id="ri-course-total">',
    '<span>Courses</span><span id="ri-course-total-x">'],

  // ══ ITEMISATION ══════════════════════════════════════════════════════════════════
  ['html', 'flatten every invoice to one line again',
    '        return { lines:kept, itemised:true, total:base };',
    '        return { lines:[{ name:kept.map(function(k){return k.name;}).join(\' + \'), fee:base }], itemised:true, total:base };'],

  ['html', 'claim a glued single item is properly itemised, inventing a per-course fee',
    '          return { lines: glued.map(function(p){ return { name:p, fee:null }; }), itemised:false, total:base };',
    '          return { lines: glued.map(function(p){ return { name:p, fee:base }; }), itemised:true, total:base };'],

  ['html', 'accept a partly unreadable items array and bill fewer courses than the invoice lists',
    '      if(kept.length && kept.length===items.length){',
    '      if(kept.length){'],

  ['html', 'stop parsing course_items when the driver hands it over as a string',
    "        ? (typeof inv.course_items==='string' ? JSON.parse(inv.course_items) : inv.course_items)",
    '        ? inv.course_items'],

  ['html', 'let malformed course_items throw and take the whole form down',
    '    } catch(e){ items = null; }',
    '    } catch(e){ throw e; }'],

  ['html', 'render nothing when an invoice has no course name at all',
    "    if(!names.length) names = ['Course Fee'];",
    ''],

  ['html', 'split a multi-course name into one unreadable line',
    "    return String(name==null?'':name).split('+').map(function(s){ return s.trim(); }).filter(function(s){ return s; });",
    "    return String(name==null?'':name) ? [String(name==null?'':name)] : [];"],

  // ══ THE RECORDED TOTAL MUST NOT MOVE ═════════════════════════════════════════════
  // "the total shown is the total recorded" — opening the form cannot change what is owed.
  ['html', 'show the sum of the items instead of the fee the invoice recorded',
    '    var base = Math.round(Number(inv.base_fee)||0);\n    var items = null;',
    '    var base = null;\n    var items = null;'],

  ['html', 'pull the course master fee into the base fee, moving what the student owes',
    "          if(l.fee!=null && Math.round(m)!==Math.round(l.fee)){",
    "          if(l.fee!=null && Math.round(m)!==Math.round(l.fee)){\n            G('ri-base').value=Math.round(m);"],

  ['html', 'let the annotation rewrite the schedule rows',
    '            note=true;',
    '            note=true; rows[0].amount=Math.round(m);'],

  ['html', 'annotate every course, claiming a difference where there is none',
    '          if(l.fee!=null && Math.round(m)!==Math.round(l.fee)){',
    '          if(true){'],

  ['html', 'annotate a line whose per-course fee was never stored',
    '          if(l.fee!=null && Math.round(m)!==Math.round(l.fee)){',
    '          if(Math.round(m)!==Math.round(l.fee)){'],

  ['html', 'let a failed course-master lookup stop Edit Invoice opening',
    '    }).catch(function(){ _courseFees = {}; return _courseFees; });',
    '    });'],

  ['html', 'read the master fee from the wrong column',
    'map[String(c.name).trim().toLowerCase()] = Math.round(Number(c.fee_amount)||0);',
    'map[String(c.name).trim().toLowerCase()] = Math.round(Number(c.amount)||0);'],

  ['html', 'match course names literally, so trailing space hides the annotation',
    'map[String(c.name).trim().toLowerCase()] = Math.round(Number(c.fee_amount)||0);',
    'map[String(c.name)] = Math.round(Number(c.fee_amount)||0);'],

  ['html', 'annotate into a form that has already been closed',
    '        if(!ov.parentNode) return;',
    ''],

  // ══ ONE CODE PATH ════════════════════════════════════════════════════════════════
  ['html', 'read the course from a variable instead of the field both modes render',
    "      var payload={ course_name:G('ri-course').value||'',",
    "      var payload={ course_name:String(inv.course_name||''),"],

  ['html', 'point a zero total at the hidden base fee instead of the boxes that produce it',
    "        if(cItems){ vAlert('Check the course fees','The course fees must add up to more than \\u20B90.','warn').then(function(){ feeBoxes[0].focus(); }); return; }",
    ''],

  ['html', 'let a negative course fee through to the server',
    '        for(var ci=0;ci<cItems.length;ci++){ if(cItems[ci].fee<0){ badAt=ci; break; } }',
    '        for(var ci=0;ci<cItems.length;ci++){ if(false){ badAt=ci; break; } }'],

  ['html', 'stop feeding the summed course fees into the base fee the payload reads',
    "      G('ri-base').value=sum;",
    "      G('ri-base').value=G('ri-base').value;"],

  ['html', 'leave the total on screen stale while the boxes change',
    "      var t=G('ri-course-total'); if(t) t.textContent=rupInt(sum);\n      // #ri-base is hidden",
    "      var t=G('ri-course-total');\n      // #ri-base is hidden"],

  ['html', 'skip the manual recalc, leaving the schedule check reading the old total',
    "      // #ri-base is hidden, so no input event fires from writing to it: recalc by hand.\n      recalc();\n    }",
    "    }"],

  ['html', 'read the course name back out of the markup, letting a fee edit rename a course',
    "        out.push({ name:(line&&line.name)||'', fee:Math.round(Number(feeBoxes[i].value)||0) });",
    "        out.push({ name:feeBoxes[i].getAttribute('data-name')||'', fee:Math.round(Number(feeBoxes[i].value)||0) });"],

  ['html', 'stop sending the edited split, so the server flattens the courses again',
    '      if(cItems) payload.course_items = cItems;',
    ''],

  ['html', 'invent a per-course split for an invoice that never had one',
    '      var cItems = feeBoxes.length ? feeBoxItems() : null;',
    "      var cItems = feeBoxes.length ? feeBoxItems() : cl.lines.map(function(l){ return { name:l.name, fee:0 }; });"],

  ['html', 'drop the base fee from the recalc listeners',
    "    ['ri-base','ri-disc','ri-disc-type','ri-gst'].forEach",
    "    ['ri-disc','ri-disc-type','ri-gst'].forEach"],

  // ══ THE PLAN CONTROL IS EDIT-ONLY ════════════════════════════════════════════════
  ['html', 'grow a plan control on the Reissue form too',
    "      +(editing?'<div style=\"display:flex;gap:10px;align-items:flex-end;margin-bottom:4px\">'",
    "      +(true?'<div style=\"display:flex;gap:10px;align-items:flex-end;margin-bottom:4px\">'"],

  ['html', 'wire the plan control unconditionally, throwing in reissue mode',
    "    if(G('ri-plan')){\n      G('ri-plan').onchange=function(){",
    "    if(true){\n      G('ri-plan').onchange=function(){"],

  // Anchored on the ri-plan select itself: the bare <option> markup also appears in the
  // creation form and two other selects, where dropping it would be a different bug.
  ['html', 'drop the 6-installment option from the edit form',
    '<option value="3-installment">3 Installments</option><option value="6-installment">6 Installments</option><option value="custom">Custom</option></select></div>\'',
    '<option value="3-installment">3 Installments</option><option value="custom">Custom</option></select></div>\''],

  ['html', 'drop the Custom option, forcing every schedule into a regular shape',
    '<option value="6-installment">6 Installments</option><option value="custom">Custom</option></select></div>\'',
    '<option value="6-installment">6 Installments</option></select></div>\''],

  ['html', 'stop refreshing the plan label, so the dropdown lies about hand-typed rows',
    "      if(G('ri-plan')){ G('ri-plan').value=planOfRows(); updatePlanHint(); }",
    ''],

  ['html', 'treat Custom as a shape to apply, wiping a hand-built schedule',
    "        if(v!=='custom'){",
    '        if(true){'],

  // ══ PAID ROWS ARE HISTORY ════════════════════════════════════════════════════════
  ['html', 're-split across paid rows as well, rewriting amounts that have receipts',
    '      var idx=[]; for(var i=0;i<rows.length;i++){ if(!rows[i].paid) idx.push(i); }',
    '      var idx=[]; for(var i=0;i<rows.length;i++){ idx.push(i); }'],

  ['html', 'spread the whole invoice total over the unpaid rows, re-charging what was paid',
    '      var remaining=Math.round(invoiceTotal())-Math.round(paidSum());',
    '      var remaining=Math.round(invoiceTotal());'],

  ['html', 'let an over-collected invoice produce negative installments',
    '      if(remaining<0) remaining=0;',
    ''],

  ['html', 're-split silently when every row is paid instead of saying so',
    '      if(!idx.length) return false;',
    '      if(!idx.length) return true;'],

  ['html', 'lose the rounding remainder, so the schedule can never match the total',
    '      for(var k=0;k<idx.length;k++){ rows[idx[k]].amount = (k===idx.length-1) ? (remaining-each*(idx.length-1)) : each; }',
    '      for(var k=0;k<idx.length;k++){ rows[idx[k]].amount = each; }'],

  ['html', 'count paid rows by amount rather than by the paid flag',
    '    function paidSum(){ var s=0; for(var i=0;i<rows.length;i++){ if(rows[i].paid) s+=Number(rows[i].amount)||0; } return s; }',
    '    function paidSum(){ var s=0; for(var i=0;i<rows.length;i++){ s+=Number(rows[i].amount)||0; } return s; }'],

  ['html', 'miscount the paid rows',
    '    function paidCount(){ var n=0; for(var i=0;i<rows.length;i++){ if(rows[i].paid) n++; } return n; }',
    '    function paidCount(){ return 0; }'],

  // ══ A PLAN SHORTER THAN THE PAID ROWS IS REFUSED ══════════════════════════════════
  ['html', 'accept a plan that drops a paid installment, stranding its receipt',
    '      if(n<paid){',
    '      if(false){'],

  ['html', 'accept a plan with no unpaid row left to carry the balance',
    '      if(n===paid && owed>0){',
    '      if(false){'],

  ['html', 'refuse a plan that exactly matches the paid rows on a fully collected invoice',
    '      if(n===paid && owed>0){',
    '      if(n===paid){'],

  ['html', 'let a fully collected invoice grow installments of zero',
    '      if(owed<=0){',
    '      if(false){'],

  ['html', 'block plan changes whenever anything at all has been collected',
    '      if(owed<=0){',
    '      if(owed<=Math.round(invoiceTotal())){'],

  ['html', 'refuse off-by-one, blocking the shortest legitimate plan',
    '      if(n<paid){',
    '      if(n<=paid){'],

  ['html', 'refuse silently, leaving the admin with a dropdown that snaps back for no reason',
    "        vAlert('Cannot use this plan', paid+' installment'+(paid===1?' has':'s have')+' already been paid, so this schedule cannot have fewer than '+paid+' row'+(paid===1?'':'s')+'. Choose a longer plan, or use Custom.','warn');",
    ''],

  ['html', 'rebuild the paid rows instead of keeping them',
    '      var kept=rows.filter(function(r){ return r.paid; });',
    '      var kept=[];'],

  ['html', 'mark the regenerated rows paid',
    "        next.push({ amount:0, due:(prev&&prev.due)?prev.due:addMonths(start,paid+i), paid:false });",
    "        next.push({ amount:0, due:(prev&&prev.due)?prev.due:addMonths(start,paid+i), paid:true });"],

  ['html', 'discard the due dates already on screen when the plan changes',
    '        next.push({ amount:0, due:(prev&&prev.due)?prev.due:addMonths(start,paid+i), paid:false });',
    '        next.push({ amount:0, due:addMonths(start,paid+i), paid:false });'],

  ['html', 'restart the monthly dates from the invoice date, colliding with the paid rows',
    '        next.push({ amount:0, due:(prev&&prev.due)?prev.due:addMonths(start,paid+i), paid:false });',
    '        next.push({ amount:0, due:(prev&&prev.due)?prev.due:addMonths(start,i), paid:false });'],

  ['html', 'build the wrong number of rows',
    '      for(var i=0;i<n-paid;i++){',
    '      for(var i=0;i<n;i++){'],

  ['html', 'skip the re-split after switching plans, leaving every new row at zero',
    '      rows=next;\n      resplitRemaining();',
    '      rows=next;'],

  ['html', 'let a junk due date produce an unusable schedule date',
    '      var d=new Date(iso); if(isNaN(d.getTime())) d=new Date();',
    '      var d=new Date(iso);'],

  // ══ THE PLAN LABEL MUST MATCH THE SERVER'S ═══════════════════════════════════════
  // The server's label prints directly above the schedule on the invoice and the PDF.
  ['html', 'call a two-row schedule a plan the server will label custom',
    "      if(regular(3)) return '3-installment';",
    "      if(list.length===2) return '3-installment';\n      if(regular(3)) return '3-installment';"],

  ['html', 'drop the remainder from the viewer rounding rule only',
    '        for(var j=0;j<n;j++){ if(list[j]!==(j===n-1?total-each*(n-1):each)) return false; }',
    '        for(var j=0;j<n;j++){ if(list[j]!==each) return false; }'],

  ['html', 'call any 3-row schedule a 3-installment plan, however uneven',
    "      if(regular(3)) return '3-installment';",
    "      if(list.length===3) return '3-installment';"],

  ['html', 'report a single-row schedule as custom rather than full payment',
    "      if(list.length===1) return 'full';",
    ''],

  ['students', 'change the server rounding rule so the printed heading drifts from the rows',
    '    return list.every((a, i) => a === (i === n - 1 ? total - each * (n - 1) : each));',
    '    return list.every(a => a === each);'],

  ['students', 'label a 6-installment schedule as 3',
    "  if (regular(_PLAN_COUNTS['6-installment'])) return '6-installment';",
    "  if (regular(_PLAN_COUNTS['6-installment'])) return '3-installment';"],

  // ══ THE BACKEND CARRIES THE COURSE BREAKDOWN FORWARD ═════════════════════════════
  ['students', 'flatten course_items on every reissue again',
    '        courseItemsJson = JSON.stringify(kept);',
    '        courseItemsJson = courseItemsJson;'],

  ['students', 'carry items forward even when the course name was corrected',
    "    } else if (String(newCourse || '').trim() === String(orig.course_name || '').trim()) {",
    '    } else if (true) {'],

  // ══ THE SUPPLIED SPLIT ═══════════════════════════════════════════════════════════
  ['students', 'ignore the split the admin actually typed',
    '      const v = validateCourseItems(course_items, fb.base, origItems);\n      if (v.error) return res.status(400).json({ error: v.error });\n      courseItemsJson = JSON.stringify(v.items);',
    '      const v = validateCourseItems(course_items, fb.base, origItems);\n      if (v.error) return res.status(400).json({ error: v.error });'],

  ['students', 'save a rejected split instead of answering 400',
    '      if (v.error) return res.status(400).json({ error: v.error });',
    '      if (v.error) { /* fall through */ }'],

  ['students', 'let the carry-forward win over the split the admin typed',
    '    if (course_items !== undefined && course_items !== null) {',
    '    if (false) {'],

  ['students', 'validate the split against the raw request instead of the fee being billed',
    'validateCourseItems(course_items, fb.base, origItems)',
    'validateCourseItems(course_items, base_fee, origItems)'],

  ['students', 'accept a split that does not add up to the invoice base fee',
    '  if (sum !== Math.round(Number(base) || 0)) {',
    '  if (false) {'],

  ['students', 'accept a NaN fee, summing the whole breakdown to NaN',
    '  if (given.some(it => !Number.isFinite(it.fee) || it.fee < 0)) {',
    '  if (given.some(it => it.fee < 0)) {'],

  ['students', 'accept a negative course fee',
    '!Number.isFinite(it.fee) || it.fee < 0',
    '!Number.isFinite(it.fee)'],

  ['students', 'accept an unnamed course line',
    "  if (given.some(it => !it.name)) return { error: 'Every course line must have a name' };",
    ''],

  ['students', 'accept an empty split, wiping the breakdown',
    '  if (!Array.isArray(courseItems) || !courseItems.length) {',
    '  if (!Array.isArray(courseItems)) {'],

  ['students', 'let a fee edit rename, add or drop a course',
    '    if (key(given) !== key(origItems)) {',
    '    if (false) {'],

  ['students', 'compare the courses order-sensitively, refusing a legitimate edit',
    "    const key = list => list.map(it => String((it && it.name) || '').trim().toLowerCase()).sort().join('\\u0000');",
    "    const key = list => list.map(it => String((it && it.name) || '').trim().toLowerCase()).join('\\u0000');"],

  ['students', 'refuse to correct an invoice that never had a readable split of its own',
    '  if (Array.isArray(origItems) && origItems.length) {',
    '  if (true) {'],

  ['students', 'carry items forward even when they no longer add up to the base fee',
    '      if (kept.length === prev.length && sum === Math.round(fb.base)) {',
    '      if (kept.length === prev.length) {'],

  ['students', 'accept a partly unreadable items array on the server too',
    '      if (kept.length === prev.length && sum === Math.round(fb.base)) {',
    '      if (sum === Math.round(fb.base)) {'],

  ['students', 'keep the OLD plan label on the corrected invoice, contradicting its own schedule',
    "    const newPlan = (cleanInst && derivePlanFromAmounts(cleanInst.map(r => r.amount))) || orig.fee_plan;",
    '    const newPlan = orig.fee_plan;'],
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
