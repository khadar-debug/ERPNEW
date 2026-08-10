#!/usr/bin/env node
// Guards email + phone validation on the three ways a student record gets created:
// New Admission, Convert Lead → Admission, and Add/Edit Student.
//
// What was wrong: none of the three checked anything. saveAdmissionAPI()'s only identity
// test was `if (!name || !email)` — present, not valid. Lead #51 was saved with
// "sanvisinha098@gmail": no TLD, no inbox. A human noticed and the student record carries
// the correct .com, but nothing in the software would have stopped it, and an unreachable
// address on a fee-paying student stays invisible until a receipt fails to arrive.
//
// The hard part is not the regex. It is that a matching email is sometimes CORRECT.
// POST /students deliberately reuses the users row when the email matches, and that reuse
// is how "Add Course & Raise Invoice" hangs a second invoice on one student instead of
// creating a twin. So the check has to be able to tell "this is the same person adding a
// course" from "somebody typed an existing address into a blank admission form". Three
// groups of assertions below exist only to pin that distinction down; each one, if it
// regresses, blocks a legitimate save rather than letting a bad one through — which is the
// failure mode this project has already shipped twice.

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

// Take a function from its declaration to the line holding the lone closing brace, so the
// thing tested is the thing that ships. Comments are stripped, because an earlier suite in
// this project passed a route whose only match was inside a comment describing its removal.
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

const saveAdm   = stripComments(extractFn(html, 'saveAdmissionAPI'));
const saveStu   = stripComments(extractFn(html, 'saveStudentAPI'));
const clash     = stripComments(extractFn(html, 'confirmIdentityClash'));
const fmtFnSrc  = extractFn(html, 'identityFormatError');
const normFnSrc = extractFn(html, 'normalizeMobile');

// ── The validators are EXECUTED, not pattern-matched ────────────────────────────
// A regex assertion proves the characters are present. Running the function proves it
// rejects "sanvisinha098@gmail", which is the actual requirement.
const reSrc = (html.match(/^const IDENTITY_EMAIL_RE = .*$/m) || [''])[0]
  + '\n' + (html.match(/^const IDENTITY_PHONE_RE = .*$/m) || [''])[0];
const { identityFormatError, normalizeMobile } = new Function(
  reSrc + '\n' + normFnSrc + '\n' + fmtFnSrc
  + '\nreturn { identityFormatError, normalizeMobile };')();

const rejects = (email, phone, opts) => !!identityFormatError(email, phone, opts);

ok('both identity regexes are defined at module scope',
  /^const IDENTITY_EMAIL_RE = /m.test(html) && /^const IDENTITY_PHONE_RE = /m.test(html), reSrc);

// The exact address that got into lead #51. A TLD-less domain is the failure that started
// this, so it is asserted by value rather than by shape.
ok('the real bad address "sanvisinha098@gmail" is rejected',
  rejects('sanvisinha098@gmail', '', { emailRequired: true }),
  'a domain with no dot must not pass — this is the address lead #51 was saved with');
ok('its corrected form "sanvisinha098@gmail.com" is accepted',
  !rejects('sanvisinha098@gmail.com', ''), 'the fix must not reject the valid version');
ok('a single-letter TLD is rejected',
  rejects('a@b.c', '', { emailRequired: true }),
  'the old regex was /\\.[^\\s@]+$/, which accepted this');
ok('other malformed addresses are rejected',
  ['no-at-sign', '@gmail.com', 'a@.com', 'a b@c.com', 'a@b..'].every(e => rejects(e, '', { emailRequired: true })));
ok('the auto-generated @rooman.local login still passes',
  !rejects('stu.9876543210@rooman.local', ''),
  'POST /students invents this address when none is given; rejecting it would break that path');
ok('a dotted Gmail address still passes',
  !rejects('vishal.ds.rymec@gmail.com', ''), 'dots are legal and 29 live students use Gmail');

// Every one of the 29 student and 21 lead phone numbers on file is exactly 10 bare digits
// starting 6-9, so this is strict without rejecting anything real.
ok('a valid 10-digit mobile passes',
  ['6303144269', '7093365129', '8050463948', '9071081346'].every(p => !rejects('a@b.com', p)));
ok('numbers that are the wrong length or start below 6 are rejected',
  ['12345', '5876543210', '987654321', '98765432100', '1234567890'].every(p => rejects('a@b.com', p)),
  'a truncated or landline number becomes an unreachable contact nobody notices');
ok('a blank phone still passes — phone is optional throughout the app',
  !rejects('a@b.com', ''), 'making phone mandatory here would block saves that work today');
ok('email is only required when the caller says so',
  rejects('', '9876543210', { emailRequired: true }) && !rejects('', '9876543210'),
  'New Admission requires email; Edit Student does not');

// ── Normalisation: the duplicate check compares digits, so storage must be digits ──
// One row stored as "+919876543210" would never match its own twin typed without the
// prefix, so the duplicate lookup would quietly stop working for that person.
ok('+91, leading 0, spaces and dashes are all stripped to the bare 10 digits',
  ['+91 98765 43210', '098765 43210', '98765-43210', '+919876543210', '919876543210']
    .every(v => normalizeMobile(v) === '9876543210'), normFnSrc);
ok('a stacked-prefix 13-digit number is NOT silently mangled',
  normalizeMobile('0919876543210') === '0919876543210'
    && rejects('a@b.com', '0919876543210'),
  'it must fail the format check and ask the admin to retype, not guess which digits were noise');

// ── New Admission + Convert Lead (both land in saveAdmissionAPI) ────────────────
ok('saveAdmissionAPI checks the format',
  /identityFormatError\(email, phone/.test(saveAdm), saveAdm.slice(0, 400));
ok('saveAdmissionAPI checks for an existing email/phone',
  /confirmIdentityClash\(email, phone\)/.test(saveAdm));
ok("the parent's number is format-checked too",
  /identityFormatError\('', parent_phone\)/.test(saveAdm));
// Convert Lead → Admission is a SECOND caller of the same checks, not a third code path:
// it prefills adm-name / adm-phone / adm-email from the lead and returns, leaving the user
// to press Save Admission. Assert that literally — if it ever grows its own POST it would
// bypass everything above, and lead #51's "sanvisinha098@gmail" is proof that leads are
// where the bad data actually comes from.
const convert = stripComments(extractFn(html, 'convertLeadToAdmission'));
ok('Convert Lead has no save path of its own',
  !/api\('POST', '\/students'/.test(convert) && /openAdmissionModal\(\)/.test(convert),
  'it must prefill the shared admission form, not post directly');
ok('only the two guarded functions post a new student',
  (html.match(/api\('POST', '\/students',/g) || []).length === 2
    && /api\('POST', '\/students',/.test(saveAdm) && /api\('POST', '\/students',/.test(saveStu),
  'a third caller would be an unchecked way in');
ok('Convert Lead leaves the modal in New Admission mode, so the checks run',
  !/_setAdmMode\(/.test(convert)
    && /_setAdmMode\('new'\)/.test(stripComments(extractFn(html, 'openAdmissionModal'))),
  "if convert ever switched to add-invoice mode the checks would be skipped on the one "
  + 'path that most needs them');

// ── THE ONE THAT MATTERS: Add Course must stay exempt ───────────────────────────
// _setAdmMode() HIDES the name/phone/email rows in add-invoice mode, so those values were
// never typed — openAddInvoice() read them off the existing student's own record. Checking
// them asks "is this email taken?" about the student we are deliberately attaching to, and
// the answer is always yes. If this gate regresses, adding a second course becomes
// impossible and Vishal Prajapati cannot be billed at all, because his real stored number
// fails the mobile check.
ok('the identity checks are SKIPPED when adding a course to an existing student',
  /if \(_admMode !== 'add-invoice'\) \{[\s\S]{0,900}?confirmIdentityClash\(email, phone\)/.test(saveAdm),
  'both checks must sit inside the _admMode !== add-invoice branch');
ok('add-invoice mode really does hide the identity fields',
  /adm-row-name-phone[\s\S]{0,200}?addInv \? 'none' : ''/.test(stripComments(extractFn(html, '_setAdmMode'))),
  'if these fields become editable in add-invoice mode, the exemption above needs revisiting');

// ── Add / Edit Student ──────────────────────────────────────────────────────────
ok('saveStudentAPI checks the format',
  /identityFormatError\(email, phone, \{ emailRequired: !editId \}\)/.test(saveStu));
ok('saveStudentAPI checks for an existing email/phone',
  /confirmIdentityClash\(email, phone, \{ excludeStudentId: editId \|\| null \}\)/.test(saveStu),
  'excludeStudentId is what stops an edit reporting the student against themselves');
ok('the guardian email uses the shared regex, not a private copy',
  /IDENTITY_EMAIL_RE\.test\(guardian_email\)/.test(saveStu)
    && !/\/\^\[\^\\s@\]\+@\[\^\\s@\]\+\\\.\[\^\\s@\]\+\$\/\.test\(guardian_email\)/.test(saveStu),
  'the old local copy accepted "x@gmail"; two regexes would drift apart');

// ── The clash handler: block on email, only warn on phone ───────────────────────
ok('an email clash cannot be dismissed',
  /email_match[\s\S]{0,1400}?alertOnly: true[\s\S]{0,200}?return false/.test(clash),
  'alertOnly hides Cancel, and the function must return false so the save stops');
ok('a phone clash CAN be dismissed',
  /phone_matches[\s\S]{0,600}?return await uiConfirm\(/.test(clash)
    && !/phone_matches[\s\S]{0,600}?alertOnly/.test(clash),
  'siblings and parents share numbers — blocking on phone would refuse real admissions');
ok('an email belonging to a non-student account is called out separately',
  /non_student_role/.test(clash),
  'sapna@rooman.net is a live coordinator login and also lead #2; converting it would '
  + 'attach a student admission to a staff account');
ok('a failed lookup lets the save proceed',
  /catch \(err\) \{\s*return true;/.test(clash),
  'this check is a convenience — the UNIQUE index on users.email is the real guard. A '
  + 'network blip must not make admissions unsaveable.');

// ── Backend ─────────────────────────────────────────────────────────────────────
const iLookup = students.indexOf("router.get('/lookup-identity'");
const iById = students.indexOf("router.get('/:id'");
ok('GET /students/lookup-identity exists', iLookup >= 0);
ok('it is registered BEFORE GET /:id',
  iLookup >= 0 && iById >= 0 && iLookup < iById,
  "Express matches in order; '/:id' would swallow 'lookup-identity', the query would "
  + 'return nothing, and the duplicate check would always report "no clash"');

const lookupSrc = students.slice(iLookup, iById);
ok('the lookup uses findUserByEmail, so Gmail dot/+tag variants are caught',
  /findUserByEmail\(email\)/.test(lookupSrc),
  'a bare LOWER(email)=LOWER(?) would miss vishaldsrymec@gmail.com against '
  + 'vishal.ds.rymec@gmail.com — the same inbox and the same person, and exactly what '
  + 'POST /students will reuse');
ok('an edit excludes the whole ACCOUNT, not just the one row',
  /excludeUserId/.test(lookupSrc) && /u\.id === excludeUserId/.test(lookupSrc),
  'one users row can own several students rows — Vishal Prajapati sits on 26 and 36, both '
  + 'on user 600. Excluding only the edited row leaves the sibling visible, so saving '
  + 'either Vishal would be refused.');
ok('the phone match also excludes by account',
  /COALESCE\(s\.user_id,0\) <> \?/.test(lookupSrc), lookupSrc);
ok('phones are compared as digits on the database side too',
  /REGEXP_REPLACE\(COALESCE\(s\.phone,''\), '\[\^0-9\]', '', 'g'\)/.test(lookupSrc),
  'so a stored "+91 98765 43210" still matches a typed "9876543210"');
ok('the lookup requires permission to view students',
  /router\.get\('\/lookup-identity', requirePerm\('view_students'\)/.test(students),
  'it reports names and email addresses, so it must not be readable by anyone logged in');

// ── Server-side format enforcement, which cannot be clicked past ────────────────
// Each validator chain is sliced out on its own before being tested. A plain
// /body\('phone'\)[\s\S]{0,300}?customSanitizer/ looks equivalent and is not: it happily
// runs past the end of the phone chain and matches parent_phone's sanitizer instead, so
// deleting the phone sanitizer left the assertion passing. Mutation testing caught that,
// and it is the second time this project has shipped an assertion that matched a
// neighbouring block rather than the one it named.
function validatorChain(field) {
  const i = students.indexOf("body('" + field + "')");
  if (i < 0) return '';
  const rest = students.slice(i + 1);
  const j = rest.indexOf("body('");
  return stripComments(j < 0 ? rest : rest.slice(0, j));
}
for (const field of ['phone', 'parent_phone']) {
  const chain = validatorChain(field);
  const label = field === 'phone' ? 'the phone' : "the parent's phone";
  ok('POST /students rejects a malformed value for ' + field,
    /matches\(\/\^\[6-9\]\\d\{9\}\$\/\)/.test(chain),
    chain || "body('" + field + "') not found");
  ok('POST /students normalises ' + label + ' before checking it',
    /customSanitizer[\s\S]{0,200}?replace\(\/\^\(\?:91\|0\)/.test(chain),
    'the sanitizer must run before the check, or "+91 98765 43210" is rejected as invalid');
  ok('the sanitizer for ' + field + ' comes BEFORE its matches() check',
    chain.indexOf('customSanitizer') >= 0
      && chain.indexOf('customSanitizer') < chain.indexOf('.matches('),
    'express-validator runs the chain in order; sanitising after the check does nothing');
}
ok('the email format check on POST is still there',
  /body\('email'\)[\s\S]{0,200}?isEmail\(\)/.test(students));
ok('gmail_remove_dots stays OFF',
  /gmail_remove_dots: false/.test(students),
  'turning it on rewrote the address BEFORE the returning-student lookup, so every dotted '
  + 'Gmail student spawned a duplicate record instead of a second invoice');

// ── Nothing above may undo what is already working ──────────────────────────────
ok('the returning-student reuse still happens',
  /reusedStudent = true/.test(students),
  'blocking duplicate emails outright would break Add Course & Raise Invoice');
ok('the duplicate-COURSE 409 still guards the same person twice on one course',
  /status\(409\)[\s\S]{0,200}?already enrolled in: /.test(students));
ok('the custom-installment check is still create-only',
  /if\s*\(\s*!editId\s*&&\s*fee_plan === 'custom'\s*\)/.test(saveStu),
  'the earlier batch-assignment fix must survive this change');

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
