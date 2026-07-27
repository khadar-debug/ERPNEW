const express = require('express');
const router = express.Router();
const { db } = require('../database');

// PUBLIC email tracking endpoints — no auth (they're hit by the recipient's
// email client). The only identifier is a random UUID, which reveals nothing
// about the lead, our data, or other emails.

const PIXEL = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'); // 1x1 transparent gif
const NOW = "to_char(now(),'YYYY-MM-DD HH24:MI:SS')";

// GET /api/track/email/open/:uuid — tracking pixel
router.get('/email/open/:uuid', async (req, res) => {
  try {
    const uuid = String(req.params.uuid).replace(/[^0-9a-fA-F-]/g, '');
    await db.prepare(`UPDATE email_tracking SET open_count=open_count+1,
      first_opened_at=COALESCE(first_opened_at, ${NOW}), last_opened_at=${NOW} WHERE uuid=?`).run(uuid);
  } catch (e) { /* never fail the pixel */ }
  res.setHeader('Content-Type', 'image/gif');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.end(PIXEL);
});

// GET /api/track/email/click/:uuid?u=<encoded target> — click-through redirect
router.get('/email/click/:uuid', async (req, res) => {
  const target = String(req.query.u || '');
  try {
    const uuid = String(req.params.uuid).replace(/[^0-9a-fA-F-]/g, '');
    await db.prepare(`UPDATE email_tracking SET click_count=click_count+1,
      first_clicked_at=COALESCE(first_clicked_at, ${NOW}), last_clicked_at=${NOW} WHERE uuid=?`).run(uuid);
  } catch (e) {}
  if (/^https?:\/\//i.test(target)) return res.redirect(target);
  res.status(400).send('Invalid link');
});

module.exports = router;
