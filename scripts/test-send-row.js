#!/usr/bin/env node
// Behavioural test for _renderSendRow(), the "Send to student" block on the student
// profile. It is run against the function EXTRACTED FROM index.html, not a retyped copy,
// so the thing tested is the thing that ships.
//
// What matters here is which documents the block offers and which it refuses to offer.
// Getting that wrong is not a cosmetic bug: offering a cancelled invoice would let an
// admin email a customer a document that has been superseded, contradicting the live one
// they already hold.

const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'legacy', 'index.html'), 'utf8');

// Take the function from its declaration to the line holding the lone closing brace.
function extractFn(name) {
  const lines = src.split('\n');
  const start = lines.findIndex(l => l.startsWith('function ' + name + '('));
  if (start < 0) throw new Error('not found: ' + name);
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i] === '}') return lines.slice(start, i + 1).join('\n');
  }
  throw new Error('no closing brace for ' + name);
}

// esc() and fmt() are the real ones from the page, for the same reason.
const helpers = src.split('\n').filter(l =>
  l.startsWith('function fmt(n)') || l.startsWith('function esc(s)')).join('\n');

const renderSendRow = new Function(helpers + '\n' + extractFn('_renderSendRow')
  + '\nreturn _renderSendRow;')();

let pass = 0, fail = 0;
function ok(name, cond, detail) {
  if (cond) { pass++; console.log('PASS  ' + name); }
  else { fail++; console.log('FAIL  ' + name + (detail ? '\n      ' + detail : '')); }
}

// ── A normal student: real inbox, one invoice, one paid installment ──────────
const normal = {
  id: 1, name: 'Asha R', user_email: 'asha@example.com', parent_email: '',
  invoices: [{ invoice_number: 'INV-2026-001', revision: 1, total: 30000, invoice_date: '2026-08-01', is_cancelled: 0 }],
  installments: [{ id: 11, receipt_number: 'REC-2026-005', amount: 10000, paid_date: '2026-08-02', status: 'paid', is_cancelled: 0 }]
};
let h = renderSendRow([normal], normal);
ok('offers the live invoice', h.indexOf('INV-2026-001') >= 0);
ok('offers the paid receipt', h.indexOf('REC-2026-005') >= 0);
ok('no button is disabled for a student with a real inbox', h.indexOf('disabled') < 0, h);
ok('names the destination address', h.indexOf('asha@example.com') >= 0);

// ── Cancelled invoice + voided receipt must NOT be offered ──────────────────
const withVoids = {
  id: 2, name: 'Bhavan', user_email: 'b@example.com', parent_email: '',
  invoices: [
    { invoice_number: 'INV-2026-010', revision: 2, total: 25000, invoice_date: '2026-08-03', is_cancelled: 0 },
    { invoice_number: 'INV-2026-010', revision: 1, total: 30000, invoice_date: '2026-08-01', is_cancelled: 1 },
    { invoice_number: 'INV-2026-009', revision: 1, total: 5000, invoice_date: '2026-07-01', is_cancelled: 1 }
  ],
  installments: [
    { id: 21, receipt_number: 'REC-2026-020', amount: 8000, paid_date: '2026-08-04', status: 'paid', is_cancelled: 0 },
    { id: 22, receipt_number: 'REC-2026-019', amount: 9000, paid_date: '2026-08-02', status: 'paid', is_cancelled: 1 },
    { id: 23, receipt_number: null, amount: 8000, due_date: '2026-09-04', status: 'pending', is_cancelled: 0 }
  ]
};
h = renderSendRow([withVoids], withVoids);
ok('offers the surviving revision of a reissued invoice', h.indexOf('INV-2026-010') >= 0);
ok('does NOT offer a fully cancelled invoice', h.indexOf('INV-2026-009') < 0);
ok('offers the live receipt', h.indexOf('REC-2026-020') >= 0);
ok('does NOT offer a voided receipt', h.indexOf('REC-2026-019') < 0);
ok('does not offer an unpaid installment as a receipt',
  (h.match(/sv-send-rcpt-pick[\s\S]*?<\/select>/) || [''])[0].split('<option').length === 2);
// The reissued number appears once, not twice — the cancelled revision was skipped by the
// number-dedupe, and the live one kept.
// Count OPTIONS, not mentions: each option names the number twice (once in value=, once
// as the visible label), so matching the bare number would always find two.
ok('a reissued invoice is offered as exactly one option',
  (h.match(/<option value="INV-2026-010"/g) || []).length === 1,
  'options: ' + (h.match(/<option value="INV-2026-010"/g) || []).length);
ok('the option kept is the surviving revision, not the cancelled one',
  /<option value="INV-2026-010">INV-2026-010 \(Rev 2\)/.test(h),
  (h.match(/<option value="INV-2026-010">[^<]*/) || [''])[0]);

// ── No inbox, no guardian: nothing can be sent ──────────────────────────────
const noEmail = {
  id: 3, name: 'Chetan', user_email: 'stu.9876543210@rooman.local', parent_email: '',
  invoices: [{ invoice_number: 'INV-2026-030', revision: 1, total: 12000, invoice_date: '2026-08-01', is_cancelled: 0 }],
  installments: []
};
h = renderSendRow([noEmail], noEmail);
ok('warns that the placeholder login has no inbox', /no inbox/i.test(h));
ok('disables the credentials button when there is nowhere to send',
  /id="sv-send-cred" disabled/.test(h), h.slice(h.indexOf('sv-send-cred') - 60, h.indexOf('sv-send-cred') + 60));
ok('disables the invoice button for a placeholder address',
  /id="sv-send-inv" disabled/.test(h));

// ── No inbox BUT a guardian: credentials can still go out ───────────────────
const guardianOnly = Object.assign({}, noEmail, { parent_email: 'parent@example.com' });
h = renderSendRow([guardianOnly], guardianOnly);
ok('credentials stay available when only a guardian has an inbox',
  !/id="sv-send-cred" disabled/.test(h));
ok('the invoice still cannot be sent to a guardian',
  /id="sv-send-inv" disabled/.test(h),
  'email-docs delivers to the student address only, so this must stay disabled');
ok('names the guardian address', h.indexOf('parent@example.com') >= 0);

// ── Several course records: documents from all of them are offered ──────────
const recA = { id: 4, name: 'Divya', user_email: 'd@example.com', parent_email: '',
  invoices: [{ invoice_number: 'INV-A', revision: 1, total: 1000, invoice_date: '2026-01-01', is_cancelled: 0 }],
  installments: [] };
const recB = { id: 5, name: 'Divya', user_email: 'd@example.com', parent_email: '',
  invoices: [{ invoice_number: 'INV-B', revision: 1, total: 2000, invoice_date: '2026-02-01', is_cancelled: 0 }],
  installments: [{ id: 51, receipt_number: 'REC-B', amount: 2000, paid_date: '2026-02-02', status: 'paid', is_cancelled: 0 }] };
h = renderSendRow([recA, recB], recA);
ok('offers invoices from every course record',
  h.indexOf('INV-A') >= 0 && h.indexOf('INV-B') >= 0);
ok('offers receipts from every course record', h.indexOf('REC-B') >= 0);

// ── Nothing billed yet ──────────────────────────────────────────────────────
const bare = { id: 6, name: 'Eshan', user_email: 'e@example.com', parent_email: '', invoices: [], installments: [] };
h = renderSendRow([bare], bare);
ok('says so plainly when there is no invoice yet', /No invoice to send yet/i.test(h));
ok('says so plainly when there is no receipt yet', /No receipt to send yet/i.test(h));
ok('credentials can still be sent before any invoice exists',
  !/id="sv-send-cred" disabled/.test(h));

// ── A name or address containing HTML must not break the markup ─────────────
const nasty = { id: 7, name: 'X', user_email: 'a"><script>alert(1)</script>@example.com',
  parent_email: '', invoices: [], installments: [] };
h = renderSendRow([nasty], nasty);
ok('escapes the address into the markup', h.indexOf('<script>alert(1)') < 0, h);

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
