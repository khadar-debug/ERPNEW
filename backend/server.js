require('dotenv').config();
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const morgan = require('morgan');
const path = require('path');
const fs = require('fs');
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

// ── Health check ─────────────────────────────────────────────────────────────
// Registered BEFORE the rate limiter and the audit middleware on purpose: a
// monitor or a deploy loop polling every few seconds must not eat into the
// /api/ request budget or fill the audit log with its own noise.
//
// It runs a real query instead of just returning 200. The app binds the port and
// answers requests even when RDS is unreachable, so "Express is listening" and
// "the app works" are different facts — and only the second one makes a deploy
// safe to call successful. deploy-changes.sh had to approximate this by checking
// that /api/auth/me returns 401, which proves only the former.
//
// No auth: a health probe cannot hold a credential. It therefore reveals nothing
// beyond up/down — the underlying error is logged, not returned, in production.
const HEALTH_TIMEOUT_MS = 5000;
app.get('/api/health', async (req, res) => {
  try {
    // The pool has no connection timeout, so a host that accepts TCP but never
    // completes a handshake would leave this pending forever and the probe would
    // hang instead of reporting. A monitor needs an answer more than it needs
    // the truth about which of the two failed, so bound it here. Deliberately
    // scoped to the probe: raising it pool-wide would turn slow periods into
    // failed writes elsewhere.
    await Promise.race([
      db.prepare('SELECT 1 AS ok').get(),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`health query exceeded ${HEALTH_TIMEOUT_MS}ms`)), HEALTH_TIMEOUT_MS).unref()),
    ]);
    res.json({ status: 'ok', db: 'up', uptime: Math.round(process.uptime()) });
  } catch (e) {
    console.error('[health] database unreachable:', e.message);
    res.status(503).json({
      status: 'degraded',
      db: 'down',
      error: IS_PROD ? 'database unreachable' : e.message,
    });
  }
});

const limiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 500 });
app.use('/api/', limiter);
const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 30, message: { error: 'Too many login attempts' } });
app.use('/api/auth/login', authLimiter);
// Password reset is unauthenticated, so it is throttled per IP. Two separate
// buckets, because the two halves have very different honest traffic:
//
//   forgot-password sends real email, so it is the tighter of the two. The
//   important defence is not here though — it is the per-ACCOUNT cap in
//   routes/auth.js, since ten IPs targeting one address would sail past any
//   per-IP number.
//
//   reset-password is only reached by someone already holding a 32-byte token,
//   which is not guessable, so the limit exists for abuse-of-service rather than
//   brute force. It has to absorb the GET validate on every open of the link
//   plus a few rejected passwords, and a whole centre shares one public IP —
//   a low number here locks out colleagues of whoever is resetting.
const skipInTests = () => process.env.NODE_ENV === 'test';
const forgotLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 15, skip: skipInTests,
  message: { error: 'Too many password reset requests. Please try again later.' },
});
const resetLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 40, skip: skipInTests,
  message: { error: 'Too many password reset attempts. Please try again later.' },
});
app.use('/api/auth/forgot-password', forgotLimiter);
app.use('/api/auth/reset-password', resetLimiter);

async function syncEnvToSettings() {
  try {
    // No EMAIL_* here: the email settings are read from the environment only, and copying
    // them into app_settings is what created a second, drifting source (see notifications.js).
    const keys = [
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
app.use('/api/holidays',     require('./routes/holidays'));
app.use('/api/assessments',  require('./routes/assessments'));
app.use('/api/certificates', require('./routes/certificates'));
app.use('/api/enquiry',      require('./routes/enquiry')); // public website enquiry form (no auth)
app.use('/api/leads',        require('./routes/leads'));
app.use('/api/lead-reports', require('./routes/lead-reports')); // lead report builder — reuses the leads visibility scope
app.use('/api/forms',        require('./routes/forms')); // form builder (staff) + public fill/submit under /public
app.use('/api/track',        require('./routes/track')); // public email open/click tracking (UUID only)
app.use('/api/reports',      require('./routes/reports'));
app.use('/api/trainers',     require('./routes/trainers'));
app.use('/api/syllabus',     require('./routes/syllabus'));
app.use('/api/settings',     require('./routes/settings'));
app.use('/api/users',        require('./routes/users'));
app.use('/api/audit',        require('./routes/audit'));
app.use('/api/approvals',    require('./routes/approvals'));
app.use('/api/tickets',      require('./routes/tickets'));
app.use('/api/external-tickets', require('./routes/external-tickets')); // public API-key submit + admin view/email
app.use('/api/email-templates', require('./routes/email-templates'));
app.use('/api/sent-emails',  require('./routes/sent-emails')); // admin "Sent Mails" log (admin-only, enforced in the router)

// ── Static roots ─────────────────────────────────────────────────────────────
// The frontend lives outside backend/, so every static path is resolved from
// one place rather than being spelled out at each call site.
//
//   frontend/legacy   the original SPA shell + the marketing pages
//   frontend/web/dist the migrated React app, served at /app (built artefact)
//   uploads/public    runtime data served statically at /uploads
//   uploads/          profile photos and documents, served ONLY through the
//                     authenticated sendFile handlers in routes/. Their exact
//                     location comes from lib/paths.js (PHOTO_DIR / DOC_DIR),
//                     which resolves it per layout so the flat and nested copies
//                     of those routes can be identical — see the header there.
//                     They used to sit under uploads/private/ in this copy only.
const LEGACY_DIR = path.join(__dirname, '..', 'frontend', 'legacy');

// Serve user-uploaded files with a correct Content-Type so the browser can
// PREVIEW them inline instead of downloading. The default static handler labels
// unknown extensions (e.g. .avif, .heic) as "application/octet-stream", which —
// combined with the global nosniff header — forces a download. We map the common
// types explicitly and hint "inline". SVGs are the one exception: an inline SVG
// can carry embedded <script> that would run same-origin, so we force those to
// download rather than open in the browser.
const UPLOAD_MIME = {
  '.avif': 'image/avif', '.webp': 'image/webp', '.heic': 'image/heic',
  '.heif': 'image/heif', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.bmp': 'image/bmp',
  '.pdf': 'application/pdf', '.txt': 'text/plain; charset=utf-8',
};
app.use('/uploads', express.static(path.join(__dirname, 'uploads', 'public'), {
  setHeaders: (res, filePath) => {
    const ext = path.extname(filePath).toLowerCase();
    if (ext === '.svg') {
      // Never render uploaded SVGs inline (stored-XSS guard).
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Disposition', 'attachment');
      return;
    }
    if (UPLOAD_MIME[ext]) res.setHeader('Content-Type', UPLOAD_MIME[ext]);
    // Let images/PDFs open in-browser; browsers still allow "Save as".
    res.setHeader('Content-Disposition', 'inline');
  }
}));

// Serve static assets; force HTML to always revalidate so clients never run a stale SPA build.
// index:false so "/" is NOT auto-served as index.html — the root is the public landing page.
app.use(express.static(LEGACY_DIR, {
  index: false,
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
  }
}));
// ── Migrated SPA (frontend/web) ──────────────────────────────────────────────────
// The new React app is built to frontend/web/dist and served under /app/*, so it
// runs side-by-side with frontend/legacy/index.html on the same origin. Same
// means the same localStorage session, so crossing between a legacy screen and
// a migrated one never asks the user to log in again.
//
// Entirely additive and self-disabling: if frontend/web/dist does not exist (nobody
// has run the build), these handlers are not registered and /app/* falls
// through to the legacy shell exactly as it does today.
const WEB_DIST = path.join(__dirname, '..', 'frontend', 'web', 'dist');
if (fs.existsSync(path.join(WEB_DIST, 'index.html'))) {
  app.use('/app', express.static(WEB_DIST, {
    index: false,
    setHeaders: (res, filePath) => {
      // Hashed asset filenames are safe to cache hard; the HTML shell is not.
      if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
      else if (filePath.includes(`${path.sep}assets${path.sep}`)) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      }
    }
  }));
  // Client-side routes (/app/audit and friends) get the new shell.
  app.get('/app/*', (req, res) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(path.join(WEB_DIST, 'index.html'));
  });
  console.log('[web] Serving frontend/web/dist at /app');
}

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
    res.sendFile(path.join(LEGACY_DIR, file));
  });
});

// Built forms, opened by scanning their QR code: /f/<slug>. Its own page rather
// than a route inside the SPA shell, because a walk-in must reach it with no
// login, no session and no 1.3 MB app download — form.html fetches only
// /api/forms/public/<slug> and posts back to it.
app.get('/f/:slug', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(LEGACY_DIR, 'form.html'));
});
// ── END marketing pages ───────────────────────────────────────────────────────

// Deep links (e.g. /students) fall through to the SPA shell.
// Never serve the HTML shell for /api/* — unmatched API paths must stay JSON.
app.get('*', (req, res) => {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ error: 'API endpoint not found: ' + req.path });
  }
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(LEGACY_DIR, 'index.html'));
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
