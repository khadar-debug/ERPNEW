#!/usr/bin/env node
// Guards the "has the customer got this document?" rule.
//
// This rule is load-bearing: it is what will decide whether an edit is silent housekeeping or
// a correction that demands a reason, a revision number and a note to the student. Getting it
// wrong in the permissive direction means somebody quietly rewrites a document that is sitting
// in a customer's inbox, with nothing recorded.
//
// The single most important assertion in this file is that sent-ness is read PER INVOICE
// NUMBER and not per row. A reissue keeps the number and inserts a new row, so a Rev 2 created
// to correct an emailed Rev 1 has itself never been sent — and must still count as issued.
// A one-row check would pass every casual test and fail exactly there.
//
// Behaviour is tested against _sentBadge EXTRACTED from index.html, and the SQL/flow rules are
// asserted against the shipped backend source, because the thing that breaks those is someone
// simplifying an EXISTS into a column read, which no unit test would notice.

const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'frontend', 'legacy', 'index.html'), 'utf8');
const docSends = fs.readFileSync(path.join(root, 'backend', 'lib', 'doc-sends.js'), 'utf8');
const students = fs.readFileSync(path.join(root, 'backend', 'routes', 'students.js'), 'utf8');
const fees = fs.readFileSync(path.join(root, 'backend', 'routes', 'fees.js'), 'utf8');
const migration = fs.readFileSync(
  path.join(root, 'backend', 'migrations', '0007_track_document_sends.sql'), 'utf8');

let pass = 0, fail = 0;
function ok(name, cond, detail) {
  if (cond) { pass++; console.log('PASS  ' + name); }
  else { fail++; console.log('FAIL  ' + name + (detail ? '\n      ' + detail : '')); }
}

// Take a function from its declaration to the line holding the lone closing brace, so the
// thing tested is the thing that ships rather than a retyped copy.
function extractFn(src, name) {
  const lines = src.split('\n');
  const start = lines.findIndex(l => l.startsWith('function ' + name + '('));
  if (start < 0) throw new Error('not found: ' + name);
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i] === '}') return lines.slice(start, i + 1).join('\n');
  }
  throw new Error('no closing brace for ' + name);
}

const escSrc = html.split('\n').filter(l => l.startsWith('function esc(s)')).join('\n');
const sentBadge = new Function(escSrc + '\n' + extractFn(html, '_sentBadge')
  + '\nreturn _sentBadge;')();

// ── The three states ────────────────────────────────────────────────────────────
let h = sentBadge({ invoice_number: 'INV-2026-048', first_sent_at: null, number_sent: false });
ok('an untouched invoice reads as Not sent', /Not sent/.test(h), h);
ok('the Not-sent tooltip says corrections are free and silent',
  /without a revision number and without emailing/.test(h), h);

h = sentBadge({ invoice_number: 'INV-2026-013', revision: 2, first_sent_at: '2026-07-27 12:30:56',
  first_sent_to: 'asha@example.com', last_sent_at: '2026-07-27 12:30:56', send_count: 1 });
ok('a sent document reads as Sent with the date', /Sent 2026-07-27/.test(h), h);
ok('the tooltip names the recipient', h.indexOf('asha@example.com') >= 0, h);

// THE ONE THAT MATTERS. Rev 2 exists to correct the Rev 1 that went out, so it has never
// itself been emailed. If this ever reads "Not sent", somebody has replaced the per-number
// EXISTS with a per-row check and a customer's replacement invoice became silently editable.
h = sentBadge({ invoice_number: 'INV-2026-013', revision: 2, first_sent_at: null, number_sent: true });
ok('a fresh revision of an ALREADY-SENT number reads as Issued, not Not sent',
  /Issued/.test(h) && !/Not sent/.test(h), h);
ok('the Issued tooltip explains the customer holds a superseded copy',
  /superseded copy/.test(h) && /still a correction/.test(h), h);

// Postgres booleans can arrive as 't'/'true' through some drivers; a bare truthiness check on
// the string 'false' would read as sent, which is the dangerous direction.
ok("number_sent === 't' is treated as sent",
  /Issued/.test(sentBadge({ first_sent_at: null, number_sent: 't' })));
ok("number_sent === 'false' is NOT treated as sent",
  /Not sent/.test(sentBadge({ first_sent_at: null, number_sent: 'false' })),
  sentBadge({ first_sent_at: null, number_sent: 'false' }));

// ── The backfill sentinel must not be shown as if it were an address ────────────
h = sentBadge({ first_sent_at: '2026-07-27 12:03:25',
  first_sent_to: '(not recorded - sent before tracking existed)', send_count: 1 });
ok('a backfilled row does not claim to know the recipient',
  /recipient not recorded/.test(h) && !/to \(not recorded/.test(h), h);

// ── Diagnostics ────────────────────────────────────────────────────────────────
h = sentBadge({ first_sent_at: '2026-08-01 10:00:00', first_sent_to: 'a@b.com',
  last_sent_at: '2026-08-04 16:00:00', send_count: 5 });
ok('a repeatedly re-sent document says how many times', /sent 5 times/.test(h), h);
ok('a later re-send is reported separately from the first', /last sent 2026-08-04/.test(h), h);

// ── A hostile recipient must not break out of the title attribute ──────────────
h = sentBadge({ first_sent_at: '2026-08-04 10:00:00',
  first_sent_to: 'x"><script>alert(1)</script>@e.com', send_count: 1 });
ok('the recipient is escaped into the tooltip', h.indexOf('<script>alert(1)') < 0, h);

// ── An unpaid installment is not a document, so it gets no badge at all ────────
ok('unpaid installments are not badged in the profile schedule',
  /i\.status === 'paid' \? \(' ' \+ _sentBadge\(i\)\) : ''/.test(html),
  'the schedule table must not imply a missing send on a slot with no receipt');

// ── SOURCE RULES: the aggregate must stay an aggregate ─────────────────────────
ok('invoiceNumberSent queries by invoice_number, not by row id',
  /invoiceNumberSent[\s\S]{0,400}?WHERE invoice_number = \? AND first_sent_at IS NOT NULL/.test(docSends),
  'a per-row check here silently breaks the reissue case');
ok('the profile invoice list computes number_sent with EXISTS over the number',
  /EXISTS \(SELECT 1 FROM invoices x[\s\S]{0,200}?x\.invoice_number = inv\.invoice_number/.test(students));
ok('the All Invoices list computes number_sent with EXISTS over the number',
  /EXISTS \(SELECT 1 FROM invoices x[\s\S]{0,200}?x\.invoice_number = inv\.invoice_number/.test(fees));
ok('the receipt chain walk is bounded, so a cycle cannot hang a request',
  /seen\.size < \d+/.test(docSends),
  'cancels_installment_id has no constraint preventing a cycle');

// ── SOURCE RULES: stamping happens on delivery only, and is tagged ─────────────
const emailDocs = (function () {
  const at = students.indexOf("router.post('/email-docs'");
  if (at < 0) throw new Error('/email-docs route not found');
  const rest = students.slice(at);
  const next = rest.search(/\nrouter\.(get|post|put|delete)\(/);
  return (next < 0 ? rest : rest.slice(0, next)).replace(/^[ \t]*\/\/.*$/gm, '');
})();
ok('/email-docs stamps the documents it sent', /markDocumentSent\(/.test(emailDocs));
ok('/email-docs stamps ONLY when delivery succeeded',
  /if \(sent\) \{[\s\S]{0,300}?markDocumentSent/.test(emailDocs),
  'a failed send must leave the document a draft — nobody has seen it');
ok('/email-docs tags the send so Sent Mails can filter to documents',
  /module: 'invoice-receipt'/.test(emailDocs));
ok('a stamping failure cannot fail a mail that already went out',
  /try \{ await markDocumentSent[\s\S]{0,200}?catch/.test(emailDocs),
  'the email is already delivered at this point; throwing here would report a false failure');

// ── SOURCE RULES: the new lib must actually reach production ───────────────────
const deploy = fs.readFileSync(path.join(root, 'deploy-changes.sh'), 'utf8');
ok('lib/doc-sends.js has BOTH MAP rows (flat + nested copies)',
  /\nlib\/doc-sends\.js\tbackend\/lib\/doc-sends\.js/.test(deploy)
  && /\nbackend\/lib\/doc-sends\.js\tbackend\/lib\/doc-sends\.js/.test(deploy),
  'without both, routes/students.js throws MODULE_NOT_FOUND the first time Send is pressed');

// ── SOURCE RULES: the migration backfill must stay guarded and reversible ─────
// Count the guard in the STATEMENTS, not in the prose. The header explains the guard in
// English and the down: section is commented out, so matching the raw file finds mentions
// that are not code — the same mistake that made an earlier version of this suite pass a
// route whose only `notify.send` was in a comment describing its removal.
const migrationSql = migration.replace(/^\s*--.*$/gm, '');
ok('the backfill cannot overwrite a real send on a second run',
  (migrationSql.match(/WHERE first_sent_at IS NULL/g) || []).length === 2,
  'both UPDATEs must be guarded by first_sent_at IS NULL; found '
    + (migrationSql.match(/WHERE first_sent_at IS NULL/g) || []).length);
ok('only PAID installments with a receipt number were backfilled',
  /status = 'paid'[\s\S]{0,120}?receipt_number IS NOT NULL/.test(migration),
  'an unpaid slot is not a document and must stay NULL');
ok('the backfill is identifiable so it can be undone without touching real sends',
  /first_sent_to = '\(not recorded - sent before tracking existed\)'/.test(migration));

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
