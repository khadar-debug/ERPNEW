#!/usr/bin/env node
// Correcting a receipt must change the receipt, not its number — and must not disturb the
// void-and-reissue path beside it.
//
// THE REQUIREMENT THIS PINS DOWN
// An admin-only Edit button on the receipt viewer corrects payment mode, reference/UTR,
// payment date and AMOUNT. The receipt number never changes. If the student has already
// been emailed a copy, the previous values are kept as a numbered revision (Rev 1 -> Rev 2);
// if not, the correction is stamped with who and when but cuts no revision. Cancel &
// Reissue is untouched and still issues a fresh number. Identity — name, contact, address —
// is not editable at all.
//
// HOW IT IS TESTED
// Not by grepping for the right-looking code. The real route handler is LOADED OUT OF
// backend/routes/fees.js with its dependencies stubbed, and then invoked. So these
// assertions run the shipped bytes: if the handler stops writing a revision, or starts
// writing one on an unsent receipt, or lets a receipt number through into the UPDATE, the
// test sees it. Grep-style checks are used only for the things that are genuinely absences
// (no receipt_number in the SET list, no contact field on the form), where there is no
// behaviour to run.

const fs = require('fs');
const path = require('path');
const Module = require('module');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'frontend', 'legacy', 'index.html'), 'utf8');
const feesSrc = fs.readFileSync(path.join(root, 'backend', 'routes', 'fees.js'), 'utf8');

let pass = 0, fail = 0;
function ok(name, cond, detail) {
  if (cond) { pass++; console.log('PASS  ' + name); }
  else { fail++; console.log('FAIL  ' + name + (detail !== undefined ? '\n      ' + detail : '')); }
}

const stripComments = s => s.replace(/^[ \t]*\/\/.*$/gm, '');

// ── Load the real router with everything around it stubbed ──────────────────────
// The point of loading rather than slicing: a slice tests a copy of the code and stays
// green when the original moves. This runs the file that ships.

// Recorded by the db stub so assertions can look at what SQL the handler actually chose to
// run, not just at what it returned.
let sqlLog = [];
// Mutable per-test fixture state.
let fixture;

function fakeStatement(sql) {
  sqlLog.push(sql.replace(/\s+/g, ' ').trim());
  const s = sql.replace(/\s+/g, ' ').trim();
  const hit = fn => ({ get: async (...a) => fn(...a), all: async (...a) => fn(...a), run: async (...a) => fn(...a) });

  if (/^SELECT \* FROM installments WHERE id=\?$/.test(s)) {
    return hit(() => fixture.inst ? Object.assign({}, fixture.inst) : undefined);
  }
  if (/COALESCE\(SUM\(total\),0\) AS t FROM invoices/.test(s)) {
    return hit(() => ({ t: fixture.billed }));
  }
  if (/COALESCE\(SUM\(amount\),0\) AS t FROM installments/.test(s)) {
    return hit(() => ({ t: fixture.otherPaid }));
  }
  // A DIFFERENT value on every call, deliberately. The handler is supposed to read the
  // clock ONCE and share the value between the history snapshot and the row stamp; a stub
  // that returned a constant would make "reads it twice" indistinguishable from "reads it
  // once", and the two-timestamps-that-disagree bug would be untestable.
  if (/to_char\(now\(\)/.test(s)) {
    return hit(() => ({ t: '2026-08-05 11:22:3' + (fixture.clockCalls++) }));
  }
  if (/^INSERT INTO installment_revisions/.test(s)) {
    return hit((...args) => { fixture.inserted.push(args); return { changes: 1 }; });
  }
  if (/^UPDATE installments SET /.test(s)) {
    return hit((...args) => { fixture.updates.push({ sql: s, args }); return { changes: 1 }; });
  }
  if (/FROM installment_revisions r/.test(s)) {
    return hit(() => fixture.history || []);
  }
  // Anything unexpected must be loud. A silently-undefined result would let a broken
  // handler look like a passing one.
  return hit(() => { throw new Error('unstubbed SQL: ' + s); });
}

// Captures the handlers a router registers, keyed 'METHOD path'.
const routes = {};
const middlewares = {};
function fakeRouter() {
  const r = {};
  ['get', 'post', 'put', 'patch', 'delete'].forEach(m => {
    r[m] = (p, ...rest) => {
      const handler = rest[rest.length - 1];
      routes[m.toUpperCase() + ' ' + p] = handler;
      middlewares[m.toUpperCase() + ' ' + p] = rest.slice(0, -1);
    };
  });
  r.use = () => {};
  return r;
}

// requireRole returns a tagged no-op so the test can assert WHICH role a route demanded
// without running Express. The tag is the whole reason for the stub.
function fakeRequireRole(...roles) {
  const mw = (req, res, next) => next();
  mw.__roles = roles;
  return mw;
}

let chainSentAnswer = false;
let chainSentCalledWith = null;

const stubs = {
  express: Object.assign(() => ({}), { Router: fakeRouter }),
  '../database': { db: { prepare: fakeStatement } },
  '../middleware/auth': { authenticate: (req, res, next) => next(), requireRole: fakeRequireRole },
  '../middleware/perm': { requirePerm: () => (req, res, next) => next() },
  '../notifications': {},
  '../pdf-docs': {},
  '../middleware/center-scope': { centerScopeIds: async () => null },
  '../middleware/trainer-scope': { inClause: () => '' },
  '../lib/ist': { todayIST: () => '2026-08-05', monthIST: () => '2026-08' },
  '../lib/doc-sends': {
    receiptChainSent: async (id) => { chainSentCalledWith = id; return chainSentAnswer; },
    markDocumentSent: async () => {},
    invoiceNumberSent: async () => false,
  },
};

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
  return origLoad.apply(this, arguments);
};
try {
  delete require.cache[require.resolve(path.join(root, 'backend', 'routes', 'fees.js'))];
  require(path.join(root, 'backend', 'routes', 'fees.js'));
} finally {
  Module._load = origLoad;
}

const EDIT = 'PUT /installments/:id/payment-details';
const REVISIONS = 'GET /installments/:id/revisions';
ok('the edit route is registered where the frontend calls it', typeof routes[EDIT] === 'function',
  Object.keys(routes).filter(k => /payment-details/.test(k)).join(' | ') || 'not found');
ok('the revision-history route is registered', typeof routes[REVISIONS] === 'function');

// ── Invoke the handler ──────────────────────────────────────────────────────────
// Minimal req/res, enough for the handler's own contract and nothing more.
async function edit(inst, body, opts) {
  opts = opts || {};
  fixture = {
    inst,
    billed: opts.billed != null ? opts.billed : 100000,
    otherPaid: opts.otherPaid != null ? opts.otherPaid : 0,
    inserted: [],
    updates: [],
    clockCalls: 0,
  };
  sqlLog = [];
  chainSentAnswer = !!opts.sent;
  chainSentCalledWith = null;
  const out = { code: 200, body: null };
  const res = {
    status(c) { out.code = c; return res; },
    json(b) { out.body = b; return res; },
  };
  await routes[EDIT]({ params: { id: String(inst.id) }, body, user: { id: opts.userId || 7 } }, res);
  const setSql = fixture.updates.length ? fixture.updates[0].sql : '';
  const setArgs = fixture.updates.length ? fixture.updates[0].args : [];
  // The VALUE each column was actually assigned, not just which columns appeared. `sets`
  // and `vals` are built as parallel arrays in the handler, so zipping the placeholder
  // order back onto the arguments recovers what was really written. Without this, a
  // mutation that wrote the wrong revision number would hide behind the response body,
  // which computes its own figure independently and would still look correct.
  const cols = (setSql.match(/(\w+)=\?/g) || []).map(x => x.replace('=?', ''));
  const set = {};
  cols.forEach((c, n) => { set[c] = setArgs[n]; });
  return Object.assign(out, {
    inserted: fixture.inserted, updates: fixture.updates, setSql, setArgs, set,
  });
}

// A live, paid receipt in the shape /receipt/:id returns.
const base = () => ({
  id: 412, student_id: 51, receipt_number: 'REC-2026-0019', revision: 1,
  amount: 5000, payment_mode: 'cash', reference_number: '', paid_date: '2026-07-01',
  status: 'paid', is_cancelled: 0, is_refunded: 0,
});

(async () => {

  // ── ADMIN ONLY ────────────────────────────────────────────────────────────────
  ok('editing a receipt is admin-only',
    (middlewares[EDIT] || []).some(m => m.__roles && m.__roles.join(',') === 'admin'),
    JSON.stringify((middlewares[EDIT] || []).map(m => m.__roles)));
  ok('reading the revision history is admin-only',
    (middlewares[REVISIONS] || []).some(m => m.__roles && m.__roles.join(',') === 'admin'));

  // ── THE RECEIPT NUMBER NEVER CHANGES ──────────────────────────────────────────
  // The single most load-bearing promise in the requirement, so it is asserted on the SQL
  // the handler actually built rather than on the response.
  let r = await edit(base(), { payment_mode: 'upi', reference_number: 'UTR-9', paid_date: '2026-07-02', amount: 6000 });
  ok('a full correction succeeds', r.code === 200, JSON.stringify(r.body));
  ok('the UPDATE never touches receipt_number', !/receipt_number/.test(r.setSql), r.setSql);
  ok('the UPDATE never touches the student', !/student_id/.test(r.setSql), r.setSql);
  ok('the UPDATE sets no cancellation flag', !/is_cancelled/.test(r.setSql), r.setSql);
  ok('no replacement row is inserted into installments',
    !sqlLog.some(s => /^INSERT INTO installments\b/.test(s)), sqlLog.join(' | '));
  ok('no new receipt number is drawn',
    !sqlLog.some(s => /receipt_number.*(MAX|nextval)/i.test(s)), sqlLog.join(' | '));

  // ── ALL FOUR FIELDS ARE EDITABLE ──────────────────────────────────────────────
  ok('payment mode is written', /payment_mode=\?/.test(r.setSql), r.setSql);
  ok('reference number is written', /reference_number=\?/.test(r.setSql), r.setSql);
  ok('payment date is written', /paid_date=\?/.test(r.setSql), r.setSql);
  ok('amount is written', /amount=\?/.test(r.setSql), r.setSql);
  ok('all four changes are reported back',
    ['payment mode', 'reference', 'payment date', 'amount'].every(c => (r.body.changed || []).includes(c)),
    JSON.stringify(r.body.changed));

  // ── UNSENT: STAMPED, NOT VERSIONED ────────────────────────────────────────────
  r = await edit(base(), { amount: 5500 }, { sent: false });
  ok('an unsent receipt records no revision row', r.inserted.length === 0);
  ok('an unsent receipt stays at its revision', !/revision=\?/.test(r.setSql), r.setSql);
  ok('an unsent edit reports revised:false', r.body.revised === false, JSON.stringify(r.body));
  ok('an unsent edit still stamps who', /edited_by=\?/.test(r.setSql), r.setSql);
  ok('an unsent edit still stamps when', /edited_at=\?/.test(r.setSql), r.setSql);
  ok('the editor recorded is the logged-in user', r.set.edited_by === 7, JSON.stringify(r.set));

  // ── SENT: A NUMBERED REVISION ─────────────────────────────────────────────────
  r = await edit(base(), { amount: 5500, reason: 'bank confirmed 5500' }, { sent: true });
  ok('a sent receipt snapshots its previous values', r.inserted.length === 1, JSON.stringify(r.inserted));
  ok('delivery is judged on the whole chain, by installment id',
    Number(chainSentCalledWith) === 412, String(chainSentCalledWith));
  const snap = r.inserted[0] || [];
  ok('the snapshot is filed under the revision it belonged to (1, not 2)',
    snap[1] === 1, JSON.stringify(snap));
  ok('the snapshot keeps the OLD amount, not the new one',
    snap[3] === 5000, JSON.stringify(snap));
  ok('the snapshot records the receipt number as it stood',
    snap[2] === 'REC-2026-0019', JSON.stringify(snap));
  ok('the snapshot carries the reason given', snap[9] === 'bank confirmed 5500', JSON.stringify(snap));
  // Asserted on the value WRITTEN, not on the response. The response computes cur+1 by its
  // own arithmetic, so a handler that wrote revision=3 while replying "revision: 2" would
  // satisfy a response-only check and leave the row and the receipt disagreeing forever.
  ok('the live row is written revision 2 exactly', r.set.revision === 2, JSON.stringify(r.set));
  ok('and the response agrees with what was written',
    r.body.revision === r.set.revision, JSON.stringify([r.body.revision, r.set.revision]));
  ok('a sent edit reports revised:true', r.body.revised === true);
  // The stub returns a different clock value on every call, so this only holds if the
  // handler reads it once and shares it.
  ok('the snapshot and the row stamp share ONE timestamp',
    snap[7] === r.set.edited_at, JSON.stringify([snap[7], r.set.edited_at]));

  // Rev 2 -> Rev 3, so the history is a chain and not a single slot.
  const rev2 = Object.assign(base(), { revision: 2, amount: 5500 });
  r = await edit(rev2, { amount: 6000 }, { sent: true });
  ok('a second correction files Rev 2 and writes Rev 3',
    (r.inserted[0] || [])[1] === 2 && r.set.revision === 3,
    JSON.stringify([r.inserted[0], r.set.revision]));
  ok('a legacy row with no revision value is treated as Rev 1 and becomes Rev 2',
    (await edit(Object.assign(base(), { revision: null }), { amount: 5500 }, { sent: true })).set.revision === 2);

  // A blank reason must stay legal — a correction made in a hurry cannot fail at the DB.
  r = await edit(base(), { amount: 5500 }, { sent: true });
  ok('a missing reason is stored as NULL, not rejected',
    r.code === 200 && (r.inserted[0] || [])[9] === null, JSON.stringify(r.body));
  r = await edit(base(), { amount: 5500, reason: '   ' }, { sent: true });
  ok('a whitespace-only reason is normalised to NULL', (r.inserted[0] || [])[9] === null);

  // ── NO PHANTOM REVISIONS ──────────────────────────────────────────────────────
  // Opening the form and pressing Save unchanged must not put a meaningless "Rev 2" on a
  // document the customer is holding.
  const same = base();
  r = await edit(same, { payment_mode: 'cash', reference_number: '', paid_date: '2026-07-01', amount: 5000 }, { sent: true });
  ok('saving with nothing changed is refused', r.code === 400, JSON.stringify(r.body));
  ok('saving with nothing changed writes no revision', r.inserted.length === 0);
  ok('saving with nothing changed writes no UPDATE', r.updates.length === 0);

  // A stored timestamp on paid_date must not read as a change against a date-only form value.
  const withTime = Object.assign(base(), { paid_date: '2026-07-01 00:00:00' });
  r = await edit(withTime, { paid_date: '2026-07-01' }, { sent: true });
  ok('a stored time on paid_date is not mistaken for a date change', r.code === 400,
    JSON.stringify(r.body));

  // Changing one field must not drag the others into the UPDATE.
  r = await edit(base(), { payment_mode: 'cash', reference_number: 'UTR-1', paid_date: '2026-07-01', amount: 5000 });
  ok('only the field that changed is written',
    /^UPDATE installments SET reference_number=\?, edited_at=\?, edited_by=\?/.test(r.setSql), r.setSql);
  ok('only the field that changed is reported',
    JSON.stringify(r.body.changed) === JSON.stringify(['reference']), JSON.stringify(r.body.changed));

  // ── THE STATES THAT CANNOT BE EDITED ──────────────────────────────────────────
  r = await edit(Object.assign(base(), { is_cancelled: 1 }), { amount: 6000 });
  ok('a cancelled receipt cannot be edited in place', r.code === 400);
  ok('and it names Reissue instead of just refusing',
    /Reissue/i.test((r.body || {}).error || ''), JSON.stringify(r.body));
  r = await edit(Object.assign(base(), { is_refunded: 1 }), { amount: 6000 });
  ok('a refunded receipt cannot be edited', r.code === 400, JSON.stringify(r.body));
  r = await edit(Object.assign(base(), { status: 'pending' }), { amount: 6000 });
  ok('an unpaid installment is not a receipt and cannot be edited', r.code === 400, JSON.stringify(r.body));
  fixture = { inst: null, billed: 0, otherPaid: 0, inserted: [], updates: [] };
  {
    const out = { code: 200, body: null };
    const res = { status(c) { out.code = c; return res; }, json(b) { out.body = b; return res; } };
    await routes[EDIT]({ params: { id: '99999' }, body: { amount: 1 }, user: { id: 7 } }, res);
    ok('a missing receipt is a 404', out.code === 404, JSON.stringify(out.body));
  }

  // ── AMOUNT VALIDATION ─────────────────────────────────────────────────────────
  r = await edit(base(), { amount: 'abc' });
  ok('a non-numeric amount is refused', r.code === 400 && /number/i.test(r.body.error), JSON.stringify(r.body));
  r = await edit(base(), { amount: 0 });
  ok('a zero amount is refused', r.code === 400, JSON.stringify(r.body));
  r = await edit(base(), { amount: -100 });
  ok('a negative amount is refused', r.code === 400, JSON.stringify(r.body));
  r = await edit(base(), { amount: '' });
  ok('an empty amount is ignored rather than treated as zero',
    r.code === 400 && /Nothing to update/i.test(r.body.error), JSON.stringify(r.body));

  // ── OVERPAYMENT GUARD ─────────────────────────────────────────────────────────
  // An invoice never stores what was collected; it is SUM over the student's receipts. So
  // nothing but this stops a mistyped amount producing a negative balance.
  r = await edit(base(), { amount: 200000 }, { billed: 22500, otherPaid: 0 });
  ok('an amount beyond the total billed is refused', r.code === 400, JSON.stringify(r.body));
  // otherPaid deliberately non-zero so the maximum (17,500) is a DIFFERENT number from the
  // billed total (22,500). With others=0 the two coincide and a message that had dropped the
  // maximum entirely would still contain the digits and pass for the wrong reason.
  r = await edit(base(), { amount: 200000 }, { billed: 22500, otherPaid: 5000 });
  ok('and the refusal names the maximum this receipt can be',
    /most this receipt can be is \u20b917,500/.test(r.body.error), JSON.stringify(r.body));
  ok('and it also shows what was billed', /\u20b922,500 billed/.test(r.body.error), JSON.stringify(r.body));
  r = await edit(base(), { amount: 17500 }, { billed: 22500, otherPaid: 5000 });
  ok('collecting exactly the billed total is allowed', r.code === 200, JSON.stringify(r.body));
  r = await edit(base(), { amount: 17501 }, { billed: 22500, otherPaid: 5000 });
  ok('one rupee over the billed total is refused', r.code === 400, JSON.stringify(r.body));
  ok('the guard excludes the receipt being edited from the others',
    /id<>\?/.test(sqlLog.find(s => /COALESCE\(SUM\(amount\),0\)/.test(s)) || ''),
    sqlLog.filter(s => /SUM\(amount\)/.test(s)).join(' | '));
  ok('the guard counts only live invoices',
    /COALESCE\(is_cancelled,0\)=0/.test(sqlLog.find(s => /SUM\(total\)/.test(s)) || ''),
    sqlLog.filter(s => /SUM\(total\)/.test(s)).join(' | '));
  r = await edit(base(), { amount: 999999 }, { billed: 0, otherPaid: 0 });
  ok('with nothing billed there is no ceiling to enforce', r.code === 200, JSON.stringify(r.body));
  // The guard is deliberately ASYMMETRIC. A student can already be over-collected with
  // nobody having mistyped anything — void or reduce an invoice after the money arrived and
  // billed falls below collected. Judging the resulting total alone would then refuse the
  // reduction that repairs it, locking the books in the state the guard exists to prevent.
  r = await edit(base(), { amount: 4000 }, { billed: 22500, otherPaid: 25000 });
  ok('lowering the amount is allowed even when already over-collected', r.code === 200,
    JSON.stringify(r.body));
  ok('and lowering it does not skip the guard query for an increase',
    /amount=\?/.test(r.setSql), r.setSql);
  r = await edit(base(), { amount: 5001 }, { billed: 22500, otherPaid: 25000 });
  ok('but raising it while over-collected is still refused', r.code === 400, JSON.stringify(r.body));
  r = await edit(Object.assign(base(), { amount: 20000 }), { amount: 19000 }, { billed: 22500, otherPaid: 5000 });
  ok('a reduction that is still over the total is allowed through', r.code === 200,
    JSON.stringify(r.body));

  // ── NOTHING IS EMAILED ────────────────────────────────────────────────────────
  // Matches /cancel and /revise: a correction to a document the customer holds does not go
  // out until an admin has looked at it.
  r = await edit(base(), { amount: 5500 }, { sent: true });
  ok('a correction sends no email', r.body.email_sent === false, JSON.stringify(r.body));
  ok('the handler contains no send call', !/sendReceipt|markDocumentSent|notify\./.test(
    stripComments(feesSrc).slice(
      stripComments(feesSrc).indexOf("router.put('/installments/:id/payment-details'"),
      stripComments(feesSrc).indexOf("router.get('/installments/:id/revisions'"))));

  // ── CANCEL AND REISSUE IS UNTOUCHED ───────────────────────────────────────────
  // The user's instruction was explicit: leave it exactly as it is. Reissue must still
  // draw a FRESH number and still stamp the original cancelled — the opposite of Edit.
  const stripped = stripComments(feesSrc);
  const cancelA = stripped.indexOf("router.post('/installments/:id/cancel'");
  const cancelB = stripped.indexOf("router.post('/installments/:id/revise'");
  const reviseB = stripped.indexOf("router.put('/installments/:id/payment-details'");
  if (cancelA < 0 || cancelB < 0 || reviseB < 0) throw new Error('cancel/revise/edit routes not all found — bounds are wrong');
  if (!(cancelA < cancelB && cancelB < reviseB)) throw new Error('routes are not in the expected order; slices would overlap');
  const cancelSrc = stripped.slice(cancelA, cancelB);
  const reviseSrc = stripped.slice(cancelB, reviseB);
  ok('cancel still stamps is_cancelled=1', /is_cancelled\s*=\s*1/.test(cancelSrc));
  ok('revise still draws a fresh receipt number', /nextReceiptNumber/.test(reviseSrc), reviseSrc.slice(0, 200));
  ok('revise still links the replacement to what it replaced',
    /cancels_installment_id/.test(reviseSrc));
  ok('the edit path draws no receipt number at all',
    !/nextReceiptNumber/.test(stripped.slice(reviseB, stripped.indexOf("router.get('/installments/:id/revisions'"))));

  // ── FRONTEND: THE BUTTON AND THE FORM ─────────────────────────────────────────
  ok('the receipt viewer has an Edit button',
    /id="receipt-edit-btn"[^>]*onclick="editReceiptFromModal\(\)"/.test(html));
  ok('the Edit button is hidden by default', /id="receipt-edit-btn"[^>]*display:none/.test(html));

  // Visibility is a one-line predicate; extract and run it rather than trusting the regex.
  const visA = html.indexOf("    if (editBtn) editBtn.style.display =");
  if (visA < 0) throw new Error('edit button visibility assignment not found');
  const visEnd = html.indexOf(';', html.indexOf("? '' : 'none'", visA));
  const visSrc = html.slice(visA, visEnd + 1);
  const visible = new Function('i', 'isCancelled', 'isStaff',
    'let editBtn = { style: {} };\n' + visSrc + '\n return editBtn.style.display === \'\';');
  ok('Edit shows on a live paid receipt for an admin', visible(base(), false, true) === true);
  ok('Edit is hidden from a non-admin', visible(base(), false, false) === false);
  ok('Edit is hidden on a cancelled receipt', visible(Object.assign(base(), { is_cancelled: 1 }), true, true) === false);
  ok('Edit is hidden on a refunded receipt', visible(Object.assign(base(), { is_refunded: 1 }), false, true) === false);
  ok('Edit is hidden on an unpaid installment', visible(Object.assign(base(), { status: 'pending' }), false, true) === false);

  // ── FRONTEND: IDENTITY IS ABSENT, NOT DISABLED ────────────────────────────────
  // Asserted on the form's source because an absence has no behaviour to run. Bounded to
  // openEditPaymentModal so a contact field elsewhere in the file cannot fail this, and a
  // contact field added INSIDE the form cannot hide behind one.
  const formA = html.indexOf('function openEditPaymentModal(id, row, onSaved){');
  if (formA < 0) throw new Error('openEditPaymentModal signature not found — did it change?');
  const formB = html.indexOf('function openRefundModal(', formA);
  if (formB < 0 || formB < formA) throw new Error('openRefundModal not found after the edit form; the slice would overrun');
  const formSrc = html.slice(formA, formB);
  ok('the edit form has no student name field', !/id="ep-(name|student)/.test(formSrc));
  ok('the edit form has no phone field', !/id="ep-(phone|mobile|contact)/.test(formSrc));
  ok('the edit form has no email field', !/id="ep-email/.test(formSrc));
  ok('the edit form has no address field', !/id="ep-address/.test(formSrc));
  ok('the edit form has no receipt-number field', !/id="ep-(receipt|number)/.test(formSrc));
  // An exact set, not a blacklist. A blacklist only catches the identity fields somebody
  // thought to forbid; this fails on ANY sixth field, which is the guarantee wanted — the
  // requirement is that only payment details are editable, not that a listed few are not.
  // ep-cancel and ep-save are the two footer buttons and belong in the expected set.
  ok('the edit form offers exactly the five intended fields and nothing else',
    JSON.stringify((formSrc.match(/id="ep-[a-z]+"/g) || []).sort()) ===
    JSON.stringify(['id="ep-amount"', 'id="ep-cancel"', 'id="ep-date"', 'id="ep-mode"',
      'id="ep-reason"', 'id="ep-ref"', 'id="ep-save"']),
    JSON.stringify((formSrc.match(/id="ep-[a-z]+"/g) || []).sort()));
  ok('the amount field is present and editable',
    /id="ep-amount"[^>]*type="number"/.test(formSrc) && !/id="ep-amount"[^>]*(disabled|readonly)/.test(formSrc));
  ok('the form tells the user the receipt number will not change',
    /receipt number does not change/i.test(formSrc));
  ok('the form no longer claims the amount stays the same',
    !/amount stays the same/i.test(formSrc), 'stale copy from the pre-amount version');
  ok('the form submits the amount', /amount:Math\.round\(amtNum\)/.test(formSrc));
  ok('the form submits no identity fields',
    !/(student_name|student_id|phone|email|address)\s*:/.test(
      formSrc.slice(formSrc.indexOf("'/fees/installments/'"), formSrc.indexOf("'/fees/installments/'") + 300)),
    formSrc.slice(formSrc.indexOf("'/fees/installments/'"), formSrc.indexOf("'/fees/installments/'") + 300));

  // ── FRONTEND: Rev N ON THE DOCUMENT ───────────────────────────────────────────
  const revA = html.indexOf('    const revNum = Number(i.revision) || 1;');
  if (revA < 0) throw new Error('revLabel derivation not found');
  const revEnd = html.indexOf('\n', html.indexOf("const revLabel", revA));
  const revSrc = html.slice(revA, revEnd);
  const revLabel = new Function('i', revSrc + '\n return revLabel;');
  ok('Rev 1 shows no revision marker', revLabel({ revision: 1 }) === '');
  ok('a receipt with no revision value shows no marker', revLabel({}) === '');
  ok('Rev 2 is marked on the document', /\(Rev 2\)/.test(revLabel({ revision: 2 })));
  ok('Rev 3 is marked on the document', /\(Rev 3\)/.test(revLabel({ revision: 3 })));
  ok('a string revision from the DB still marks correctly', /\(Rev 2\)/.test(revLabel({ revision: '2' })));
  ok('the revision marker is rendered next to the receipt number',
    /No: <span style="color:#4f46e5">\$\{recNum\}<\/span>\$\{revLabel\}/.test(html));
  ok('the modal title also carries the revision',
    /receipt-rec-num'\)\.textContent = recNum \+ \(revNum > 1 \? ' \(Rev ' \+ revNum \+ '\)' : ''\)/.test(html));

  // The emailed PDF must not disagree with the screen.
  const pdfSrc = fs.readFileSync(path.join(root, 'backend', 'pdf-docs.js'), 'utf8');
  const pdfRecA = pdfSrc.indexOf('function renderReceiptHtml(i)');
  const pdfRecB = pdfSrc.indexOf('async function buildReceiptPdf');
  if (pdfRecA < 0 || pdfRecB < pdfRecA) throw new Error('receipt PDF renderer bounds not found');
  const pdfRec = pdfSrc.slice(pdfRecA, pdfRecB);
  ok('the receipt PDF marks the revision too', /\(Rev \$\{Number\(i\.revision\)\}\)/.test(pdfRec));
  ok('the receipt PDF suppresses the marker at Rev 1', /Number\(i\.revision\) > 1 \?/.test(pdfRec));
  ok('the PDF revision marker reads the receipt row, not a stray variable',
    !/Number\(r\.revision\)/.test(pdfRec), 'renderReceiptHtml takes `i`; `r` is out of scope here');

  // ── FRONTEND: THE HISTORY PANEL ───────────────────────────────────────────────
  // STRUCTURAL, not positional. "appears later in the file" is satisfied by a panel appended
  // INTO the print area, which is exactly the mistake worth catching: the audit trail would
  // then print on the document handed to the student. Counting div tags between the print
  // area's opening tag and the panel proves the panel is a sibling — if every div opened in
  // that span is also closed, the print area itself closed before the panel began.
  const paOpen = html.indexOf('<div id="receipt-print-area" style="position:relative');
  const panelAt = html.indexOf('<div id="receipt-revisions">');
  if (paOpen < 0) throw new Error('receipt print area opening tag not found');
  if (panelAt < 0) throw new Error('receipt-revisions panel not found');
  const between = html.slice(paOpen, panelAt);
  const opens = (between.match(/<div\b/g) || []).length;
  const closes = (between.match(/<\/div>/g) || []).length;
  ok('the history panel sits OUTSIDE the printed receipt, as a sibling',
    panelAt > paOpen && opens === closes, 'divs opened ' + opens + ', closed ' + closes);
  ok('nothing appends into the printed receipt after it is built',
    !/receipt-print-area'\)\.innerHTML/.test(html));
  ok('the history is only fetched past Rev 1 and only for an admin',
    /if \(revNum > 1 && isStaff\) _loadReceiptRevisions\(id\)/.test(html));
  const loadA = html.indexOf('async function _loadReceiptRevisions(id) {');
  const loadB = html.indexOf('\n}', html.indexOf('never block or bury the receipt', loadA));
  if (loadA < 0 || loadB < loadA) throw new Error('_loadReceiptRevisions bounds not found');
  const loadSrc = html.slice(loadA, loadB);
  ok('a late history response cannot land under a different receipt',
    /Number\(_currentReceiptId\) !== Number\(id\)/.test(loadSrc));
  ok('a failed history fetch never replaces the receipt with an error', /catch \(e\) \{/.test(loadSrc) && !/toast\(/.test(loadSrc));
  // Each free-text field named individually. A single "does esc( appear anywhere" check
  // stays green when escaping is dropped from ONE field, which is how this kind of hole
  // actually gets made. The reason and the reference are typed by a human, and the editor's
  // name comes from the users table — all three reach innerHTML.
  ok('the correction reason is escaped', /esc\(r\.reason \|\|/.test(loadSrc), loadSrc.match(/r\.reason[^;]*/) || '');
  ok('the reference number is escaped', /esc\(r\.reference_number \|\|/.test(loadSrc));
  ok('the payment mode is escaped', /esc\(mode \?/.test(loadSrc));
  ok('the editor name is escaped', /esc\(who\)/.test(loadSrc));
  ok('the paid date is escaped', /esc\(String\(r\.paid_date/.test(loadSrc));
  ok('the history says it is not part of the printed receipt',
    /Not shown on the printed receipt or the PDF/.test(loadSrc));

  // ── PAYMENT HISTORY ROWS ARE UNCHANGED ────────────────────────────────────────
  // Edit belongs on the document being corrected. The rows must not have grown one, and
  // Delete must still be unreachable.
  const rowsA = html.indexOf("const hiTb = document.querySelector('#fees-history tbody');");
  const rowsB = html.indexOf('function _histRow(id)');
  if (rowsA < 0 || rowsB < rowsA) throw new Error('payment history row bounds not found');
  // Comments stripped first. Both of these regions DISCUSS the functions in prose — the
  // history block explains where Edit lives now and why Delete stays off the UI — and a raw
  // scan matches that prose and reports a button that does not exist.
  const rowsSrc = stripComments(html.slice(rowsA, rowsB));
  ok('the payment history rows offer no Edit button', !/openEditPaymentModal/.test(rowsSrc), rowsSrc.length + ' chars scanned');
  ok('confirmDeletePayment is still unreachable',
    (stripComments(html).match(/confirmDeletePayment\(/g) || []).length === 1,
    'expected only its own definition, found ' + (stripComments(html).match(/confirmDeletePayment\(/g) || []).length);

  // ── THE MODAL ROUND TRIP ──────────────────────────────────────────────────────
  ok('Edit hands the open receipt to the form',
    /openEditPaymentModal\(backTo, i, function\(\)\{ openReceiptByInstallmentId\(backTo\); \}\)/.test(html));
  ok('Edit re-checks the cancelled state against stale modal data',
    /editReceiptFromModal[\s\S]{0,900}?Number\(i\.is_cancelled\) === 1/.test(html));
  ok('Edit re-checks the refunded state', /editReceiptFromModal[\s\S]{0,1200}?Number\(i\.is_refunded\) === 1/.test(html));
  ok('the form falls back to _histRow when no row is passed',
    /const i = row \|\| _histRow\(id\)/.test(formSrc));

  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
