// Public website enquiry endpoint (NO authentication).
// Inserts a new lead with source='website', stage='enquiry' so it shows up
// in the CRM Enquiry pipeline. Kept intentionally minimal + defensive.
const express = require('express');
const { db } = require('../database');
const { todayIST } = require('../lib/ist');

const router = express.Router();

function clean(v, max = 500) {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  if (!s) return null;
  return s.slice(0, max);
}

// POST /api/enquiry  { name, phone, email, course_interest, message }
router.post('/', async (req, res) => {
  try {
    const name = clean(req.body && req.body.name, 120);
    const phone = clean(req.body && req.body.phone, 30);
    const email = clean(req.body && req.body.email, 160);
    const course_interest = clean(req.body && req.body.course_interest, 120);
    const message = clean(req.body && req.body.message, 1000);

    if (!name) return res.status(400).json({ error: 'Please enter your name.' });
    if (!phone && !email) {
      return res.status(400).json({ error: 'Please provide a phone number or email so we can reach you.' });
    }

    const today = todayIST();
    const notes = message ? ('Website enquiry: ' + message) : 'Website enquiry';

    const r = await db.prepare(
      'INSERT INTO leads (name,phone,email,whatsapp,course_interest,source,stage,assigned_to,notes,last_contact) VALUES (?,?,?,?,?,?,?,?,?,?)'
    ).run(name, phone, email, phone, course_interest, 'website', 'enquiry', null, notes, today);

    return res.status(201).json({ id: r.lastInsertRowid, message: 'Enquiry received' });
  } catch (e) {
    console.error('[ENQUIRY]', e.message);
    return res.status(500).json({ error: 'Something went wrong. Please try again or call us directly.' });
  }
});

module.exports = router;
