#!/usr/bin/env node
// An EDITED invoice must not be reported as a CANCELLED one.
//
// Editing an issued invoice is a cancel-and-reissue: Rev 1 is stamped is_cancelled=1 and
// Rev 2 is written under the same number. The profile used to filter on that flag alone, so
// every edit showed up in a red "⚠ Cancelled documents — 1 cancelled invoice" notice. In
// production all 7 such rows were superseded revisions and NOT ONE invoice was genuinely
// cancelled; one profile claimed "4 cancelled invoices" while holding none.
//
// The partition is a pure function of the invoice rows, so this suite does not merely grep
// for it — it EXTRACTS THE SHIPPED SOURCE LINES and runs them against real production
// shapes. A regex can only prove the code says the right thing; running it proves it does
// the right thing, which is the only claim that matters here.

const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'frontend', 'legacy', 'index.html'), 'utf8');

let pass = 0, fail = 0;
function ok(name, cond, detail) {
  if (cond) { pass++; console.log('PASS  ' + name); }
  else { fail++; console.log('FAIL  ' + name + (detail !== undefined ? '\n      ' + detail : '')); }
}

const stripComments = s => s.replace(/^[ \t]*\/\/.*$/gm, '');

// ── Pull the real partition out of index.html and make it callable ──────────────
// Bounded at the line that ends the partition, so the slice can never swallow the
// rendering code that follows and start passing for the wrong reason.
const START = '  const _invNum = v => String(v.invoice_number||\'\').trim();';
const END = '  const _replacedBy = v => (s.invoices||[]).find(x => Number(x.cancels_invoice_id) === Number(v.id));';
const a = html.indexOf(START);
const b = html.indexOf(END);
if (a < 0) throw new Error('partition start not found — did the variable names change?');
if (b < 0) throw new Error('partition end (_replacedBy) not found');
if (b < a) throw new Error('partition end appears before its start');
const partitionSrc = stripComments(html.slice(a, b + END.length));

// The slice must be self-contained: `s` in, buckets out. If it ever starts depending on
// something else in the closure this throws, rather than silently testing a stub.
const partition = new Function('s',
  partitionSrc + '\n return { revInvs: _revInvs, cInvs: _cInvs, replacedBy: _replacedBy };');

const ids = rows => rows.map(r => r.id).sort((x, y) => x - y).join(',');

// ── Real production shapes ──────────────────────────────────────────────────────
// Khadar Basha, student 51 — the record in the screenshot. One edit.
const khadar = { invoices: [
  { id: 81, invoice_number: 'INV-2026-049', revision: 1, total: 22500, is_cancelled: 1,
    cancelled_reason: 'checking edit invoice', cancels_invoice_id: null },
  { id: 91, invoice_number: 'INV-2026-049', revision: 2, total: 22500, is_cancelled: 0,
    cancelled_reason: null, cancels_invoice_id: 81 },
] };
let r = partition(khadar);
ok('an edited invoice is NOT reported as cancelled', r.cInvs.length === 0, ids(r.cInvs));
ok('the superseded revision is filed as revision history',
  ids(r.revInvs) === '81', ids(r.revInvs));
ok('the revision points at what actually replaced it',
  r.replacedBy(khadar.invoices[0]) && r.replacedBy(khadar.invoices[0]).id === 91,
  JSON.stringify(r.replacedBy(khadar.invoices[0])));

// Manish, student 53, INV-2026-051 — edited TWICE. A chain, not a pair. This is the
// profile that read "4 cancelled invoices" while holding none.
const manish = { invoices: [
  { id: 83, invoice_number: 'INV-2026-051', revision: 1, total: 30000, is_cancelled: 1,
    cancelled_reason: 'wrongly added course fee', cancels_invoice_id: null },
  { id: 87, invoice_number: 'INV-2026-051', revision: 2, total: 30000, is_cancelled: 1,
    cancelled_reason: 'i want to check', cancels_invoice_id: 83 },
  { id: 90, invoice_number: 'INV-2026-051', revision: 3, total: 30000, is_cancelled: 0,
    cancelled_reason: null, cancels_invoice_id: 87 },
] };
r = partition(manish);
ok('an invoice edited twice reports NO cancellations', r.cInvs.length === 0, ids(r.cInvs));
ok('both earlier revisions are kept as history', ids(r.revInvs) === '83,87', ids(r.revInvs));
ok('the middle link of the chain resolves to the next revision, not the last',
  r.replacedBy(manish.invoices[0]).id === 87 && r.replacedBy(manish.invoices[1]).id === 90,
  JSON.stringify([r.replacedBy(manish.invoices[0]).id, r.replacedBy(manish.invoices[1]).id]));

// ── The state the red notice actually exists for ────────────────────────────────
// Cancelled with nothing issued in its place. If this ever stops landing in the red
// bucket the warning is worthless and a real void goes unnoticed.
const voided = { invoices: [
  { id: 1, invoice_number: 'INV-2026-099', revision: 1, total: 15000, is_cancelled: 1,
    cancelled_reason: 'duplicate admission', cancels_invoice_id: null },
] };
r = partition(voided);
ok('a genuinely cancelled invoice IS still reported', ids(r.cInvs) === '1', ids(r.cInvs));
ok('and it is not quietly filed as a revision', r.revInvs.length === 0, ids(r.revInvs));

// ── EDIT, THEN CANCEL — the case the first attempt got wrong ────────────────────
// Reported from production: an invoice was edited, then the corrected version was cancelled.
// One cancellation, but the profile announced "2 cancelled invoices", because the test then
// in place asked "does this number still have a LIVE revision" — and after cancelling the
// last revision the answer is no for EVERY row of it, including the one the edit replaced.
//
// A cancellation happens to an invoice NUMBER, and only its LAST revision can carry that.
// So: Rev 1 is history (an edit replaced it), Rev 2 is the one and only cancellation.
const editedThenCancelled = { invoices: [
  { id: 1, invoice_number: 'INV-2026-098', revision: 1, total: 15000, is_cancelled: 1,
    cancelled_reason: 'wrong amount', cancels_invoice_id: null },
  { id: 2, invoice_number: 'INV-2026-098', revision: 2, total: 18000, is_cancelled: 1,
    cancelled_reason: 'student withdrew', cancels_invoice_id: 1 },
] };
r = partition(editedThenCancelled);
ok('editing then cancelling reports exactly ONE cancellation, not two',
  r.cInvs.length === 1, ids(r.cInvs) + ' — one cancelled number is one cancellation');
ok('and the row it reports is the LAST revision, the one actually cancelled',
  ids(r.cInvs) === '2', ids(r.cInvs));
ok('the copy that an edit had already replaced stays in revision history',
  ids(r.revInvs) === '1', ids(r.revInvs));

// Same shape, one edit deeper: two edits then a cancellation. Only the tail is a cancellation
// however long the chain gets — otherwise the miscount just grows with the edit history.
r = partition({ invoices: [
  { id: 1, invoice_number: 'INV-2026-097', revision: 1, is_cancelled: 1, cancels_invoice_id: null },
  { id: 2, invoice_number: 'INV-2026-097', revision: 2, is_cancelled: 1, cancels_invoice_id: 1 },
  { id: 3, invoice_number: 'INV-2026-097', revision: 3, is_cancelled: 1, cancels_invoice_id: 2 },
] });
ok('a longer chain ending in a cancellation still reports only one',
  ids(r.cInvs) === '3' && ids(r.revInvs) === '1,2',
  'cancelled=' + ids(r.cInvs) + ' history=' + ids(r.revInvs));

// Revision numbers order the chain; the row order in the array must not.
r = partition({ invoices: [
  { id: 2, invoice_number: 'INV-2026-096', revision: 2, is_cancelled: 1, cancels_invoice_id: 1 },
  { id: 1, invoice_number: 'INV-2026-096', revision: 1, is_cancelled: 1, cancels_invoice_id: null },
] });
ok('the chain is ordered by revision, not by the order rows arrive in',
  ids(r.cInvs) === '2' && ids(r.revInvs) === '1',
  'cancelled=' + ids(r.cInvs) + ' history=' + ids(r.revInvs));

// A missing revision defaults to 1. Two rows both at Rev 1 cannot be ordered, so neither can
// claim to supersede the other — both must stay in the red notice rather than cancel out.
r = partition({ invoices: [
  { id: 1, invoice_number: 'INV-2026-095', revision: null, is_cancelled: 1 },
  { id: 2, invoice_number: 'INV-2026-095', revision: 1, is_cancelled: 1 },
] });
ok('two cancelled rows at the same revision both stay in the warning',
  ids(r.cInvs) === '1,2' && r.revInvs.length === 0,
  'a tie proves nothing about which replaced which: ' + ids(r.cInvs));

// ── Mixed, which is the case a one-bucket implementation gets wrong ─────────────
const mixed = { invoices: [
  { id: 10, invoice_number: 'INV-A', revision: 1, is_cancelled: 1, cancels_invoice_id: null },
  { id: 11, invoice_number: 'INV-A', revision: 2, is_cancelled: 0, cancels_invoice_id: 10 },
  { id: 12, invoice_number: 'INV-B', revision: 1, is_cancelled: 1, cancels_invoice_id: null },
  { id: 13, invoice_number: 'INV-C', revision: 1, is_cancelled: 0, cancels_invoice_id: null },
] };
r = partition(mixed);
ok('an edit and a real cancellation on the same record are separated',
  ids(r.revInvs) === '10' && ids(r.cInvs) === '12',
  'history=' + ids(r.revInvs) + ' cancelled=' + ids(r.cInvs));

// ── Edge cases that must not be guessed at ──────────────────────────────────────
const noNumber = { invoices: [
  { id: 1, invoice_number: null, revision: 1, is_cancelled: 1, cancels_invoice_id: null },
  { id: 2, invoice_number: null, revision: 1, is_cancelled: 0, cancels_invoice_id: null },
] };
r = partition(noNumber);
ok('a blank invoice number errs toward the warning, not toward silence',
  ids(r.cInvs) === '1' && r.revInvs.length === 0,
  'a row with no number cannot be paired with a replacement, so it must not be hidden');

// The same, but with revisions that WOULD order if the numbers counted for anything. Two
// blank numbers are not "the same invoice edited"; they are two rows nobody can pair up. The
// revision numbers are the only thing linking them and revision numbers are per number, so
// without the blank guard this cancellation disappears into a history it has no claim to.
r = partition({ invoices: [
  { id: 1, invoice_number: '', revision: 1, is_cancelled: 1 },
  { id: 2, invoice_number: null, revision: 2, is_cancelled: 0 },
] });
ok('a blank number is not superseded even by a higher revision',
  ids(r.cInvs) === '1' && r.revInvs.length === 0,
  'two unnumbered rows cannot be proven to be revisions of each other: '
  + 'cancelled=' + ids(r.cInvs) + ' history=' + ids(r.revInvs));

r = partition({ invoices: [
  { id: 1, invoice_number: ' INV-D ', revision: 1, is_cancelled: 1 },
  { id: 2, invoice_number: 'INV-D', revision: 2, is_cancelled: 0, cancels_invoice_id: 1 },
] });
ok('invoice numbers are matched trimmed, so whitespace does not fake a cancellation',
  r.revInvs.length === 1 && r.cInvs.length === 0, ids(r.cInvs));

r = partition({ invoices: [] });
ok('no invoices yields no blocks at all', r.revInvs.length === 0 && r.cInvs.length === 0);
r = partition({});
ok('a record with no invoices array does not throw',
  r.revInvs.length === 0 && r.cInvs.length === 0);
r = partition({ invoices: [{ id: 5, invoice_number: 'INV-E', revision: 1, is_cancelled: 0 }] });
ok('a normal live invoice appears in neither block',
  r.revInvs.length === 0 && r.cInvs.length === 0);

// A different number being live must NOT excuse a cancelled one.
r = partition({ invoices: [
  { id: 1, invoice_number: 'INV-F', revision: 1, is_cancelled: 1 },
  { id: 2, invoice_number: 'INV-G', revision: 1, is_cancelled: 0 },
] });
ok('a live invoice under a DIFFERENT number does not mask a cancellation',
  ids(r.cInvs) === '1' && r.revInvs.length === 0,
  'matching must be per invoice number, not "does this student have anything live"');

// ── The rendering actually uses the split ───────────────────────────────────────
const section = stripComments(html.slice(
  html.indexOf('function _renderStudentCourseSection'),
  html.indexOf('function _renderStudentCourseSection') + 20000));

// The revision block's OWN source, bounded at the start of the cancelled block. An
// unbounded [\s\S]* span from 'Revision history' reaches straight into the red block, which
// also renders an openInvoice() button — so the audit-trail assertion below passed even
// after the revision button was deleted. Bound the span or it certifies the wrong code.
const _revStart = section.indexOf('let revisionBlock');
const _revEnd = section.indexOf('let cancelledBlock');
if (_revStart < 0 || _revEnd < 0 || _revEnd < _revStart) {
  throw new Error('cannot bound the revision block — the two markers moved');
}
const revSrc = section.slice(_revStart, _revEnd);
ok('the revision block source can be isolated from the cancelled block',
  revSrc.length > 200 && !/cancelledBlock/.test(revSrc), String(revSrc.length));

ok('the red notice is driven only by genuinely cancelled invoices',
  /if \(_cInvs\.length \|\| _cInsts\.length\) \{/.test(section)
  && !/_revInvs/.test(section.slice(section.indexOf('let cancelledBlock'))),
  'the red block must not mention _revInvs anywhere');

ok('the red notice only auto-opens for a real cancellation',
  /'<details'\+\(_cInvs\.length\?' open':''\)/.test(section),
  'an edit must not force a red panel open');

ok('the revision block is rendered on the profile',
  /\+revisionBlock/.test(section) && /let revisionBlock = '';/.test(section));

ok('the revision block is not styled as an alarm',
  /Revision history/.test(revSrc) && !/#fef2f2/.test(revSrc) && !/#fca5a5/.test(revSrc),
  'no red background or border on a routine edit');

ok('the revision block stays collapsed',
  /revisionBlock = '<details style=/.test(revSrc),
  'no open attribute — there is nothing to act on');

ok('the revision reason is labelled as a correction, not a cancellation',
  /Reason for correction/.test(revSrc));

ok('the revision block says plainly that nothing was cancelled',
  /[Nn]othing here was cancelled/.test(revSrc));

// It must not promise the correction is LIVE. In the edit-then-cancel case the replacement
// sits in the red notice, so "shown above" would be false exactly when it matters most.
ok('the revision block does not claim the correction is live',
  !/live one shown above/.test(revSrc) && !/is the live/.test(revSrc),
  'an edited-then-cancelled invoice has no live replacement to point at');

ok('the counts in the red heading come from the cancelled bucket only',
  /_parts\.push\(_cInvs\.length \+ ' cancelled invoice'/.test(section));

// The audit trail must remain reachable — hiding a revision is not the same as deleting it.
ok('a superseded revision is still openable for audit',
  /onclick="openInvoice\(/.test(revSrc),
  'the old copy must stay viewable from the revision block itself');

// ── Render the block and read it, rather than trusting the fragments above ──────
// revSrc is self-contained (buckets in, HTML out), so it can be executed. This is the text
// the admin actually reads; asserting on fragments of the builder is not the same thing.
const renderRev = new Function('_revInvs', '_replacedBy', 'fmt', revSrc + '\n return revisionBlock;');
const fmt = n => '\u20b9' + Number(n || 0).toLocaleString('en-IN');
const rk = partition(khadar);
const outK = renderRev(rk.revInvs, rk.replacedBy, fmt);

ok('the rendered block names the invoice and the revision that replaced it',
  outK.includes('INV-2026-049') && /Rev 1\s*\u2192\s*Rev 2/.test(outK), outK);
ok('the rendered block never uses the word cancelled about the edit',
  !/[Cc]ancelled invoice/.test(outK)
  && (outK.match(/cancelled/gi) || []).every(() => /[Nn]othing here was cancelled/.test(outK)),
  outK);
ok('the rendered block carries the reason the admin typed',
  outK.includes('checking edit invoice'), outK);
ok('the rendered block shows the amount',
  outK.includes('22,500'), outK);
ok('the rendered markup is balanced',
  (outK.match(/<details/g) || []).length === 1 && (outK.match(/<\/details>/g) || []).length === 1
  && (outK.match(/<tr>/g) || []).length === (outK.match(/<\/tr>/g) || []).length
  && (outK.match(/<td/g) || []).length === (outK.match(/<\/td>/g) || []).length,
  outK);

const rm = partition(manish);
const outM = renderRev(rm.revInvs, rm.replacedBy, fmt);
ok('a twice-edited invoice renders both hops of the chain',
  /Rev 1\s*\u2192\s*Rev 2/.test(outM) && /Rev 2\s*\u2192\s*Rev 3/.test(outM), outM);
ok('the heading counts earlier versions, not cancellations',
  /2 earlier versions/.test(outM) && !/cancelled invoice/i.test(outM), outM);
ok('a single edit reads in the singular',
  /1 earlier version replaced/.test(outK), outK);

ok('nothing renders when there is no revision history',
  renderRev([], () => undefined, fmt) === '');

// A reason is optional on older rows; an em dash is correct, "undefined" is not.
const rNoReason = partition({ invoices: [
  { id: 1, invoice_number: 'INV-H', revision: 1, total: 100, is_cancelled: 1 },
  { id: 2, invoice_number: 'INV-H', revision: 2, total: 100, is_cancelled: 0, cancels_invoice_id: 1 },
] });
const outN = renderRev(rNoReason.revInvs, rNoReason.replacedBy, fmt);
ok('a missing reason renders as a dash, not "undefined" or "null"',
  !/undefined|null/.test(outN) && outN.includes('\u2014'), outN);

// An unlinked superseded row (cancels_invoice_id never set) must still render.
const rUnlinked = partition({ invoices: [
  { id: 1, invoice_number: 'INV-I', revision: 1, total: 100, is_cancelled: 1 },
  { id: 2, invoice_number: 'INV-I', revision: 2, total: 100, is_cancelled: 0 },
] });
const outU = renderRev(rUnlinked.revInvs, rUnlinked.replacedBy, fmt);
ok('an unlinked revision degrades to a sentence, not to "undefined"',
  !/undefined/.test(outU) && /a later revision/.test(outU), outU);

// HTML injection through a free-text reason must not reach the page.
const rXss = partition({ invoices: [
  { id: 1, invoice_number: 'INV-J', revision: 1, total: 100, is_cancelled: 1,
    cancelled_reason: '<img src=x onerror=alert(1)>"' },
  { id: 2, invoice_number: 'INV-J', revision: 2, total: 100, is_cancelled: 0, cancels_invoice_id: 1 },
] });
const outX = renderRev(rXss.revInvs, rXss.replacedBy, fmt);
ok('a reason containing markup is escaped, not rendered',
  !outX.includes('<img') && outX.includes('&lt;img'), outX);
ok('a reason containing a quote cannot break out of the title attribute',
  !/title="[^"]*"[^>]*onerror/.test(outX) && outX.includes('&quot;'), outX);

// The edit-then-cancel case, rendered. The surviving history row must read as an edit even
// though the thing that replaced it was later cancelled — and it must not be double-counted.
const rEC = partition(editedThenCancelled);
const outEC = renderRev(rEC.revInvs, rEC.replacedBy, fmt);
ok('the edited copy renders as one earlier version, in the singular',
  /1 earlier version replaced/.test(outEC), outEC);
ok('the edited copy is not described as cancelled even though its replacement was',
  !/[Cc]ancelled invoice/.test(outEC) && /Rev 1\s*\u2192\s*Rev 2/.test(outEC), outEC);
ok('the cancellation reason of the REPLACEMENT does not leak into the history row',
  !outEC.includes('student withdrew') && outEC.includes('wrong amount'), outEC);

// Two separate collapsibles, not one. The user asked for the edit history to be its own
// field; a single <details> would put edits back under the red heading by construction.
ok('revision history and cancelled documents are separate collapsibles',
  /let revisionBlock = '';/.test(section) && /let cancelledBlock = '';/.test(section)
  && /revisionBlock = '<details/.test(section) && /cancelledBlock = '<details/.test(section)
  && /\+revisionBlock\s*\n\s*\+cancelledBlock/.test(section),
  'each block builds its own <details> and both are rendered');

ok('voided receipts are untouched by this change',
  /_cInsts = \(s\.installments\|\|\[\]\)\.filter\(v => Number\(v\.is_cancelled\) === 1\);/.test(section),
  'receipts have no revisions, so their flag is unambiguous and must keep working');

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
