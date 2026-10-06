/**
 * Rooman ERP — Notification Service
 * WhatsApp: WATI (wati.io)
 * Email: Outlook / Office 365 SMTP
 */

const nodemailer = require('nodemailer');
const { db } = require('./database');
// Raw pool (NOT the request/transaction-scoped `db`): the Sent Mails log must be
// written on its own autocommit connection so it persists even when the calling
// request is inside a BEGIN/COMMIT block (invoice creation, user onboarding, …).
// Using the request's transaction client here loses the row — by the time this
// fire-and-forget insert runs, that client is often already committed/released.
const { pool } = require('./db-adapter');

// ─── CONFIG (set these in .env) ───────────────────────────────────────────────
const WATI_API_URL   = process.env.WATI_API_URL   || '';  // e.g. https://live-mt-server.wati.io/12345
const WATI_API_TOKEN = process.env.WATI_API_TOKEN  || '';  // Bearer token from WATI dashboard

// The server environment (.env, handed to the container by compose) is the ONLY source
// of the email settings. They are read once, here, at startup. app_settings used to hold
// a second copy that the Settings page showed, edited and tested, while every real send
// used these values; the two drifted apart and the page reported a working connection for
// an account the ERP was not using. Changing any of these needs the container recreated
// (`docker compose up -d --force-recreate`), because a plain restart keeps the old env.
const EMAIL_HOST      = process.env.EMAIL_HOST      || 'smtp.office365.com';
const EMAIL_PORT      = parseInt(process.env.EMAIL_PORT || '587');
const EMAIL_USER      = process.env.EMAIL_USER      || '';   // e.g. erp@rooman.net
const EMAIL_PASS      = process.env.EMAIL_PASS      || '';   // Outlook password or app password
const EMAIL_FROM_NAME = process.env.EMAIL_FROM_NAME || 'Rooman ERP';
const EMAIL_FROM      = process.env.EMAIL_FROM      || `"${EMAIL_FROM_NAME}" <${EMAIL_USER}>`;

// ─── EMAIL TRANSPORT ──────────────────────────────────────────────────────────
let transporter = null;
function getTransporter() {
  if (!EMAIL_USER || !EMAIL_PASS) return null;
  if (!transporter) {
    transporter = nodemailer.createTransport({
      host: EMAIL_HOST,
      port: EMAIL_PORT,
      secure: false,
      auth: { user: EMAIL_USER, pass: EMAIL_PASS },
      tls: { ciphers: 'SSLv3' }
    });
  }
  return transporter;
}

// What the Settings page shows. Never the password itself, only whether one is set.
function emailConfig() {
  return {
    EMAIL_HOST, EMAIL_PORT: String(EMAIL_PORT), EMAIL_USER, EMAIL_FROM_NAME,
    passSet: !!EMAIL_PASS, configured: !!(EMAIL_USER && EMAIL_PASS),
  };
}

// Logs in with the SAME transporter sendEmail() uses and sends nothing, so a passing
// test means real sends will authenticate too. Throws with the server's reason.
async function verifyEmail() {
  const t = getTransporter();
  if (!t) throw new Error('Email is not configured: EMAIL_USER and EMAIL_PASS are not set in the server .env');
  await t.verify();
  return { user: EMAIL_USER, host: EMAIL_HOST, port: EMAIL_PORT };
}

// Strips non-digits, drops a leading 0, and prepends the 91 country code to a bare 10-digit Indian mobile number.
function normalizePhone(phone) {
  let d = String(phone || '').replace(/\D/g, '').replace(/^0+/, '');
  if (d.length === 10) d = '91' + d;
  return d;
}

// ─── WHATSAPP via WATI ────────────────────────────────────────────────────────
// WATI rejects a template send if a parameter's `name` doesn't exactly match that
// template's own placeholder name (e.g. "name", not a generic "param1") — so the
// real per-template parameter names are looked up and cached rather than guessed.
let _watiTemplateCache = null;
let _watiTemplateCacheTime = 0;
async function getWatiTemplates() {
  const now = Date.now();
  if (!_watiTemplateCache || now - _watiTemplateCacheTime > 5 * 60 * 1000) {
    const res = await fetch(`${WATI_API_URL}/api/v1/getMessageTemplates?pageSize=200`, {
      headers: { 'Authorization': `Bearer ${WATI_API_TOKEN}` }
    });
    const data = await res.json();
    _watiTemplateCache = data.messageTemplates || [];
    _watiTemplateCacheTime = now;
  }
  return _watiTemplateCache;
}

async function getWatiTemplateParamNames(templateName) {
  const t = (await getWatiTemplates()).find(x => x.elementName === templateName);
  return t ? (t.customParams || []).map(p => p.paramName) : [];
}

// Meta-APPROVED WATI templates only — these deliver at any time, unlike session
// (free-text) messages which need the contact to have written in within 24h.
async function listWatiApprovedTemplates() {
  if (!WATI_API_URL || !WATI_API_TOKEN) return [];
  const all = await getWatiTemplates();
  return all
    .filter(t => String(t.status || '').toUpperCase() === 'APPROVED')
    .map(t => ({
      name: t.elementName,
      body: t.body || '',
      params: (t.customParams || []).map(p => p.paramName)
    }));
}

async function sendWhatsApp(phone, templateName, params = []) {
  if (!WATI_API_URL || !WATI_API_TOKEN) {
    console.log(`[WhatsApp SKIPPED] ${templateName} → ${phone} | params:`, params);
    return { skipped: true };
  }
  const cleanPhone = normalizePhone(phone);
  // params may be a positional array (mapped onto the template's real param
  // names) or an object of { paramName: value } pairs.
  let parameters;
  if (Array.isArray(params)) {
    const paramNames = await getWatiTemplateParamNames(templateName);
    parameters = params.map((v, i) => ({ name: paramNames[i] || String(i + 1), value: String(v) }));
  } else {
    parameters = Object.entries(params || {}).map(([name, value]) => ({ name, value: String(value) }));
  }
  const body = { template_name: templateName, broadcast_name: templateName, parameters };
  try {
    const res = await fetch(`${WATI_API_URL}/api/v1/sendTemplateMessage?whatsappNumber=${cleanPhone}`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${WATI_API_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const data = await res.json();
    // Same `ok` normalization as sendWhatsAppText so callers can verify honestly.
    const ok = data.result === true || data.result === 'success';
    console.log(`[WhatsApp template] ${templateName} → ${cleanPhone}: ok=${ok}`, data.info || data.errors || '');
    return { ...data, ok, info: data.info || data.message || (data.errors ? JSON.stringify(data.errors) : null) };
  } catch (e) {
    console.error(`[WhatsApp ERROR] ${templateName} → ${phone}:`, e.message);
    return { error: e.message, ok: false };
  }
}

// Free-text WhatsApp send — only works within WhatsApp's 24h customer-service window
// (i.e. the contact must have messaged this WATI number recently). Used for ad-hoc
// messages composed in the ERP UI, since those aren't Meta-approved templates.
async function sendWhatsAppText(phone, text) {
  if (!WATI_API_URL || !WATI_API_TOKEN) {
    console.log(`[WhatsApp SESSION SKIPPED] → ${phone}: ${text.slice(0, 50)}`);
    return { skipped: true };
  }
  const cleanPhone = normalizePhone(phone);
  try {
    const res = await fetch(`${WATI_API_URL}/api/v1/sendSessionMessage/${cleanPhone}?messageText=${encodeURIComponent(text)}`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${WATI_API_TOKEN}` }
    });
    const data = await res.json();
    // WATI signals success in `result` (true/false) — normalize to `ok` so all
    // callers can rely on one field. A false result means NOT delivered
    // (usually: no open 24h session with this contact).
    const ok = data.result === true || data.result === 'success';
    console.log(`[WhatsApp session] → ${cleanPhone}: ok=${ok}`, data.info || '');
    return { ...data, ok, info: data.info || data.message || null };
  } catch (e) {
    console.error(`[WhatsApp session ERROR] → ${phone}:`, e.message);
    return { error: e.message };
  }
}

// ─── EMAIL ────────────────────────────────────────────────────────────────────
// `attachments` is an optional nodemailer attachments array
// (e.g. [{ filename, content: <Buffer>, contentType }]) — used to send
// invoice/receipt PDFs alongside the message body.
async function sendEmail(to, subject, html, attachments, opts) {
  const t = getTransporter();
  if (!t) {
    console.log(`[Email SKIPPED] ${subject} → ${to}${attachments && attachments.length ? ` (+${attachments.length} attachment(s))` : ''}`);
    return { skipped: true };
  }
  try {
    const msg = { from: EMAIL_FROM, to, subject, html };
    if (attachments && attachments.length) msg.attachments = attachments;
    if (opts && opts.cc) msg.cc = opts.cc;
    if (opts && opts.bcc) msg.bcc = opts.bcc;
    if (opts && opts.replyTo) msg.replyTo = opts.replyTo;
    const info = await t.sendMail(msg);
    console.log(`[Email] ${subject} → ${to}${opts && opts.cc ? ` (cc ${opts.cc})` : ''}: ${info.messageId}${attachments && attachments.length ? ` (+${attachments.length} attachment(s))` : ''}`);
    await logSentEmail({ to, opts, subject, html, status: 'sent', messageId: info && info.messageId });
    return info;
  } catch (e) {
    console.error(`[Email ERROR] ${subject} → ${to}:`, e.message);
    await logSentEmail({ to, opts, subject, html, status: 'failed', error: e.message });
    return { error: e.message };
  }
}

// Best-effort central logging of every dispatched email into `sent_emails`, so
// the admin "Sent Mails" page has one source of truth. Awaited (so it completes
// before the connection can be reclaimed) but wrapped so a logging failure can
// NEVER break mail delivery. Writes via the raw pool — see the require() note
// above — so it is independent of any request transaction. `opts.module` is an
// optional free-text tag of what triggered the send.
async function logSentEmail({ to, opts, subject, html, status, messageId, error }) {
  try {
    const cc  = opts && opts.cc  ? String(opts.cc)  : null;
    const bcc = opts && opts.bcc ? String(opts.bcc) : null;
    const mod = opts && opts.module ? String(opts.module) : null;
    await pool.query(
      `INSERT INTO sent_emails (to_email, cc, bcc, subject, body, status, message_id, error, module)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        to == null ? null : String(to), cc, bcc,
        subject == null ? null : String(subject),
        html == null ? null : String(html),
        status || 'sent', messageId || null, error || null, mod,
      ]
    );
  } catch (e) {
    console.error('[sent_emails log ERROR]', e.message);
  }
}

// ─── WELCOME / CREDENTIALS EMAIL ────────────────────────────────────────────
// Sent when a new account is created (system user, trainer, or student). Shares
// one consistent template so all account types get the same onboarding email.
// Fire-and-forget by convention: callers wrap this so a mail failure never
// blocks account creation, and sendEmail() already no-ops when SMTP is unset.
async function sendWelcomeCredentials({ to, name, role, password, loginUrl, mustChange }) {
  if (!to) return { skipped: true, reason: 'no email' };
  const url = loginUrl || '';
  const changeLine = mustChange
    ? '<p>You will be asked to set a new password when you first sign in.</p>'
    : '<p>For your security, please change this password after you first sign in.</p>';
  return sendEmail(to,
    'Welcome to Rooman ERP — Your Login Details',
    '<p>Dear ' + (name || '') + ',</p>'
    + '<p>An account has been created for you on the Rooman ERP'
    + (role ? ' with the role <strong>' + role + '</strong>' : '') + '.</p>'
    + '<p>' + (url ? '<strong>Login:</strong> <a href="' + url + '">' + url + '</a><br>' : '')
    + '<strong>Email:</strong> ' + to + '<br>'
    + '<strong>Temporary password:</strong> ' + password + '</p>'
    + changeLine
    + '<p>— Rooman Technologies</p>');
}

// ─── TEMPLATED EMAIL (reads from notification_templates so Settings edits take effect) ─────
function renderTemplate(str, vars) {
  return String(str || '').replace(/\{\{\s*([a-zA-Z_]+)\s*\}\}/g, (m, k) => (vars[k] !== undefined && vars[k] !== null) ? vars[k] : '');
}

// templateName must match the `name` column of an email-channel row in notification_templates.
// If that row is missing (e.g. deleted), falls back to the given subject/html so delivery never
// silently breaks; if the row exists but is marked inactive, the send is skipped on purpose.
async function sendTemplatedEmail(templateName, to, vars, fallback) {
  // The `await` here is load-bearing. Without it db.prepare().get() returns a
  // promise; a promise is truthy and its `is_active` is undefined, so
  // `row && !row.is_active` was true on every single send and every templated
  // email was skipped as "template inactive". Nothing threw and nothing was
  // logged, which is why these mails simply never arrived.
  const row = await db.prepare("SELECT * FROM notification_templates WHERE name=? AND channel='email'").get(templateName);
  if (row && !row.is_active) return { skipped: true, reason: 'template inactive' };
  const subject = row ? renderTemplate(row.subject, vars) : fallback.subject;
  const html = row ? renderTemplate(row.body, vars).replace(/\n/g, '<br>') : fallback.html;
  return sendEmail(to, subject, html);
}

// ─── NOTIFICATION TRIGGERS ────────────────────────────────────────────────────

/**
 * Student marked absent — alert parent via WhatsApp
 */
async function notifyAbsent({ studentName, parentPhone, batchName, date }) {
  return sendWhatsApp(parentPhone, 'student_absent_alert', [studentName, batchName, date]);
}

/**
 * Every currently-enrolled student of a batch with a parent phone on file.
 * Covers both the legacy students.batch_id column and the enrollments table
 * (a student can be enrolled via either depending on when they joined).
 */
async function getBatchParents(batchId) {
  return db.prepare(`
    SELECT DISTINCT s.id AS student_id, u.name AS student_name, s.parent_phone
    FROM students s JOIN users u ON u.id = s.user_id
    WHERE s.parent_phone IS NOT NULL AND s.parent_phone <> ''
      AND (s.batch_id = ? OR s.id IN (SELECT student_id FROM enrollments WHERE batch_id=? AND status='active'))
  `).all(batchId, batchId);
}

/**
 * Fan a batch-wide alert out to every enrolled student's parent. Fire-and-forget
 * per recipient, same convention as every other notify.* helper — a failure to
 * reach one parent must never stop the others or bubble up to the caller.
 */
async function notifyBatchWide(batchId, notifyFn, extraVars) {
  let parents;
  try { parents = await getBatchParents(batchId); } catch (e) { return; }
  for (const p of parents) {
    notifyFn({ studentName: p.student_name, parentPhone: p.parent_phone, ...extraVars }).catch(() => {});
  }
}

/**
 * A scheduled class was cancelled (manual cancel-date, holiday cascade, trainer
 * no-show, or an admin's institute-wide suspend-day) — remaining classes shift
 * forward automatically, this just informs the family.
 */
async function notifySessionCancelled({ studentName, parentPhone, batchName, moduleTitle, date, reason }) {
  return sendWhatsApp(parentPhone, 'session_cancelled_alert', [studentName, batchName, moduleTitle || '', date, reason || '']);
}

/**
 * A module's (or the whole batch's) trainer was handed over mid-course.
 */
async function notifyTrainerChanged({ studentName, parentPhone, batchName, moduleTitle, newTrainerName, effectiveFrom }) {
  return sendWhatsApp(parentPhone, 'trainer_changed_alert', [studentName, batchName, moduleTitle || '', newTrainerName, effectiveFrom || '']);
}

/**
 * A module was marked complete ahead of/at its planned end.
 */
async function notifyModuleCompleted({ studentName, parentPhone, batchName, moduleTitle }) {
  return sendWhatsApp(parentPhone, 'module_completed_alert', [studentName, batchName, moduleTitle]);
}

/**
 * The batch's overall end date moved out (a module was added, or classes shifted).
 */
async function notifyBatchEndDateChanged({ studentName, parentPhone, batchName, oldEndDate, newEndDate }) {
  return sendWhatsApp(parentPhone, 'batch_end_date_changed', [studentName, batchName, oldEndDate || '', newEndDate]);
}

/**
 * Per-session attendance marked Present — emailed to the student directly (not the parent).
 */
async function notifySessionPresent({ studentName, studentEmail, batchName, sessionNumber, date }) {
  if (!studentEmail) return { skipped: true, reason: 'no email' };
  return sendTemplatedEmail('Session Marked Present', studentEmail,
    { student_name: studentName, batch_name: batchName, session_number: sessionNumber, date },
    { subject: `✅ Attendance Marked Present — ${batchName} Session #${sessionNumber}`,
      html: `<p>Dear ${studentName},</p>
     <p>You have been marked <strong>Present</strong> for <strong>${batchName}</strong>, Session #${sessionNumber} on <strong>${date}</strong>.</p>
     <br><p>— Rooman Technologies</p>` }
  );
}

/**
 * Per-session attendance marked Absent — emailed to the student directly (not the parent).
 */
async function notifySessionAbsent({ studentName, studentEmail, batchName, sessionNumber, date }) {
  if (!studentEmail) return { skipped: true, reason: 'no email' };
  return sendTemplatedEmail('Session Marked Absent', studentEmail,
    { student_name: studentName, batch_name: batchName, session_number: sessionNumber, date },
    { subject: `❌ Attendance Marked Absent — ${batchName} Session #${sessionNumber}`,
      html: `<p>Dear ${studentName},</p>
     <p>You have been marked <strong>Absent</strong> for <strong>${batchName}</strong>, Session #${sessionNumber} on <strong>${date}</strong>.</p>
     <p>If you believe this is a mistake, please contact your trainer or coordinator.</p>
     <br><p>— Rooman Technologies</p>` }
  );
}

/**
 * Low attendance warning — below 75%
 */
async function notifyLowAttendance({ studentName, parentPhone, studentEmail, attendancePct, batchName }) {
  await sendWhatsApp(parentPhone, 'low_attendance_warning', [studentName, String(attendancePct), batchName]);
  await sendTemplatedEmail('Low Attendance Warning', studentEmail,
    { student_name: studentName, batch_name: batchName, attendance_pct: attendancePct },
    { subject: `⚠️ Low Attendance Alert — ${batchName}`,
      html: `<p>Dear ${studentName},</p>
     <p>Your current attendance in <strong>${batchName}</strong> is <strong>${attendancePct}%</strong>, which is below the required 75%.</p>
     <p>Please ensure regular attendance to avoid debarment from exams and certificate issuance.</p>
     <p>Contact your coordinator if you need support.</p>
     <br><p>— Rooman Technologies</p>` }
  );
}

/**
 * Leave application submitted
 */
async function notifyLeaveApplied({ applicantName, applicantPhone, leaveType, startDate, endDate }) {
  return sendWhatsApp(applicantPhone, 'leave_applied', [applicantName, leaveType, startDate, endDate]);
}

/**
 * Leave approved
 */
async function notifyLeaveApproved({ applicantName, applicantPhone, applicantEmail, startDate, endDate }) {
  await sendWhatsApp(applicantPhone, 'leave_approved', [applicantName, startDate, endDate]);
  await sendTemplatedEmail('Leave Approved', applicantEmail,
    { applicant_name: applicantName, start_date: startDate, end_date: endDate },
    { subject: '✅ Leave Approved — Rooman ERP',
      html: `<p>Dear ${applicantName},</p>
     <p>Your leave request from <strong>${startDate}</strong> to <strong>${endDate}</strong> has been <strong>approved</strong>.</p>
     <p>Please ensure your work/assignments are completed before your leave.</p>
     <br><p>— Rooman Technologies</p>` }
  );
}

/**
 * Leave rejected
 */
async function notifyLeaveRejected({ applicantName, applicantPhone, applicantEmail, startDate, endDate, reason }) {
  await sendWhatsApp(applicantPhone, 'leave_rejected', [applicantName, startDate, endDate, reason || 'See ERP for details']);
  await sendTemplatedEmail('Leave Rejected', applicantEmail,
    { applicant_name: applicantName, start_date: startDate, end_date: endDate, reason: reason || 'Please contact your coordinator for details.' },
    { subject: '❌ Leave Request Rejected — Rooman ERP',
      html: `<p>Dear ${applicantName},</p>
     <p>Your leave request from <strong>${startDate}</strong> to <strong>${endDate}</strong> has been <strong>rejected</strong>.</p>
     <p><strong>Reason:</strong> ${reason || 'Please contact your coordinator for details.'}</p>
     <br><p>— Rooman Technologies</p>` }
  );
}

/**
 * A coordinator has asked the applicant for a supporting document (medical
 * certificate, letter, etc.). Email is the reliable channel here: a new WhatsApp
 * *template* would need Meta approval before WATI would send it, so the WhatsApp
 * half goes out as a free-text session message — best effort, and it only lands if
 * the applicant has messaged our number in the last 24 hours. The leave itself
 * stays pending; this message is what stops the request sitting unnoticed.
 */
async function notifyLeaveDocumentsRequested({ applicantName, applicantPhone, applicantEmail, startDate, endDate, note, requestedBy }) {
  const what = note || 'a supporting document';
  if (applicantPhone) {
    await sendWhatsAppText(applicantPhone,
      `Hi ${applicantName}, your leave request for ${startDate}${endDate && endDate !== startDate ? ' to ' + endDate : ''} needs ${what}. Please open the ERP and attach it under Leaves so it can be approved. — Rooman Technologies`
    ).catch(() => {});
  }
  await sendTemplatedEmail('Leave Documents Requested', applicantEmail,
    { applicant_name: applicantName, start_date: startDate, end_date: endDate, note: what, requested_by: requestedBy || 'Your coordinator' },
    { subject: '📎 Supporting document needed for your leave request — Rooman ERP',
      html: `<p>Dear ${applicantName},</p>
     <p>Your leave request from <strong>${startDate}</strong> to <strong>${endDate}</strong> is on hold until a supporting document is provided.</p>
     <p><strong>What is needed:</strong> ${what}</p>
     <p>Please log in to the ERP, open <strong>Leaves</strong>, and attach the document to this request. Your leave will stay pending until then.</p>
     <br><p>— Rooman Technologies</p>` }
  );
}

/**
 * Fee overdue reminder
 */
async function notifyFeeOverdue({ studentName, parentPhone, studentEmail, amount, dueDate, installmentNo }) {
  await sendWhatsApp(parentPhone, 'fee_overdue_reminder', [studentName, `₹${amount}`, dueDate, String(installmentNo)]);
  await sendTemplatedEmail('Fee Overdue Reminder', studentEmail,
    { student_name: studentName, amount: `₹${Number(amount).toLocaleString('en-IN')}`, due_date: dueDate, installment_no: installmentNo },
    { subject: `⚠️ Fee Payment Due — Installment #${installmentNo}`,
      html: `<p>Dear ${studentName} / Parent,</p>
     <p>This is a reminder that installment <strong>#${installmentNo}</strong> of <strong>₹${Number(amount).toLocaleString('en-IN')}</strong> was due on <strong>${dueDate}</strong>.</p>
     <p>Please make the payment at the earliest to avoid any disruption to your course.</p>
     <p>You can pay at the centre or contact us on WhatsApp.</p>
     <br><p>— Rooman Technologies Finance Team</p>` }
  );
}

/**
 * Payment received — send receipt link
 */
async function notifyPaymentReceived({ studentName, parentPhone, studentEmail, amount, receiptNumber, paidDate }) {
  await sendWhatsApp(parentPhone, 'payment_received', [studentName, `₹${amount}`, receiptNumber, paidDate]);
  await sendTemplatedEmail('Payment Received', studentEmail,
    { student_name: studentName, amount: `₹${Number(amount).toLocaleString('en-IN')}`, receipt_number: receiptNumber, paid_date: paidDate },
    { subject: `✅ Payment Received — ${receiptNumber}`,
      html: `<p>Dear ${studentName},</p>
     <p>We have received your payment of <strong>₹${Number(amount).toLocaleString('en-IN')}</strong>.</p>
     <p><strong>Receipt No:</strong> ${receiptNumber}<br><strong>Date:</strong> ${paidDate}</p>
     <p>Log in to the ERP portal to download your receipt.</p>
     <br><p>— Rooman Technologies</p>` }
  );
}

/**
 * Certificate issued
 */
async function notifyCertificateIssued({ studentName, studentPhone, studentEmail, certNumber, courseName, grade }) {
  await sendWhatsApp(studentPhone, 'certificate_issued', [studentName, courseName, certNumber, grade]);
  await sendTemplatedEmail('Certificate Issued', studentEmail,
    { student_name: studentName, course_name: courseName, cert_number: certNumber, grade },
    { subject: `🎓 Your Certificate is Ready — ${certNumber}`,
      html: `<p>Dear ${studentName},</p>
     <p>Congratulations! 🎉 You have successfully completed <strong>${courseName}</strong>.</p>
     <p><strong>Certificate No:</strong> ${certNumber}<br><strong>Grade:</strong> ${grade}</p>
     <p>You can download your certificate from the ERP portal or collect it from your centre.</p>
     <br><p>— Rooman Technologies</p>` }
  );
}

/**
 * Assignment graded
 */
async function notifyAssignmentGraded({ studentName, studentEmail, assessmentTitle, score, grade, feedback }) {
  await sendTemplatedEmail('Assignment Graded', studentEmail,
    { student_name: studentName, assessment_title: assessmentTitle, score, grade, feedback: feedback || '' },
    { subject: `📝 Assignment Graded — ${assessmentTitle}`,
      html: `<p>Dear ${studentName},</p>
     <p>Your submission for <strong>${assessmentTitle}</strong> has been graded.</p>
     <p><strong>Score:</strong> ${score}<br><strong>Grade:</strong> ${grade}</p>
     ${feedback ? `<p><strong>Feedback:</strong> ${feedback}</p>` : ''}
     <p>Log in to the ERP portal to view your full report.</p>
     <br><p>— Rooman Technologies</p>` }
  );
}

/**
 * Every student of a batch who has an email address on file.
 *
 * The sibling of getBatchParents, but for the student's own inbox rather than the
 * parent's WhatsApp: an assignment is the student's business, and parents do not
 * need a message every time a trainer sets homework.
 *
 * Deliberately limited to CURRENT students (active enrolment or the legacy
 * students.batch_id), which is narrower than the assessment roster in
 * routes/assessments.js. The roster answers "who owes this work" and includes
 * people who have since left; this answers "who should be told about work set
 * today", and someone who transferred out last month should not be chased about a
 * new assignment in a batch they no longer attend.
 */
async function getBatchStudentEmails(batchId) {
  return db.prepare(`
    SELECT DISTINCT s.id AS student_id, u.name AS student_name, u.email AS student_email
    FROM students s JOIN users u ON u.id = s.user_id
    WHERE u.email IS NOT NULL AND u.email <> ''
      AND (s.batch_id = ? OR s.id IN (SELECT student_id FROM enrollments WHERE batch_id=? AND status='active'))
  `).all(batchId, batchId);
}

/**
 * A new assessment was set for a batch — tell the students it exists.
 *
 * Without this the only way a student learns about an assignment is by happening to
 * open the Assessments tab, so work quietly goes unsubmitted and the trainer's
 * "not submitted" list fills with people who were never told.
 */
async function notifyAssignmentAssigned({ studentName, studentEmail, assessmentTitle, batchName, dueDate, totalMarks, kind }) {
  // `dueDate` may arrive as 'YYYY-MM-DD' or, now that a deadline can carry an hour,
  // as 'YYYY-MM-DD HH:MM'. Splitting first matters: appending 'T00:00:00' to a string
  // that already has a time produced an Invalid Date, and the student would have been
  // emailed a deadline reading "Invalid Date".
  const dueParts = String(dueDate || '').trim().split(/[ T]/);
  const dueDay = dueParts[0] || '';
  const dueHm = (dueParts[1] || '').slice(0, 5);
  let due = '';
  if (dueDay) {
    due = new Date(dueDay + 'T00:00:00').toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
    if (/^\d{2}:\d{2}$/.test(dueHm)) {
      const h = Number(dueHm.slice(0, 2)), m = dueHm.slice(3);
      const ampm = h < 12 ? 'AM' : 'PM';
      due += ', ' + (h % 12 === 0 ? 12 : h % 12) + ':' + m + ' ' + ampm;
    }
  }
  // Quizzes are the same kind of record as assignments, so they come through here
  // too; calling one "a new assignment" in the student's inbox would not match what
  // they then see in the portal. The template name is unchanged so the row already
  // in notification_templates keeps working — only the fallback wording varies.
  const noun = String(kind || '').toLowerCase() === 'quiz' ? 'quiz' : 'assignment';
  return sendTemplatedEmail('Assignment Assigned', studentEmail,
    { student_name: studentName, assessment_title: assessmentTitle, batch_name: batchName || '', due_date: due, total_marks: totalMarks || '', type: noun },
    { subject: `📚 New ${noun} — ${assessmentTitle}`,
      html: `<p>Dear ${studentName},</p>
     <p>A new ${noun} has been set for <strong>${batchName || 'your batch'}</strong>.</p>
     <p><strong>${assessmentTitle}</strong>${totalMarks ? ` — ${totalMarks} marks` : ''}</p>
     ${due ? `<p><strong>Due:</strong> ${due}</p>` : ''}
     <p>Open the Assessments tab in the ERP portal to read the brief, download any material and submit your work.</p>
     <br><p>— Rooman Technologies</p>` }
  );
}

/**
 * Fan the "new assignment" email out to a whole batch. Fire-and-forget per
 * recipient, matching notifyBatchWide: one bad address must not stop the rest, and
 * a mail failure must never fail the request that created the assessment.
 */
async function notifyBatchAssignmentAssigned(batchId, vars) {
  let students;
  try { students = await getBatchStudentEmails(batchId); } catch (e) { return; }
  for (const s of students) {
    notifyAssignmentAssigned({ studentName: s.student_name, studentEmail: s.student_email, ...vars }).catch(() => {});
  }
}


// ─── SMS (generic provider) ───────────────────────────────────────────────────
async function sendSMS(phone, message) {
  const provider = process.env.SMS_PROVIDER || '';
  const apiKey   = process.env.SMS_API_KEY  || '';
  const senderId = process.env.SMS_SENDER_ID || 'ROOMAN';
  if (!apiKey) {
    console.log(`[SMS SKIPPED] ${phone}: ${message.slice(0,50)}`);
    return { skipped: true };
  }
  // Generic REST SMS (works with most Indian providers: TextLocal, MSG91, Fast2SMS)
  const cleanPhone = normalizePhone(phone);
  try {
    const url = `https://api.textlocal.in/send/?apikey=${encodeURIComponent(apiKey)}&numbers=${cleanPhone}&message=${encodeURIComponent(message)}&sender=${senderId}`;
    const r = await fetch(url);
    const d = await r.json();
    console.log(`[SMS] → ${cleanPhone}:`, d.status || d);
    return d;
  } catch(e) {
    console.error('[SMS ERROR]', e.message);
    return { error: e.message };
  }
}

// Strips quoted reply history ("On ... wrote:" attribution + "> quoted" lines,
// signatures after "--") so only the person's actual reply text remains.
function stripQuotedReply(text) {
  const lines = String(text || '').split(/\r?\n/);
  const kept = [];
  for (const line of lines) {
    const t = line.trim();
    if (/^>/.test(t)) continue;                                   // quoted line
    if (/^On .{5,200}(wrote|writes):?\s*$/i.test(t)) break;       // "On <date>, X wrote:"
    if (/^-{2,}\s*(Original|Forwarded) message\s*-{2,}/i.test(t)) break;
    if (/^From:\s.+@/.test(t) || /^Sent from my /i.test(t)) break;
    if (t === '--') break;                                        // signature marker
    kept.push(line);
  }
  const cleaned = kept.join('\n').trim();
  // "On ... wrote:" sometimes wraps mid-line — cut it off if it survived
  return (cleaned.replace(/On \w{3}, \w{3} \d{1,2}, \d{4}.{0,120}wrote:[\s\S]*$/i, '').trim()) || String(text || '').trim();
}

// ─── IMAP: read received emails from a specific sender ───────────────────────
// Host derived from EMAIL_HOST (smtp.gmail.com → imap.gmail.com) unless IMAP_HOST set.
async function fetchEmailsFrom(address, limit = 20) {
  const { ImapFlow } = require('imapflow');
  const { simpleParser } = require('mailparser');
  const host = process.env.IMAP_HOST || EMAIL_HOST.replace(/^smtp\./, 'imap.');
  const client = new ImapFlow({
    host, port: parseInt(process.env.IMAP_PORT || '993'), secure: true,
    auth: { user: EMAIL_USER, pass: EMAIL_PASS },
    logger: false
  });
  await client.connect();
  const out = [];
  try {
    const lock = await client.getMailboxLock('INBOX');
    try {
      const uids = await client.search({ from: address }, { uid: true });
      const recent = (uids || []).slice(-limit);
      if (recent.length) {
        for await (const msg of client.fetch(recent, { uid: true, envelope: true, source: true }, { uid: true })) {
          let text = '';
          try {
            const parsed = await simpleParser(msg.source);
            text = (parsed.text || '').trim();
          } catch (e) {}
          out.push({
            subject: (msg.envelope && msg.envelope.subject) || '(no subject)',
            from: (msg.envelope && msg.envelope.from && msg.envelope.from[0] && msg.envelope.from[0].address) || address,
            date: (msg.envelope && msg.envelope.date) || null,
            snippet: stripQuotedReply(text).slice(0, 1500)
          });
        }
      }
    } finally { lock.release(); }
  } finally {
    await client.logout().catch(() => {});
  }
  out.sort((a, b) => new Date(a.date) - new Date(b.date));
  return out;
}

module.exports = {
  sendWhatsApp,
  listWatiApprovedTemplates,
  fetchEmailsFrom,
  sendWhatsAppText,
  sendEmail,
  sendWelcomeCredentials,
  renderTemplate,
  sendTemplatedEmail,
  notifyAbsent,
  getBatchParents,
  notifyBatchWide,
  notifySessionCancelled,
  notifyTrainerChanged,
  notifyModuleCompleted,
  notifyBatchEndDateChanged,
  notifySessionPresent,
  notifySessionAbsent,
  notifyLowAttendance,
  notifyLeaveApplied,
  notifyLeaveApproved,
  notifyLeaveRejected,
  notifyLeaveDocumentsRequested,
  notifyFeeOverdue,
  notifyPaymentReceived,
  notifyCertificateIssued,
  notifyAssignmentGraded,
  getBatchStudentEmails,
  notifyAssignmentAssigned,
  notifyBatchAssignmentAssigned,
  sendSMS,
  emailConfig,
  verifyEmail
};
