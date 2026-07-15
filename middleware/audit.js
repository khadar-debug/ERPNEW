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

function isIgnored(resource, resourceId) {
  if (IGNORED_OPS.has(resource)) return true;
  if (resourceId != null && IGNORED_OPS.has(resource + '/' + resourceId)) return true;
  return false;
}

function auditLog(req, res, next) {
  if (!WRITE_METHODS.has(req.method)) return next();

  const origJson = res.json.bind(res);
  res.json = function(body) {
    // Only log successful mutations (2xx)
    if (res.statusCode >= 200 && res.statusCode < 300 && req.user) {
      // Fire-and-forget — never block or fail the response on an audit-log write
      try {
        // Derive resource from the ORIGINAL url (req.path is rewritten by nested
        // routers, e.g. /api/users/5 becomes /5 inside the users router):
        // /api/batches/5 → resource=batches, id=5
        const parts = ((req.originalUrl || req.url || '').split('?')[0]).replace(/^\/api\//, '').replace(/^\//, '').split('/');
        const resource = parts[0] || req.path;
        const resourceId = parts[1] || null;

        // Skip background / non-operational writes (e.g. the timer token refresh).
        if (isIgnored(resource, resourceId)) return origJson(body);

        db.prepare(`INSERT INTO audit_logs (user_id,user_email,user_role,action,resource,resource_id,ip,details)
          VALUES (?,?,?,?,?,?,?,?)`).run(
          req.user.id,
          req.user.email,
          req.user.role,
          req.method,
          resource,
          resourceId,
          req.ip || req.headers['x-forwarded-for'] || null,
          JSON.stringify({ body: sanitiseBody(req.body), responseId: body && body.id })
        ).catch(() => { /* non-fatal — never block the response */ });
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
