#!/usr/bin/env node
// FUNCTIONAL verification of the Edit Invoice course block, against REAL invoice rows.
//
// test-invoice-edit-course-plan.js feeds courseLines() the shapes I believe exist in live
// data. This file feeds it the shapes that ACTUALLY exist — every invoice row in the
// database — because "handles the cases I thought of" and "handles the data we have" are
// different claims, and only the second one decides whether the form opens for an admin.
//
// STRICTLY READ-ONLY: one SELECT, no writes, no schema access. Safe against the shared
// database, unlike verify-no-plan-no-invoice.js which refuses to run outside localhost.
//
// Run: node scripts/verify-invoice-course-lines.js

const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'frontend', 'legacy', 'index.html'), 'utf8');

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

// The shipped function, not a copy of it.
const courseLines = new Function('"use strict";'
  + extractFn(html, 'splitCourseName') + '\n'
  + extractFn(html, 'courseLines') + '\n'
  + 'return courseLines;')();

// The shipped server-side gate, so the second half of the round trip is the real one too.
const students = fs.readFileSync(path.join(root, 'backend', 'routes', 'students.js'), 'utf8');
const validateCourseItems = new Function('"use strict";'
  + extractFn(students, 'validateCourseItems') + '\n'
  + 'return validateCourseItems;')();

(async () => {
  const { initDb, db } = require('../backend/database');
  await initDb();

  const rows = await db.prepare(
    `SELECT id, invoice_number, revision, is_cancelled, course_name, course_items, base_fee, total
       FROM invoices ORDER BY id`
  ).all();

  console.log(rows.length + ' invoice rows read\n');

  let threw = 0, empty = 0, wrongTotal = 0, itemised = 0, notItemised = 0, multi = 0, rejected = 0;
  const examples = [];

  for (const r of rows) {
    let out;
    try { out = courseLines(r); }
    catch (e) { threw++; console.log('THREW  ' + r.invoice_number + ': ' + e.message); continue; }

    if (!out || !Array.isArray(out.lines) || out.lines.length === 0) {
      empty++; console.log('EMPTY  ' + r.invoice_number + ' course_name=' + JSON.stringify(r.course_name));
      continue;
    }
    // The total on screen must be the fee the invoice RECORDED. If this ever differs, opening
    // Edit Invoice would show the student owing something other than what they owe.
    if (Math.round(out.total) !== Math.round(Number(r.base_fee) || 0)) {
      wrongTotal++;
      console.log('TOTAL  ' + r.invoice_number + ' shows ' + out.total + ' but base_fee is ' + r.base_fee);
    }
    if (out.itemised) itemised++; else notItemised++;
    // ROUND TRIP: an admin who opens Edit Invoice and saves without touching a fee sends the
    // fees exactly as courseLines() rendered them. The server must accept that for every
    // invoice in the database — if it ever refuses one, Save is broken on a real record even
    // though nothing was changed. Cheap to check here and impossible to reason about, because
    // the name comparison depends on how each side happens to normalise the stored strings.
    if (out.itemised) {
      let orig = null;
      try {
        orig = r.course_items
          ? (typeof r.course_items === 'string' ? JSON.parse(r.course_items) : r.course_items)
          : null;
      } catch (e) { orig = null; }
      const v = validateCourseItems(out.lines.map(l => ({ name: l.name, fee: l.fee })), Number(r.base_fee) || 0, orig);
      if (v.error) {
        rejected++;
        console.log('REJECT ' + r.invoice_number + ' saving it untouched would 400: ' + v.error);
      }
    }
    if (out.lines.length > 1) {
      multi++;
      if (examples.length < 12) {
        examples.push(r.invoice_number + (Number(r.revision) > 1 ? ' Rev' + r.revision : '')
          + (Number(r.is_cancelled) === 1 ? ' [VOID]' : '')
          + '  base=' + r.base_fee + '  itemised=' + out.itemised + '  '
          + out.lines.map(l => l.name + '=' + (l.fee == null ? '?' : l.fee)).join(', '));
      }
    }
    // Where fees ARE known they must account for the whole base fee, or the itemised list
    // would silently show less than the invoice bills.
    if (out.itemised && out.lines.length > 1) {
      const sum = out.lines.reduce((s, l) => s + (Number(l.fee) || 0), 0);
      if (Math.round(sum) !== Math.round(Number(r.base_fee) || 0)) {
        console.log('SPLIT  ' + r.invoice_number + ' items add to ' + sum + ' but base_fee is ' + r.base_fee
          + ' \u2014 shown itemised, so the lines will not visibly reconcile to the total');
      }
    }
  }

  console.log('\nmulti-course invoices (' + multi + '):');
  examples.forEach(e => console.log('  ' + e));

  console.log('\nthrew: ' + threw + '   empty: ' + empty + '   wrong total: ' + wrongTotal
    + '   rejected on an untouched save: ' + rejected);
  console.log('itemised: ' + itemised + '   split unavailable: ' + notItemised);
  process.exit((threw || empty || wrongTotal || rejected) ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
