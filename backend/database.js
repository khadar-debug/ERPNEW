const bcrypt = require('bcryptjs');
const db = require('./db-adapter');

async function initDb() {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('admin','coordinator','trainer','student','parent')),
      created_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
    );
    CREATE TABLE IF NOT EXISTS centers (
      id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      name TEXT NOT NULL,
      code TEXT UNIQUE NOT NULL,
      city TEXT,
      state TEXT,
      type TEXT DEFAULT 'offline'
    );
    CREATE TABLE IF NOT EXISTS courses (
      id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      name TEXT NOT NULL,
      duration_months INTEGER,
      total_sessions INTEGER,
      fee_amount REAL,
      status TEXT DEFAULT 'active',
      description TEXT
    );
    CREATE TABLE IF NOT EXISTS center_courses (
      id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      center_id INTEGER REFERENCES centers(id) ON DELETE CASCADE,
      course_id INTEGER REFERENCES courses(id) ON DELETE CASCADE,
      UNIQUE(center_id, course_id)
    );
    CREATE TABLE IF NOT EXISTS trainers (
      id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      trainer_code TEXT UNIQUE,
      user_id INTEGER REFERENCES users(id),
      expertise TEXT,
      phone TEXT,
      center_id INTEGER REFERENCES centers(id),
      availability TEXT,
      rating REAL DEFAULT 0,
      status TEXT DEFAULT 'active',
      shift TEXT
    );
    CREATE TABLE IF NOT EXISTS batches (
      id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      name TEXT NOT NULL,
      course_id INTEGER REFERENCES courses(id),
      mode TEXT DEFAULT 'offline' CHECK(mode IN ('offline','online','hybrid')),
      room TEXT,
      meet_link TEXT,
      start_date TEXT,
      end_date TEXT,
      trainer_id INTEGER REFERENCES trainers(id),
      center_id INTEGER REFERENCES centers(id),
      total_sessions INTEGER DEFAULT 0,
      status TEXT DEFAULT 'active',
      time_slot TEXT,
      hours_per_day REAL DEFAULT 3,
      days_per_week INTEGER DEFAULT 5,
      schedule_pattern TEXT DEFAULT 'weekdays'
    );
    CREATE TABLE IF NOT EXISTS students (
      id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      student_code TEXT UNIQUE,
      user_id INTEGER REFERENCES users(id),
      batch_id INTEGER REFERENCES batches(id),
      center_id INTEGER REFERENCES centers(id),
      phone TEXT,
      email TEXT,
      parent_phone TEXT,
      parent_email TEXT,
      fee_plan TEXT DEFAULT '3-installment',
      total_fee REAL,
      admission_date TEXT,
      status TEXT DEFAULT 'active'
    );
    CREATE TABLE IF NOT EXISTS sessions (
      id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      batch_id INTEGER REFERENCES batches(id),
      session_number INTEGER,
      date TEXT,
      start_time TEXT,
      end_time TEXT,
      topic_covered TEXT,
      trainer_id INTEGER REFERENCES trainers(id),
      room TEXT,
      meet_link TEXT,
      recording_url TEXT,
      status TEXT DEFAULT 'scheduled',
      planned_topic TEXT,
      trainer_notes TEXT,
      attendance_code TEXT
    );
    CREATE TABLE IF NOT EXISTS attendance (
      id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      session_id INTEGER REFERENCES sessions(id),
      student_id INTEGER REFERENCES students(id),
      batch_id INTEGER REFERENCES batches(id),
      status TEXT DEFAULT 'absent' CHECK(status IN ('present','absent','leave')),
      mode TEXT DEFAULT 'trainer',
      marked_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS')),
      marked_by INTEGER REFERENCES users(id)
    );
    CREATE TABLE IF NOT EXISTS leaves (
      id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      applicant_id INTEGER,
      applicant_type TEXT CHECK(applicant_type IN ('student','trainer')),
      leave_type TEXT CHECK(leave_type IN ('short','long')),
      start_date TEXT,
      end_date TEXT,
      reason TEXT,
      status TEXT DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
      rejection_reason TEXT,
      approved_by INTEGER REFERENCES users(id),
      substitute_trainer_id INTEGER REFERENCES trainers(id),
      applied_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS')),
      updated_at TEXT,
      substitute_trainer_id_online INTEGER REFERENCES trainers(id)
    );
    CREATE TABLE IF NOT EXISTS installments (
      id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      student_id INTEGER REFERENCES students(id),
      installment_number INTEGER,
      amount REAL,
      due_date TEXT,
      paid_date TEXT,
      payment_mode TEXT,
      reference_number TEXT,
      receipt_number TEXT,
      status TEXT DEFAULT 'pending' CHECK(status IN ('pending','paid','overdue'))
    );
    -- Past versions of a receipt that was corrected AFTER the customer had been emailed it.
    -- Deliberately NOT extra rows in installments: every financial sum in the app reads that
    -- table, so a history row there would have to be excluded from each one and the first
    -- query that forgot would double-count a payment. Nothing is written here for an unsent
    -- correction. See migrations/0008_receipt_in_place_revisions.sql.
    CREATE TABLE IF NOT EXISTS installment_revisions (
      id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      installment_id INTEGER NOT NULL REFERENCES installments(id),
      revision INTEGER NOT NULL,
      receipt_number TEXT,
      amount REAL,
      payment_mode TEXT,
      reference_number TEXT,
      paid_date TEXT,
      edited_at TEXT,
      edited_by INTEGER REFERENCES users(id),
      reason TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_installment_revisions_installment
      ON installment_revisions (installment_id, revision);
    CREATE TABLE IF NOT EXISTS assessments (
      id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      batch_id INTEGER REFERENCES batches(id),
      title TEXT NOT NULL,
      type TEXT DEFAULT 'assignment' CHECK(type IN ('assignment','quiz')),
      due_date TEXT,
      total_marks INTEGER DEFAULT 100,
      status TEXT DEFAULT 'upcoming'
    );
    CREATE TABLE IF NOT EXISTS submissions (
      id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      assessment_id INTEGER REFERENCES assessments(id),
      student_id INTEGER REFERENCES students(id),
      submitted_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS')),
      content TEXT,
      score INTEGER,
      grade TEXT,
      feedback TEXT,
      graded_by INTEGER REFERENCES users(id),
      graded_at TEXT
    );
    -- Reference material attached to an assessment by the staff member who set it
    -- (question paper, brief, worked example, recorded walkthrough). One row per
    -- file so a single file can be removed and the audit trail (who/when) survives.
    -- Bytes live in S3 under file_key; file_url is the object URL, which is NOT
    -- publicly readable — downloads are proxied through GET /assessments/files/:id.
    CREATE TABLE IF NOT EXISTS assessment_files (
      id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      assessment_id INTEGER NOT NULL REFERENCES assessments(id) ON DELETE CASCADE,
      file_name TEXT,
      file_url TEXT,
      file_key TEXT,
      content_type TEXT,
      size_bytes BIGINT,
      uploaded_by INTEGER REFERENCES users(id),
      uploaded_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
    );
    CREATE INDEX IF NOT EXISTS idx_assessment_files_assessment
      ON assessment_files (assessment_id);
    CREATE TABLE IF NOT EXISTS certificates (
      id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      student_id INTEGER REFERENCES students(id),
      batch_id INTEGER REFERENCES batches(id),
      cert_number TEXT UNIQUE,
      issued_date TEXT,
      grade TEXT,
      status TEXT DEFAULT 'eligible'
    );
    CREATE TABLE IF NOT EXISTS leads (
      id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      name TEXT NOT NULL,
      phone TEXT,
      email TEXT,
      course_interest TEXT,
      source TEXT,
      stage TEXT DEFAULT 'enquiry' CHECK(stage IN ('enquiry','lead','hot-lead','converted','not-interested')),
      assigned_to INTEGER REFERENCES users(id),
      last_contact TEXT,
      notes TEXT,
      created_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS')),
      next_contact TEXT,
      whatsapp TEXT
    );
    CREATE TABLE IF NOT EXISTS syllabus_modules (
      id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      course_id INTEGER REFERENCES courses(id),
      module_number INTEGER,
      title TEXT,
      total_topics INTEGER DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS syllabus_topics (
      id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      module_id INTEGER REFERENCES syllabus_modules(id),
      topic_number INTEGER,
      title TEXT,
      planned_date TEXT,
      covered_date TEXT,
      covered_by INTEGER REFERENCES users(id),
      status TEXT DEFAULT 'pending' CHECK(status IN ('pending','covered'))
    );
    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT,
      updated_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
    );
    CREATE TABLE IF NOT EXISTS notification_templates (
      id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      name TEXT NOT NULL,
      channel TEXT NOT NULL CHECK(channel IN ('whatsapp','email','sms','whatsapp+email')),
      subject TEXT,
      body TEXT NOT NULL,
      variables TEXT,
      is_active INTEGER DEFAULT 1,
      updated_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
    );
    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      user_id INTEGER,
      user_email TEXT,
      user_role TEXT,
      action TEXT NOT NULL,
      resource TEXT,
      resource_id TEXT,
      ip TEXT,
      details TEXT,
      created_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
    );
    CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at);
    CREATE INDEX IF NOT EXISTS idx_audit_user ON audit_logs(user_id);
    CREATE TABLE IF NOT EXISTS holidays (
      id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      name TEXT NOT NULL,
      date TEXT NOT NULL,
      type TEXT DEFAULT 'national' CHECK(type IN ('national','optional','regional')),
      year INTEGER,
      state TEXT,
      created_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
    );
    -- "Forgot password" tickets. One row per emailed reset link.
    --
    -- token_hash, never the token: the emailed value is a 32-byte random string
    -- that exists only in that one email. We store its SHA-256 so a leaked
    -- database dump cannot be replayed into account takeovers — the same reason
    -- passwords are bcrypted rather than kept.
    --
    -- Rows are consumed (used_at set), not deleted, so an admin investigating
    -- "who reset this account" has a trail. requested_ip is recorded for the
    -- same reason. See routes/auth.js POST /forgot-password.
    CREATE TABLE IF NOT EXISTS password_resets (
      id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      user_id INTEGER NOT NULL,
      token_hash TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used_at TEXT,
      requested_ip TEXT,
      created_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
    );
    CREATE INDEX IF NOT EXISTS idx_pwreset_token ON password_resets(token_hash);
    CREATE INDEX IF NOT EXISTS idx_pwreset_user ON password_resets(user_id);
  `);

  // Seed Karnataka 2026 holidays if table is empty
  // All holidays are state-specific; national holidays apply per-state when added via UI
  const hCount = (await db.prepare('SELECT COUNT(*) as cnt FROM holidays').get()).cnt;
  if (Number(hCount) === 0) {
    const insH = db.prepare("INSERT INTO holidays (name,date,type,year,state) VALUES (?,?,?,?,?)");
    const kh2026 = [
      ['New Year 2026',        '2026-01-01', 'national', 2026, 'Karnataka'],
      ['Makar Sankranti',      '2026-01-14', 'national', 2026, 'Karnataka'],
      ['Republic Day',         '2026-01-26', 'national', 2026, 'Karnataka'],
      ['Ugadi',                '2026-03-19', 'regional', 2026, 'Karnataka'],
      ['Independence Day',     '2026-08-15', 'national', 2026, 'Karnataka'],
      ['Varamahalakshmi',      '2026-08-21', 'optional', 2026, 'Karnataka'],
      ['Ganesh Chaturthi',     '2026-09-14', 'national', 2026, 'Karnataka'],
      ['Gandhi Jayanti',       '2026-10-02', 'national', 2026, 'Karnataka'],
      ['Vijayadashami',        '2026-10-20', 'regional', 2026, 'Karnataka'],
      ['Kannada Rajyothsava',  '2026-11-01', 'regional', 2026, 'Karnataka'],
      ['Deepavali',            '2026-11-07', 'national', 2026, 'Karnataka'],
      ['Christmas Day',        '2026-12-25', 'national', 2026, 'Karnataka'],
    ];
    for (const h of kh2026) await insH.run(...h);
  }

  // Data cleanup: assign any existing state=null holidays to Karnataka (legacy migration)
  try {
    await db.exec("UPDATE holidays SET state='Karnataka' WHERE state IS NULL");
  } catch(e) {}

  // Seed notification templates if table is empty
  const ntCount = (await db.prepare('SELECT COUNT(*) as cnt FROM notification_templates').get()).cnt;
  if (Number(ntCount) === 0) {
    const insNT = db.prepare("INSERT INTO notification_templates (name,channel,subject,body,variables,is_active,updated_at) VALUES (?,?,?,?,?,1,to_char(now(),'YYYY-MM-DD HH24:MI:SS'))");
    const notifTemplates = [
      ['Student Absent Alert','whatsapp',null,'Dear Parent, your ward {{student_name}} was absent from the {{batch_name}} session on {{date}}. Please ensure regular attendance. — Rooman Technologies','student_name, batch_name, date'],
      ['Low Attendance Warning','whatsapp',null,'ALERT: {{student_name}}\'s attendance in {{batch_name}} has dropped to {{attendance_pct}}%, below the required 75%. Immediate action needed. — Rooman Technologies','student_name, attendance_pct, batch_name'],
      ['Low Attendance Warning','email','⚠️ Low Attendance Alert — {{batch_name}}','Dear {{student_name}},\n\nYour attendance in {{batch_name}} is {{attendance_pct}}%, below the required 75%.\n\nPlease ensure regular attendance to avoid debarment from exams and certificate issuance.\n\n— Rooman Technologies','student_name, batch_name, attendance_pct'],
      ['Leave Application Submitted','whatsapp',null,'Hi {{applicant_name}}, your {{leave_type}} leave request from {{start_date}} to {{end_date}} has been submitted and is pending approval. — Rooman Technologies','applicant_name, leave_type, start_date, end_date'],
      ['Leave Approved','whatsapp',null,'Good news, {{applicant_name}}! Your leave from {{start_date}} to {{end_date}} has been approved. — Rooman Technologies','applicant_name, start_date, end_date'],
      ['Leave Approved','email','✅ Leave Approved — Rooman ERP','Dear {{applicant_name}},\n\nYour leave from {{start_date}} to {{end_date}} has been approved.\n\nPlease ensure your work/assignments are completed before your leave.\n\n— Rooman Technologies','applicant_name, start_date, end_date'],
      ['Leave Rejected','whatsapp',null,'Hi {{applicant_name}}, your leave from {{start_date}} to {{end_date}} has been rejected. Reason: {{reason}}. Please contact your coordinator. — Rooman Technologies','applicant_name, start_date, end_date, reason'],
      ['Leave Rejected','email','❌ Leave Request Rejected — Rooman ERP','Dear {{applicant_name}},\n\nYour leave from {{start_date}} to {{end_date}} has been rejected.\n\nReason: {{reason}}\n\nPlease contact your coordinator.\n\n— Rooman Technologies','applicant_name, start_date, end_date, reason'],
      ['Fee Overdue Reminder','whatsapp',null,'Reminder: {{student_name}}\'s Installment #{{installment_no}} of {{amount}} was due on {{due_date}}. Please pay at the earliest to avoid course disruption. — Rooman Technologies Finance','student_name, amount, due_date, installment_no'],
      ['Fee Overdue Reminder','email','⚠️ Fee Payment Due — Installment #{{installment_no}}','Dear {{student_name}} / Parent,\n\nInstallment #{{installment_no}} of {{amount}} was due on {{due_date}}.\n\nPlease make the payment at the earliest. You can pay at the centre or contact us on WhatsApp.\n\n— Rooman Technologies Finance Team','student_name, amount, due_date, installment_no'],
      ['Payment Received','whatsapp',null,'Payment confirmed! We received {{amount}} from {{student_name}}. Receipt No: {{receipt_number}} dated {{paid_date}}. Thank you! — Rooman Technologies','student_name, amount, receipt_number, paid_date'],
      ['Payment Received','email','✅ Payment Received — {{receipt_number}}','Dear {{student_name}},\n\nWe have received your payment of {{amount}}.\n\nReceipt No: {{receipt_number}}\nDate: {{paid_date}}\n\nLog in to the ERP portal to download your receipt.\n\n— Rooman Technologies','student_name, amount, receipt_number, paid_date'],
      ['Certificate Issued','whatsapp',null,'🎓 Congratulations {{student_name}}! Your certificate for {{course_name}} (No: {{cert_number}}, Grade: {{grade}}) is ready. Download from the portal or collect from your centre. — Rooman Technologies','student_name, course_name, cert_number, grade'],
      ['Certificate Issued','email','🎓 Your Certificate is Ready — {{cert_number}}','Dear {{student_name}},\n\nCongratulations! 🎉 You have successfully completed {{course_name}}.\n\nCertificate No: {{cert_number}}\nGrade: {{grade}}\n\nDownload your certificate from the ERP portal or collect it from your centre.\n\n— Rooman Technologies','student_name, course_name, cert_number, grade'],
      ['Assignment Graded','email','📝 Assignment Graded — {{assessment_title}}','Dear {{student_name}},\n\nYour submission for {{assessment_title}} has been graded.\n\nScore: {{score}}\nGrade: {{grade}}\nFeedback: {{feedback}}\n\nLog in to the ERP portal to view your full report.\n\n— Rooman Technologies','student_name, assessment_title, score, grade, feedback'],
      ['Daily Attendance Digest','whatsapp',null,'Daily Summary for {{date}}: {{batch_name}} had {{present_count}}/{{total_count}} students present ({{attendance_pct}}% attendance). — Rooman Technologies','date, batch_name, present_count, total_count, attendance_pct'],
      ['Student Birthday Greeting','whatsapp',null,'🎂 Happy Birthday, {{student_name}}! Wishing you a wonderful day and a bright future ahead. — Rooman Technologies Family','student_name'],
    ];
    for (const t of notifTemplates) await insNT.run(...t);
  }

  // Migrations — safe to run on existing DBs

  // Seed demo users (INSERT OR IGNORE — safe to re-run)
  const insU = db.prepare("INSERT OR IGNORE INTO users (name,email,password_hash,role) VALUES (?,?,?,?)");
  const demoUsers = [
    ['Sahana (Admin)',   'admin@rooman.net',   bcrypt.hashSync('Admin@123',  10), 'admin'],
    ['Coordinator',     'coord@rooman.net',   bcrypt.hashSync('Coord@123',  10), 'coordinator'],
    ['Santosh Sinha',   'santosh@rooman.net', bcrypt.hashSync('Trainer@123',10), 'trainer'],
    ['Riya Sharma',     'riya@rooman.net',    bcrypt.hashSync('Student@123',10), 'student'],
  ];
  for (const u of demoUsers) await insU.run(...u);

  // Remove duplicate trainer record created for demo santosh@rooman.net user
  // (the real Santosh Sinha trainer was added via UI; TRN001 is a duplicate)
  try {
    const santoshUser = await db.prepare("SELECT id FROM users WHERE email='santosh@rooman.net'").get();
    if (santoshUser) {
      await db.prepare("DELETE FROM trainers WHERE trainer_code='TRN001' AND user_id=?").run(santoshUser.id);
      // Also link santosh@rooman.net user to the existing Santosh Sinha trainer if one exists
      const existingTrainer = await db.prepare("SELECT t.id FROM trainers t JOIN users u ON t.user_id=u.id WHERE u.name='Santosh Sinha' AND u.id != ?").get(santoshUser.id);
      if (existingTrainer) {
        await db.prepare("UPDATE trainers SET user_id=? WHERE id=?").run(santoshUser.id, existingTrainer.id);
      }
    }
  } catch(e) {}

  // Default centers seed DISABLED — real centers are entered via the UI.
  // (Previously re-inserted Rajajinagar/Electronic City/Koramangala whenever the
  //  centers table was empty, which made deleted centers reappear on every restart.)
  // const ctCount = (await db.prepare('SELECT COUNT(*) as cnt FROM centers').get()).cnt;
  // if (Number(ctCount) === 0) {
  //   const insCt = db.prepare("INSERT INTO centers (name,code,city,state,type) VALUES (?,?,?,?,?)");
  //   const centers = [
  //     ['Rajajinagar',    'RJN', 'Bengaluru', 'Karnataka', 'offline'],
  //     ['Electronic City','EC',  'Bengaluru', 'Karnataka', 'offline,online'],
  //     ['Koramangala',    'KOR', 'Bengaluru', 'Karnataka', 'hybrid'],
  //   ];
  //   for (const r of centers) await insCt.run(...r);
  //   console.log('Centers seeded.');
  // }

  // Default courses seed DISABLED — real courses are entered via the UI.
  // (Previously re-inserted the 7 default courses whenever the courses table was
  //  empty, which made deleted courses reappear on every restart.)
  // const cCount = (await db.prepare('SELECT COUNT(*) as cnt FROM courses').get()).cnt;
  // if (Number(cCount) === 0) {
  //   const insC = db.prepare("INSERT INTO courses (name,duration_months,total_sessions,fee_amount,status) VALUES (?,?,?,?,?)");
  //   const courses = [
  //     ['Core Java',          3,  60, 18000, 'active'],
  //     ['Python',             2,  40, 15000, 'active'],
  //     ['Python Fullstack',   6, 120, 35000, 'active'],
  //     ['Web Development',    4,  80, 22000, 'active'],
  //     ['Data Science',       5, 100, 40000, 'active'],
  //     ['React JS',           3,  60, 20000, 'active'],
  //     ['Node.js',            2,  40, 18000, 'active'],
  //   ];
  //   for (const r of courses) await insC.run(...r);
  //   console.log('Courses seeded.');
  // }

  const migrations = [
    "ALTER TABLE batches ADD COLUMN IF NOT EXISTS time_slot TEXT",
    "ALTER TABLE batches ADD COLUMN IF NOT EXISTS hours_per_day REAL DEFAULT 3",
    "ALTER TABLE batches ADD COLUMN IF NOT EXISTS days_per_week INTEGER DEFAULT 5",
    // Replaces the raw days_per_week number as the source of truth for which
    // weekdays a batch runs on — days_per_week is kept (derived from the pattern)
    // only for older call sites/UI that still read it.
    "ALTER TABLE batches ADD COLUMN IF NOT EXISTS schedule_pattern TEXT DEFAULT 'weekdays'",
    "ALTER TABLE centers ADD COLUMN IF NOT EXISTS state TEXT",
    "ALTER TABLE holidays ADD COLUMN IF NOT EXISTS state TEXT",
    "ALTER TABLE trainers ADD COLUMN IF NOT EXISTS phone TEXT",
    "ALTER TABLE trainers ADD COLUMN IF NOT EXISTS shift TEXT",
    "ALTER TABLE courses ADD COLUMN IF NOT EXISTS description TEXT",
    "ALTER TABLE invoices ADD COLUMN IF NOT EXISTS course_items TEXT",
    // Courses selected on a skip-invoice admission. The course normally lives on the
    // invoice row, so an admission that raises none used to DISCARD the selection —
    // the profile then showed the summed fee with no course names and no way to bill
    // them one by one. This JSON ([{name,fee},…]) remembers them until each course is
    // invoiced via POST /students/:id/course-invoice, which removes its entry.
    "ALTER TABLE students ADD COLUMN IF NOT EXISTS pending_course_items TEXT",
    // Audit log v2: the middleware also stores the endpoint's sub-action
    // (e.g. 'installments/cancel'), a human label for the affected record
    // ("Sanvi Sinha (SA2608028)", "REC-2026-065"), and a plain-language summary
    // of the operation, so the Settings → Audit Log screen is readable.
    "ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS sub_action TEXT",
    "ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS entity_label TEXT",
    "ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS summary TEXT",
    // Suspend & Shift: a class day lost to an institute closure or trainer leave is
    // marked status='suspended' (row kept as the record that class did NOT happen)
    // and the schedule cascades forward. The reason is stored on the suspended row.
    "ALTER TABLE sessions ADD COLUMN IF NOT EXISTS suspended_reason TEXT",
    // Cancel & Revise receipts: financial docs are never deleted, only voided.
    "ALTER TABLE installments ADD COLUMN IF NOT EXISTS is_cancelled INTEGER DEFAULT 0",
    "ALTER TABLE installments ADD COLUMN IF NOT EXISTS cancelled_reason TEXT",
    "ALTER TABLE installments ADD COLUMN IF NOT EXISTS cancelled_at TEXT",
    "ALTER TABLE installments ADD COLUMN IF NOT EXISTS cancels_installment_id INTEGER",
    // Refunds: a paid receipt can be marked REFUNDED (money returned). Kept for audit,
    // status stays 'paid' with is_refunded=1 so it still shows in Payment History.
    "ALTER TABLE installments ADD COLUMN IF NOT EXISTS is_refunded INTEGER DEFAULT 0",
    "ALTER TABLE installments ADD COLUMN IF NOT EXISTS refund_reason TEXT",
    "ALTER TABLE installments ADD COLUMN IF NOT EXISTS refunded_at TEXT",
    // Editable schedule fields for UNPAID installments (amount/due date live on the row; these add an optional discount + free-text note).
    "ALTER TABLE installments ADD COLUMN IF NOT EXISTS discount REAL DEFAULT 0",
    "ALTER TABLE installments ADD COLUMN IF NOT EXISTS notes TEXT",
    // Receipt corrections made IN PLACE: the receipt keeps its number and bumps revision,
    // rather than being voided and reissued under a new number (Cancel & Revise above is
    // untouched and still does that). revision only advances once the receipt has actually
    // been emailed; before that a correction is housekeeping, stamped by edited_at/edited_by
    // but not versioned. See migrations/0008_receipt_in_place_revisions.sql.
    "ALTER TABLE installments ADD COLUMN IF NOT EXISTS revision INTEGER DEFAULT 1",
    "ALTER TABLE installments ADD COLUMN IF NOT EXISTS edited_at TEXT",
    "ALTER TABLE installments ADD COLUMN IF NOT EXISTS edited_by INTEGER REFERENCES users(id)",
    "UPDATE installments SET revision = 1 WHERE revision IS NULL",
    // Link each installment (and thus its receipt) to the SPECIFIC invoice it belongs to,
    // so a receipt shows the invoice for the course actually paid — not merely the student
    // record's latest invoice. New installments are stamped at creation; legacy rows are
    // backfilled ONLY where the student record has exactly one invoice (unambiguous).
    "ALTER TABLE installments ADD COLUMN IF NOT EXISTS invoice_id INTEGER REFERENCES invoices(id)",
    `UPDATE installments SET invoice_id = (
        SELECT MIN(inv.id) FROM invoices inv WHERE inv.student_id = installments.student_id
      )
      WHERE invoice_id IS NULL
        AND (SELECT COUNT(*) FROM invoices inv2 WHERE inv2.student_id = installments.student_id) = 1`,
    // Cancel & Reissue invoices: financial docs are never deleted, only voided and reissued.
    "ALTER TABLE invoices ADD COLUMN IF NOT EXISTS is_cancelled INTEGER DEFAULT 0",
    "ALTER TABLE invoices ADD COLUMN IF NOT EXISTS cancelled_reason TEXT",
    "ALTER TABLE invoices ADD COLUMN IF NOT EXISTS cancelled_at TEXT",
    "ALTER TABLE invoices ADD COLUMN IF NOT EXISTS cancels_invoice_id INTEGER",
    // Invoice revisions: a corrected invoice keeps the SAME number and bumps revision (Rev 1 -> Rev 2).
    "ALTER TABLE invoices ADD COLUMN IF NOT EXISTS revision INTEGER DEFAULT 1",
    // JSON copy of the student's installment schedule, frozen at the moment this invoice
    // row was cancelled (see POST /invoice/:n/cancel). Edit Invoice amends installment
    // rows IN PLACE, so without this an archived revision could only show the current
    // schedule. NULL on rows cancelled before this existed; the viewer falls back to the
    // live schedule (with an explanatory note) when it is missing.
    "ALTER TABLE invoices ADD COLUMN IF NOT EXISTS schedule_snapshot TEXT",
    // Unapplied-credit journal. When an invoice is cancelled AFTER receiving payments,
    // the paid receipt rows stay exactly where they are (their invoice_id keeps pointing
    // at the cancelled invoice — that is their audit home). This table is the ONLY thing
    // that moves: one row per explicit admin decision "apply receipt X's money to invoice
    // Y". Everything credit-related is computed from here at read time; no installment,
    // receipt or invoice row is ever mutated by a credit application, and dropping this
    // table returns the system to exactly its prior behavior.
    //   source_installment_id — the paid (receipt-bearing) installment whose invoice
    //                           number has no live revision (a stranded payment)
    //   target_invoice_id     — the invoice row the credit was applied to; counts toward
    //                           that NUMBER's whole chain, so it survives edit/reissue.
    //                           If the target number is later fully cancelled the row is
    //                           simply ignored (credit auto-releases) — never deleted.
    `CREATE TABLE IF NOT EXISTS invoice_credits (
      id SERIAL PRIMARY KEY,
      student_id INTEGER NOT NULL REFERENCES students(id),
      source_installment_id INTEGER NOT NULL REFERENCES installments(id),
      target_invoice_id INTEGER NOT NULL REFERENCES invoices(id),
      amount REAL NOT NULL,
      applied_by INTEGER,
      applied_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
    )`,
    // WHY an Additional Discount was given. The amount was always recorded, the reason
    // never was — so a discounted invoice carried no justification and discounts could
    // not be grouped by cause. reason holds a controlled slug ('online-mode' |
    // 'package-course' | 'hybrid-mode' | 'other') so the dropdown's label can be
    // reworded without orphaning historic rows; note is free text and only meaningful
    // when reason='other'. Both live on `invoices` and NOT on `students`, because
    // students.manual_discount_amount is a derived SUM across invoices and could not
    // represent two invoices discounted for two different reasons. Required-ness is
    // enforced in routes/students.js, not as a CHECK, because pre-existing discounted
    // invoices legitimately have NULL. See migrations/0006_add_manual_discount_reason.sql.
    "ALTER TABLE invoices ADD COLUMN IF NOT EXISTS manual_discount_reason TEXT",
    "ALTER TABLE invoices ADD COLUMN IF NOT EXISTS manual_discount_note TEXT",
    // Has this document reached the customer? first_sent_at NULL means never, which is what
    // makes an invoice a DRAFT: correctable in silence, no revision stamp, nothing emailed.
    // The first send ends that permanently. last_sent_at and send_count are separate because
    // a document may legitimately be re-sent many times and only the FIRST send matters to
    // the rule. first_sent_to records where it actually went rather than trusting the
    // student's current address, which may since have been corrected.
    //
    // READ IT PER INVOICE NUMBER, NOT PER ROW. A reissue keeps the number and adds a row, so
    // once ANY revision has been emailed the number is public and every later change is a
    // correction — including to a Rev 2 nobody has received. Writes stamp only the row that
    // was actually sent (the honest record of which revision the customer holds), so reads
    // must use EXISTS over the number. See migrations/0007_track_document_sends.sql, which
    // also carries the deliberately over-inclusive backfill of pre-tracking rows.
    "ALTER TABLE invoices ADD COLUMN IF NOT EXISTS first_sent_at TEXT",
    "ALTER TABLE invoices ADD COLUMN IF NOT EXISTS first_sent_to TEXT",
    "ALTER TABLE invoices ADD COLUMN IF NOT EXISTS last_sent_at TEXT",
    "ALTER TABLE invoices ADD COLUMN IF NOT EXISTS send_count INTEGER DEFAULT 0",
    // Receipts differ: a corrected receipt takes a FRESH NUMBER rather than a revision, so a
    // row IS its own document and the per-row stamp is the whole answer. Where the chain
    // matters, walk cancels_installment_id as /revise already does.
    "ALTER TABLE installments ADD COLUMN IF NOT EXISTS first_sent_at TEXT",
    "ALTER TABLE installments ADD COLUMN IF NOT EXISTS first_sent_to TEXT",
    "ALTER TABLE installments ADD COLUMN IF NOT EXISTS last_sent_at TEXT",
    "ALTER TABLE installments ADD COLUMN IF NOT EXISTS send_count INTEGER DEFAULT 0",
    "ALTER TABLE syllabus_modules ADD COLUMN IF NOT EXISTS is_flat BOOLEAN DEFAULT FALSE",
    "ALTER TABLE leaves ADD COLUMN IF NOT EXISTS substitute_trainer_id_online INTEGER REFERENCES trainers(id)",
    "ALTER TABLE sessions ADD COLUMN IF NOT EXISTS planned_topic TEXT",
    "ALTER TABLE sessions ADD COLUMN IF NOT EXISTS trainer_notes TEXT",
    "ALTER TABLE sessions ADD COLUMN IF NOT EXISTS attendance_code TEXT",
    "ALTER TABLE leads ADD COLUMN IF NOT EXISTS next_contact TEXT",
    "ALTER TABLE leads ADD COLUMN IF NOT EXISTS whatsapp TEXT",
    "ALTER TABLE leads ADD COLUMN IF NOT EXISTS salutation TEXT",
    "ALTER TABLE leads ADD COLUMN IF NOT EXISTS first_name TEXT",
    "ALTER TABLE leads ADD COLUMN IF NOT EXISTS last_name TEXT",
    "ALTER TABLE leads ADD COLUMN IF NOT EXISTS highest_qualification TEXT",
    "ALTER TABLE leads ADD COLUMN IF NOT EXISTS city_district TEXT",
    "ALTER TABLE leads ADD COLUMN IF NOT EXISTS referred_by TEXT",
    "ALTER TABLE leads ADD COLUMN IF NOT EXISTS training_centre TEXT",
    "ALTER TABLE leads ADD COLUMN IF NOT EXISTS custom_data TEXT",
    "ALTER TABLE leads ADD COLUMN IF NOT EXISTS updated_at TEXT",
    `CREATE TABLE IF NOT EXISTS lead_custom_fields (
      id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      field_key TEXT UNIQUE NOT NULL,
      label TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'text',
      options TEXT,
      required BOOLEAN DEFAULT FALSE,
      placeholder TEXT,
      default_value TEXT,
      sort_order INTEGER DEFAULT 0,
      active BOOLEAN DEFAULT TRUE,
      created_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
    )`,
    `CREATE TABLE IF NOT EXISTS lead_activities (
      id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      lead_id INTEGER REFERENCES leads(id),
      type TEXT NOT NULL,
      note TEXT,
      created_by INTEGER REFERENCES users(id),
      created_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
    )`,
    // Saved lead reports. `spec` is the whole report definition as JSON —
    // primary module, owner ids, chosen columns, grouping and filters — so the
    // report builder can round-trip a saved report back into its own UI without
    // this table having to grow a column per builder feature.
    `CREATE TABLE IF NOT EXISTS lead_reports (
      id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT,
      spec TEXT NOT NULL,
      shared BOOLEAN DEFAULT FALSE,
      created_by INTEGER REFERENCES users(id),
      created_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS')),
      updated_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
    )`,
    "CREATE INDEX IF NOT EXISTS idx_lead_reports_created_by ON lead_reports(created_by)",
    "ALTER TABLE syllabus_modules ADD COLUMN IF NOT EXISTS no_of_sessions INTEGER",
    "ALTER TABLE syllabus_modules ADD COLUMN IF NOT EXISTS hours_per_session REAL",
    "ALTER TABLE syllabus_modules ADD COLUMN IF NOT EXISTS created_by INTEGER REFERENCES users(id)",
    "ALTER TABLE syllabus_modules ADD COLUMN IF NOT EXISTS created_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))",
    `CREATE TABLE IF NOT EXISTS syllabus_module_files (
      id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      module_id INTEGER REFERENCES syllabus_modules(id),
      draft_token TEXT,
      file_name TEXT NOT NULL,
      s3_key TEXT NOT NULL,
      s3_url TEXT,
      extracted_text TEXT,
      uploaded_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
    )`,
    "CREATE INDEX IF NOT EXISTS idx_syllabus_module_files_token ON syllabus_module_files(draft_token)",
    "ALTER TABLE courses ADD COLUMN IF NOT EXISTS modules TEXT",
    `CREATE TABLE IF NOT EXISTS modules (
      id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      status TEXT DEFAULT 'active',
      created_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
    )`,
    `CREATE TABLE IF NOT EXISTS course_modules (
      id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      course_id INTEGER REFERENCES courses(id) ON DELETE CASCADE,
      module_id INTEGER REFERENCES modules(id) ON DELETE CASCADE,
      UNIQUE(course_id, module_id)
    )`,
    `CREATE TABLE IF NOT EXISTS trainer_modules (
      id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      trainer_id INTEGER REFERENCES trainers(id) ON DELETE CASCADE,
      module_id INTEGER REFERENCES modules(id) ON DELETE CASCADE,
      UNIQUE(trainer_id, module_id)
    )`,
    "ALTER TABLE sessions ADD COLUMN IF NOT EXISTS module_id INTEGER REFERENCES syllabus_modules(id)",
    // Link each course syllabus module to the Settings → Modules master list, so trainer
    // qualifications (trainer_modules) and batch assignments all speak the same language.
    "ALTER TABLE syllabus_modules ADD COLUMN IF NOT EXISTS master_module_id INTEGER REFERENCES modules(id)",
    "ALTER TABLE modules ADD COLUMN IF NOT EXISTS hours REAL",
    // Per-trainer time slots within a batch: each module→trainer assignment can run in
    // its own daily slot; schedule_mode decides if modules run one-after-another
    // ('sequential') or side-by-side each day ('parallel').
    "ALTER TABLE batch_module_trainers ADD COLUMN IF NOT EXISTS time_slot TEXT",
    // Per-trainer room within a batch (falls back to the batch-level room)
    "ALTER TABLE batch_module_trainers ADD COLUMN IF NOT EXISTS room TEXT",
    // Per-trainer delivery mode within a batch (falls back to the batch-level mode)
    "ALTER TABLE batch_module_trainers ADD COLUMN IF NOT EXISTS mode TEXT",
    "ALTER TABLE batches ADD COLUMN IF NOT EXISTS schedule_mode TEXT DEFAULT 'sequential'",
    // How many modules a 'parallel' batch runs side by side. Parallel used to start every
    // covered module on day one, which needed one distinct daily slot per module — six
    // phases meant six slots. This caps the concurrent tracks; the rest queue and start as
    // soon as a running module ends. Ignored in sequential mode.
    "ALTER TABLE batches ADD COLUMN IF NOT EXISTS parallel_group_size INTEGER",
    // Auto-generated human-readable identifier codes (PREFIX + YYMMDD + count).
    // Additive: centers.code / trainers.trainer_code / students.student_code already
    // exist; these add the missing ones. All nullable + UNIQUE so old rows stay valid.
    "ALTER TABLE courses ADD COLUMN IF NOT EXISTS code TEXT",
    "ALTER TABLE modules ADD COLUMN IF NOT EXISTS code TEXT",
    "ALTER TABLE batches ADD COLUMN IF NOT EXISTS batch_code TEXT",
    "ALTER TABLE users ADD COLUMN IF NOT EXISTS user_code TEXT",
    "CREATE UNIQUE INDEX IF NOT EXISTS ux_courses_code ON courses(code)",
    "CREATE UNIQUE INDEX IF NOT EXISTS ux_modules_code ON modules(code)",
    "CREATE UNIQUE INDEX IF NOT EXISTS ux_batches_batch_code ON batches(batch_code)",
    "CREATE UNIQUE INDEX IF NOT EXISTS ux_users_user_code ON users(user_code)",
    `CREATE TABLE IF NOT EXISTS batch_module_trainers (
      id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      batch_id INTEGER REFERENCES batches(id) ON DELETE CASCADE,
      trainer_id INTEGER REFERENCES trainers(id),
      module_id INTEGER REFERENCES syllabus_modules(id) ON DELETE CASCADE,
      UNIQUE(batch_id, module_id)
    )`,
    // Which syllabus modules a batch covers. Empty for a batch = the whole course
    // (backward-compatible); rows here scope session generation to just those modules,
    // so you can run a batch for a single module of a multi-module course.
    `CREATE TABLE IF NOT EXISTS batch_modules (
      id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      batch_id INTEGER REFERENCES batches(id) ON DELETE CASCADE,
      module_id INTEGER REFERENCES syllabus_modules(id) ON DELETE CASCADE,
      UNIQUE(batch_id, module_id)
    )`,
    // Audit trail of module changes on a batch. A batch's modules are fixed once it
    // exists — the only permitted changes are adding a module, or removing one that has
    // not been taught yet — so this table is the record of how a batch's syllabus scope
    // grew over time. Titles and names are stored as snapshots on purpose: the history
    // must still read correctly after a module is renamed or a trainer leaves.
    `CREATE TABLE IF NOT EXISTS batch_module_history (
      id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      batch_id INTEGER REFERENCES batches(id) ON DELETE CASCADE,
      module_id INTEGER,
      module_title TEXT,
      -- 'completed' and 'reopened' are allowed too: the CHECK is widened by a
      -- migration further down (batch_module_history_action_check), which also runs
      -- on a fresh database, so this narrow list is never the live one.
      action TEXT NOT NULL CHECK(action IN ('added','removed')),
      trainer_id INTEGER,
      trainer_name TEXT,
      time_slot TEXT,
      starts_on TEXT,
      sessions_created INTEGER DEFAULT 0,
      sessions_removed INTEGER DEFAULT 0,
      old_end_date TEXT,
      new_end_date TEXT,
      note TEXT,
      changed_by INTEGER,
      changed_by_name TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    "CREATE INDEX IF NOT EXISTS ix_batch_module_history_batch ON batch_module_history(batch_id)",
    // Audit trail of mid-batch trainer changes (Transfer Sessions). Sessions that
    // already have attendance never move — this records who took over, from when,
    // and how many sessions actually transferred. Names are snapshots on purpose,
    // so the log still reads correctly after a trainer leaves.
    `CREATE TABLE IF NOT EXISTS trainer_change_log (
      id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      batch_id INTEGER REFERENCES batches(id) ON DELETE CASCADE,
      module_id INTEGER,
      old_trainer_id INTEGER,
      old_trainer_name TEXT,
      new_trainer_id INTEGER,
      new_trainer_name TEXT,
      effective_from DATE,
      sessions_moved INTEGER DEFAULT 0,
      reason TEXT,
      changed_by INTEGER,
      changed_by_name TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    "CREATE INDEX IF NOT EXISTS ix_trainer_change_log_batch ON trainer_change_log(batch_id)",
    // Per-module lifecycle on a batch: 'active' until an admin marks it complete.
    // actual_end_date records when it was completed (vs the planned end date).
    "ALTER TABLE batch_modules ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'active'",
    "ALTER TABLE batch_modules ADD COLUMN IF NOT EXISTS actual_end_date TEXT",
    // Redesign foundation (additive, backfilled below): every module a batch delivers
    // gets an immutable UID ({batch name}-M{n}), a frozen name snapshot, and its own
    // start/end dates derived from its real sessions. Backfills are IS NULL-guarded so
    // they are idempotent — safe to run on every boot.
    "ALTER TABLE batch_modules ADD COLUMN IF NOT EXISTS batch_module_uid TEXT",
    "ALTER TABLE batch_modules ADD COLUMN IF NOT EXISTS module_name_snap TEXT",
    "ALTER TABLE batch_modules ADD COLUMN IF NOT EXISTS start_date TEXT",
    "ALTER TABLE batch_modules ADD COLUMN IF NOT EXISTS end_date TEXT",
    "ALTER TABLE batch_modules ADD COLUMN IF NOT EXISTS sequence_order INTEGER DEFAULT 0",
    // Admin-chosen earliest start for a module, set on the New Batch form. Kept apart
    // from start_date (the planned/actual date derived from real sessions) so the
    // post-generation date sync never erases the admin's intent — regenerating the
    // schedule keeps honouring the same override.
    "ALTER TABLE batch_modules ADD COLUMN IF NOT EXISTS start_date_override TEXT",
    `UPDATE batch_modules bm SET batch_module_uid = sub.uid FROM (
       SELECT bm2.id, b.name || '-M' || ROW_NUMBER() OVER (PARTITION BY bm2.batch_id ORDER BY bm2.id) AS uid
       FROM batch_modules bm2 JOIN batches b ON b.id = bm2.batch_id
     ) sub WHERE sub.id = bm.id AND bm.batch_module_uid IS NULL`,
    `UPDATE batch_modules bm SET module_name_snap = sm.title FROM syllabus_modules sm
     WHERE sm.id = bm.module_id AND bm.module_name_snap IS NULL`,
    `UPDATE batch_modules bm SET start_date = s.mn, end_date = s.mx FROM (
       SELECT batch_id, module_id, MIN(date) mn, MAX(date) mx FROM sessions
       WHERE status NOT IN ('suspended','cancelled') GROUP BY batch_id, module_id
     ) s WHERE s.batch_id = bm.batch_id AND s.module_id = bm.module_id AND bm.start_date IS NULL`,
    "CREATE INDEX IF NOT EXISTS ix_batch_modules_uid ON batch_modules(batch_module_uid)",
    // Sessions point at the exact batch_modules row (nullable: NULL = flat/no-module
    // batch, Mode B). module_id is kept — batch_module_id is the redesign's join key.
    "ALTER TABLE sessions ADD COLUMN IF NOT EXISTS batch_module_id INTEGER REFERENCES batch_modules(id)",
    "ALTER TABLE sessions ADD COLUMN IF NOT EXISTS cancel_type TEXT",
    `UPDATE sessions s SET batch_module_id = bm.id FROM batch_modules bm
     WHERE bm.batch_id = s.batch_id AND bm.module_id = s.module_id
       AND s.batch_module_id IS NULL AND s.module_id IS NOT NULL`,
    "CREATE INDEX IF NOT EXISTS ix_sessions_batch_module ON sessions(batch_module_id)",
    // Mode B (flat) batches: total planned hours at batch level; slot/trainer/hpd
    // already exist on batches (time_slot, trainer_id, hours_per_day).
    "ALTER TABLE batches ADD COLUMN IF NOT EXISTS total_hours INTEGER",
    `CREATE TABLE IF NOT EXISTS enrollments (
      id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      student_id INTEGER REFERENCES students(id),
      batch_id INTEGER REFERENCES batches(id),
      status TEXT DEFAULT 'active' CHECK(status IN ('active','completed','transferred')),
      enrolled_date TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD')),
      ended_date TEXT,
      UNIQUE(student_id, batch_id)
    )`,
    // ── Center tier + discount + bank details ──────────────────────────
    // Tier reflects the city-type the center sits in and drives a default
    // discount% (editable). Bank details auto-populate onto that center's invoices.
    "ALTER TABLE centers ADD COLUMN IF NOT EXISTS tier TEXT",
    "ALTER TABLE centers ADD COLUMN IF NOT EXISTS discount_type TEXT DEFAULT 'percent'",
    "ALTER TABLE centers ADD COLUMN IF NOT EXISTS discount_value REAL DEFAULT 0",
    "ALTER TABLE centers ADD COLUMN IF NOT EXISTS bank_name TEXT",
    "ALTER TABLE centers ADD COLUMN IF NOT EXISTS bank_account_name TEXT",
    "ALTER TABLE centers ADD COLUMN IF NOT EXISTS bank_account_number TEXT",
    "ALTER TABLE centers ADD COLUMN IF NOT EXISTS bank_ifsc TEXT",
    "ALTER TABLE centers ADD COLUMN IF NOT EXISTS bank_upi TEXT",
    // ── Per-admission fee breakup (so each admission remembers its own math) ──
    // total_fee (existing) holds the FINAL payable amount after discounts (+GST).
    "ALTER TABLE students ADD COLUMN IF NOT EXISTS base_fee REAL",
    "ALTER TABLE students ADD COLUMN IF NOT EXISTS center_discount_amount REAL DEFAULT 0",
    "ALTER TABLE students ADD COLUMN IF NOT EXISTS manual_discount_amount REAL DEFAULT 0",
    "ALTER TABLE students ADD COLUMN IF NOT EXISTS gst_applied INTEGER DEFAULT 0",
    "ALTER TABLE students ADD COLUMN IF NOT EXISTS gst_amount REAL DEFAULT 0",
    // ── Invoices (raised on Lead → Admission) ──────────────────────────
    `CREATE TABLE IF NOT EXISTS invoices (
      id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      invoice_number TEXT NOT NULL, -- uniqueness is per (invoice_number, revision); see composite index migration below
      student_id INTEGER REFERENCES students(id),
      center_id INTEGER REFERENCES centers(id),
      course_name TEXT,
      base_fee REAL DEFAULT 0,
      center_discount_amount REAL DEFAULT 0,
      manual_discount_amount REAL DEFAULT 0,
      discount_total REAL DEFAULT 0,
      taxable_amount REAL DEFAULT 0,
      gst_applied INTEGER DEFAULT 0,
      gst_amount REAL DEFAULT 0,
      total REAL DEFAULT 0,
      fee_plan TEXT,
      invoice_date TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD')),
      due_date TEXT,
      created_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
    )`,
    // Maps a Regional Manager (one user) to the multiple centers they oversee.
    // Single-center roles (coordinator, center_manager, etc.) keep using users.center_id.
    `CREATE TABLE IF NOT EXISTS user_centers (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      center_id INTEGER NOT NULL REFERENCES centers(id) ON DELETE CASCADE,
      UNIQUE(user_id, center_id)
    )`,
    // The original users.role CHECK only allowed the first five roles. Because
    // admins can now define CUSTOM roles at runtime (custom_roles table), an
    // enumerated CHECK can't know the full set. We drop the constraint and rely
    // on application-layer validation (users.js managedRoles / settings.js
    // loadRoles), which accepts built-in roles plus any admin-defined custom
    // role and rejects anything else. All existing roles remain valid.
    `ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check`,

    // ─────────────────────────────────────────────────────────────────────
    // Access-management additions (Phase 3). ALL ADDITIVE — nothing existing
    // is removed or altered. Every new table is empty by default, and the
    // application layer falls back to the current hard-coded behaviour when a
    // row is absent, so existing functionality is unchanged until an admin
    // explicitly configures something here.
    // ─────────────────────────────────────────────────────────────────────

    // Persisted per-role permission overrides. Referenced by middleware/perm.js
    // (loadMatrix ON CONFLICT) but was never created in code before now. When
    // empty, the matrix is driven entirely by DEFAULTS, so behaviour is
    // identical to today.
    `CREATE TABLE IF NOT EXISTS role_permissions (
      role TEXT NOT NULL,
      perm TEXT NOT NULL,
      allowed INTEGER DEFAULT 0,
      UNIQUE(role, perm)
    )`,

    // Admin-defined custom roles. These extend ROLES at runtime; they do not
    // replace any built-in role. Empty by default.
    `CREATE TABLE IF NOT EXISTS custom_roles (
      id SERIAL PRIMARY KEY,
      key TEXT UNIQUE NOT NULL,
      label TEXT NOT NULL,
      created_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
    )`,

    // Per-role behavioural settings surfaced in Settings → User Roles.
    //   data_scope: NULL/absent  → use existing hard-coded scoping (unchanged)
    //               'all'        → no row filtering
    //               'center'     → own center(s) only
    //               'batch'      → own batches only
    //   discount_ceiling / refund_limit: NULL → no cap (current behaviour)
    //   require_approval_*: 0 → no maker-checker (current behaviour)
    `CREATE TABLE IF NOT EXISTS role_settings (
      role TEXT PRIMARY KEY,
      data_scope TEXT,
      discount_ceiling REAL,
      refund_limit REAL,
      require_approval_delete INTEGER DEFAULT 0,
      require_approval_refund INTEGER DEFAULT 0,
      require_approval_discount INTEGER DEFAULT 0,
      updated_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
    )`,

    // Maker-checker queue. A request is created instead of executing an action
    // when the requester's role requires approval. Empty by default, so no
    // action is ever intercepted unless an admin turns on an approval flag.
    `CREATE TABLE IF NOT EXISTS approval_requests (
      id SERIAL PRIMARY KEY,
      type TEXT NOT NULL,
      requested_by INTEGER REFERENCES users(id),
      requested_by_email TEXT,
      requested_by_role TEXT,
      resource TEXT,
      resource_id TEXT,
      payload TEXT,
      amount REAL,
      status TEXT DEFAULT 'pending',
      decided_by INTEGER REFERENCES users(id),
      decided_by_email TEXT,
      decided_at TEXT,
      reason TEXT,
      created_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
    )`,

    // Ticket escalation SLA configuration (Settings → User Roles → Escalation).
    // scope_key is either '__common__' (the global default hours used when a role
    // has no override) or a role key. Hours are the time allowed at a level before
    // the ticket auto-escalates, per priority. All columns nullable: a NULL on a
    // role row means "fall back to the __common__ value". Empty table => no SLA
    // configured yet, so nothing escalates until an admin sets values.
    `CREATE TABLE IF NOT EXISTS escalation_settings (
      scope_key TEXT PRIMARY KEY,
      sla_hot_hours REAL,
      sla_warm_hours REAL,
      sla_cold_hours REAL,
      updated_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
    )`,

    // Support tickets. A ticket is raised by any user and travels up an
    // escalation ladder (see middleware/ticket-ladder.js). assigned_role is the
    // ladder rung currently responsible; level is the 1-based rung index.
    // due_at is when the current rung breaches SLA (computed from
    // escalation_settings by priority). priority is hot|warm|cold.
    `CREATE TABLE IF NOT EXISTS tickets (
      id SERIAL PRIMARY KEY,
      subject TEXT NOT NULL,
      description TEXT,
      priority TEXT NOT NULL DEFAULT 'warm',
      status TEXT NOT NULL DEFAULT 'open',
      raised_by INTEGER,
      raised_by_email TEXT,
      raised_by_role TEXT,
      center_id INTEGER,
      assigned_role TEXT,
      level INTEGER NOT NULL DEFAULT 1,
      due_at TEXT,
      last_response_at TEXT,
      resolved_at TEXT,
      closed_at TEXT,
      created_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS')),
      updated_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
    )`,

    // Threaded conversation on a ticket. A followup by a responder (non-raiser)
    // counts as a response and stops the SLA clock for that rung.
    `CREATE TABLE IF NOT EXISTS ticket_followups (
      id SERIAL PRIMARY KEY,
      ticket_id INTEGER NOT NULL,
      author_id INTEGER,
      author_email TEXT,
      author_role TEXT,
      body TEXT NOT NULL,
      is_response BOOLEAN DEFAULT false,
      created_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
    )`,

    // Audit trail of every escalation hop (auto on SLA breach, or manual).
    `CREATE TABLE IF NOT EXISTS ticket_escalations (
      id SERIAL PRIMARY KEY,
      ticket_id INTEGER NOT NULL,
      from_role TEXT,
      to_role TEXT,
      from_level INTEGER,
      to_level INTEGER,
      reason TEXT,
      created_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
    )`,

    // Files/images attached to a ticket (on the original request or a reply).
    // followup_id is NULL for attachments made with the ticket itself. Files are
    // stored in S3 when configured, otherwise on local disk under backend/uploads/public;
    // file_url is what the browser loads either way.
    `CREATE TABLE IF NOT EXISTS ticket_attachments (
      id SERIAL PRIMARY KEY,
      ticket_id INTEGER NOT NULL,
      followup_id INTEGER,
      file_name TEXT,
      file_url TEXT,
      file_key TEXT,
      content_type TEXT,
      size_bytes INTEGER,
      uploaded_by INTEGER,
      uploaded_by_email TEXT,
      created_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
    )`,

    // Supporting documents for a leave request — a medical certificate, a letter
    // from a parent, a wedding invite. Same shape as ticket_attachments so the S3
    // helpers and the streaming route behave identically; the bucket is private, so
    // file_url is only a record of where the object lives and is never given to a
    // browser. Rows are kept if a leave is rejected: the proof is the justification
    // for the decision and deleting it would erase the audit trail.
    `CREATE TABLE IF NOT EXISTS leave_attachments (
      id SERIAL PRIMARY KEY,
      leave_id INTEGER NOT NULL,
      file_name TEXT,
      file_url TEXT,
      file_key TEXT,
      content_type TEXT,
      size_bytes INTEGER,
      uploaded_by INTEGER,
      created_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
    )`,
    `CREATE INDEX IF NOT EXISTS idx_leave_attachments_leave ON leave_attachments(leave_id)`,

    // External (API) tickets — submitted by third-party apps via the public,
    // API-key-protected endpoint POST /api/external-tickets/submit. They are kept
    // separate from internal `tickets` (no escalation ladder / raiser role). Admin
    // views them under the "External Tickets" button and can email the submitter.
    `CREATE TABLE IF NOT EXISTS external_tickets (
      id SERIAL PRIMARY KEY,
      name TEXT,
      email TEXT,
      phone TEXT,
      title TEXT NOT NULL,
      description TEXT,
      source TEXT,
      status TEXT DEFAULT 'open',
      last_emailed_at TEXT,
      created_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
    )`,
    `CREATE TABLE IF NOT EXISTS external_ticket_attachments (
      id SERIAL PRIMARY KEY,
      external_ticket_id INTEGER NOT NULL,
      file_name TEXT,
      file_url TEXT,
      file_key TEXT,
      content_type TEXT,
      size_bytes INTEGER,
      created_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
    )`,
    `CREATE TABLE IF NOT EXISTS external_ticket_emails (
      id SERIAL PRIMARY KEY,
      external_ticket_id INTEGER NOT NULL,
      to_email TEXT,
      subject TEXT,
      body TEXT,
      sent_by INTEGER,
      sent_by_email TEXT,
      created_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
    )`,

    // Central log of EVERY email dispatched via notifications.sendEmail(), so the
    // admin "Sent Mails" page has a single source of truth. Written on both success
    // and failure (status = 'sent' | 'failed'). Logging is best-effort and must never
    // break mail delivery. `module` is a free-text tag of what triggered the send.
    `CREATE TABLE IF NOT EXISTS sent_emails (
      id SERIAL PRIMARY KEY,
      to_email TEXT,
      cc TEXT,
      bcc TEXT,
      subject TEXT,
      body TEXT,
      status TEXT DEFAULT 'sent',
      message_id TEXT,
      error TEXT,
      module TEXT,
      created_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
    )`,

    // CEO-configurable ticket escalation ladders (Settings → Escalation Matrix).
    // One row per raiser role; `rungs` is a JSON array of role keys in escalation
    // order (the ordered chain a ticket climbs). Empty table => the hard-coded
    // DEFAULT_LADDERS in middleware/ticket-ladder.js apply unchanged, so behaviour
    // is identical until the CEO edits a ladder here.
    `CREATE TABLE IF NOT EXISTS escalation_ladders (
      raiser_role TEXT PRIMARY KEY,
      rungs TEXT NOT NULL,
      updated_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
    )`,
    `CREATE TABLE IF NOT EXISTS email_templates (
      id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      name TEXT NOT NULL,
      category TEXT,
      subject TEXT,
      body TEXT NOT NULL,
      is_default INTEGER DEFAULT 0,
      is_active INTEGER DEFAULT 1,
      attachments TEXT,
      created_by INTEGER REFERENCES users(id),
      created_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS')),
      updated_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
    )`,
    // Form Builder (Leads -> Forms). A form is one row: `fields` is the JSON the
    // builder produced, `settings` the JSON its Settings dialog produced. Keeping
    // both as JSON rather than child tables is deliberate — a form's shape is
    // edited as a whole document, never field-by-field, and a response must be
    // readable years later against the shape it was actually filled against.
    // `slug` is what the printed QR code encodes (/f/<slug>), so it can never be
    // reused or reassigned; status stays 'draft' until someone publishes.
    `CREATE TABLE IF NOT EXISTS forms (
      id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      slug TEXT UNIQUE NOT NULL,
      title TEXT NOT NULL,
      description TEXT,
      fields TEXT NOT NULL DEFAULT '[]',
      settings TEXT,
      status TEXT NOT NULL DEFAULT 'draft',
      created_by INTEGER REFERENCES users(id),
      created_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS')),
      updated_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS')),
      published_at TEXT
    )`,
    // One row per submission. `data` snapshots each answer WITH its label and
    // type, so editing or deleting a field later never rewrites history.
    // lead_id links to the leads row it produced (NULL when the form has
    // auto-create switched off, or when nothing identifiable was filled in).
    `CREATE TABLE IF NOT EXISTS form_responses (
      id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      form_id INTEGER NOT NULL REFERENCES forms(id),
      data TEXT NOT NULL,
      lead_id INTEGER REFERENCES leads(id),
      source TEXT,
      ip TEXT,
      submitted_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
    )`,
    "CREATE INDEX IF NOT EXISTS idx_form_responses_form ON form_responses(form_id)",
    // Invoice revisions coexist under the SAME number (Rev 1 -> Rev 2, old marked VOID),
    // so uniqueness must be per (invoice_number, revision) — NOT invoice_number alone.
    // Runs last so the invoices table + revision column definitely exist first.
    "ALTER TABLE invoices ADD COLUMN IF NOT EXISTS revision INTEGER DEFAULT 1",
    "ALTER TABLE invoices DROP CONSTRAINT IF EXISTS invoices_invoice_number_key",
    "CREATE UNIQUE INDEX IF NOT EXISTS invoices_number_revision_key ON invoices (invoice_number, revision)",
    // ── Assessments: brief, per-student progress, and student submissions ──────
    // The assessment row only carried a title, so "View" had nothing to show. The
    // brief is where the trainer writes what the students actually have to do; the
    // attached files are the supporting material.
    "ALTER TABLE assessments ADD COLUMN IF NOT EXISTS description TEXT",
    "ALTER TABLE assessments ADD COLUMN IF NOT EXISTS created_by INTEGER REFERENCES users(id)",
    "ALTER TABLE assessments ADD COLUMN IF NOT EXISTS created_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))",
    // A submissions row now serves two purposes: the student's own progress marker
    // (todo / in_progress / done) and, once they hand work in, the submission itself.
    // Those are separate states — a student can be "in progress" long before there is
    // anything to hand in — so a row can exist with submitted_at NULL. Every query
    // that counts or grades submissions must therefore test `submitted_at IS NOT NULL`
    // rather than treat the existence of a row as proof that work arrived.
    "ALTER TABLE submissions ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'todo'",
    "ALTER TABLE submissions ADD COLUMN IF NOT EXISTS links TEXT",
    "ALTER TABLE submissions ADD COLUMN IF NOT EXISTS updated_at TEXT",
    // Rows that pre-date the status column were all real hand-ins.
    "UPDATE submissions SET status='done' WHERE status IS NULL AND submitted_at IS NOT NULL",
    // One row per student per assessment. Without this the submit endpoint inserted a
    // fresh row on every click, so a student who submitted twice counted twice and
    // could be graded twice.
    "CREATE UNIQUE INDEX IF NOT EXISTS ux_submissions_assessment_student ON submissions (assessment_id, student_id)",
    // The work a student hands in. A dedicated table rather than a JSON column, for
    // the same reason as assessment_files: one row per file keeps the per-file audit
    // trail (who uploaded what, when, how big) and lets a single file be removed.
    // Bytes live in S3 — the container is replaced on every deploy, so disk is not
    // durable — and the bucket is private, so downloads are proxied through
    // GET /assessments/submission-files/:id.
    `CREATE TABLE IF NOT EXISTS submission_files (
      id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      submission_id INTEGER NOT NULL REFERENCES submissions(id) ON DELETE CASCADE,
      file_name TEXT,
      file_url TEXT,
      file_key TEXT,
      content_type TEXT,
      size_bytes BIGINT,
      uploaded_by INTEGER REFERENCES users(id),
      uploaded_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
    )`,
    "CREATE INDEX IF NOT EXISTS idx_submission_files_submission ON submission_files (submission_id)",

    // ── Quiz questions ────────────────────────────────────────────────────────
    // A quiz is still an assessments row (type='quiz'); these hang off it. An
    // assignment is a brief you hand work in against, but a quiz is a paper the
    // student answers in the browser question by question, so the questions need
    // real structure rather than a blob of text.
    //
    // Four question types, chosen before the question is written because they need
    // different fields:
    //   mcq          — one correct option out of several
    //   truefalse    — the same thing with the two options supplied for you
    //   multiselect  — several correct options; all of them and no others to score
    //   description  — free text, no options, marked by the trainer
    // The first three are scored on submit; description is the reason a quiz can
    // still land in the grading queue.
    //
    // `position` orders the paper. It is a plain integer rather than a linked list
    // because reordering is rare and a whole-paper rewrite is cheap at this size.
    `CREATE TABLE IF NOT EXISTS quiz_questions (
      id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      assessment_id INTEGER NOT NULL REFERENCES assessments(id) ON DELETE CASCADE,
      position INTEGER DEFAULT 0,
      question_type TEXT NOT NULL DEFAULT 'mcq'
        CHECK(question_type IN ('mcq','truefalse','multiselect','description')),
      question_text TEXT NOT NULL,
      marks INTEGER DEFAULT 1,
      created_by INTEGER REFERENCES users(id),
      created_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
    )`,
    "CREATE INDEX IF NOT EXISTS idx_quiz_questions_assessment ON quiz_questions (assessment_id, position)",

    // The choices for one question. Description questions simply have no rows here.
    // is_correct lives on the option rather than as an "answer" column on the
    // question so that multiselect needs no special case — it is just more than one
    // row flagged true.
    `CREATE TABLE IF NOT EXISTS quiz_options (
      id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      question_id INTEGER NOT NULL REFERENCES quiz_questions(id) ON DELETE CASCADE,
      position INTEGER DEFAULT 0,
      option_text TEXT NOT NULL,
      is_correct BOOLEAN DEFAULT FALSE
    )`,
    "CREATE INDEX IF NOT EXISTS idx_quiz_options_question ON quiz_options (question_id, position)",

    // One row per question per attempt, hanging off the existing submissions row so
    // a quiz attempt IS a submission — it keeps one grading queue, one score, one
    // "did they hand it in" test for the whole app.
    //
    // selected_option_ids is a JSON array rather than a join table: answers are
    // always read and written as a whole question at a time, never queried across
    // students by option, so a join table would add a join for nothing.
    //
    // awarded_marks is filled automatically for the objective types and by the
    // trainer for description questions; NULL means "not yet marked", which is what
    // keeps a part-marked quiz in the grading queue.
    `CREATE TABLE IF NOT EXISTS quiz_answers (
      id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      submission_id INTEGER NOT NULL REFERENCES submissions(id) ON DELETE CASCADE,
      question_id INTEGER NOT NULL REFERENCES quiz_questions(id) ON DELETE CASCADE,
      answer_text TEXT,
      selected_option_ids TEXT,
      awarded_marks NUMERIC,
      auto_scored BOOLEAN DEFAULT FALSE,
      answered_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
    )`,
    // One answer per question per attempt — without this a double-clicked Submit
    // would store the paper twice and score it twice.
    "CREATE UNIQUE INDEX IF NOT EXISTS ux_quiz_answers_submission_question ON quiz_answers (submission_id, question_id)",
    // Quiz results are withheld from students until the trainer releases them. An
    // objective quiz is scored the instant it is handed in, so without this flag the
    // first student to sit it could read their marks — and the answer key by
    // inference — and pass them to everyone sitting it later. Defaults to false so a
    // newly created quiz starts closed; assignments ignore the column entirely.
    "ALTER TABLE assessments ADD COLUMN IF NOT EXISTS results_released BOOLEAN DEFAULT FALSE",
    // A new assessment is a DRAFT: it is invisible to students until a trainer
    // presses Publish. Creating it and setting it up (uploading the brief, building
    // the quiz paper, balancing the marks) used to happen in full view of the batch.
    //
    // The two statements below are a pair and the order matters. Adding the column
    // with DEFAULT TRUE backfills every assessment that already exists as published,
    // so nothing a student can currently see disappears from under them; the second
    // statement then flips the default so everything created from now on starts as a
    // draft. Re-running is harmless: ADD COLUMN IF NOT EXISTS does nothing the second
    // time, and SET DEFAULT is idempotent.
    "ALTER TABLE assessments ADD COLUMN IF NOT EXISTS published BOOLEAN DEFAULT TRUE",
    "ALTER TABLE assessments ALTER COLUMN published SET DEFAULT FALSE",
    // When it was first published. Kept separate from `published` so that
    // unpublishing to make a correction and publishing again does not email the
    // whole batch a second time.
    "ALTER TABLE assessments ADD COLUMN IF NOT EXISTS published_at TEXT",
    // The hour the work is due, as 'HH:MM', alongside the existing date-only
    // due_date. A separate column rather than a wider due_date so that every
    // existing ORDER BY, comparison and display of due_date keeps working untouched;
    // a deadline with no time set simply means the end of that day.
    "ALTER TABLE assessments ADD COLUMN IF NOT EXISTS due_time TEXT",
    // Supporting documents on a leave request (medical certificate, letter, etc.).
    // A coordinator can also ASK for one without deciding the leave — deliberately a
    // flag and not a fourth `status`, because the status column has a CHECK constraint
    // and because a leave awaiting paperwork is still genuinely pending: widening the
    // status would have made the Pending count lie and created a limbo state nobody
    // watches. Cleared back to NULL as soon as the applicant attaches something.
    "ALTER TABLE leaves ADD COLUMN IF NOT EXISTS documents_requested_at TEXT",
    "ALTER TABLE leaves ADD COLUMN IF NOT EXISTS documents_requested_note TEXT",
    "ALTER TABLE leaves ADD COLUMN IF NOT EXISTS documents_requested_by INTEGER REFERENCES users(id)",
    // Marking a module complete, and putting it back to active, are now both recorded
    // in batch_module_history. The original CHECK only allowed 'added' and 'removed'
    // because those were the only two things that could ever happen to a batch's
    // module list; completion is reversible now, so the log has to be able to hold
    // both halves of that. Dropped and re-added rather than widened in place because
    // Postgres has no ALTER CONSTRAINT for a CHECK — the drop runs first on every
    // boot, so the add always succeeds and re-running is harmless. No existing row
    // is affected: 'added' and 'removed' remain valid.
    "ALTER TABLE batch_module_history DROP CONSTRAINT IF EXISTS batch_module_history_action_check",
    "ALTER TABLE batch_module_history ADD CONSTRAINT batch_module_history_action_check CHECK (action IN ('added','removed','completed','reopened'))",
    // How many cancelled classes a reopen put back. sessions_created counts classes
    // that were newly generated, which a reopen never does — it revives rows that
    // were already there — so conflating the two would make the history read as if
    // the schedule had grown.
    "ALTER TABLE batch_module_history ADD COLUMN IF NOT EXISTS sessions_restored INTEGER DEFAULT 0",
    // 'not-interested' is a lead stage of its own (migrations/0010). Widening the stage
    // CHECK is additive, so — like 0009's table — it also runs here: code that offers the
    // stage must never meet a database that rejects it. It only REPLACES an existing
    // stage check that lacks the value; it never adds one where none exists, and every row
    // that passed the old four-value check passes the new one. Moving existing leads into
    // the new stage is a data decision and stays in 0010, applied by hand.
    `DO $$
    DECLARE c record;
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'leads'::regclass AND contype = 'c'
                    AND pg_get_constraintdef(oid) ILIKE '%stage%'
                    AND pg_get_constraintdef(oid) NOT LIKE '%not-interested%') THEN
        FOR c IN SELECT conname FROM pg_constraint
                  WHERE conrelid = 'leads'::regclass AND contype = 'c'
                    AND pg_get_constraintdef(oid) ILIKE '%stage%' LOOP
          EXECUTE format('ALTER TABLE leads DROP CONSTRAINT %I', c.conname);
        END LOOP;
        ALTER TABLE leads ADD CONSTRAINT leads_stage_check
          CHECK (stage IN ('enquiry','lead','hot-lead','converted','not-interested'));
      END IF;
    END $$`,
  ];
  for (const sql of migrations) {
    try { await db.exec(sql); } catch(e) { /* column already exists — ignore */ }
  }

  // One-time backfill: migrate legacy courses.modules JSON (name tags) into the modules/course_modules tables
  try {
    const legacy = await db.prepare("SELECT id, modules FROM courses WHERE modules IS NOT NULL AND modules <> ''").all();
    for (const course of legacy) {
      let names = [];
      try { names = JSON.parse(course.modules) || []; } catch(e) { continue; }
      for (const raw of names) {
        const name = (raw || '').trim();
        if (!name) continue;
        await db.prepare('INSERT INTO modules (name) VALUES (?) ON CONFLICT (name) DO NOTHING').run(name);
        const mod = await db.prepare('SELECT id FROM modules WHERE name=?').get(name);
        if (mod) await db.prepare('INSERT INTO course_modules (course_id, module_id) VALUES (?,?) ON CONFLICT (course_id, module_id) DO NOTHING').run(course.id, mod.id);
      }
    }
  } catch(e) { console.error('Module backfill failed:', e.message); }

  // One-time backfill: create an enrollment row for each student's current batch (if not already tracked)
  try {
    const untracked = await db.prepare(`SELECT s.id, s.batch_id, s.status FROM students s
      WHERE s.batch_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM enrollments e WHERE e.student_id = s.id AND e.batch_id = s.batch_id
      )`).all();
    for (const s of untracked) {
      await db.prepare("INSERT INTO enrollments (student_id,batch_id,status) VALUES (?,?,?) ON CONFLICT (student_id,batch_id) DO NOTHING")
        .run(s.id, s.batch_id, s.status === 'active' ? 'active' : 'completed');
    }
    // Recover batches a student was in BEFORE this table existed but has since moved on from —
    // the only surviving trace of those old enrollments is the batch_id stamped on their certificate.
    const certBatches = await db.prepare(`SELECT DISTINCT c.student_id, c.batch_id FROM certificates c
      WHERE c.batch_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM enrollments e WHERE e.student_id = c.student_id AND e.batch_id = c.batch_id
      )`).all();
    for (const c of certBatches) {
      await db.prepare("INSERT INTO enrollments (student_id,batch_id,status,ended_date) VALUES (?,?,'completed',?) ON CONFLICT (student_id,batch_id) DO NOTHING")
        .run(c.student_id, c.batch_id, new Date().toISOString().slice(0, 10));
    }
  } catch(e) { console.error('Enrollment backfill failed:', e.message); }

  // Data cleanup: remove exact duplicate holidays (same name + year, keep lowest id)
  try {
    await db.exec("DELETE FROM holidays WHERE id NOT IN (SELECT MIN(id) FROM holidays GROUP BY name, year)");
  } catch(e) {}

  // Nagpur center seed DISABLED — real centers are entered via the UI.
  // (Previously re-inserted the Nagpur/C05 center on every startup, which made
  //  it reappear even after being deleted.)
  // try {
  //   await db.prepare("INSERT OR IGNORE INTO centers (name,code,city,state,type) VALUES (?,?,?,?,?)")
  //     .run('Nagpur', 'C05', 'Nagpur', 'Maharashtra', 'offline');
  // } catch(e) {}

  // Data cleanup: remove trainer records whose user account no longer exists
  try {
    const orphaned = await db.prepare('DELETE FROM trainers WHERE user_id NOT IN (SELECT id FROM users)').run();
    if (orphaned.changes > 0) console.log('Cleaned up', orphaned.changes, 'orphaned trainer record(s).');
  } catch(e) {}

  // Data cleanup: remove user accounts with role=trainer that have no trainers record
  try {
    const orphanedUsers = await db.prepare("DELETE FROM users WHERE role='trainer' AND id NOT IN (SELECT user_id FROM trainers WHERE user_id IS NOT NULL)").run();
    if (orphanedUsers.changes > 0) console.log('Cleaned up', orphanedUsers.changes, 'orphaned trainer user(s).');
  } catch(e) {}

  // ── Syllabus seed (version-controlled — bump SYL_VERSION to force re-seed) ──
  try {
    const SYL_VERSION = '8';
    const cur = await db.prepare("SELECT value FROM app_settings WHERE key='syllabus_version'").get();
    if (!cur || cur.value !== SYL_VERSION) {
      await db.exec("DELETE FROM syllabus_topics; DELETE FROM syllabus_modules;");
      const getCourse  = db.prepare("SELECT id, total_sessions FROM courses WHERE name=?");
      const insModule  = db.prepare("INSERT INTO syllabus_modules (course_id,module_number,title,total_topics) VALUES (?,?,?,?)");
      const insTopic   = db.prepare("INSERT INTO syllabus_topics  (module_id,topic_number,title,status) VALUES (?,?,?,'pending')");

      // 1 topic = 1 hr. Topics per course = total_sessions from the courses table.
      // If the seeded topic list is longer than total_sessions, excess topics are trimmed.
      // If shorter, the last module is padded with "Practice & Revision" topics.
      // Seeded only for the 4 active courses in Settings.
      const SYLLABUS = require('./syllabus-data');

      for (const { course, modules } of SYLLABUS) {
        const row = await getCourse.get(course);
        if (!row) { console.log('Course not found, skipping syllabus:', course); continue; }

        const expected = row.total_sessions || null;

        // Flatten all topics across all modules into a single ordered list
        let flatTopics = modules.flatMap((m, mIdx) =>
          m.topics.map(title => ({ modIdx: mIdx, modTitle: m.title, title }))
        );

        if (expected) {
          if (flatTopics.length > expected) {
            // Trim excess from the end
            flatTopics = flatTopics.slice(0, expected);
          } else {
            // Pad with practice topics into the last module
            const lastModIdx = modules.length - 1;
            const lastModTitle = modules[lastModIdx].title;
            while (flatTopics.length < expected) {
              flatTopics.push({ modIdx: lastModIdx, modTitle: lastModTitle, title: 'Practice & Revision Session ' + (flatTopics.length + 1) });
            }
          }
          console.log(`Syllabus for "${course}": expected ${expected} topics, seeding ${flatTopics.length}`);
        }

        // Rebuild module groups from the (possibly trimmed/padded) flat list
        const modGroups = [];
        flatTopics.forEach(item => {
          if (!modGroups[item.modIdx]) modGroups[item.modIdx] = { title: item.modTitle, topics: [] };
          modGroups[item.modIdx].topics.push(item.title);
        });

        for (const mod of modGroups) {
          if (!mod) continue;
          const mIdx = modGroups.indexOf(mod);
          const { lastInsertRowid: moduleId } = await insModule.run(row.id, mIdx + 1, mod.title, mod.topics.length);
          let tIdx = 0;
          for (const title of mod.topics) {
            await insTopic.run(moduleId, ++tIdx, title);
          }
        }
      }

      await db.prepare("INSERT INTO app_settings (key,value,updated_at) VALUES ('syllabus_version',?,to_char(now(),'YYYY-MM-DD HH24:MI:SS')) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at").run(SYL_VERSION);
      console.log('Syllabus seeded for all courses.');
    }
  } catch(e) { console.error('Syllabus seed error:', e.message); }

  // ── Backfill DISABLED: syllabus modules are no longer auto-linked/created into
  // the Settings → Modules master list. Per user request, creating a syllabus must
  // NOT generate master modules or course_modules links. Left intentionally as a
  // no-op so a restart won't re-create them. (Existing links, if any, are untouched.)

  // ── Session planned-topic assignment ──────────────────────────────────────
  // Runs on every start: populates planned_topic for sessions that don't have one yet
  // Only assigns topics for courses that have syllabus data seeded.
  try {
    const ACTIVE_COURSES = ['AI Data Analytics', 'AI ML', 'AI Web Development', 'Cyber Security'];
    const placeholders = ACTIVE_COURSES.map(() => '?').join(',');

    // Populate planned_topic for active-course sessions that are still NULL
    const batches = await db.prepare(`
      SELECT b.id, b.total_sessions AS batch_sessions, b.course_id,
             c.total_sessions AS course_sessions
      FROM batches b
      JOIN courses c ON b.course_id = c.id
      WHERE c.name IN (${placeholders})
    `).all(...ACTIVE_COURSES);

    const getSyllabus = db.prepare(`
      SELECT st.title
      FROM syllabus_topics st
      JOIN syllabus_modules sm ON st.module_id = sm.id
      WHERE sm.course_id = ?
      ORDER BY sm.module_number, st.topic_number
    `);
    const getSessions = db.prepare(`
      SELECT id FROM sessions WHERE batch_id = ? ORDER BY session_number
    `);
    const setTopic = db.prepare(`UPDATE sessions SET planned_topic = ? WHERE id = ?`);

    let assigned = 0;
    for (const batch of batches) {
      const topics = (await getSyllabus.all(batch.course_id)).map(r => r.title);
      if (!topics.length) continue;
      const sessions = await getSessions.all(batch.id);
      if (!sessions.length) continue;

      // How many syllabus topics cover each session
      const tps = Math.max(1, Math.round(topics.length / sessions.length));

      let idx = 0;
      for (const sess of sessions) {
        const slice = topics.slice(idx * tps, idx * tps + tps);
        if (slice.length) {
          await setTopic.run(slice.join(' | '), sess.id);
          assigned++;
        }
        idx++;
      }
    }
    if (assigned > 0) console.log(`Assigned planned topics to ${assigned} sessions.`);
  } catch(e) { console.error('Session topic assignment error:', e.message); }

  console.log('Database initialised.');
}

module.exports = { db, initDb };
