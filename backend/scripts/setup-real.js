/**
 * setup-real.js
 * Wipes the database and rebuilds it with the REAL Rooman data
 * (5 actual trainers, real centres, real courses, real batches)
 *
 * Run: node setup-real.js
 */

require('dotenv').config();
const bcrypt = require('bcryptjs');
const fs     = require('fs');
const path   = require('path');
const os     = require('os');

// ── Delete old database ───────────────────────────────
const DATA_DIR = process.env.ERP_DATA_DIR || path.join(os.homedir(), '.rooman-erp');
const DB_PATH  = path.join(DATA_DIR, 'rooman.db');
if (fs.existsSync(DB_PATH)) {
  fs.unlinkSync(DB_PATH);
  console.log('Old database deleted.\n');
}

const { db, initDb } = require('../database');
initDb();

// Remove default-seeded courses inserted by database.js on first init
db.prepare("DELETE FROM courses").run();

console.log('========================================');
console.log('  Rooman ERP — Real Data Setup');
console.log('========================================\n');

const hash = p => bcrypt.hashSync(p, 10);

// ── 1. Users ──────────────────────────────────────────
const userData = [
  // Admin
  { name:'Sahana',       email:'sahana@rooman.net',        pwd:'Admin@123',   role:'admin'   },
  // Trainers  (update emails/passwords to match your real accounts)
  { name:'Preeti Sinha', email:'preeti@rooman.net',         pwd:'Trainer@123', role:'trainer' },
  { name:'Santosh Sinha',email:'santosh.sinha@rooman.net',  pwd:'Trainer@123', role:'trainer' },
  { name:'Sanvi Sinha',  email:'sanvi@rooman.net',          pwd:'Trainer@123', role:'trainer' },
  { name:'Sapna A Rao',  email:'sapna@rooman.net',          pwd:'Trainer@123', role:'trainer' },
  { name:'Swaroop',      email:'swaroop@rooman.net',        pwd:'Trainer@123', role:'trainer' },
];

const uids = {};
userData.forEach(u => {
  const r = db.prepare('INSERT INTO users (name,email,password_hash,role) VALUES (?,?,?,?)')
              .run(u.name, u.email, hash(u.pwd), u.role);
  uids[u.email] = r.lastInsertRowid;
  console.log(`✓ User: ${u.name} (${u.role}) — ${u.email}`);
});

// ── 2. Centres ────────────────────────────────────────
const centreData = [
  { name:'Electronic City', code:'INBEC001', city:'Bangalore', state:'Karnataka', type:'offline' },
  { name:'Vikaspuri',       code:'DLVK001',  city:'Delhi',     state:'Delhi',     type:'offline' },
  { name:'Rajajinagar',     code:'INBRJ001', city:'Bangalore', state:'Karnataka', type:'offline' },
  { name:'Belgaum',         code:'INBBG001', city:'Belgaum',   state:'Karnataka', type:'offline' },
];

const cids = {};
console.log('');
centreData.forEach(c => {
  const r = db.prepare('INSERT INTO centers (name,code,city,state,type) VALUES (?,?,?,?,?)')
              .run(c.name, c.code, c.city, c.state, c.type);
  cids[c.name] = r.lastInsertRowid;
  console.log(`✓ Centre: ${c.name}`);
});

// ── 3. Courses ────────────────────────────────────────
const courseData = [
  { name:'AI Web Development', dur:6, sess:120, fee:25000, desc:'Full-stack AI-powered web development' },
  { name:'AI Data Analytics',  dur:4, sess:80,  fee:22000, desc:'Data analytics with AI/ML tools'       },
  { name:'AI ML',              dur:5, sess:100, fee:28000, desc:'Artificial Intelligence & Machine Learning' },
  { name:'Cyber Security',     dur:3, sess:60,  fee:18000, desc:'Cyber Security fundamentals'           },
];

const courseIds = {};
console.log('');
courseData.forEach(c => {
  const r = db.prepare('INSERT INTO courses (name,duration_months,total_sessions,fee_amount,description,status) VALUES (?,?,?,?,?,?)')
              .run(c.name, c.dur, c.sess, c.fee, c.desc, 'active');
  courseIds[c.name] = r.lastInsertRowid;
  console.log(`✓ Course: ${c.name}`);
});

// ── 4. Trainers ───────────────────────────────────────
// trainer_code, shift, expertise as shown in the screenshot
const trainerData = [
  { email:'preeti@rooman.net',        code:'TRN-001', expertise:'AI Web Development',                 centre:'Electronic City', shift:'10:00-19:00' },
  { email:'santosh.sinha@rooman.net', code:'TRN-002', expertise:'AI Web Development, Cyber Security', centre:'Vikaspuri',       shift:'09:00-18:00' },
  { email:'sanvi@rooman.net',         code:'TRN-003', expertise:'AI Data Analytics, AI ML',           centre:'Rajajinagar',     shift:'10:00-19:00' },
  { email:'sapna@rooman.net',         code:'TRN-004', expertise:'AI Web Development',                 centre:'Vikaspuri',       shift:'11:00-20:00' },
  { email:'swaroop@rooman.net',       code:'TRN-005', expertise:'AI ML, AI Web Development',          centre:'Belgaum',         shift:'07:00-16:00' },
];

const tids = {};
console.log('');
trainerData.forEach(t => {
  const r = db.prepare('INSERT INTO trainers (trainer_code,user_id,expertise,center_id,availability,rating,status,shift) VALUES (?,?,?,?,?,?,?,?)')
              .run(t.code, uids[t.email], t.expertise, cids[t.centre], 'Mon-Sat', 0, 'active', t.shift);
  tids[t.email] = r.lastInsertRowid;
  console.log(`✓ Trainer: ${t.code} — ${t.expertise.split(',')[0]}, ${t.centre}`);
});

// ── 5. Batches ────────────────────────────────────────
// time_slot is required for the Batch Schedule grid to work
// Update start_date/end_date/slot to match your actual batch schedule
const batchData = [
  { name:'AWD-2026-011', course:'AI Web Development', mode:'offline', trainer:'preeti@rooman.net',        centre:'Electronic City', start:'2026-01-01', end:'2026-06-30', sess:120, slot:'10:00-12:00', hours:2 },
  { name:'AWD-2026-012', course:'AI Web Development', mode:'offline', trainer:'sapna@rooman.net',         centre:'Vikaspuri',       start:'2026-01-01', end:'2026-06-30', sess:120, slot:'11:00-14:00', hours:3 },
  { name:'ADA-2026-013', course:'AI Data Analytics',  mode:'offline', trainer:'sanvi@rooman.net',         centre:'Rajajinagar',     start:'2026-01-01', end:'2026-05-31', sess:80,  slot:'10:00-14:00', hours:4 },
  { name:'AM-2026-014',  course:'AI ML',              mode:'offline', trainer:'swaroop@rooman.net',       centre:'Belgaum',         start:'2026-01-01', end:'2026-05-31', sess:100, slot:'07:00-10:00', hours:3 },
  // Santosh Sinha is currently unassigned — add batch here when ready
];

console.log('');
batchData.forEach(b => {
  db.prepare('INSERT INTO batches (name,course_id,mode,trainer_id,center_id,start_date,end_date,total_sessions,time_slot,hours_per_day,status) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run(b.name, courseIds[b.course], b.mode, tids[b.trainer], cids[b.centre], b.start, b.end, b.sess, b.slot, b.hours, 'active');
  console.log(`✓ Batch: ${b.name} → ${b.trainer.split('@')[0]}, ${b.slot}`);
});

console.log('\n========================================');
console.log('  ✅ Setup complete!');
console.log('');
console.log('  Admin login:');
console.log('  Email   : sahana@rooman.net');
console.log('  Password: Admin@123');
console.log('');
console.log('  Trainer login password: Trainer@123');
console.log('  (update emails in Settings > User Roles if needed)');
console.log('========================================\n');

process.exit(0);
