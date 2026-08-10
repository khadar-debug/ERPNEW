const { db } = require('../database');

// Methods that mutate data — only these get logged
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

// Automatic / background writes that are NOT meaningful user operations and
// would only clutter the audit log. Keyed as "resource" (ignores the whole
// resource) or "resource/sub" (ignores just that endpoint). The silent token
// refresh runs on a timer for every logged-in user, so it dominated the log.
const IGNORED_OPS = new Set([
  'auth/refresh',   // background session-token refresh — not a user action
]);

function isIgnored(resource, sub) {
  if (IGNORED_OPS.has(resource)) return true;
  if (sub && IGNORED_OPS.has(resource + '/' + sub)) return true;
  return false;
}

// ── URL PARSING ────────────────────────────────────────────────────────────────
// /api/fees/installments/190/cancel →
//   resource='fees', resourceId='190', subAction='installments/cancel'
// /api/students/invoice/INV-2026-057/cancel →
//   resource='students', resourceId='INV-2026-057', subAction='invoice/cancel'
// The old logic blindly stored segment[1] as the id, which is how "installments"
// and "invoice" ended up in the id column while the real ids were thrown away.
function parseUrl(originalUrl) {
  const parts = (String(originalUrl || '').split('?')[0])
    .replace(/^\/api\//, '').replace(/^\//, '').split('/').filter(Boolean);
  const resource = parts[0] || '';
  let resourceId = null;
  const sub = [];
  for (let i = 1; i < parts.length; i++) {
    const seg = parts[i];
    // The record id: the first numeric segment, or a document number (INV-/REC-…)
    if (resourceId == null && (/^\d+$/.test(seg) || /^(INV|REC)-/i.test(seg))) { resourceId = seg; continue; }
    sub.push(seg);
  }
  return { resource, resourceId, subAction: sub.join('/') || null };
}

// ── ENTITY LABEL ───────────────────────────────────────────────────────────────
// Resolve the human name of the record the operation touched, so the log stays
// readable ("Sanvi Sinha (SA2608028)", "Batch AF-2026-006", "REC-2026-065")
// even to someone who does not know the numeric ids. Best-effort: any failure
// (deleted row, unknown resource) just leaves the label empty — the log entry
// itself is never lost. DELETEs are looked up after the row is gone, so they
// usually keep only the #id; that is accepted rather than slowing every request.
async function entityLabel(resource, resourceId) {
  if (resourceId == null) return null;
  if (!/^\d+$/.test(String(resourceId))) return String(resourceId); // INV-/REC- numbers ARE the label
  const id = Number(resourceId);
  try {
    switch (resource) {
      case 'students': {
        const r = await db.prepare('SELECT u.name, s.student_code FROM students s LEFT JOIN users u ON s.user_id=u.id WHERE s.id=?').get(id);
        return r ? ((r.name || 'Student') + (r.student_code ? ' (' + r.student_code + ')' : '')) : null;
      }
      case 'users': {
        const r = await db.prepare('SELECT name, email FROM users WHERE id=?').get(id);
        return r ? (r.name || r.email || null) : null;
      }
      case 'batches': {
        const r = await db.prepare('SELECT name FROM batches WHERE id=?').get(id);
        return r ? (r.name || null) : null;
      }
      case 'leads': {
        const r = await db.prepare('SELECT name FROM leads WHERE id=?').get(id);
        return r ? (r.name || null) : null;
      }
      case 'trainers': {
        const r = await db.prepare('SELECT u.name FROM trainers t LEFT JOIN users u ON t.user_id=u.id WHERE t.id=?').get(id);
        return r ? (r.name || null) : null;
      }
      case 'sessions': {
        const r = await db.prepare('SELECT b.name AS batch, s.date FROM sessions s LEFT JOIN batches b ON s.batch_id=b.id WHERE s.id=?').get(id);
        return r ? ('session of ' + (r.batch || 'batch') + (r.date ? ' on ' + r.date : '')) : null;
      }
      case 'fees': { // /fees/installments/:id/… — the id is an installment row
        const r = await db.prepare('SELECT i.receipt_number, i.amount, u.name FROM installments i LEFT JOIN students s ON i.student_id=s.id LEFT JOIN users u ON s.user_id=u.id WHERE i.id=?').get(id);
        if (!r) return null;
        const who = r.name ? ' of ' + r.name : '';
        return (r.receipt_number || ('installment #' + id)) + who + (r.amount != null ? ' \u2014 \u20B9' + Math.round(Number(r.amount) || 0).toLocaleString('en-IN') : '');
      }
      default: return null;
    }
  } catch (e) { return null; }
}

// ── PLAIN-LANGUAGE SUMMARY ─────────────────────────────────────────────────────
// One readable sentence describing what actually happened, built from the route
// plus the key facts of the request body. Unknown routes fall back to
// "<verb> <resource> <label>" so nothing renders blank.
const VERB = { POST: 'Created', PUT: 'Updated', PATCH: 'Updated', DELETE: 'Deleted' };
const rupee = (n) => '\u20B9' + Math.round(Number(n) || 0).toLocaleString('en-IN');

// " of C-2026-002, C-2026-003 (2026-08-10 to 2026-08-19)" — built from the batch
// names + date range the sessions routes now return, so postpone/reassign entries
// name WHICH classes they touched instead of just how many.
function auditScope(respBody) {
  if (!respBody) return '';
  let out = '';
  if (Array.isArray(respBody.batches) && respBody.batches.length) out += ' of ' + respBody.batches.join(', ');
  const d = respBody.dates;
  if (Array.isArray(d) && d[0]) out += ' (' + (d[1] && d[1] !== d[0] ? d[0] + ' to ' + d[1] : d[0]) + ')';
  return out;
}

function buildSummary(method, resource, resourceId, subAction, body, respBody, label) {
  const b = body || {};
  const who = label || (resourceId != null ? '#' + resourceId : '');
  const reason = b.reason ? ' \u2014 reason: ' + b.reason : '';
  const invNo = respBody && respBody.invoice_number ? ' ' + respBody.invoice_number : '';
  const key = resource + '|' + (subAction || '') + '|' + method;

  switch (key) {
    // ── Students / admissions / invoices ──
    case 'students||POST':                       return 'Created student ' + (b.name || '') + (b.course_name ? ' \u2014 admitted to ' + b.course_name : '');
    case 'students||PUT': case 'students||PATCH':return 'Updated student ' + who;
    case 'students||DELETE':                     return 'Deleted student record ' + who;
    case 'students|course-invoice|POST':         return 'Raised invoice' + invNo + ' for ' + who + (b.course_name ? ' \u2014 ' + b.course_name : '') + (b.base_fee ? ', ' + rupee(b.base_fee) : '');
    case 'students|invoice/cancel|POST':         return 'Cancelled invoice ' + who + reason;
    case 'students|invoice/reissue|POST':        return 'Reissued invoice ' + who + ' as corrected invoice' + invNo;
    case 'students|invoice/apply-credit|POST':   return respBody && respBody.applied != null
      ? 'Applied credit of ' + rupee(respBody.applied) + (Array.isArray(respBody.receipts) && respBody.receipts.length ? ' (' + respBody.receipts.join(', ') + ')' : '') + ' to invoice' + invNo
      : 'Applied credit to invoice ' + who;
    case 'students|send-credentials|POST':       return 'Sent login credentials to ' + who;
    case 'students|notes|POST':                  return 'Added a note on ' + who;
    case 'students|notes|DELETE':                return 'Deleted a note on ' + who;
    case 'students|documents|POST':              return 'Uploaded a document for ' + who;
    case 'students|documents|DELETE':            return 'Deleted a document of ' + who;
    case 'students|bulk-import|POST':            return 'Bulk-imported students';
    case 'students|email-docs|POST':             return 'Emailed invoice/receipt documents';
    case 'students|notify|POST':                 return 'Sent a notification to ' + who;
    case 'students|call|POST':                   return 'Placed a call to ' + who;
    // ── Fees / receipts ──
    case 'fees|installments/pay|PUT':            return 'Recorded payment on ' + who + (b.payment_mode ? ' (' + b.payment_mode + ')' : '');
    case 'fees|installments/cancel|POST':        return 'Cancelled receipt ' + who + reason;
    case 'fees|installments/revise|POST':        return 'Issued revised receipt for ' + who;
    case 'fees|installments/refund|POST':        return 'Refunded ' + who + reason;
    case 'fees|installments/delete|POST':
    case 'fees|installments|DELETE':             return 'Deleted installment ' + who;
    case 'fees|installments/payment-details|PUT':return 'Edited payment details on ' + who;
    case 'fees|installments|PUT':                return 'Edited installment ' + who;
    case 'fees|installments/remind|POST':
    case 'fees|installments/remind-template|POST':return 'Sent payment reminder for ' + who;
    // ── Batches / sessions / attendance ──
    case 'batches||POST':                        return 'Created batch ' + (b.name || '');
    case 'batches||PUT':                         return 'Updated batch ' + who;
    case 'batches||DELETE':                      return 'Deleted batch ' + who;
    case 'batches|sessions/generate|POST':       return 'Generated class sessions for batch ' + who + (respBody && respBody.created ? ' (' + respBody.created + ' sessions)' : '');
    case 'batches|module-trainers|POST':         return 'Saved trainer assignments for batch ' + who;
    case 'batches|meet-link|POST':               return 'Generated Meet link for batch ' + who;
    case 'sessions||PUT':                        return 'Updated ' + (label || 'session ' + who) + (b.status ? ' \u2014 marked ' + b.status : '');
    case 'sessions||POST':                       return 'Updated ' + (label || 'session ' + who);
    case 'sessions|qr|POST':                     return 'Generated attendance QR for ' + (label || 'session ' + who);
    case 'sessions|suspend-day|POST':            return 'Suspended ' + (Array.isArray(b.batch_ids) && b.batch_ids.length ? 'classes of ' + (respBody && respBody.batches && respBody.batches.length ? respBody.batches.join(', ') : b.batch_ids.length + ' selected batch(es)') : 'all classes') + ' on ' + (b.date || '') + (b.end_date && b.end_date !== b.date ? ' to ' + b.end_date : '')
      + (respBody && respBody.suspended ? ' (' + respBody.suspended + ' session(s) across ' + ((respBody.batches && respBody.batches.length) || '?') + ' batch(es), schedules shifted forward)' : '') + reason;
    case 'sessions|postpone|POST':               return 'Postponed ' + ((respBody && respBody.suspended) || (b.session_ids && b.session_ids.length) || '') + ' session(s)' + auditScope(respBody) + ' — schedule shifted forward' + reason;
    case 'sessions|reassign|POST':               return 'Reassigned ' + ((respBody && respBody.updated) || (b.session_ids && b.session_ids.length) || '') + ' session(s)' + auditScope(respBody) + ' to substitute trainer' + (respBody && respBody.trainer_name ? ' ' + respBody.trainer_name : '');
    case 'attendance|bulk|POST':                 return 'Marked attendance (bulk)';
    case 'attendance|code-checkin|POST':         return 'Student checked in with code' + (b.code ? ' ' + b.code : '');
    case 'attendance|qr-verify|POST':            return 'Student checked in via QR';
    // ── Accounts / auth ──
    case 'users||POST':                          return 'Created user ' + (b.name || b.email || '');
    case 'users||PUT': case 'users||PATCH':      return 'Updated user ' + who;
    case 'users||DELETE':                        return 'Deleted user ' + who;
    case 'auth|login|POST':                      return 'Signed in';
    case 'auth|logout|POST':                     return 'Signed out';
    case 'leads||POST':                          return 'Created lead ' + (b.name || '');
    case 'leads||PUT': case 'leads||PATCH':      return 'Updated lead ' + who;
    case 'leads||DELETE':                        return 'Deleted lead ' + who;
  }
  // Settings routes look like /settings/<section>[/id] — describe the section.
  if (resource === 'settings') {
    const section = (subAction || '').split('/')[0] || 'settings';
    return (VERB[method] || method) + ' ' + section.replace(/[-_]/g, ' ').replace(/s$/, '') + (who ? ' ' + who : '');
  }
  const verb = VERB[method] || method;
  const what = resource.replace(/[-_]/g, ' ').replace(/s$/, '');
  return (verb + ' ' + what + (subAction ? ' \u2014 ' + subAction.replace(/[-_\/]/g, ' ') : '') + (who ? ' ' + who : '')).trim();
}

function auditLog(req, res, next) {
  if (!WRITE_METHODS.has(req.method)) return next();

  const origJson = res.json.bind(res);
  res.json = function(body) {
    // Only log successful mutations (2xx)
    if (res.statusCode >= 200 && res.statusCode < 300 && req.user) {
      // Fire-and-forget — never block or fail the response on an audit-log write.
      // The response is sent first; the label lookup + insert run afterwards.
      try {
        const { resource, resourceId, subAction } = parseUrl(req.originalUrl || req.url);
        if (!isIgnored(resource, subAction)) {
          const method = req.method;
          const reqBody = sanitiseBody(req.body);
          // A create has no id in the URL — take it from the response instead.
          let rid = resourceId;
          if (rid == null && body) {
            if (body.id != null) rid = String(body.id);
            else if (body.student && body.student.id != null) rid = String(body.student.id);
          }
          const userId = req.user.id, userEmail = req.user.email, userRole = req.user.role;
          const ip = req.ip || req.headers['x-forwarded-for'] || null;
          const respBody = body;
          (async () => {
            const label = await entityLabel(resource, rid);
            const summary = buildSummary(method, resource, rid, subAction, reqBody, respBody, label);
            await db.prepare(`INSERT INTO audit_logs (user_id,user_email,user_role,action,resource,resource_id,sub_action,entity_label,summary,ip,details)
              VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
              userId, userEmail, userRole, method, resource, rid, subAction, label, summary, ip,
              JSON.stringify({ body: reqBody, responseId: respBody && respBody.id })
            );
          })().catch(() => { /* non-fatal — never block the response */ });
        }
      } catch (e) { /* non-fatal — never block the response */ }
    }
    return origJson(body);
  };
  next();
}

function sanitiseBody(body) {
  if (!body || typeof body !== 'object') return body;
  const safe = { ...body };
  // Strip sensitive fields from log
  delete safe.password;
  delete safe.password_hash;
  delete safe.token;
  return safe;
}

module.exports = auditLog;
// Exposed for the one-off backfill script and tests — not used by the request path.
module.exports.parseUrl = parseUrl;
module.exports.entityLabel = entityLabel;
module.exports.buildSummary = buildSummary;
