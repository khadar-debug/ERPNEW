// Central JWT signing secret.
//
// Fails closed on purpose: the app refuses to start unless a strong JWT_SECRET
// is provided via the environment. Previously each auth file fell back to a
// hardcoded default ("rooman-erp-secret-2026") when the env var was missing —
// that default is public (it lives in source/git), so anyone could forge a
// valid admin token for any deployment that happened to boot without the env
// var set. Removing the fallback closes that account-takeover path.
const SECRET = process.env.JWT_SECRET;

if (!SECRET || String(SECRET).length < 16) {
  throw new Error(
    'JWT_SECRET is missing or too short. Set a strong (32+ character, random) ' +
    'JWT_SECRET in the environment before starting the server. Refusing to run ' +
    'with an insecure default.'
  );
}

module.exports = SECRET;
