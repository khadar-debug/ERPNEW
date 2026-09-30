-- Rooman ERP — PostgreSQL schema (converted from database.js's SQLite schema)
-- Dates/timestamps intentionally kept as TEXT (not native TIMESTAMP) and booleans
-- kept as INTEGER (not native BOOLEAN) to preserve exact existing app behavior.
-- Run once against a fresh database: psql -h <host> -U postgres -d erp -f schema.sql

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
  type TEXT DEFAULT 'offline',
  tier TEXT,
  discount_type TEXT DEFAULT 'percent',   -- 'percent' or 'flat'
  discount_value REAL DEFAULT 0,          -- default discount applied to all course fees at this center
  bank_name TEXT,
  bank_account_name TEXT,
  bank_account_number TEXT,
  bank_ifsc TEXT,
  bank_upi TEXT
);

CREATE TABLE IF NOT EXISTS courses (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name TEXT NOT NULL,
  duration_months INTEGER,
  total_sessions INTEGER,
  fee_amount REAL,
  status TEXT DEFAULT 'active',
  description TEXT,
  modules TEXT
);

CREATE TABLE IF NOT EXISTS center_courses (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  center_id INTEGER REFERENCES centers(id) ON DELETE CASCADE,
  course_id INTEGER REFERENCES courses(id) ON DELETE CASCADE,
  UNIQUE(center_id, course_id)
);

CREATE TABLE IF NOT EXISTS modules (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  hours REAL,
  status TEXT DEFAULT 'active',
  created_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
);

CREATE TABLE IF NOT EXISTS course_modules (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  course_id INTEGER REFERENCES courses(id) ON DELETE CASCADE,
  module_id INTEGER REFERENCES modules(id) ON DELETE CASCADE,
  UNIQUE(course_id, module_id)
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

CREATE TABLE IF NOT EXISTS trainer_modules (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  trainer_id INTEGER REFERENCES trainers(id) ON DELETE CASCADE,
  module_id INTEGER REFERENCES modules(id) ON DELETE CASCADE,
  UNIQUE(trainer_id, module_id)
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
  schedule_mode TEXT DEFAULT 'sequential', -- 'sequential' = modules one after another; 'parallel' = several modules run side by side, each trainer in their own slot
  parallel_group_size INTEGER -- parallel mode only: how many modules run at once (>=2). NULL = every covered module at once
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
  total_fee REAL,                          -- FINAL payable amount after discounts (+GST)
  base_fee REAL,                           -- course fee before any discount
  center_discount_amount REAL DEFAULT 0,
  manual_discount_amount REAL DEFAULT 0,
  gst_applied INTEGER DEFAULT 0,
  gst_amount REAL DEFAULT 0,
  admission_date TEXT,
  status TEXT DEFAULT 'active'
);

CREATE TABLE IF NOT EXISTS invoices (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  invoice_number TEXT UNIQUE NOT NULL,
  student_id INTEGER REFERENCES students(id),
  center_id INTEGER REFERENCES centers(id),
  course_name TEXT,
  base_fee REAL DEFAULT 0,
  center_discount_amount REAL DEFAULT 0,
  manual_discount_amount REAL DEFAULT 0,
  -- Why the per-case Additional Discount was given. A controlled slug
  -- ('online-mode' | 'package-course' | 'hybrid-mode' | 'other') so discounts can be
  -- grouped and counted; the note is free text and only meaningful when the reason is
  -- 'other'. Required-ness is enforced by the API (a reason whenever the discount is
  -- above zero, a note when the reason is 'other') rather than by a CHECK, because
  -- invoices raised before this was captured legitimately hold NULL. Shown inside the
  -- ERP only, never on the student's invoice or receipt PDF.
  manual_discount_reason TEXT,
  manual_discount_note TEXT,
  discount_total REAL DEFAULT 0,
  taxable_amount REAL DEFAULT 0,
  gst_applied INTEGER DEFAULT 0,
  gst_amount REAL DEFAULT 0,
  total REAL DEFAULT 0,
  fee_plan TEXT,
  invoice_date TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD')),
  due_date TEXT,
  created_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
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
  attendance_code TEXT,
  module_id INTEGER -- FK to syllabus_modules(id), added via ALTER below (syllabus_modules is declared later in this file)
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

CREATE TABLE IF NOT EXISTS lead_activities (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  lead_id INTEGER REFERENCES leads(id),
  type TEXT NOT NULL,
  note TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
);

CREATE TABLE IF NOT EXISTS syllabus_modules (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  course_id INTEGER REFERENCES courses(id),
  master_module_id INTEGER REFERENCES modules(id), -- link to the Settings → Modules master list
  module_number INTEGER,
  title TEXT,
  total_topics INTEGER DEFAULT 0,
  no_of_sessions INTEGER,
  hours_per_session REAL,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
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

CREATE TABLE IF NOT EXISTS syllabus_module_files (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  module_id INTEGER REFERENCES syllabus_modules(id),
  draft_token TEXT,
  file_name TEXT NOT NULL,
  s3_key TEXT NOT NULL,
  s3_url TEXT,
  extracted_text TEXT,
  uploaded_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
);

CREATE INDEX IF NOT EXISTS idx_syllabus_module_files_token ON syllabus_module_files(draft_token);

ALTER TABLE sessions ADD CONSTRAINT fk_sessions_module_id FOREIGN KEY (module_id) REFERENCES syllabus_modules(id);

-- Optional per-module trainer override for a batch: if a session's module has a row here,
-- that trainer is used instead of the batch's default trainer_id.
CREATE TABLE IF NOT EXISTS batch_module_trainers (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  batch_id INTEGER REFERENCES batches(id) ON DELETE CASCADE,
  trainer_id INTEGER REFERENCES trainers(id),
  module_id INTEGER REFERENCES syllabus_modules(id) ON DELETE CASCADE,
  time_slot TEXT, -- this trainer's own daily slot for these modules (e.g. '10:00-13:00')
  room TEXT,      -- this trainer's own room for these modules (falls back to the batch room)
  mode TEXT,      -- offline/online/hybrid for this trainer's modules (falls back to the batch mode)
  UNIQUE(batch_id, module_id)
);

-- Audit trail of module changes on a batch. A batch's modules are fixed once it exists:
-- the only permitted changes are adding a module, or removing one not yet taught. Module
-- titles and trainer names are snapshots so the history still reads correctly after a
-- rename or after a trainer leaves.
CREATE TABLE IF NOT EXISTS batch_module_history (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  batch_id INTEGER REFERENCES batches(id) ON DELETE CASCADE,
  module_id INTEGER,
  module_title TEXT,
  action TEXT NOT NULL CHECK(action IN ('added','removed')),
  trainer_id INTEGER,
  trainer_name TEXT,
  time_slot TEXT,
  starts_on TEXT,          -- for 'added': the first class date of the new module
  sessions_created INTEGER DEFAULT 0,
  sessions_removed INTEGER DEFAULT 0,
  old_end_date TEXT,       -- set when adding a module forced the batch end date out
  new_end_date TEXT,
  note TEXT,
  changed_by INTEGER,
  changed_by_name TEXT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS ix_batch_module_history_batch ON batch_module_history(batch_id);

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

CREATE TABLE IF NOT EXISTS holidays (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name TEXT NOT NULL,
  date TEXT NOT NULL,
  type TEXT DEFAULT 'national' CHECK(type IN ('national','optional','regional')),
  year INTEGER,
  state TEXT,
  created_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
);

CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at);
CREATE INDEX IF NOT EXISTS idx_audit_user ON audit_logs(user_id);
