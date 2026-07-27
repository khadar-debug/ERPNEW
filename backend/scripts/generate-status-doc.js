/**
 * generate-status-doc.js
 * Generates: Rooman Student ERP — Technical Status Report (Word .docx)
 * Run from project folder: node generate-status-doc.js
 * Output: rooman-erp-status-report.docx (in the same folder)
 */

const {
  Document, Packer, Paragraph, TextRun, Table, TableRow, TableCell,
  HeadingLevel, AlignmentType, BorderStyle, WidthType, ShadingType,
  Header, Footer, PageNumber, VerticalAlign, LevelFormat, PageBreak
} = require('docx');
const fs = require('fs');
const path = require('path');

// ── Colour palette ────────────────────────────────────────────────────────────
const BRAND_BLUE    = '1A3C5E';
const BRAND_LIGHT   = '2E6DA4';
const GREEN         = '217346';
const GREEN_BG      = 'E2EFDA';
const RED           = 'C00000';
const RED_BG        = 'FFE2E2';
const AMBER         = 'B45309';
const AMBER_BG      = 'FFF3CD';
const GRAY_BG       = 'F2F2F2';
const WHITE         = 'FFFFFF';

// ── Helper: thin border ────────────────────────────────────────────────────────
const thinBorder = (color = 'CCCCCC') => ({
  top:    { style: BorderStyle.SINGLE, size: 1, color },
  bottom: { style: BorderStyle.SINGLE, size: 1, color },
  left:   { style: BorderStyle.SINGLE, size: 1, color },
  right:  { style: BorderStyle.SINGLE, size: 1, color },
});

// ── Helper: table cell ─────────────────────────────────────────────────────────
function cell(text, opts = {}) {
  const { bold = false, bg, color, width = 3000, shade = true, align = AlignmentType.LEFT, size = 18 } = opts;
  return new TableCell({
    width: { size: width, type: WidthType.DXA },
    borders: thinBorder('CCCCCC'),
    shading: bg && shade ? { fill: bg, type: ShadingType.CLEAR } : undefined,
    margins: { top: 60, bottom: 60, left: 100, right: 100 },
    verticalAlign: VerticalAlign.CENTER,
    children: [new Paragraph({
      alignment: align,
      children: [new TextRun({
        text,
        font: 'Arial',
        size,
        bold,
        color: color || '000000',
      })],
    })],
  });
}

// ── Helper: status cell (✅ Done / ⚠️ Partial / ❌ Pending) ──────────────────
function statusCell(s) {
  const map = {
    'Done':    { label: 'Done',    bg: GREEN_BG,  color: GREEN  },
    'Partial': { label: 'Partial', bg: AMBER_BG,  color: AMBER  },
    'Pending': { label: 'Pending', bg: RED_BG,    color: RED    },
    'N/A':     { label: 'N/A',     bg: GRAY_BG,   color: '555555' },
  };
  const m = map[s] || map['N/A'];
  return cell(m.label, { bg: m.bg, color: m.color, bold: true, width: 1400, align: AlignmentType.CENTER });
}

// ── Helper: heading row across full table width ───────────────────────────────
function sectionHeaderRow(text, cols, widths) {
  const totalWidth = widths.reduce((a, b) => a + b, 0);
  return new TableRow({
    children: [new TableCell({
      columnSpan: cols,
      width: { size: totalWidth, type: WidthType.DXA },
      borders: thinBorder(BRAND_BLUE),
      shading: { fill: BRAND_BLUE, type: ShadingType.CLEAR },
      margins: { top: 80, bottom: 80, left: 120, right: 120 },
      children: [new Paragraph({
        children: [new TextRun({ text, font: 'Arial', size: 20, bold: true, color: WHITE })],
      })],
    })],
  });
}

// ── Helper: table header row ──────────────────────────────────────────────────
function headerRow(labels, widths) {
  return new TableRow({
    children: labels.map((l, i) => new TableCell({
      width: { size: widths[i], type: WidthType.DXA },
      borders: thinBorder(BRAND_LIGHT),
      shading: { fill: BRAND_LIGHT, type: ShadingType.CLEAR },
      margins: { top: 70, bottom: 70, left: 100, right: 100 },
      children: [new Paragraph({
        children: [new TextRun({ text: l, font: 'Arial', size: 18, bold: true, color: WHITE })],
      })],
    })),
  });
}

// ── Helper: data row ──────────────────────────────────────────────────────────
function dataRow(cells) {
  return new TableRow({ children: cells });
}

// ── Helper: paragraph ─────────────────────────────────────────────────────────
function para(text, opts = {}) {
  const { bold = false, size = 20, color = '000000', spacing = 120, indent = 0 } = opts;
  return new Paragraph({
    indent: indent ? { left: indent } : undefined,
    spacing: { after: spacing },
    children: [new TextRun({ text, font: 'Arial', size, bold, color })],
  });
}

function h1(text) {
  return new Paragraph({
    heading: HeadingLevel.HEADING_1,
    spacing: { before: 320, after: 160 },
    children: [new TextRun({ text, font: 'Arial', size: 36, bold: true, color: BRAND_BLUE })],
  });
}
function h2(text) {
  return new Paragraph({
    heading: HeadingLevel.HEADING_2,
    spacing: { before: 240, after: 120 },
    children: [new TextRun({ text, font: 'Arial', size: 26, bold: true, color: BRAND_LIGHT })],
  });
}
function h3(text) {
  return new Paragraph({
    spacing: { before: 160, after: 80 },
    children: [new TextRun({ text, font: 'Arial', size: 22, bold: true, color: '333333' })],
  });
}

function spacer(n = 1) {
  return Array.from({ length: n }, () => new Paragraph({ spacing: { after: 80 }, children: [new TextRun('')] }));
}

// ── Helper: summary box row ───────────────────────────────────────────────────
function summaryBox(label, value, bg, textColor) {
  return new TableCell({
    width: { size: 2200, type: WidthType.DXA },
    borders: thinBorder('AAAAAA'),
    shading: { fill: bg, type: ShadingType.CLEAR },
    margins: { top: 100, bottom: 100, left: 120, right: 120 },
    children: [
      new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: value, font: 'Arial', size: 48, bold: true, color: textColor })] }),
      new Paragraph({ alignment: AlignmentType.CENTER, spacing: { after: 0 }, children: [new TextRun({ text: label, font: 'Arial', size: 18, color: '333333' })] }),
    ],
  });
}

// ── Build main status table ────────────────────────────────────────────────────
// Cols: Area | Item | Detail | Status
const W = [2000, 2800, 4160, 1400]; // total = 10360

function statusTable(sectionTitle, rows) {
  const tableRows = [
    sectionHeaderRow(sectionTitle, 4, W),
    headerRow(['Area', 'Item', 'Details', 'Status'], W),
    ...rows.map(([area, item, detail, status]) =>
      dataRow([
        cell(area, { width: W[0], size: 18 }),
        cell(item, { width: W[1], bold: true, size: 18 }),
        cell(detail, { width: W[2], size: 18 }),
        statusCell(status),
      ])
    ),
  ];
  return new Table({
    width: { size: 10360, type: WidthType.DXA },
    columnWidths: W,
    rows: tableRows,
  });
}

// ═══════════════════════════════════════════════════════════════════════════════
// DATA
// ═══════════════════════════════════════════════════════════════════════════════

const backendRows = [
  ['Framework',   'Node.js + Express',       'Express 4.18, node:sqlite (built-in, no extra dep), dotenv config', 'Done'],
  ['Server',      'server.js entry point',   'helmet, cors, morgan, rate-limiting, JSON body parser, static SPA serve, global error handler', 'Done'],
  ['API Routes',  '/api/auth',               'POST /login (bcrypt + JWT 8h), POST /refresh, GET /me', 'Done'],
  ['API Routes',  '/api/students',           'CRUD, batch_id filter, status filter, optional email with auto-gen from phone, dynamic UPDATE', 'Done'],
  ['API Routes',  '/api/batches',            'CRUD + trainer conflict check, POST /sessions/generate with force=true support', 'Done'],
  ['API Routes',  '/api/sessions',           'List, update status/topic, topic assignment from syllabus on generate', 'Done'],
  ['API Routes',  '/api/attendance',         'Bulk mark, QR verify, code check-in, /my, /stats, /at-risk, /kpis', 'Done'],
  ['API Routes',  '/api/fees',               'Summary, installments, overdue auto-flag, pay + receipt, payment-history', 'Done'],
  ['API Routes',  '/api/leaves',             'Apply (student/trainer), approve + substitute, reject — all with WhatsApp+Email notifications', 'Done'],
  ['API Routes',  '/api/assessments',        'Create assignment/quiz, list, submit, grade with email notification', 'Done'],
  ['API Routes',  '/api/certificates',       'Dashboard, eligible list, issue (with cert# generation + WhatsApp+Email), eligibility rules enforced', 'Done'],
  ['API Routes',  '/api/leads',              'CRUD, stage pipeline, activities log, Convert-to-Admission flow', 'Done'],
  ['API Routes',  '/api/reports',            'Dashboard, revenue breakdown, batch-completion, trainer-effectiveness, at-risk, MIS-full, cert-pipeline, fees-overdue', 'Done'],
  ['API Routes',  '/api/trainers',           'CRUD, expertise, availability, rating', 'Done'],
  ['API Routes',  '/api/syllabus',           'Module+topic tree, topic coverage log per session', 'Done'],
  ['API Routes',  '/api/settings',           'Centers, courses, notification templates, all integration keys (masked secrets), test email/WhatsApp endpoints', 'Done'],
  ['API Routes',  '/api/holidays',           'CRUD with state filtering, seeded Karnataka 2026 calendar', 'Done'],
  ['API Routes',  '/api/audit',              'Admin-only audit log, filterable by user/resource/action', 'Done'],
  ['Middleware',  'Authentication',          'JWT Bearer token on all routes via middleware/auth.js', 'Done'],
  ['Middleware',  'Role Enforcement',        'requireRole() per-route for admin/coordinator/trainer/student', 'Done'],
  ['Middleware',  'Audit Logging',           'All successful POST/PUT/PATCH/DELETE logged to audit_logs; passwords stripped', 'Done'],
  ['File Uploads','Multer installed',        'multer ^2.2.0 in package.json, but no upload routes wired yet — needed for assignment submissions', 'Pending'],
  ['Zoom API',    'Meeting auto-create',     'API keys stored in app_settings but no auto-create meeting endpoint built', 'Pending'],
  ['Razorpay',    'Online payment gateway',  'Keys stored in settings, no payment initiation or webhook endpoint built', 'Pending'],
  ['DigiLocker',  'Certificate publish',     'Client ID/secret in settings, no DigiLocker API integration built', 'Pending'],
  ['LMS Sync',    'Moodle/external sync',    'Moodle URL+token stored, no actual SCORM/xAPI sync logic built', 'Pending'],
  ['Biometric',   'RFID/fingerprint agent',  'Not built — requires local agent on Windows PC with Mantra/Realtime SDK', 'Pending'],
  ['AI Grading',  'Auto-grade code/MCQ',     'Spec requirement; no AI grading endpoint built', 'Pending'],
  ['Scheduler',   'Cron / background jobs',  'No scheduler — fee overdue reminders require manual trigger or PM2 cron task', 'Pending'],
  ['Health check','/api/health endpoint',    'No /healthz or /readiness probe endpoint — required for load balancers / monitoring', 'Pending'],
];

const dbRows = [
  ['Engine',      'SQLite via node:sqlite',  '21 tables with FK constraints, CHECK constraints, indexes on audit_logs', 'Done'],
  ['Tables',      'Core domain tables',      'users, centers, courses, trainers, batches, students, sessions, attendance, leaves, installments, assessments, submissions, certificates, leads, syllabus_modules, syllabus_topics', 'Done'],
  ['Tables',      'System tables',           'app_settings, notification_templates, audit_logs, holidays, lead_activities, center_courses', 'Done'],
  ['Migrations',  'Schema evolution',        'Safe try/catch ALTER TABLE pattern; new columns added on each startup without data loss', 'Done'],
  ['Seed data',   'Demo users + fixtures',   '4 demo users, 3 centers, 7 courses (expandable), 12 Karnataka 2026 holidays, 17 notification templates, full syllabus for 4 active courses', 'Done'],
  ['Syllabus',    'Version-controlled seed', 'SYL_VERSION flag — bump to force re-seed; auto-assigns planned topics to sessions on startup', 'Done'],
  ['DB path',     'Configurable via env',    'Defaults to C:\\Users\\<user>\\.rooman-erp\\rooman.db — set ERP_DATA_DIR for server deployment', 'Done'],
  ['Production',  'SQLite concurrency',      'SQLite is single-writer. Fine for <50 concurrent users. Migrate to PostgreSQL for multi-centre scale (>200 concurrent)', 'Pending'],
  ['Backups',     'Automated DB backup',     'No built-in backup schedule; cron cp rooman.db must be set up manually on server', 'Pending'],
  ['Migrations',  'Formal migration tool',   'No versioned migration runner (e.g., db-migrate, Flyway). Current ALTER TABLE try/catch works but hard to roll back', 'Pending'],
  ['Indexes',     'Performance indexes',     'Only audit_logs indexed. Add indexes on attendance(student_id), sessions(batch_id, date), installments(student_id, status) for scale', 'Pending'],
];

const frontendRows = [
  ['SPA',         'Single Page App',         'index.html (~4000 lines) — vanilla JS + Bootstrap 5 + inline CSS', 'Done'],
  ['Auth',        'Login / logout',          'JWT stored in localStorage, auto-attached to all API calls, role-based nav', 'Done'],
  ['Dashboard',   'Admin/Coordinator view',  'KPI cards: students, batches, revenue, attendance %, overdue fees, pending certs', 'Done'],
  ['Students',    'Full module',             'List, search, add, edit (with batch assign), view modal (installments + attendance), delete', 'Done'],
  ['Trainers',    'Full module',             'List, add, edit, conflict detection on batch assignment', 'Done'],
  ['Batches',     'Full module',             'List, add, edit, session generation with force-regen, completion %, student count', 'Done'],
  ['Sessions',    'Full module',             'Filter by batch, mark topic covered, regen schedule button', 'Done'],
  ['Attendance',  'Mark + reports',          '4-mode toggle UI (trainer mark, code check-in, QR, biometric placeholder), batch+date filter, summary, submit to API', 'Done'],
  ['Fees',        'Fee management',          'Installment list, pay modal with mode/ref, receipt modal (print-ready), overdue list, summary KPIs', 'Done'],
  ['Leaves',      'Leave management',        'Apply form, pending queue, approve/reject with substitute picker', 'Done'],
  ['Assessments', 'Assignments + Quizzes',   'Create, list, submission view, grade form', 'Done'],
  ['Certificates','Certificate dashboard',   'Eligibility grid (completion%, attendance%, fees), issue button, DOCX download', 'Done'],
  ['Leads',       'CRM pipeline',            'List, add, edit, stage pipeline, Convert-to-Admission flow with pre-fill', 'Done'],
  ['MIS Reports', 'Analytics page',          'Revenue breakdown, batch completion, trainer effectiveness, at-risk students, overdue fees, cert pipeline', 'Done'],
  ['Settings',    'Admin config page',       'Centers, courses, notification templates, integration key management, test email/WhatsApp', 'Done'],
  ['Student view','Self-service portal',     'My attendance, today\'s class + join link, fees, assignments, certificates, leave apply', 'Done'],
  ['Receipts',    'Print-ready receipt',     'Full receipt modal with student, batch, course, payment detail, print button', 'Done'],
  ['Mobile',      'Responsive design',       'Bootstrap 5 grid used but not fully tested on mobile — some modals may overflow on small screens', 'Partial'],
  ['PWA',         'Offline / installable',   'No service worker, no manifest.json, no offline caching', 'Pending'],
  ['Tests',       'Frontend unit tests',     'No automated tests for JavaScript functions or API integration', 'Pending'],
  ['Bundling',    'Build pipeline',          'No Webpack/Vite — all assets served raw from /public; consider bundling for production cache optimisation', 'Pending'],
];

const securityRows = [
  ['Auth',        'JWT authentication',      'RS256 symmetric HMAC with configurable JWT_SECRET, 8h expiry, refresh endpoint', 'Done'],
  ['Auth',        'Password hashing',        'bcryptjs with cost factor 10 on all passwords', 'Done'],
  ['Auth',        'Rate limiting',           '500 req/15min on /api/, 30 req/15min on /api/auth/login', 'Done'],
  ['Auth',        'Role-based access',       'admin / coordinator / trainer / student enforced per route via requireRole()', 'Done'],
  ['Transport',   'Helmet.js headers',       'X-Frame-Options, X-Content-Type, Referrer-Policy set; HSTS enabled in production, CSP disabled (needs wiring)', 'Partial'],
  ['Transport',   'CORS policy',             'Currently origin:true (all origins). Must restrict to erp.rooman.net before go-live', 'Pending'],
  ['Transport',   'HTTPS / SSL',             'No TLS in Node — relies on nginx + certbot (documented in DEPLOY.md); must be provisioned on server', 'Pending'],
  ['Auth',        'JWT_SECRET hardfall',     'Falls back to "rooman-erp-secret-2026" if env var missing — MUST set in .env before production', 'Pending'],
  ['Auth',        'Token revocation',        'No token blacklist — stolen token valid until 8h expiry. Consider refresh-token rotation for sensitive deployments', 'Pending'],
  ['Auth',        'MFA / 2FA',               'Not implemented — recommended for admin accounts', 'Pending'],
  ['Input',       'express-validator',       'Validation on student POST/PUT, auth routes. Remaining routes use basic checks', 'Partial'],
  ['Input',       'SQL injection',           'All DB queries use prepared statements (better-sqlite3) — not vulnerable to SQLi', 'Done'],
  ['Input',       'CSP header',              'contentSecurityPolicy set to false in helmet config — needs to be enabled with correct directives', 'Pending'],
  ['Audit',       'Audit log',               'All write operations (POST/PUT/DELETE) logged with user, IP, resource, payload (passwords stripped)', 'Done'],
  ['Audit',       'Log retention policy',    'audit_logs table grows unbounded — no archival/purge policy set', 'Pending'],
  ['Data',        'Secrets masking',         'Integration API keys masked in GET /settings/integrations response (shows only first 4 chars)', 'Done'],
  ['Data',        'Student data privacy',    'Biometric data not stored. Parent consent flow not yet built for parent portal access', 'Pending'],
];

const notificationRows = [
  ['WhatsApp',    'WATI integration',        'Templated messages via WATI REST API; 9 trigger functions built', 'Done'],
  ['Email',       'SMTP (Office365/Gmail)',   'nodemailer; HTML email for low-attendance, leave, fees, cert, assignments', 'Done'],
  ['SMS',         'TextLocal / MSG91',        'Generic REST SMS endpoint; skips gracefully if key not set', 'Done'],
  ['Triggers',    'Student absent',          'WhatsApp to parent on each absent record', 'Done'],
  ['Triggers',    'Low attendance (<75%)',   'WhatsApp to parent + email to student', 'Done'],
  ['Triggers',    'Leave applied/approved/rejected', 'WhatsApp + email to applicant', 'Done'],
  ['Triggers',    'Fee overdue reminder',    'WhatsApp + email on manual trigger; no scheduled auto-send', 'Partial'],
  ['Triggers',    'Payment received',        'WhatsApp + email on installment payment', 'Done'],
  ['Triggers',    'Certificate issued',      'WhatsApp + email on issue', 'Done'],
  ['Triggers',    'Assignment graded',       'Email to student on grading', 'Done'],
  ['Triggers',    'Unplanned absence flow',  'KPI tracking in DB; auto-escalation tasks (counsellor, coordinator) not yet built', 'Partial'],
  ['Triggers',    'Birthday greetings',      'Template exists in DB, no scheduler built to send daily', 'Pending'],
  ['Config',      'WATI templates',          '9 templates need to be created/approved in WATI dashboard before WhatsApp goes live', 'Pending'],
];

const deployRows = [
  ['Runtime',     'Node.js 20 LTS',          'Confirmed — package.json uses node:sqlite (built-in Node 22+). Ensure Node 22+ on server', 'Done'],
  ['Process mgr', 'PM2',                     'DEPLOY.md documents PM2 startup, pm2 save, pm2 logs', 'Done'],
  ['Reverse proxy','nginx',                  'Config documented in DEPLOY.md — proxy_pass to localhost:3000, Host header forwarded', 'Done'],
  ['SSL',         'Let\'s Encrypt (certbot)', 'Documented in DEPLOY.md — sudo certbot --nginx; auto-renews', 'Pending'],
  ['Domain',      'DNS A record',            'Point erp.rooman.net → server IP in domain registrar', 'Pending'],
  ['Config',      '.env production file',    'Copy .env.example → .env; fill JWT_SECRET, EMAIL_*, WATI_* before first start', 'Pending'],
  ['Container',   'Docker / compose',        'No Dockerfile or docker-compose.yml — consider for consistent dev→prod parity', 'Pending'],
  ['CI/CD',       'GitHub Actions',          'No CI/CD pipeline — manual scp + pm2 restart deploy documented', 'Pending'],
  ['Monitoring',  'Uptime / alerts',         'No monitoring configured — consider UptimeRobot (free) or Grafana + Prometheus', 'Pending'],
  ['Logs',        'Log management',          'PM2 logs only — no centralised log aggregation (Loki, Papertrail, etc.)', 'Pending'],
  ['Backups',     'DB backup cron',          'Manual: cp rooman.db backups/rooman_YYYYMMDD.db — no automated schedule set up', 'Pending'],
  ['Scaling',     'Horizontal scaling',      'SQLite is single-process; horizontal scaling not possible without migrating to PostgreSQL', 'Pending'],
  ['Env',         'ERP_DATA_DIR',            'Set this env var to a path outside /var/www to prevent DB being overwritten on redeploy', 'Pending'],
];

const integrationsRows = [
  ['WhatsApp',    'WATI',                    'URL + Bearer token stored in app_settings; test endpoint in Settings UI', 'Partial'],
  ['Email',       'Outlook / Office 365',    'SMTP host/port/user/pass in app_settings; test endpoint in Settings UI', 'Partial'],
  ['SMS',         'TextLocal / MSG91',       'API key in app_settings; endpoint supports generic Indian SMS providers', 'Partial'],
  ['Payments',    'Razorpay',                'Key ID + Secret in app_settings — no payment initiation, no webhook handler built', 'Pending'],
  ['Video',       'Zoom',                    'OAuth keys in app_settings — no auto-meeting creation endpoint built', 'Pending'],
  ['Certs',       'DigiLocker',              'Client ID + Secret in app_settings — no API calls built', 'Pending'],
  ['LMS',         'Moodle',                  'URL + token in app_settings — no SCORM sync / SSO built', 'Pending'],
  ['Telephony',   'Exotel (outbound call)',  'Full config in app_settings + call endpoint built in students route', 'Done'],
  ['Coding',      'HackerRank / LeetCode',   'Not in scope of current build — not started', 'Pending'],
  ['Biometric',   'Mantra MFS100 / T502',    'Requires local Windows agent — not built; attendance code/QR mode can substitute', 'Pending'],
];

const pendingLaunchRows = [
  ['Critical',    'Set JWT_SECRET in .env',  'Change from default "rooman-erp-secret-2026" to 32+ char random string before first user logs in', 'Pending'],
  ['Critical',    'Configure CORS origin',   'Change cors({ origin: true }) to cors({ origin: "https://erp.rooman.net" }) in server.js', 'Pending'],
  ['Critical',    'Enable HTTPS (SSL)',       'Run certbot on server; update nginx config; test redirect from HTTP', 'Pending'],
  ['Critical',    'Set ERP_DATA_DIR',        'Point database to a persistent path outside the app folder (e.g. /var/erp-data/)', 'Pending'],
  ['Critical',    'Configure email SMTP',    'Add EMAIL_HOST, EMAIL_USER, EMAIL_PASS to .env and test via Settings → Integrations', 'Pending'],
  ['Critical',    'Create WATI templates',   'Create all 9 WhatsApp templates in WATI dashboard and get them approved before student comms go live', 'Pending'],
  ['Important',   'Enable Content Security Policy', 'Remove contentSecurityPolicy: false from helmet() config in server.js; add correct directives', 'Pending'],
  ['Important',   'Set up DB backup cron',   'Add cron job: 0 2 * * * cp /var/erp-data/rooman.db /backups/rooman_$(date +%%Y%%m%%d).db', 'Pending'],
  ['Important',   'Configure PM2 startup',   'pm2 startup && pm2 save on server to survive reboots', 'Pending'],
  ['Important',   'Add /api/health endpoint','Simple GET returning {status:"ok", db:"connected", uptime} for load balancer probe', 'Pending'],
  ['Important',   'Test all 4 user roles',   'Login as admin, coordinator, trainer, student and verify all screens work correctly', 'Pending'],
  ['Nice-to-have','Docker Compose file',     'Containerise for reproducible dev/staging/production environments', 'Pending'],
  ['Nice-to-have','Add DB indexes',          'CREATE INDEX on attendance(student_id), sessions(batch_id, date), installments(student_id, status)', 'Pending'],
  ['Nice-to-have','Integrate Razorpay',      'Build /api/fees/initiate-payment and webhook handler for online fee collection', 'Pending'],
  ['Nice-to-have','File upload endpoint',    'Wire multer for assignment file submissions (/api/assessments/:id/upload)', 'Pending'],
  ['Nice-to-have','Mobile responsiveness',  'Test all modals on 375px viewport (iPhone SE); fix overflows in student portal', 'Pending'],
];

// ═══════════════════════════════════════════════════════════════════════════════
// DOCUMENT ASSEMBLY
// ═══════════════════════════════════════════════════════════════════════════════
const today = new Date().toLocaleDateString('en-IN', { day:'2-digit', month:'long', year:'numeric' });

// Summary stats
const totalItems = backendRows.length + dbRows.length + frontendRows.length + securityRows.length + notificationRows.length + deployRows.length + integrationsRows.length;
const doneItems = [...backendRows,...dbRows,...frontendRows,...securityRows,...notificationRows,...deployRows,...integrationsRows].filter(r=>r[3]==='Done').length;
const partialItems = [...backendRows,...dbRows,...frontendRows,...securityRows,...notificationRows,...deployRows,...integrationsRows].filter(r=>r[3]==='Partial').length;
const pendingItems = [...backendRows,...dbRows,...frontendRows,...securityRows,...notificationRows,...deployRows,...integrationsRows].filter(r=>r[3]==='Pending').length;

const doc = new Document({
  styles: {
    default: { document: { run: { font: 'Arial', size: 20 } } },
    paragraphStyles: [
      {
        id: 'Heading1', name: 'Heading 1', basedOn: 'Normal', next: 'Normal', quickFormat: true,
        run: { size: 40, bold: true, font: 'Arial', color: BRAND_BLUE },
        paragraph: { spacing: { before: 400, after: 200 }, outlineLevel: 0 },
      },
      {
        id: 'Heading2', name: 'Heading 2', basedOn: 'Normal', next: 'Normal', quickFormat: true,
        run: { size: 28, bold: true, font: 'Arial', color: BRAND_LIGHT },
        paragraph: { spacing: { before: 280, after: 140 }, outlineLevel: 1 },
      },
    ],
  },
  sections: [{
    properties: {
      page: {
        size: { width: 15840, height: 12240 }, // A4 Landscape
        margin: { top: 1000, right: 900, bottom: 1000, left: 900 },
        // Landscape uses swapped dims in docx-js — pass portrait values + orientation handled by WidthType
      },
    },
    headers: {
      default: new Header({
        children: [
          new Paragraph({
            border: { bottom: { style: BorderStyle.SINGLE, size: 4, color: BRAND_BLUE } },
            spacing: { after: 80 },
            children: [
              new TextRun({ text: 'Rooman Technologies  |  Student ERP — Technical Status Report  |  ', font: 'Arial', size: 16, color: '555555' }),
              new TextRun({ text: today, font: 'Arial', size: 16, bold: true, color: BRAND_BLUE }),
              new TextRun({ text: '  |  CONFIDENTIAL', font: 'Arial', size: 16, color: RED }),
            ],
          }),
        ],
      }),
    },
    footers: {
      default: new Footer({
        children: [
          new Paragraph({
            border: { top: { style: BorderStyle.SINGLE, size: 2, color: 'CCCCCC' } },
            alignment: AlignmentType.RIGHT,
            children: [
              new TextRun({ text: 'Page ', font: 'Arial', size: 16, color: '888888' }),
              new TextRun({ text: PageNumber.CURRENT, font: 'Arial', size: 16, color: '888888' }),
            ],
          }),
        ],
      }),
    },
    children: [
      // ── TITLE PAGE ─────────────────────────────────────────────────────────
      ...spacer(2),
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { after: 0 },
        children: [new TextRun({ text: 'ROOMAN TECHNOLOGIES', font: 'Arial', size: 56, bold: true, color: BRAND_BLUE })],
      }),
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { after: 40 },
        children: [new TextRun({ text: 'Student ERP — Technical Status Report', font: 'Arial', size: 36, color: BRAND_LIGHT })],
      }),
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { after: 80 },
        children: [
          new TextRun({ text: 'Prepared by: Sahana (Admin)   |   Date: ' + today + '   |   Version: 1.0', font: 'Arial', size: 20, color: '555555' }),
        ],
      }),
      new Paragraph({
        alignment: AlignmentType.CENTER,
        border: { top: { style: BorderStyle.SINGLE, size: 2, color: BRAND_LIGHT }, bottom: { style: BorderStyle.SINGLE, size: 2, color: BRAND_LIGHT } },
        spacing: { before: 100, after: 100 },
        children: [
          new TextRun({ text: `Build Status:  `, font: 'Arial', size: 22, color: '333333' }),
          new TextRun({ text: `${doneItems} Done`, font: 'Arial', size: 22, bold: true, color: GREEN }),
          new TextRun({ text: `   |   `, font: 'Arial', size: 22, color: '999999' }),
          new TextRun({ text: `${partialItems} Partial`, font: 'Arial', size: 22, bold: true, color: AMBER }),
          new TextRun({ text: `   |   `, font: 'Arial', size: 22, color: '999999' }),
          new TextRun({ text: `${pendingItems} Pending`, font: 'Arial', size: 22, bold: true, color: RED }),
          new TextRun({ text: `   out of ${totalItems} tracked items`, font: 'Arial', size: 22, color: '555555' }),
        ],
      }),

      // Summary boxes row
      ...spacer(1),
      new Table({
        width: { size: 11000, type: WidthType.DXA },
        columnWidths: [2200, 2200, 2200, 2200, 2200],
        rows: [
          new TableRow({
            children: [
              summaryBox('Total Tracked', String(totalItems), 'EBF5FB', BRAND_BLUE),
              summaryBox('Done', String(doneItems), GREEN_BG, GREEN),
              summaryBox('Partial', String(partialItems), AMBER_BG, AMBER),
              summaryBox('Pending', String(pendingItems), RED_BG, RED),
              summaryBox('Critical Pre-launch', '6', 'FFE8E8', RED),
            ],
          }),
        ],
      }),

      ...spacer(2),

      // ── EXECUTIVE SUMMARY ──────────────────────────────────────────────────
      h1('1. Executive Summary'),
      para('The Rooman Student ERP is a full-stack, single-server web application built on Node.js (Express) with an embedded SQLite database and a vanilla JavaScript single-page application (SPA). The system covers the complete academic lifecycle: CRM leads pipeline, student admissions, batch management, session scheduling, four-mode attendance capture, fee management with receipts, leave management, assessments, and certificate issuance.'),
      para('The application is functionally complete for internal/operational use. The key items remaining before a public production launch are SSL provisioning, hardening the JWT secret and CORS policy, configuring the WATI WhatsApp templates, and setting up a reliable database backup schedule. Estimated effort to go-live: 1–2 days for an experienced backend/DevOps engineer.'),

      ...spacer(1),
      h2('Tech Stack Summary'),
      new Table({
        width: { size: 9000, type: WidthType.DXA },
        columnWidths: [2500, 6500],
        rows: [
          headerRow(['Layer', 'Technology / Details'], [2500, 6500]),
          dataRow([cell('Runtime', { width: 2500, bold: true, bg: GRAY_BG }), cell('Node.js 22+ (required for built-in node:sqlite)', { width: 6500 })]),
          dataRow([cell('Web Framework', { width: 2500, bold: true, bg: GRAY_BG }), cell('Express 4.18 + helmet, cors, morgan, express-rate-limit, express-validator', { width: 6500 })]),
          dataRow([cell('Database', { width: 2500, bold: true, bg: GRAY_BG }), cell('SQLite via Node 22 built-in (node:sqlite / DatabaseSync) — file at ~/.rooman-erp/rooman.db', { width: 6500 })]),
          dataRow([cell('Auth', { width: 2500, bold: true, bg: GRAY_BG }), cell('JWT (jsonwebtoken) + bcryptjs password hashing + role-based middleware', { width: 6500 })]),
          dataRow([cell('Frontend', { width: 2500, bold: true, bg: GRAY_BG }), cell('Single HTML file (public/index.html) — vanilla JS + Bootstrap 5 + inline CSS', { width: 6500 })]),
          dataRow([cell('Notifications', { width: 2500, bold: true, bg: GRAY_BG }), cell('WATI (WhatsApp), nodemailer (Email SMTP), TextLocal/MSG91 (SMS)', { width: 6500 })]),
          dataRow([cell('Documents', { width: 2500, bold: true, bg: GRAY_BG }), cell('docx npm package for certificate DOCX generation + in-browser receipt printing', { width: 6500 })]),
          dataRow([cell('Deployment', { width: 2500, bold: true, bg: GRAY_BG }), cell('PM2 (process manager) + nginx (reverse proxy) + Let\'s Encrypt SSL (planned)', { width: 6500 })]),
        ],
      }),

      ...spacer(1),
      new Paragraph({ children: [new PageBreak()] }),

      // ── BACKEND ────────────────────────────────────────────────────────────
      h1('2. Backend'),
      para('The backend exposes 18 API route groups totalling ~120 endpoints. All routes are authenticated via JWT middleware. Write operations are audit-logged. Rate limiting protects the auth endpoints.'),
      statusTable('Backend — API Routes, Middleware & Integrations', backendRows),

      ...spacer(1),
      new Paragraph({ children: [new PageBreak()] }),

      // ── DATABASE ───────────────────────────────────────────────────────────
      h1('3. Database'),
      para('SQLite is used as the embedded database engine. It requires zero installation and runs inside the Node.js process. The schema is defined and auto-migrated on every server startup via database.js → initDb(). For production at scale (>200 concurrent users / multiple locations), migration to PostgreSQL is recommended.'),
      statusTable('Database — Schema, Migrations & Data', dbRows),

      ...spacer(1),
      new Paragraph({ children: [new PageBreak()] }),

      // ── FRONTEND ──────────────────────────────────────────────────────────
      h1('4. Frontend (SPA)'),
      para('The frontend is a single large index.html file served by Express. All modules are implemented as JavaScript-rendered sections within this file. Role-based navigation hides/shows tabs based on the logged-in user\'s role. The student portal is included within the same file.'),
      statusTable('Frontend — Modules & Features', frontendRows),

      ...spacer(1),
      new Paragraph({ children: [new PageBreak()] }),

      // ── SECURITY ──────────────────────────────────────────────────────────
      h1('5. Security'),
      para('IMPORTANT: Six security items must be addressed before exposing the application to the internet. The most critical are: setting the JWT_SECRET environment variable, restricting CORS to the actual domain, and provisioning HTTPS.'),
      statusTable('Security — Authentication, Transport & Data Protection', securityRows),

      ...spacer(1),
      new Paragraph({ children: [new PageBreak()] }),

      // ── NOTIFICATIONS ─────────────────────────────────────────────────────
      h1('6. Notifications'),
      para('The notification service (notifications.js) supports WhatsApp (via WATI), Email (via SMTP), and SMS (via TextLocal/MSG91). All three channels fail gracefully — if credentials are not configured, notifications are logged and skipped without crashing the request.'),
      statusTable('Notifications — Channels & Triggers', notificationRows),

      ...spacer(1),
      new Paragraph({ children: [new PageBreak()] }),

      // ── DEPLOYMENT ────────────────────────────────────────────────────────
      h1('7. Deployment & Infrastructure'),
      para('DEPLOY.md in the project root documents the full deployment process (local and VPS). The recommended stack is: Ubuntu 22.04 VPS (DigitalOcean $6/mo), Node.js 22, PM2, nginx, certbot (Let\'s Encrypt). The application is ready to deploy — the pending items are configuration and infrastructure setup.'),
      statusTable('Deployment — Server, SSL, CI/CD & Monitoring', deployRows),

      ...spacer(1),
      new Paragraph({ children: [new PageBreak()] }),

      // ── INTEGRATIONS ──────────────────────────────────────────────────────
      h1('8. Third-Party Integrations'),
      para('Integration API keys are stored in the app_settings table and manageable via Settings → Integrations in the admin UI. Keys are masked in API responses. Currently, email, WhatsApp, SMS, and Exotel are the only integrations with active code. Razorpay, Zoom, DigiLocker, Moodle, and biometric integrations require additional development.'),
      statusTable('Third-Party Integrations', integrationsRows),

      ...spacer(1),
      new Paragraph({ children: [new PageBreak()] }),

      // ── PRE-LAUNCH CHECKLIST ───────────────────────────────────────────────
      h1('9. Pre-Launch Checklist'),
      para('Complete the following items before opening the ERP to end users. Critical items (marked red) must be done before the first login. Important items should be done within the first week of operation.'),
      statusTable('Pre-Launch Action Items', pendingLaunchRows),

      ...spacer(1),
      new Paragraph({ children: [new PageBreak()] }),

      // ── API REFERENCE ─────────────────────────────────────────────────────
      h1('10. API Endpoint Quick Reference'),
      para('All endpoints require Authorization: Bearer <JWT token> header unless noted.'),

      new Table({
        width: { size: 14400, type: WidthType.DXA },
        columnWidths: [3000, 4200, 3200, 2000, 2000],
        rows: [
          headerRow(['Route Group', 'Key Endpoints', 'Description', 'Roles', 'Status'], [3000, 4200, 3200, 2000, 2000]),
          ...[
            ['POST /api/auth/login', '/api/auth/refresh, /me', 'Login + token management', 'All', 'Done'],
            ['/api/students', 'GET /?batch_id &status, POST, PUT/:id, DELETE/:id', 'Full student CRUD; email auto-gen', 'Admin, Coord', 'Done'],
            ['/api/batches', 'CRUD + POST /:id/sessions/generate?force=true', 'Batch mgmt + conflict check', 'Admin, Coord', 'Done'],
            ['/api/sessions', 'GET /?batch_id, PUT/:id', 'Session listing and update', 'Admin, Coord', 'Done'],
            ['/api/attendance', 'POST /bulk, /qr-verify, /code-checkin, /my, /stats, /at-risk, /kpis', 'All attendance modes', 'All roles', 'Done'],
            ['/api/fees', 'GET /summary, /installments, /overdue, PUT/:id/pay, GET /receipt/:id', 'Fee + receipt management', 'Admin, Coord', 'Done'],
            ['/api/leaves', 'GET /, POST /, PUT/:id/approve, PUT/:id/reject', 'Leave apply + approval', 'All roles', 'Done'],
            ['/api/assessments', 'CRUD, POST /:id/submit, PUT /:id/grade, GET /my', 'Assignments + grading', 'All roles', 'Done'],
            ['/api/certificates', 'GET /dashboard, /eligible, POST /:id/issue, GET /next-number', 'Cert issuance + download', 'Admin, Coord', 'Done'],
            ['/api/leads', 'CRUD + POST /:id/activities', 'CRM pipeline', 'Admin, Coord', 'Done'],
            ['/api/reports', '/dashboard, /revenue, /batch-completion, /trainer-effectiveness, /at-risk, /mis-full, /cert-pipeline, /fees-overdue', 'Analytics', 'Admin, Coord', 'Done'],
            ['/api/trainers', 'CRUD', 'Trainer management', 'Admin, Coord', 'Done'],
            ['/api/syllabus', 'GET /modules, /topics, PUT coverage', 'Syllabus tree', 'All roles', 'Done'],
            ['/api/settings', '/centers, /courses, /notification-templates, /integrations, /integrations/test/email', 'Admin config', 'Admin', 'Done'],
            ['/api/holidays', 'CRUD + ?year &state filters', 'Holiday calendar', 'Admin, Coord', 'Done'],
            ['/api/audit', 'GET /?limit &user_id &resource &action', 'Admin audit log', 'Admin only', 'Done'],
          ].map(([route, endpoints, desc, roles, status]) =>
            dataRow([
              cell(route, { width: 3000, bold: true, size: 16 }),
              cell(endpoints, { width: 4200, size: 16 }),
              cell(desc, { width: 3200, size: 16 }),
              cell(roles, { width: 2000, size: 16 }),
              statusCell(status),
            ])
          ),
        ],
      }),

      ...spacer(1),
      new Paragraph({ children: [new PageBreak()] }),

      // ── DATABASE SCHEMA ───────────────────────────────────────────────────
      h1('11. Database Schema Overview'),
      para('All 21 tables are created in database.js → initDb() and auto-migrate on startup.'),

      new Table({
        width: { size: 14400, type: WidthType.DXA },
        columnWidths: [2400, 4000, 4000, 2000, 2000],
        rows: [
          headerRow(['Table', 'Purpose', 'Key Columns', 'FK References', 'Notes'], [2400, 4000, 4000, 2000, 2000]),
          ...[
            ['users', 'Login accounts for all roles', 'name, email, password_hash, role (admin/coordinator/trainer/student/parent)', 'None', 'Role-gated'],
            ['centers', 'Training locations', 'name, code, city, state, type', 'None', '3 seeded'],
            ['courses', 'Course catalogue', 'name, duration_months, total_sessions, fee_amount, status', 'None', '7 seeded'],
            ['trainers', 'Trainer profiles', 'trainer_code, expertise, phone, availability, rating', 'users, centers', ''],
            ['batches', 'Course delivery runs', 'name, mode, start_date, end_date, time_slot, total_sessions, status', 'courses, trainers, centers', ''],
            ['students', 'Enrolled students', 'student_code, phone, parent_phone, total_fee, fee_plan, admission_date, status', 'users, batches, centers', ''],
            ['sessions', 'Per-day class sessions', 'session_number, date, planned_topic, topic_covered, attendance_code, status', 'batches, trainers', ''],
            ['attendance', 'Per-student-session records', 'status (present/absent/leave), mode (trainer/qr/code/biometric)', 'sessions, students, batches', 'UNIQUE per session+student'],
            ['leaves', 'Leave applications', 'leave_type, start_date, end_date, status, substitute_trainer_id', 'users, trainers', ''],
            ['installments', 'Fee payment schedule', 'installment_number, amount, due_date, status, receipt_number, payment_mode', 'students', ''],
            ['assessments', 'Assignments + quizzes', 'title, type, due_date, total_marks, status', 'batches', ''],
            ['submissions', 'Student submissions', 'content, score, grade, feedback, graded_by', 'assessments, students, users', ''],
            ['certificates', 'Issued certificates', 'cert_number, issued_date, grade, status', 'students, batches', 'CERT-YYYY-NNN format'],
            ['leads', 'CRM pipeline', 'name, phone, email, course_interest, stage (enquiry→converted)', 'users', ''],
            ['lead_activities', 'Lead interaction log', 'type, note, created_by, created_at', 'leads, users', ''],
            ['syllabus_modules', 'Course module tree', 'course_id, module_number, title, total_topics', 'courses', ''],
            ['syllabus_topics', 'Topic-level syllabus', 'topic_number, title, status, covered_date, covered_by', 'syllabus_modules, users', ''],
            ['app_settings', 'Integration keys & config', 'key, value, updated_at', 'None', 'Secrets masked in API'],
            ['notification_templates', 'WhatsApp/Email templates', 'name, channel, subject, body, variables, is_active', 'None', '17 seeded'],
            ['audit_logs', 'All write-op audit trail', 'user_id, user_email, action, resource, resource_id, ip, details', 'None', 'Indexed by created_at'],
            ['holidays', 'Holiday calendar', 'name, date, type, year, state', 'None', 'Karnataka 2026 seeded'],
          ].map(([tbl, purpose, cols, fk, notes]) =>
            dataRow([
              cell(tbl, { width: 2400, bold: true, bg: GRAY_BG, size: 16 }),
              cell(purpose, { width: 4000, size: 16 }),
              cell(cols, { width: 4000, size: 16 }),
              cell(fk, { width: 2000, size: 16 }),
              cell(notes, { width: 2000, size: 16 }),
            ])
          ),
        ],
      }),

      ...spacer(2),
      para('— End of Report —', { bold: true, align: AlignmentType.CENTER, color: '888888' }),
    ],
  }],
});

// ── WRITE FILE ────────────────────────────────────────────────────────────────
const outPath = path.join(__dirname, '..', '..', 'rooman-erp-status-report.docx');
Packer.toBuffer(doc).then(buf => {
  fs.writeFileSync(outPath, buf);
  console.log('\n✅  Document created: ' + outPath);
  console.log('    Open it in Word or any .docx viewer.\n');
}).catch(e => {
  console.error('❌  Error generating document:', e.message);
});
