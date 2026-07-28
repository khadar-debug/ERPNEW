// Resolve the public-facing base URL for links we email to users (welcome
// credentials, etc.). Priority:
//   1. PUBLIC_BASE_URL env var, if set (authoritative — use this in production).
//   2. If the request arrived on a bare IP address (which is how production is
//      reached behind the EC2 public IP), fall back to the public domain so we
//      never email a raw IP like http://3.111.103.4 to real users.
//   3. Otherwise use the request's own origin/host (correct for local dev, e.g.
//      http://localhost:3001).
const DEFAULT_PUBLIC_DOMAIN = 'https://hub.rooman.com';

function resolveBaseUrl(req) {
  const envUrl = (process.env.PUBLIC_BASE_URL || '').trim();
  if (envUrl) return envUrl.replace(/\/$/, '');

  const host = (req && req.headers && req.headers.host) || '';
  // Matches "1.2.3.4" or "1.2.3.4:3001" — a bare IPv4 host means we're being
  // reached directly by IP (production), so prefer the friendly domain.
  if (/^\d{1,3}(\.\d{1,3}){3}(:\d+)?$/.test(host)) return DEFAULT_PUBLIC_DOMAIN;

  const origin = (req && req.headers && req.headers.origin) || (host ? 'http://' + host : '');
  return (origin || '').replace(/\/$/, '');
}

module.exports = { resolveBaseUrl, DEFAULT_PUBLIC_DOMAIN };
