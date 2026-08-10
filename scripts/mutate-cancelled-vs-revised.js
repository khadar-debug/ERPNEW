#!/usr/bin/env node
// Mutation harness for test-cancelled-vs-revised.js.
//
// Each mutation is a plausible future edit — a bucket collapsed back into one, a per-number
// match weakened into a per-student one, the red styling creeping back onto a routine
// correction. The suite must go red for every one of them, or it is not guarding anything.
//
// index.html is backed up to memory and restored in a finally block; git is not usable as
// an undo here because the working tree holds unrelated uncommitted work.
//
// Run: node scripts/mutate-cancelled-vs-revised.js

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.join(__dirname, '..');
const HTML = path.join(root, 'frontend', 'legacy', 'index.html');
const SUITE = path.join(__dirname, 'test-cancelled-vs-revised.js');

const clean = fs.readFileSync(HTML, 'utf8');
const restore = () => fs.writeFileSync(HTML, clean);

// [description, find, replace]. `find` must appear EXACTLY once so a mutation can never
// silently no-op and report a false green.
const mutations = [
  // THE ONE THAT MATTERS: the original bug, reintroduced.
  ['put edited invoices back under Cancelled',
    'const _cInvs = (s.invoices||[]).filter(v => Number(v.is_cancelled) === 1 && !_isSuperseded(v));',
    'const _cInvs = (s.invoices||[]).filter(v => Number(v.is_cancelled) === 1);'],

  ['stop collecting revision history at all',
    'const _revInvs = (s.invoices||[]).filter(v => Number(v.is_cancelled) === 1 && _isSuperseded(v));',
    'const _revInvs = [];'],

  ['swap the two buckets',
    'const _revInvs = (s.invoices||[]).filter(v => Number(v.is_cancelled) === 1 && _isSuperseded(v));',
    'const _revInvs = (s.invoices||[]).filter(v => Number(v.is_cancelled) === 1 && !_isSuperseded(v));'],

  // THE SECOND ONE THAT MATTERS: the edit-then-cancel miscount. Asking "does this number
  // still have a LIVE revision" is right for a plain edit and wrong the moment the final
  // revision is cancelled — then no row of the number has a live sibling, so the copy an
  // edit replaced gets reported as a cancellation too. One cancellation, "2 cancelled".
  ['ask whether a live revision exists instead of whether a later one does',
    'const _isSuperseded = v => !!_invNum(v) && (s.invoices||[]).some(x =>\n    _invNum(x) === _invNum(v) && (Number(x.revision)||1) > (Number(v.revision)||1));',
    "const _liveInvNums = new Set((s.invoices||[])\n    .filter(v => Number(v.is_cancelled) !== 1).map(_invNum).filter(Boolean));\n  const _isSuperseded = v => _liveInvNums.has(_invNum(v));"],

  // >= makes every row supersede itself, so the red notice can never fire again.
  ['let a revision supersede itself',
    '&& (Number(x.revision)||1) > (Number(v.revision)||1));',
    '&& (Number(x.revision)||1) >= (Number(v.revision)||1));'],

  ['look for an EARLIER revision instead of a later one',
    '&& (Number(x.revision)||1) > (Number(v.revision)||1));',
    '&& (Number(x.revision)||1) < (Number(v.revision)||1));'],

  // Without the number check, a later revision of a DIFFERENT invoice would excuse this one.
  ['drop the invoice-number match and compare revisions across all invoices',
    '_invNum(x) === _invNum(v) && (Number(x.revision)||1) > (Number(v.revision)||1));',
    '(Number(x.revision)||1) > (Number(v.revision)||1));'],

  // A row with no number cannot be ordered against anything. Without this guard two
  // numberless cancelled rows pair off and both vanish from the warning.
  ['let a row with no invoice number be treated as superseded',
    'const _isSuperseded = v => !!_invNum(v) && (s.invoices||[]).some(x =>',
    'const _isSuperseded = v => (s.invoices||[]).some(x =>'],

  // Missing revision must default to 1; NaN > NaN is false, which silently reclassifies.
  ['stop defaulting a missing revision to 1',
    '_invNum(x) === _invNum(v) && (Number(x.revision)||1) > (Number(v.revision)||1));',
    '_invNum(x) === _invNum(v) && Number(x.revision) > Number(v.revision));'],

  ['stop trimming invoice numbers before matching',
    "const _invNum = v => String(v.invoice_number||'').trim();",
    "const _invNum = v => String(v.invoice_number||'');"],

  ['resolve the replacement by guessing revision+1 instead of the real link',
    'const _replacedBy = v => (s.invoices||[]).find(x => Number(x.cancels_invoice_id) === Number(v.id));',
    'const _replacedBy = v => (s.invoices||[]).find(x => Number(x.revision) === (Number(v.revision)||1) + 1 && Number(x.is_cancelled) !== 1);'],

  ['stop rendering the revision block', '\n    +revisionBlock', ''],

  ['force the red notice open on an edit again',
    "'<details'+(_cInvs.length?' open':'')",
    "'<details'+((_cInvs.length||_revInvs.length)?' open':'')"],

  ['make the revision block red like an alarm',
    "revisionBlock = '<details style=\"margin-bottom:16px;border:1px solid var(--gray-200);background:var(--gray-50)",
    "revisionBlock = '<details style=\"margin-bottom:16px;border:1px solid #fca5a5;background:#fef2f2"],

  ['open the revision block by default',
    "revisionBlock = '<details style=",
    "revisionBlock = '<details open style="],

  // 'Reason for correction' also labels the field on the Edit Invoice form (deliberately —
  // same words in both places), so the anchor has to be the table header specifically.
  ['label the correction reason as a cancellation reason',
    '<th style="text-align:left">Reason for correction</th>',
    '<th style="text-align:left">Reason cancelled</th>'],

  ['drop the reassurance that nothing was cancelled',
    'These invoices were edited \\u2014 each was replaced by a corrected version under the same number. Nothing here was cancelled.',
    'Earlier versions of this invoice.'],

  // The old wording, which lies in the edit-then-cancel case: there the replacement is in
  // the red notice below, not live above.
  ['promise the correction is the live one shown above',
    'each was replaced by a corrected version under the same number. Nothing here was cancelled.',
    'The corrected version is the live one shown above \\u2014 nothing here was cancelled.'],

  ['count revisions in the red heading',
    "if (_cInvs.length) _parts.push(_cInvs.length + ' cancelled invoice' + (_cInvs.length>1?'s':''));",
    "if (_cInvs.length+_revInvs.length) _parts.push((_cInvs.length+_revInvs.length) + ' cancelled invoice' + ((_cInvs.length+_revInvs.length)>1?'s':''));"],

  // String.raw: this is verbatim source text full of escaped quotes, and hand-escaping it
  // is how an anchor silently stops matching and reports a false green.
  ['make a superseded revision unviewable, breaking the audit trail',
    String.raw`+'<td><button class="btn btn-outline btn-sm" onclick="openInvoice(\''+num+'\','+(Number(v.id)||0)+')">View</button></td></tr>';`,
    String.raw`+'<td></td></tr>';`],

  // The reason is free text typed by an admin, so it is an injection vector. These three
  // share an anchor that ends in the em-dash fallback, which is what makes it unique to the
  // revision block — the cancelled block's version of this line ends in 'Cancelled'.
  ['stop escaping angle brackets in the correction reason',
    String.raw`? String(v.cancelled_reason).replace(/</g,'&lt;').replace(/"/g,'&quot;') : '\u2014';`,
    String.raw`? String(v.cancelled_reason).replace(/"/g,'&quot;') : '\u2014';`],

  ['stop escaping quotes, letting a reason break out of the title attribute',
    String.raw`? String(v.cancelled_reason).replace(/</g,'&lt;').replace(/"/g,'&quot;') : '\u2014';`,
    String.raw`? String(v.cancelled_reason).replace(/</g,'&lt;') : '\u2014';`],

  ['render a blank instead of a dash when there is no reason',
    String.raw`? String(v.cancelled_reason).replace(/</g,'&lt;').replace(/"/g,'&quot;') : '\u2014';`,
    String.raw`? String(v.cancelled_reason).replace(/</g,'&lt;').replace(/"/g,'&quot;') : String(v.cancelled_reason);`],

  ['always say "versions", so a single edit reads wrong',
    "+ ' earlier version' + (_revInvs.length>1?'s':'')",
    "+ ' earlier versions'"],

  ['print undefined when a revision has no recorded replacement',
    "                     : 'a later revision';",
    "                     : 'undefined';"],

  // Collateral damage: receipts have no revisions, so their flag is unambiguous.
  ['collateral damage: apply the superseded test to voided receipts too',
    'const _cInsts = (s.installments||[]).filter(v => Number(v.is_cancelled) === 1);',
    'const _cInsts = (s.installments||[]).filter(v => Number(v.is_cancelled) === 1 && !_isSuperseded(v));'],
];

function suitePasses() {
  try { execFileSync(process.execPath, [SUITE], { stdio: 'pipe' }); return true; }
  catch (e) { return false; }
}
function inlineJsOk() {
  try { execFileSync(process.execPath, [path.join(__dirname, 'check-inline-js.js')], { stdio: 'pipe' }); return true; }
  catch (e) { return false; }
}

let caught = 0, missed = 0, broken = 0;
try {
  if (!suitePasses()) {
    console.log('ABORT  the suite does not pass on the UNMUTATED source — fix that first');
    process.exit(1);
  }
  console.log('baseline: suite passes on clean source\n');

  for (const [desc, find, replace] of mutations) {
    const hits = clean.split(find).length - 1;
    if (hits !== 1) {
      broken++;
      console.log('BROKEN MUTATION  ' + desc + '\n                 anchor found ' + hits
        + ' times, expected exactly 1 — the mutation cannot be trusted either way');
      continue;
    }
    fs.writeFileSync(HTML, clean.replace(find, replace));
    // A mutation that breaks the parse would fail the suite for the wrong reason, which
    // would count as "caught" while proving nothing. Report those separately.
    const parses = inlineJsOk();
    const stillPasses = suitePasses();
    restore();
    if (!parses) {
      broken++;
      console.log('BROKEN MUTATION  ' + desc + '\n                 produced unparseable JS — not a fair test');
    } else if (stillPasses) { missed++; console.log('NOT CAUGHT  ' + desc); }
    else { caught++; console.log('caught      ' + desc); }
  }
} finally {
  restore();
}

console.log('\n' + caught + ' caught, ' + missed + ' NOT caught, ' + broken + ' broken mutations');
console.log('source restored: ' + (fs.readFileSync(HTML, 'utf8') === clean));
process.exit((missed || broken) ? 1 : 0);
