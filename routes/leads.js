const express = require('express');
const { db } = require('../database');
const { authenticate, requireRole } = require('../middleware/auth');
const notify = require('../notifications');
const router = express.Router();
router.use(authenticate);

// ── helpers ──────────────────────────────────────────────────────────────────
async function logActivity(lead_id, type, note, user_id) {
  try { await db.prepare('INSERT INTO lead_activities (lead_id,type,note,created_by) VALUES (?,?,?,?)').run(lead_id, type, note, user_id); } catch(e) {}
}

// ── multer + xlsx (optional — graceful degradation if not installed) ──────────
let multer, XLSX;
try { multer = require('multer'); XLSX = require('xlsx'); } catch(e) {}
const upload = multer ? multer({ storage: multer.memoryStorage(), limits: { fileSize: 5*1024*1024 } }) : null;

// ── GET /leads ────────────────────────────────────────────────────────────────
router.get('/', async (req, res) => {
  try {
    const { stage } = req.query;
    let q = `SELECT l.*, u.name as assigned_name FROM leads l LEFT JOIN users u ON l.assigned_to=u.id WHERE 1=1`;
    const params = [];
    if (stage) { q += ' AND l.stage=?'; params.push(stage); }
    q += ' ORDER BY l.created_at DESC';
    res.json(await db.prepare(q).all(...params));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /leads/pipeline ───────────────────────────────────────────────────────
router.get('/pipeline', async (req, res) => {
  try {
    const stages = ['enquiry','lead','hot-lead','converted'];
    const result = {};
    for (const s of stages) { result[s] = (await db.prepare('SELECT COUNT(*) as c FROM leads WHERE stage=?').get(s)).c; }
    result.total = Object.values(result).reduce((a,b) => a+b, 0);
    result.conversion_rate = result.total > 0 ? Math.round((result['converted']/result.total)*100) : 0;
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /leads/overdue-followup  (MUST be before /:id) ───────────────────────
router.get('/overdue-followup', async (req, res) => {
  try {
    const cutoff = new Date(Date.now() - 3*24*60*60*1000).toISOString().split('T')[0];
    const rows = await db.prepare(`SELECT l.*, u.name as assigned_name FROM leads l LEFT JOIN users u ON l.assigned_to=u.id
      WHERE l.stage NOT IN ('converted') AND (l.last_contact IS NULL OR l.last_contact < ?) ORDER BY l.last_contact`).all(cutoff);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /leads/wati-templates — Meta-APPROVED WhatsApp templates (MUST be before /:id)
router.get('/wati-templates', async (req, res) => {
  try {
    if (!process.env.WATI_API_URL || !process.env.WATI_API_TOKEN) return res.status(400).json({ error: 'WhatsApp (WATI) is not configured' });
    res.json(await notify.listWatiApprovedTemplates());
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /leads/:id ────────────────────────────────────────────────────────────
router.get('/:id', async (req, res) => {
  try {
    const l = await db.prepare(`SELECT l.*, u.name as assigned_name FROM leads l LEFT JOIN users u ON l.assigned_to=u.id WHERE l.id=?`).get(req.params.id);
    if (!l) return res.status(404).json({ error: 'Lead not found' });
    res.json(l);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /leads/:id/activities ─────────────────────────────────────────────────
router.get('/:id/activities', async (req, res) => {
  try {
    const rows = await db.prepare(`SELECT a.*, u.name as created_by_name FROM lead_activities a
      LEFT JOIN users u ON a.created_by=u.id WHERE a.lead_id=? ORDER BY a.created_at DESC LIMIT 50`).all(req.params.id);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /leads ───────────────────────────────────────────────────────────────
router.post('/', async (req, res) => {
  try {
    const { name, phone, email, whatsapp, course_interest, source, stage, assigned_to, notes, next_contact } = req.body;
    if (!name) return res.status(400).json({ error: 'Name is required' });
    const today = new Date().toISOString().slice(0,10);
    const r = await db.prepare('INSERT INTO leads (name,phone,email,whatsapp,course_interest,source,stage,assigned_to,notes,last_contact,next_contact) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run(name, phone||null, email||null, whatsapp||null, course_interest||null, source||'walk-in', stage||'enquiry', assigned_to||req.user.id, notes||null, today, next_contact||null);
    res.status(201).json({ id: r.lastInsertRowid, message: 'Lead created' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /leads/import ────────────────────────────────────────────────────────
router.post('/import',
  upload ? upload.single('file') : (req, res) => res.status(503).json({ error: 'Run: npm install multer xlsx' }),
  async (req, res) => {
    try {
      if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
      const wb = XLSX.read(req.file.buffer, { type: 'buffer' });
      const sheet = wb.Sheets[wb.SheetNames[0]];
      const rows = XLSX.utils.sheet_to_json(sheet, { defval: '' });
      let created = 0; const errors = [];
      const today = new Date().toISOString().slice(0,10);
      const insert = db.prepare('INSERT INTO leads (name,phone,email,whatsapp,course_interest,source,stage,assigned_to,notes,last_contact) VALUES (?,?,?,?,?,?,?,?,?,?)');
      for (const [i, row] of rows.entries()) {
        const name = String(row['Name']||row['name']||'').trim();
        if (!name) { errors.push('Row '+(i+2)+': Name required'); continue; }
        const phone = String(row['Phone']||row['phone']||row['Mobile']||row['mobile']||'').trim();
        try {
          await insert.run(name, phone||null, row['Email']||row['email']||null, row['WhatsApp']||row['whatsapp']||null,
            row['Course']||row['course_interest']||row['Course Interest']||null,
            row['Source']||row['source']||'import',
            (row['Stage']||row['stage']||'enquiry').toString().toLowerCase(),
            req.user.id, row['Notes']||row['notes']||null, today);
          created++;
        } catch(e) { errors.push('Row '+(i+2)+': '+e.message); }
      }
      res.json({ created, errors, message: created+' leads imported'+(errors.length ? ', '+errors.length+' skipped' : '') });
    } catch (e) { res.status(500).json({ error: e.message }); }
  }
);

// ── PUT /leads/:id ────────────────────────────────────────────────────────────
router.put('/:id', async (req, res) => {
  try {
    const { name, phone, email, whatsapp, course_interest, source, stage, notes, assigned_to, next_contact } = req.body;
    const prev = await db.prepare('SELECT stage FROM leads WHERE id=?').get(req.params.id);
    await db.prepare(`UPDATE leads SET
      name=COALESCE(?,name), phone=COALESCE(?,phone), email=COALESCE(?,email),
      whatsapp=COALESCE(?,whatsapp), course_interest=COALESCE(?,course_interest),
      source=COALESCE(?,source), stage=COALESCE(?,stage), notes=COALESCE(?,notes),
      assigned_to=COALESCE(?,assigned_to), next_contact=COALESCE(?,next_contact),
      last_contact=to_char(CURRENT_DATE,'YYYY-MM-DD') WHERE id=?`
    ).run(name||null,phone||null,email||null,whatsapp||null,course_interest||null,
          source||null,stage||null,notes||null,assigned_to||null,next_contact||null,req.params.id);
    if (stage && prev && prev.stage !== stage) await logActivity(req.params.id,'stage_change','Stage changed: '+prev.stage+' → '+stage, req.user.id);
    res.json({ message: 'Lead updated' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /leads/:id/followup ──────────────────────────────────────────────────
router.post('/:id/followup', async (req, res) => {
  try {
    const { notes, next_contact, stage } = req.body;
    await db.prepare("UPDATE leads SET notes=COALESCE(?,notes), last_contact=to_char(CURRENT_DATE,'YYYY-MM-DD'), stage=COALESCE(?,stage), next_contact=COALESCE(?,next_contact) WHERE id=?").run(notes||null,stage||null,next_contact||null,req.params.id);
    if (notes) await logActivity(req.params.id,'followup',notes,req.user.id);
    res.json({ message: 'Follow-up logged' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /leads/:id/call — Exotel click-to-call ───────────────────────────────
router.post('/:id/call', async (req, res) => {
  try {
    const l = await db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
    if (!l) return res.status(404).json({ error: 'Lead not found' });
    if (!l.phone) return res.status(400).json({ error: 'No phone number' });
    const sid=process.env.EXOTEL_SID, key=process.env.EXOTEL_API_KEY, token=process.env.EXOTEL_API_TOKEN;
    const callerId=process.env.EXOTEL_CALLER_ID, subdomain=process.env.EXOTEL_SUBDOMAIN||'api.exotel.com';
    if (!sid||!key||!token||!callerId) {
      await logActivity(l.id,'call','Call attempted (Exotel not configured)',req.user.id);
      return res.status(400).json({ error: 'Exotel not configured. Set credentials in Settings → Integrations.' });
    }
    const cleanPhone = l.phone.replace(/\D/g,'').replace(/^0/,'91');
    const url = `https://${subdomain}/v1/Accounts/${sid}/Calls/connect.json`;
    // Record:'true' is required — Exotel's connect API does NOT record calls by
    // default, which would leave every ERP-initiated call without a recording.
    const body = new URLSearchParams({ From: callerId, To: '0'+cleanPhone, CallerId: callerId, Record: 'true', RecordingChannels: 'dual' });
    const auth = Buffer.from(`${key}:${token}`).toString('base64');
    const r = await fetch(url, { method:'POST', body, headers:{'Content-Type':'application/x-www-form-urlencoded','Authorization':`Basic ${auth}`} });
    if (!r.ok) return res.status(400).json({ error: 'Exotel error: '+r.status });
    await logActivity(l.id,'call','Call initiated to '+l.phone,req.user.id);
    await db.prepare("UPDATE leads SET last_contact=to_char(CURRENT_DATE,'YYYY-MM-DD') WHERE id=?").run(l.id);
    res.json({ message: 'Call initiated to '+l.phone });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /leads/:id/call-notes — log notes after ending a call ───────────────
router.post('/:id/call-notes', async (req, res) => {
  try {
    const notes = (req.body && req.body.notes || '').trim();
    if (!notes) return res.status(400).json({ error: 'Notes are required' });
    const l = await db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
    if (!l) return res.status(404).json({ error: 'Lead not found' });
    await logActivity(l.id,'call','Call notes: '+notes,req.user.id);
    res.json({ message: 'Call notes saved' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /leads/:id/sms ───────────────────────────────────────────────────────
router.post('/:id/sms', async (req, res) => {
  try {
    const l = await db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
    if (!l) return res.status(404).json({ error: 'Lead not found' });
    const { message } = req.body;
    if (!message) return res.status(400).json({ error: 'Message is required' });
    if (!l.phone) return res.status(400).json({ error: 'No phone number' });
    const result = await notify.sendSMS(l.phone, message);
    if (result.skipped) return res.status(400).json({ error: 'SMS is not configured (missing SMS provider credentials)' });
    if (result.error) return res.status(502).json({ error: 'SMS send failed: ' + result.error });
    await logActivity(l.id,'sms','SMS: '+message.slice(0,100),req.user.id);
    await db.prepare("UPDATE leads SET last_contact=to_char(CURRENT_DATE,'YYYY-MM-DD') WHERE id=?").run(l.id);
    res.json({ message: 'SMS sent', result });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /leads/:id/whatsapp ──────────────────────────────────────────────────
router.post('/:id/whatsapp', async (req, res) => {
  try {
    const l = await db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
    if (!l) return res.status(404).json({ error: 'Lead not found' });
    const { message } = req.body;
    if (!message) return res.status(400).json({ error: 'Message is required' });
    const phone = l.whatsapp || l.phone;
    if (!phone) return res.status(400).json({ error: 'No phone number' });
    const result = await notify.sendWhatsAppText(phone, message);
    if (result.skipped) return res.status(400).json({ error: 'WhatsApp is not configured (missing WATI credentials)' });
    if (result.error || result.ok !== true) return res.status(502).json({ error: 'WhatsApp NOT delivered: ' + (result.error || result.info || 'this contact has no open 24-hour session — they must message us first, or use an approved template') });
    await logActivity(l.id,'whatsapp','WhatsApp to '+phone+': '+message.slice(0,80),req.user.id);
    await db.prepare("UPDATE leads SET last_contact=to_char(CURRENT_DATE,'YYYY-MM-DD') WHERE id=?").run(l.id);
    res.json({ message: 'WhatsApp sent', result });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /leads/:id/email ─────────────────────────────────────────────────────
router.post('/:id/email', async (req, res) => {
  try {
    const l = await db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
    if (!l) return res.status(404).json({ error: 'Lead not found' });
    const { subject, body } = req.body;
    if (!subject||!body) return res.status(400).json({ error: 'Subject and body required' });
    if (!l.email) return res.status(400).json({ error: 'No email address for this lead' });
    // Open/click tracking: a random UUID identifies this send — it exposes
    // nothing about the lead or our data to the recipient or third parties.
    const trackUuid = require('crypto').randomUUID();
    // Tracking links must be publicly reachable (Gmail fetches the pixel via
    // Google's proxy servers, which can never reach localhost). PUBLIC_BASE_URL
    // in .env wins; the browser origin is only a dev fallback.
    const base = (process.env.PUBLIC_BASE_URL || req.headers.origin || (req.protocol + '://' + req.get('host'))).replace(/\/$/, '');
    let html = `<p>Dear ${l.name},</p>${body}<br><p>— Rooman Technologies</p>`;
    html = html.replace(/href="(https?:\/\/[^"]+)"/g, (m, u) =>
      'href="' + base + '/api/track/email/click/' + trackUuid + '?u=' + encodeURIComponent(u) + '"');
    html += `<img src="${base}/api/track/email/open/${trackUuid}" width="1" height="1" style="display:none" alt="">`;
    // Plain-text copy of the body so the thread view can show what was written
    const bodyText = String(body).replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li)>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, 3000);
    try {
      await db.prepare("INSERT INTO email_tracking (uuid, lead_id, subject, body, sent_at) VALUES (?,?,?,?,to_char(now(),'YYYY-MM-DD HH24:MI:SS'))").run(trackUuid, l.id, subject, bodyText);
    } catch (e) { /* tracking is best-effort */ }
    const result = await notify.sendEmail(l.email, subject, html);
    if (result.skipped) return res.status(400).json({ error: 'Email is not configured (missing SMTP credentials)' });
    if (result.error) return res.status(502).json({ error: 'Email send failed: ' + result.error });
    await logActivity(l.id,'email','Email: '+subject,req.user.id);
    await db.prepare("UPDATE leads SET last_contact=to_char(CURRENT_DATE,'YYYY-MM-DD') WHERE id=?").run(l.id);
    res.json({ message: 'Email sent', result });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /leads/:id/razorpay — create payment link ────────────────────────────
router.post('/:id/razorpay', async (req, res) => {
  try {
    const l = await db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
    if (!l) return res.status(404).json({ error: 'Lead not found' });
    const rpKey=process.env.RAZORPAY_KEY_ID, rpSecret=process.env.RAZORPAY_KEY_SECRET;
    if (!rpKey||!rpSecret) return res.status(400).json({ error: 'Razorpay not configured. Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in .env' });
    const { amount, description } = req.body;
    if (!amount) return res.status(400).json({ error: 'Amount is required' });
    const payload = {
      amount: Math.round(parseFloat(amount)*100),
      currency: 'INR',
      description: description||(l.course_interest||'Course Registration')+' — '+l.name,
      customer: { name: l.name, contact: l.phone||undefined, email: l.email||undefined },
      notify: { sms: false, email: false },
      reminder_enable: true,
      notes: { lead_id: String(l.id), course: l.course_interest||'' }
    };
    const auth = Buffer.from(rpKey+':'+rpSecret).toString('base64');
    const rpRes = await fetch('https://api.razorpay.com/v1/payment_links', {
      method:'POST', headers:{'Authorization':'Basic '+auth,'Content-Type':'application/json'}, body:JSON.stringify(payload)
    });
    const rpData = await rpRes.json();
    if (!rpRes.ok) return res.status(400).json({ error: rpData.error?.description||'Razorpay error' });
    const shortUrl = rpData.short_url;
    await logActivity(l.id,'razorpay','Payment link ₹'+amount+': '+shortUrl,req.user.id);
    if (l.phone) {
      const textMsg = 'Dear '+l.name+', complete your registration for '+(l.course_interest||'Rooman Technologies')+': '+shortUrl;
      notify.sendSMS(l.phone, textMsg).catch(()=>{});
      notify.sendWhatsAppText(l.whatsapp||l.phone, textMsg).catch(()=>{});
    }
    if (l.email) {
      notify.sendEmail(l.email, 'Complete Your Registration — Rooman Technologies',
        `<p>Dear ${l.name},</p>
         <p>Thank you for your interest in <strong>${l.course_interest||'our programs'}</strong> at Rooman Technologies.</p>
         <p>Please complete your registration payment of <strong>₹${Number(amount).toLocaleString('en-IN')}</strong> using the secure link below:</p>
         <p><a href="${shortUrl}">${shortUrl}</a></p>
         <br><p>— Rooman Technologies</p>`
      ).catch(()=>{});
    }
    await db.prepare("UPDATE leads SET last_contact=to_char(CURRENT_DATE,'YYYY-MM-DD') WHERE id=?").run(l.id);
    res.json({ message: 'Payment link created and sent', url: shortUrl, id: rpData.id });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /leads/:id/email-thread — sent (with open/click status) + received ───
router.get('/:id/email-thread', async (req, res) => {
  try {
    const l = await db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
    if (!l) return res.status(404).json({ error: 'Lead not found' });
    if (!l.email) return res.json({ sent: [], received: [], imap_error: null, note: 'No email address for this lead' });
    // Sent emails with tracking data
    let sent = [];
    try {
      sent = await db.prepare('SELECT uuid, subject, body, sent_at, open_count, first_opened_at, last_opened_at, click_count, first_clicked_at FROM email_tracking WHERE lead_id=? ORDER BY sent_at').all(l.id);
      sent = sent.map(s => ({ ...s, open_count: Number(s.open_count), click_count: Number(s.click_count) }));
    } catch (e) {}
    // Legacy sent emails logged before tracking existed
    let legacy = [];
    try {
      legacy = await db.prepare("SELECT note, created_at FROM lead_activities WHERE lead_id=? AND type='email' ORDER BY created_at").all(l.id);
      if (sent.length) legacy = legacy.filter(a => a.created_at < sent[0].sent_at);
    } catch (e) {}
    // Received emails via IMAP (replies from the lead's address)
    let received = [], imap_error = null;
    try {
      received = await notify.fetchEmailsFrom(l.email, 20);
    } catch (e) { imap_error = e.message; }
    res.json({ email: l.email, sent, legacy, received, imap_error });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Fetches this lead's WATI conversation and derives the 24-hour session state.
// WhatsApp only allows free-text (session) messages within 24h of the contact's
// last incoming message — outside that window only Meta-approved templates deliver.
async function getWaThread(l) {
  const phone = (l.whatsapp || l.phone || '').replace(/\D/g, '');
  if (!phone) throw Object.assign(new Error('No phone number for this lead'), { status: 400 });
  const wa = phone.length === 10 ? '91' + phone : phone;
  const WATI_API_URL = process.env.WATI_API_URL, WATI_API_TOKEN = process.env.WATI_API_TOKEN;
  if (!WATI_API_URL || !WATI_API_TOKEN) throw Object.assign(new Error('WhatsApp (WATI) is not configured'), { status: 400 });
  const r = await fetch(`${WATI_API_URL}/api/v1/getMessages/${wa}?pageSize=100`, { headers: { Authorization: 'Bearer ' + WATI_API_TOKEN } });
  if (!r.ok) throw Object.assign(new Error('WATI error: ' + r.status), { status: 502 });
  const j = await r.json();
  const items = (j.messages && j.messages.items) || [];
  // Keep only real messages (chat + template broadcasts); drop ticket/system events.
  const msgs = items
    .filter(m => m.eventType === 'message' || m.eventType === 'broadcastMessage')
    .map(m => ({
      direction: m.owner === false ? 'received' : 'sent',
      text: m.text || m.finalText || '[media / non-text message]',
      status: m.statusString || null,
      operator: m.operatorName || null,
      created: m.created
    }))
    .sort((a, b) => new Date(a.created) - new Date(b.created));
  const lastIncoming = msgs.filter(m => m.direction === 'received').map(m => m.created).pop() || null;
  const ageMs = lastIncoming ? Date.now() - new Date(lastIncoming).getTime() : Infinity;
  const open = ageMs < 24 * 60 * 60 * 1000;
  const session = {
    open,
    last_incoming: lastIncoming,
    hours_left: open ? Math.max(0, Math.round((24 * 60 * 60 * 1000 - ageMs) / 36e5 * 10) / 10) : 0
  };
  return { number: wa, messages: msgs, session };
}

// ── GET /leads/:id/whatsapp-thread — live WATI conversation (sent + received) ─
router.get('/:id/whatsapp-thread', async (req, res) => {
  try {
    const l = await db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
    if (!l) return res.status(404).json({ error: 'Lead not found' });
    res.json(await getWaThread(l));
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// ── GET /leads/:id/whatsapp-session — is the 24h free-text window open? ──────
router.get('/:id/whatsapp-session', async (req, res) => {
  try {
    const l = await db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
    if (!l) return res.status(404).json({ error: 'Lead not found' });
    res.json((await getWaThread(l)).session);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// ── POST /leads/:id/whatsapp-template — send a Meta-APPROVED WATI template ───
// Unlike /:id/whatsapp (session free-text), templates deliver at any time.
router.post('/:id/whatsapp-template', async (req, res) => {
  try {
    const l = await db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
    if (!l) return res.status(404).json({ error: 'Lead not found' });
    const { template_name, params } = req.body;
    if (!template_name) return res.status(400).json({ error: 'template_name is required' });
    const phone = l.whatsapp || l.phone;
    if (!phone) return res.status(400).json({ error: 'No phone number' });
    // Only allow templates that actually exist and are APPROVED — anything else
    // would be silently rejected by Meta.
    const approved = await notify.listWatiApprovedTemplates();
    const tpl = approved.find(t => t.name === template_name);
    if (!tpl) return res.status(400).json({ error: 'Template "' + template_name + '" is not an APPROVED WhatsApp template' });
    const result = await notify.sendWhatsApp(phone, template_name, params && typeof params === 'object' ? params : []);
    if (result.skipped) return res.status(400).json({ error: 'WhatsApp is not configured (missing WATI credentials)' });
    if (result.error || result.ok !== true) return res.status(502).json({ error: 'WhatsApp template NOT sent: ' + (result.error || result.info || 'WATI rejected the send') });
    // Log the rendered body (best effort) so the activity trail shows real content.
    let preview = tpl.body || template_name;
    const vals = Object.values(params || {});
    for (const [k, v] of Object.entries(params || {})) preview = preview.split('{{' + k + '}}').join(String(v));
    // Some templates use positional {{1}},{{2}} placeholders in the body even
    // though their param names differ — fill those by order too.
    preview = preview.replace(/\{\{(\d+)\}\}/g, (m, n) => vals[Number(n) - 1] !== undefined ? String(vals[Number(n) - 1]) : m);
    await logActivity(l.id, 'whatsapp', 'WhatsApp template "' + template_name + '" to ' + phone + ': ' + preview.slice(0, 120), req.user.id);
    await db.prepare("UPDATE leads SET last_contact=to_char(CURRENT_DATE,'YYYY-MM-DD') WHERE id=?").run(l.id);
    res.json({ message: 'WhatsApp template sent', result });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /leads/:id/call-log — Exotel call history for this lead's number ─────
router.get('/:id/call-log', async (req, res) => {
  try {
    const l = await db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
    if (!l) return res.status(404).json({ error: 'Lead not found' });
    const digits = (l.phone || l.whatsapp || '').replace(/\D/g, '').slice(-10);
    if (!digits) return res.status(400).json({ error: 'No phone number for this lead' });
    const sid = process.env.EXOTEL_SID, key = process.env.EXOTEL_API_KEY, token = process.env.EXOTEL_API_TOKEN;
    const subdomain = process.env.EXOTEL_SUBDOMAIN || 'api.exotel.com';
    if (!sid || !key || !token) return res.status(400).json({ error: 'Exotel not configured' });
    const auth = Buffer.from(`${key}:${token}`).toString('base64');
    const r = await fetch(`https://${subdomain}/v1/Accounts/${sid}/Calls.json?PageSize=100&SortBy=DateCreated:desc`, { headers: { Authorization: `Basic ${auth}` } });
    if (!r.ok) return res.status(502).json({ error: 'Exotel error: ' + r.status });
    const j = await r.json();
    // Only calls where this lead's 10-digit number is the caller or the callee
    const calls = (j.Calls || []).filter(c => {
      const to = (c.To || '').replace(/\D/g, ''), from = (c.From || '').replace(/\D/g, '');
      return to.endsWith(digits) || from.endsWith(digits);
    }).map(c => ({
      sid: c.Sid, from: c.From, to: c.To, status: c.Status,
      duration: Number(c.Duration) || 0,
      date: c.DateCreated || c.StartTime || '',
      direction: String(c.Direction || '').includes('inbound') ? 'incoming' : 'outgoing',
      has_recording: !!c.RecordingUrl
    }));
    res.json({ phone: digits, calls });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /leads/:id/call-recording/:sid — stream the Exotel call recording ────
router.get('/:id/call-recording/:sid', async (req, res) => {
  try {
    const callSid = String(req.params.sid).replace(/[^A-Za-z0-9]/g, '');
    const sid = process.env.EXOTEL_SID, key = process.env.EXOTEL_API_KEY, token = process.env.EXOTEL_API_TOKEN;
    const subdomain = process.env.EXOTEL_SUBDOMAIN || 'api.exotel.com';
    if (!sid || !key || !token) return res.status(400).json({ error: 'Exotel not configured' });
    const auth = Buffer.from(`${key}:${token}`).toString('base64');
    const r = await fetch(`https://${subdomain}/v1/Accounts/${sid}/Calls/${callSid}.json`, { headers: { Authorization: `Basic ${auth}` } });
    if (!r.ok) return res.status(502).json({ error: 'Exotel error: ' + r.status });
    const j = await r.json();
    const url = j.Call && j.Call.RecordingUrl;
    if (!url) return res.status(404).json({ error: 'No recording available for this call' });
    // Only proxy Exotel-hosted recording URLs (SSRF guard)
    if (!/^https:\/\/[a-z0-9.-]+\.exotel\.(com|in)\//i.test(url)) return res.status(400).json({ error: 'Unexpected recording URL' });
    const rec = await fetch(url, { headers: { Authorization: `Basic ${auth}` } });
    if (!rec.ok) {
      const hint = (await rec.text().catch(() => '')).slice(0, 120);
      if (/invalid ip/i.test(hint)) return res.status(502).json({ error: 'Exotel blocked the download: this server\'s IP is not whitelisted. Add it in Exotel dashboard → Settings → API Settings → IP Whitelisting.' });
      return res.status(502).json({ error: 'Recording fetch failed: ' + rec.status + (hint ? ' — ' + hint : '') });
    }
    const buf = Buffer.from(await rec.arrayBuffer());
    res.setHeader('Content-Type', rec.headers.get('content-type') || 'audio/mpeg');
    res.setHeader('Content-Length', buf.length);
    res.end(buf);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
