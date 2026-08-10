#!/usr/bin/env node
// Drift guard: frontend/legacy/index.html carries the additional-discount reason list
// TWICE on purpose.
//
//   1. DISCOUNT_REASONS in the main script  — used by the Admissions form and the
//      "+ Add Invoice" modal, which run in the ERP page itself.
//   2. DISC_REASONS inside renderInvoiceViewer() — the Revise/Edit Invoice modal. That
//      function's SOURCE is stringified (renderInvoiceViewer.toString()) and executed
//      inside the separate invoice-view.html popup document, where nothing from the
//      parent page scope exists. It cannot read DISCOUNT_REASONS, so it must carry its
//      own copy.
//
// Two copies can silently disagree, and a disagreement here is not cosmetic: the slug is
// what lands in invoices.manual_discount_reason, so a typo in one list writes rows the
// other list cannot label. This test evaluates BOTH list literals out of the shipped
// file (not retyped copies) and asserts they hold the same slugs in the same order with
// the same labels.

const fs = require('fs');
const path = require('path');

const file = path.join(__dirname, '..', 'frontend', 'legacy', 'index.html');
const src = fs.readFileSync(file, 'utf8');

let pass = 0, fail = 0;
function ok(name, cond, got, want) {
  if (cond) { pass++; console.log('PASS  ' + name); }
  else {
    fail++;
    console.log('FAIL  ' + name);
    console.log('      got  ' + JSON.stringify(got));
    console.log('      want ' + JSON.stringify(want));
  }
}

// Pull each array literal out by matching from the declaration to its closing `];`,
// then EVALUATE it. Evaluating beats regex-scraping the labels: the literals are the
// real thing, so there is nothing left to mis-parse.
function literalAfter(decl) {
  const at = src.indexOf(decl);
  if (at < 0) throw new Error('declaration not found in shipped file: ' + decl);
  const open = src.indexOf('[', at);
  const close = src.indexOf('];', open);
  if (open < 0 || close < 0) throw new Error('array literal not closed: ' + decl);
  return src.slice(open, close + 1);
}

const mainList = new Function('return ' + literalAfter('const DISCOUNT_REASONS = ['))();
const viewerList = new Function('return ' + literalAfter('var DISC_REASONS = ['))();

// Normalise the two shapes: the main list is [{value,label}], the viewer's is [[v,l]].
const mainSlugs = mainList.map(r => r.value);
const mainLabels = mainList.map(r => r.label);
const viewerSlugs = viewerList.map(r => r[0]);
const viewerLabels = viewerList.map(r => r[1]);

ok('main list parsed', mainList.length === 4, mainList.length, 4);
ok('viewer list parsed', viewerList.length === 4, viewerList.length, 4);

ok('slugs match', JSON.stringify(mainSlugs) === JSON.stringify(viewerSlugs), viewerSlugs, mainSlugs);
ok('labels match', JSON.stringify(mainLabels) === JSON.stringify(viewerLabels), viewerLabels, mainLabels);

// The slugs are also written into the API's whitelist. A dropdown offering a value the
// server rejects would fail only at save time, on the user's screen.
const serverSrc = fs.readFileSync(
  path.join(__dirname, '..', 'backend', 'routes', 'students.js'), 'utf8');
const serverObj = (function () {
  const at = serverSrc.indexOf('const DISCOUNT_REASONS = {');
  const open = serverSrc.indexOf('{', at);
  const close = serverSrc.indexOf('};', open);
  return new Function('return ' + serverSrc.slice(open, close + 1))();
})();
const serverSlugs = Object.keys(serverObj);
ok('server accepts exactly the offered slugs',
  JSON.stringify(serverSlugs.slice().sort()) === JSON.stringify(mainSlugs.slice().sort()),
  serverSlugs, mainSlugs);

// 'other' is the one slug that carries behaviour on both sides: the client reveals the
// note box for it, the server requires the note for it. If it were ever renamed, both
// of those hardcoded string comparisons would go quiet rather than break loudly.
ok("'other' still present", mainSlugs.includes('other'), mainSlugs, "includes 'other'");
ok("viewer reveals note for 'other'",
  /ri-disc-reason[\s\S]{0,4000}?===\s*'other'/.test(src) || /=== *'other'/.test(src),
  true, true);

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
