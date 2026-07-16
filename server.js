require('dotenv').config();
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const morgan = require('morgan');
const path = require('path');
const { initDb, db } = require('./database');
const { requestScope } = require('./db-adapter');

const app = express();
const PORT = process.env.PORT || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';

// Gives each request its own isolated transaction-context scope (see db-adapter.js) —
// must run before any route/middleware that might touch the database.
app.use(requestScope);

// Disable HSTS in dev — it causes Chrome to force https://localhost which breaks the app
app.use(helmet({ contentSecurityPolicy: false, hsts: IS_PROD }));
app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));
app.use(morgan(IS_PROD ? 'combined' : 'dev'));

const limiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 500 });
app.use('/api/', limiter);
const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 30, message: { error: 'Too many login attempts' } });
app.use('/api/auth/login', authLimiter);

async function syncEnvToSettings() {
  try {
    const keys = [
      'EMAIL_HOST','EMAIL_PORT','EMAIL_USER','EMAIL_PASS','EMAIL_FROM_NAME',
      'WATI_API_URL','WATI_API_TOKEN',
      'SMS_PROVIDER','SMS_API_KEY','SMS_SENDER_ID',
      'GOOGLE_CALENDAR_CLIENT_ID','GOOGLE_CALENDAR_CLIENT_SECRET','GOOGLE_CALENDAR_REFRESH_TOKEN','GOOGLE_CALENDAR_ID',
      'RAZORPAY_KEY_ID','RAZORPAY_KEY_SECRET',
      'DIGILOCKER_CLIENT_ID','DIGILOCKER_CLIENT_SECRET',
      'MOODLE_URL','MOODLE_TOKEN',
      'EXOTEL_SID','EXOTEL_API_KEY','EXOTEL_API_TOKEN','EXOTEL_CALLER_ID','EXOTEL_SUBDOMAIN'
    ];
    const stmt = db.prepare("INSERT INTO app_settings (key,value,updated_at) VALUES (?,?,to_char(now(),'YYYY-MM-DD HH24:MI:SS')) ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE app_settings.value=''");
    for (const k of keys) { if (process.env[k]) await stmt.run(k, process.env[k]); }
  } catch(e) {}
}

app.use('/api/', require('./middleware/audit'));

app.use('/api/auth',         require('./routes/auth'));
app.use('/api/students',     require('./routes/students'));
app.use('/api/batches',      require('./routes/batches'));
app.use('/api/sessions',     require('./routes/sessions'));
app.use('/api/attendance',   require('./routes/attendance'));
app.use('/api/fees',         require('./routes/fees'));
app.use('/api/leaves',       require('./routes/leaves'));
app.use('/api/assessments',  require('./routes/assessments'));
app.use('/api/certificates', require('./routes/certificates'));
app.use('/api/enquiry',      require('./routes/enquiry')); // public website enquiry form (no auth)
app.use('/api/leads',        require('./routes/leads'));
app.use('/api/track',        require('./routes/track')); // public email open/click tracking (UUID only)
app.use('/api/reports',      require('./routes/reports'));
app.use('/api/trainers',     require('./routes/trainers'));
app.use('/api/syllabus',     require('./routes/syllabus'));
app.use('/api/settings',     require('./routes/settings'));
app.use('/api/users',        require('./routes/users'));
app.use('/api/audit',        require('./routes/audit'));
app.use('/api/approvals',    require('./routes/approvals'));
app.use('/api/tickets',      require('./routes/tickets'));

// ── HOLIDAYS ─────────────────────────────────────────────────────────────────
(function() {
  const { authenticate, requireRole } = require('./middleware/auth');
  const hRouter = express.Router();
  hRouter.use(authenticate);
  const DAYS = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];

  hRouter.get('/', async (req, res) => {
    try {
      const year = parseInt(req.query.year) || new Date().getFullYear();
      const state = req.query.state || null;
      const rows = state
        ? await db.prepare('SELECT * FROM holidays WHERE year=? AND state=? ORDER BY date').all(year, state)
        : await db.prepare('SELECT * FROM holidays WHERE year=? ORDER BY state, date').all(year);
      res.json(rows.map(h => ({ ...h, day: DAYS[new Date(h.date + 'T00:00:00').getDay()] })));
    } catch(e) { res.status(500).json({ error: e.message }); }
  });

  hRouter.get('/dates', async (req, res) => {
    try {
      const year = parseInt(req.query.year) || new Date().getFullYear();
      const state = req.query.state || null;
      const rows = state
        ? await db.prepare('SELECT date FROM holidays WHERE year=? AND state=?').all(year, state)
        : await db.prepare('SELECT date FROM holidays WHERE year=?').all(year);
      res.json(rows.map(r => r.date));
    } catch(e) { res.status(500).json({ error: e.message }); }
  });

  hRouter.get('/years', async (req, res) => {
    try {
      res.json((await db.prepare('SELECT DISTINCT year FROM holidays ORDER BY year DESC').all()).map(r => r.year));
    } catch(e) { res.status(500).json({ error: e.message }); }
  });

  hRouter.post('/', requireRole('admin', 'coordinator'), async (req, res) => {
    try {
      const { name, date, state } = req.body;
      if (!name || !date) return res.status(400).json({ error: 'name and date are required' });
      if (!state || !state.trim()) return res.status(400).json({ error: 'state is required' });
      const year = parseInt(date.slice(0, 4));
      const r = await db.prepare('INSERT INTO holidays (name,date,year,state) VALUES (?,?,?,?)').run(name.trim(), date, year, state.trim());
      res.status(201).json({ id: r.lastInsertRowid, message: 'Holiday added' });
    } catch(e) { res.status(500).json({ error: e.message }); }
  });

  hRouter.put('/:id', requireRole('admin', 'coordinator'), async (req, res) => {
    try {
      const { name, date, state } = req.body;
      const year = date ? parseInt(date.slice(0, 4)) : null;
      const stateVal = (state && state.trim()) ? state.trim() : null;
      const r = await db.prepare('UPDATE holidays SET name=COALESCE(?,name), date=COALESCE(?,date), year=COALESCE(?,year), state=COALESCE(?,state) WHERE id=?')
        .run(name||null, date||null, year, stateVal, req.params.id);
      if (r.changes === 0) return res.status(404).json({ error: 'Holiday not found' });
      res.json({ message: 'Holiday updated' });
    } catch(e) { res.status(500).json({ error: e.message }); }
  });

  hRouter.delete('/:id', requireRole('admin'), async (req, res) => {
    try {
      const r = await db.prepare('DELETE FROM holidays WHERE id=?').run(req.params.id);
      if (r.changes === 0) return res.status(404).json({ error: 'Holiday not found' });
      res.json({ message: 'Holiday deleted' });
    } catch(e) { res.status(500).json({ error: e.message }); }
  });

  app.use('/api/holidays', hRouter);
})();
// ── END HOLIDAYS ─────────────────────────────────────────────────────────────

// Serve static assets; force HTML to always revalidate so clients never run a stale SPA build.
// index:false so "/" is NOT auto-served as index.html — the root is the public landing page.
app.use(express.static(path.join(__dirname, 'public'), {
  index: false,
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
  }
}));
// ── Public marketing pages ───────────────────────────────────────────────────
// Explicit routes so clean URLs serve the static marketing pages instead of
// falling through to the SPA shell below. "/" is the public landing page;
// the ERP login lives on its own route (/login) handled by the SPA shell.
const marketingPages = {
  '/':                 'landing.html',
  '/home':             'landing.html',
  '/landing':          'landing.html',
  '/programs':         'programs.html',
  '/enquiry':          'contact.html',
  '/referral-program': 'referral.html',
};
Object.entries(marketingPages).forEach(([route, file]) => {
  app.get(route, (req, res) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(path.join(__dirname, 'public', file));
  });
});
// ── END marketing pages ───────────────────────────────────────────────────────

// Deep links (e.g. /students) fall through to the SPA shell.
app.get('*', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.use((err, req, res, next) => {
  console.error('[ERROR]', req.method, req.path, err.message);
  if (!IS_PROD) console.error(err.stack);
  const status = err.status || err.statusCode || 500;
  res.status(status).json({ error: IS_PROD ? 'Internal server error' : err.message });
});

async function start() {
  await initDb();
  await syncEnvToSettings();
  app.listen(PORT, () => {
    console.log('\n Rooman ERP running on http://localhost:' + PORT);
    console.log('   Press Ctrl+C to stop\n');
    if (!process.env.WATI_API_TOKEN) console.log('   WARNING: WhatsApp (WATI) not configured - see .env\n');
  });
}

start().catch(err => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
