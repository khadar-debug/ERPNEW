#!/usr/bin/env node
// Guards "Add Course & Raise Invoice" against offering a course the student already holds.
//
// Khadar Basha holds CCNA and CCNP-ENCOR on INV-2026-049. The course list offered both
// again, freely tickable. POST /students does reject it with 409 "This student is already
// enrolled in: CCNA", so nothing could actually be double-billed — but only after the whole
// form was filled in, a fee plan chosen, a discount set and the button pressed.
//
// The subtle part is ORDER, not markup. The admission modal is shared: it is the New
// Admission form AND the add-a-course form. openAdmissionModal() resets it, so anything
// describing the existing student has to be assigned AFTER that reset, not before. The
// original code set _admInvoiceStudent before the reset and got away with it only because
// the reset did not clear it. Two of the assertions below pin that ordering down, because
// getting it wrong fails silently: the greying just does not happen, or the banner naming
// the student vanishes.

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

function extractFn(src, name) {
  const lines = src.split('\n');
  const start = lines.findIndex(l => l.startsWith('async function ' + name + '(')
    || l.startsWith('function ' + name + '('));
  if (start < 0) throw new Error('not found: ' + name);
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i] === '}') return lines.slice(start, i + 1).join('\n');
  }
  throw new Error('no closing brace for ' + name);
}
const stripComments = s => s.replace(/^[ \t]*\/\/.*$/gm, '');

const render = stripComments(extractFn(html, 'renderAdmCourses'));
const openAdd = stripComments(extractFn(html, 'openAddInvoice'));
const openAdm = stripComments(extractFn(html, 'openAdmissionModal'));
const items = stripComments(extractFn(html, 'getAdmCourseItems'));
const setMode = stripComments(extractFn(html, '_setAdmMode'));

// ── The list must know what the student already holds ───────────────────────────
ok('the course list is built against the enrolled names',
  /_admEnrolledNames/.test(render),
  'renderAdmCourses knew nothing about the student, so every course looked available');
ok('names are compared case- and whitespace-insensitively',
  /_admEnrolledNames[\s\S]{0,200}?\.trim\(\)\.toLowerCase\(\)/.test(render)
  && /co\.name[\s\S]{0,60}?\.trim\(\)\.toLowerCase\(\)/.test(render),
  "'CCNA ' and 'ccna' are the same course");
ok('a held course is disabled',
  /held \?[^\n]*disabled/.test(render), render);
ok('a held course is labelled, not silently dead',
  /Already enrolled/.test(render), render);

// A pre-tick would be worse than the original bug: getAdmCourseItems() reads :checked, so
// the held course would be summed into the fee, written into course_items, and THEN 409'd.
ok('a held course is NOT pre-ticked',
  !/held \?[^\n]*\bchecked\b/.test(render),
  'a ticked enrolled course would inflate the Course Fee and poison course_items');
ok('the fee/course payload still comes only from ticked boxes',
  /adm-course-chk:checked/.test(items), items);

// ── ORDER: the reset happens first, so the state must be set after it ───────────
ok('openAdmissionModal clears the enrolled list',
  /_admEnrolledNames = \[\]/.test(openAdm),
  'without this, a previous Add Course greys out courses on a brand-new admission');
ok('openAdmissionModal clears the existing-student reference',
  /_admInvoiceStudent = null/.test(openAdm), openAdm);

const iReset = openAdd.indexOf('await openAdmissionModal()');
const iEnrolled = openAdd.indexOf('_admEnrolledNames =');
const iStudent = openAdd.indexOf('_admInvoiceStudent =');
ok('openAddInvoice sets the enrolled list AFTER the modal reset',
  iReset >= 0 && iEnrolled > iReset,
  'set before the reset it would be wiped and nothing would be greyed out');
ok('openAddInvoice sets the student reference AFTER the modal reset',
  iReset >= 0 && iStudent > iReset,
  'set before the reset the banner naming the student would disappear');
ok('the banner still names the existing student',
  /_admInvoiceStudent[\s\S]{0,300}?Adding a new course for/.test(setMode), setMode);

// The centre cascade is what normally redraws the list. When the record has no centre it
// never runs, so the markers would never be applied on that path.
ok('the list is drawn even when the student has no centre',
  /\} else \{[\s\S]{0,300}?renderAdmCourses\(\);/.test(openAdd), openAdd);

// ── The server-side guard is the real protection and must stay ──────────────────
ok('POST /students still rejects a duplicate enrolment with 409',
  /status\(409\)[\s\S]{0,200}?already enrolled in: /.test(students),
  'the UI marker is a courtesy; this is the guard that cannot be clicked past');
ok('the duplicate check reads courses from the invoices, not from batch_id',
  /const prior = await db\.prepare\([\s\S]{0,200}?inv\.course_name, inv\.course_items/.test(students),
  'batch_id is not a reliable course indicator for a multi-course student');

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
