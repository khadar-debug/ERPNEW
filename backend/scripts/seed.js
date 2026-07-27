const bcrypt = require('bcryptjs');
const fs = require('fs');
const path = require('path');
const os = require('os');

// Delete old database so FK order doesn't matter
const DATA_DIR = process.env.ERP_DATA_DIR || path.join(os.homedir(), '.rooman-erp');
const DB_PATH = path.join(DATA_DIR, 'rooman.db');
if (fs.existsSync(DB_PATH)) { fs.unlinkSync(DB_PATH); console.log('Old database deleted.'); }

const { db, initDb } = require('../database');
initDb();

function run() {
  console.log('Seeding database...');
  const hash = (p) => bcrypt.hashSync(p, 10);

  // Users
  const users = [
    { name:'Sahana (Admin)', email:'admin@rooman.net', pwd:'Admin@123', role:'admin' },
    { name:'Meena Coordinator', email:'coord@rooman.net', pwd:'Coord@123', role:'coordinator' },
    { name:'Santosh Kumar', email:'santosh@rooman.net', pwd:'Trainer@123', role:'trainer' },
    { name:'Priya S', email:'priya@rooman.net', pwd:'Trainer@123', role:'trainer' },
    { name:'Anil M', email:'anil@rooman.net', pwd:'Trainer@123', role:'trainer' },
    { name:'Meena R', email:'meenat@rooman.net', pwd:'Trainer@123', role:'trainer' },
    { name:'Riya Sharma', email:'riya@rooman.net', pwd:'Student@123', role:'student' },
    { name:'kartik K', email:'kartik@rooman.net', pwd:'Student@123', role:'student' },
    { name:'Rakshit T', email:'rakshit@rooman.net', pwd:'Student@123', role:'student' },
    { name:'Farooq A', email:'farooq@rooman.net', pwd:'Student@123', role:'student' },
    { name:'Anif K', email:'anif@rooman.net', pwd:'Student@123', role:'student' },
    { name:'Jilan R', email:'jilan@rooman.net', pwd:'Student@123', role:'student' },
    { name:'Suresh P', email:'suresh@rooman.net', pwd:'Student@123', role:'student' },
    { name:'Kiran S', email:'kiran@rooman.net', pwd:'Student@123', role:'student' },
    { name:'Divya M', email:'divya@rooman.net', pwd:'Student@123', role:'student' },
    { name:'Meena Student', email:'meenast@rooman.net', pwd:'Student@123', role:'student' },
  ];
  const uids = {};
  users.forEach(u => { const r = db.prepare('INSERT OR IGNORE INTO users (name,email,password_hash,role) VALUES (?,?,?,?)').run(u.name, u.email, hash(u.pwd), u.role); uids[u.email] = db.prepare('SELECT id FROM users WHERE email=?').get(u.email).id; });

  // Centers
  const cids = {};
  [{ name:'Rooman Electronic City', code:'INBERO002', city:'Bangalore', type:'offline' },
   { name:'Rooman HO', code:'INBERO001', city:'Bangalore', type:'offline' },
   { name:'Sub Branch', code:'INBESU001', city:'Bangalore', type:'offline' },
   { name:'Rooman Online', code:'RON', city:'Online', type:'online' }]
  .forEach(c => { const r = db.prepare('INSERT INTO centers (name,code,city,type) VALUES (?,?,?,?)').run(c.name, c.code, c.city, c.type); cids[c.code] = r.lastInsertRowid; });

  // Courses
  const courseIds = {};
  [{ name:'Python Fullstack', dur:6, sess:120, fee:25500 },
   { name:'Data Science', dur:5, sess:120, fee:28000 },
   { name:'Core Java', dur:10, sess:240, fee:8500 }]
  .forEach(c => { const r = db.prepare('INSERT INTO courses (name,duration_months,total_sessions,fee_amount) VALUES (?,?,?,?)').run(c.name, c.dur, c.sess, c.fee); courseIds[c.name] = r.lastInsertRowid; });

  // Trainers
  const tids = {};
  [{ email:'santosh@rooman.net', code:'TRN-001', exp:'Python, Django, Flask', center:'INBERO001' },
   { email:'priya@rooman.net', code:'TRN-002', exp:'Data Science, ML, SQL', center:'INBERO001' },
   { email:'anil@rooman.net', code:'TRN-003', exp:'Java, Spring Boot', center:'INBERO001' },
   { email:'meenat@rooman.net', code:'TRN-004', exp:'Java, DSA', center:'INBERO001' }]
  .forEach(t => { const r = db.prepare('INSERT INTO trainers (trainer_code,user_id,expertise,center_id,availability,rating) VALUES (?,?,?,?,?,?)').run(t.code, uids[t.email], t.exp, cids[t.center||'INBERO001'], 'Mon-Sat 9am-6pm', 4.7); tids[t.email] = r.lastInsertRowid; });

  // Batches
  const bids = {};
  [{ name:'Python Fullstack A', course:'Python Fullstack', mode:'offline', room:'Room 101', trainer:'santosh@rooman.net', center:'INBERO001', start:'2026-03-01', end:'2026-09-30', sess:120, slot:'09:00-11:00', hours:2 },
   { name:'Python Fullstack B', course:'Python Fullstack', mode:'hybrid', room:'Room 102', meet:'https://meet.google.com/abc-defg-hij', trainer:'santosh@rooman.net', center:'INBERO001', start:'2026-04-15', end:'2026-10-31', sess:120, slot:'11:00-13:00', hours:2 },
   { name:'Data Science B', course:'Data Science', mode:'online', meet:'https://meet.google.com/klm-nopq-rst', trainer:'priya@rooman.net', center:'INBERO001', start:'2026-06-09', end:'2026-10-26', sess:120, slot:'14:00-16:00', hours:2 },
   { name:'Core Java A', course:'Core Java', mode:'offline', room:'Room 203', trainer:'anil@rooman.net', center:'INBERO001', start:'2026-05-28', end:'2027-03-03', sess:240, slot:'09:00-11:00', hours:2 },
   { name:'Core Java B', course:'Core Java', mode:'offline', room:'Room 204', trainer:'meenat@rooman.net', center:'INBERO001', start:'2026-05-28', end:'2027-03-03', sess:240, slot:'13:00-15:00', hours:2 },
   { name:'Core Java C', course:'Core Java', mode:'hybrid', room:'Room 203', meet:'https://meet.google.com/uvw-xyza-bcd', trainer:'anil@rooman.net', center:'INBERO001', start:'2026-05-28', end:'2027-03-03', sess:240, slot:'15:00-17:00', hours:2 }]
  .forEach(b => { const r = db.prepare('INSERT INTO batches (name,course_id,mode,room,meet_link,trainer_id,center_id,start_date,end_date,total_sessions,time_slot,hours_per_day) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(b.name, courseIds[b.course], b.mode, b.room||null, b.meet||null, tids[b.trainer], cids[b.center], b.start, b.end, b.sess, b.slot||null, b.hours||2); bids[b.name] = r.lastInsertRowid; });

  // Students
  const sids = {};
  [{ email:'riya@rooman.net', code:'STU-001', batch:'Python Fullstack A', center:'INBERO001', phone:'9876543210', fee:25500, plan:'3-installment', adm:'2026-03-01' },
   { email:'kartik@rooman.net', code:'STU-002', batch:'Data Science B', center:'INBERO001', phone:'9876543211', fee:28000, plan:'full', adm:'2026-06-09' },
   { email:'rakshit@rooman.net', code:'STU-003', batch:'Python Fullstack A', center:'INBERO001', phone:'9876543212', fee:25500, plan:'6-installment', adm:'2026-03-01' },
   { email:'farooq@rooman.net', code:'STU-004', batch:'Core Java C', center:'INBERO001', phone:'9876543213', fee:8500, plan:'3-installment', adm:'2026-05-28' },
   { email:'anif@rooman.net', code:'STU-005', batch:'Core Java A', center:'INBERO001', phone:'9876543214', fee:8500, plan:'6-installment', adm:'2026-05-28' },
   { email:'jilan@rooman.net', code:'STU-006', batch:'Data Science B', center:'INBERO001', phone:'9876543215', fee:28000, plan:'3-installment', adm:'2026-06-09' },
   { email:'suresh@rooman.net', code:'STU-007', batch:'Core Java A', center:'INBERO001', phone:'9876543216', fee:8500, plan:'full', adm:'2026-05-28' },
   { email:'kiran@rooman.net', code:'STU-008', batch:'Python Fullstack A', center:'INBERO001', phone:'9876543217', fee:25500, plan:'full', adm:'2026-03-01' },
   { email:'divya@rooman.net', code:'STU-009', batch:'Data Science B', center:'INBERO001', phone:'9876543218', fee:28000, plan:'3-installment', adm:'2026-06-09' },
   { email:'meenast@rooman.net', code:'STU-010', batch:'Data Science B', center:'INBERO001', phone:'9876543219', fee:28000, plan:'3-installment', adm:'2026-06-09' }]
  .forEach(s => { const r = db.prepare('INSERT INTO students (student_code,user_id,batch_id,center_id,phone,email,fee_plan,total_fee,admission_date,status) VALUES (?,?,?,?,?,?,?,?,?,?)').run(s.code, uids[s.email], bids[s.batch], cids[s.center], s.phone, s.email, s.plan, s.fee, s.adm, 'active'); sids[s.email] = r.lastInsertRowid; });

  // Sessions
  const sessionTopics = {
    'Python Fullstack A': ['Variables & Data Types','Control Flow','Functions','Modules','OOP Basics','Inheritance','Decorators','Lambda Functions','File Handling','Functions & Decorators'],
    'Python Fullstack B': ['Python Intro','Data Types','Loops','Functions','OOP Basics','Inheritance','Decorators','File Handling','Error Handling','OOP Concepts'],
    'Data Science B': ['NumPy Basics','NumPy Arrays','Pandas Intro','Pandas DataFrames'],
    'Core Java A': ['Java Intro','Variables','OOP Basics','Classes','Inheritance','Interfaces','Collections Intro','Collections Framework','Generics','Exceptions'],
    'Core Java B': ['Java Intro','Variables','OOP Basics','Classes','Inheritance','Interfaces','Collections Intro','Collections Framework','Generics','Exceptions'],
    'Core Java C': ['Introduction to Java'],
  };
  const dates = ['2026-06-14','2026-06-15','2026-06-16','2026-06-18','2026-06-19','2026-06-20','2026-06-21','2026-06-22','2026-06-23','2026-06-24','2026-06-25','2026-06-26'];
  const sessionIds = {};
  Object.entries(bids).forEach(([bName, bid]) => {
    const trainer = db.prepare('SELECT trainer_id FROM batches WHERE id=?').get(bid).trainer_id;
    const topics = sessionTopics[bName] || ['General Session'];
    const bDates = bName === 'Core Java C' ? ['2026-06-25'] : dates.slice(0, topics.length);
    sessionIds[bName] = [];
    bDates.forEach((date, i) => {
      const r = db.prepare('INSERT INTO sessions (batch_id,session_number,date,start_time,end_time,topic_covered,trainer_id,status) VALUES (?,?,?,?,?,?,?,?)').run(bid, i+1, date, '09:00', '11:00', topics[i]||'Session '+(i+1), trainer, 'completed');
      sessionIds[bName].push(r.lastInsertRowid);
    });
  });

  // Attendance
  [{ email:'riya@rooman.net', batch:'Python Fullstack A', pct:95 },
   { email:'rakshit@rooman.net', batch:'Python Fullstack A', pct:93 },
   { email:'kiran@rooman.net', batch:'Python Fullstack A', pct:97 },
   { email:'kartik@rooman.net', batch:'Data Science B', pct:86 },
   { email:'jilan@rooman.net', batch:'Data Science B', pct:79 },
   { email:'divya@rooman.net', batch:'Data Science B', pct:84 },
   { email:'meenast@rooman.net', batch:'Data Science B', pct:76 },
   { email:'anif@rooman.net', batch:'Core Java A', pct:65 },
   { email:'suresh@rooman.net', batch:'Core Java A', pct:90 },
   { email:'farooq@rooman.net', batch:'Core Java C', pct:0 }]
  .forEach(({ email, batch, pct }) => {
    const sid = sids[email]; if (!sid) return;
    (sessionIds[batch] || []).forEach(sessId => {
      const present = Math.random() * 100 < pct;
      db.prepare('INSERT OR IGNORE INTO attendance (session_id,student_id,batch_id,status,mode) VALUES (?,?,?,?,?)').run(sessId, sid, bids[batch], present ? 'present' : 'absent', 'trainer');
    });
  });

  // Installments
  let recNum = 1;
  [{ email:'riya@rooman.net', insts:[{n:1,amt:8500,due:'2026-03-01',paid:'2026-03-01',mode:'upi',ref:'UPI-001',st:'paid'},{n:2,amt:8500,due:'2026-05-01',paid:'2026-05-02',mode:'upi',ref:'UPI-002',st:'paid'},{n:3,amt:8500,due:'2026-07-01',st:'pending'}] },
   { email:'kartik@rooman.net', insts:[{n:1,amt:28000,due:'2026-06-09',st:'overdue'}] },
   { email:'rakshit@rooman.net', insts:[{n:1,amt:4250,due:'2026-03-01',paid:'2026-03-01',mode:'cash',ref:'CASH-001',st:'paid'},{n:2,amt:4250,due:'2026-05-01',paid:'2026-05-03',mode:'cash',ref:'CASH-002',st:'paid'},{n:3,amt:4250,due:'2026-06-03',st:'overdue'},{n:4,amt:4250,due:'2026-07-01',st:'pending'},{n:5,amt:4250,due:'2026-08-01',st:'pending'},{n:6,amt:4250,due:'2026-09-01',st:'pending'}] },
   { email:'farooq@rooman.net', insts:[{n:1,amt:2833,due:'2026-05-28',st:'overdue'},{n:2,amt:2833,due:'2026-06-28',st:'pending'},{n:3,amt:2834,due:'2026-07-28',st:'pending'}] },
   { email:'anif@rooman.net', insts:[{n:1,amt:1416,due:'2026-05-28',st:'overdue'},{n:2,amt:1416,due:'2026-06-17',st:'overdue'},{n:3,amt:1416,due:'2026-07-17',st:'pending'},{n:4,amt:1416,due:'2026-08-17',st:'pending'},{n:5,amt:1418,due:'2026-09-17',st:'pending'},{n:6,amt:1418,due:'2026-10-17',st:'pending'}] },
   { email:'jilan@rooman.net', insts:[{n:1,amt:9333,due:'2026-06-09',paid:'2026-06-10',mode:'bank',ref:'BANK-001',st:'paid'},{n:2,amt:9333,due:'2026-07-09',st:'pending'},{n:3,amt:9334,due:'2026-08-09',st:'pending'}] },
   { email:'suresh@rooman.net', insts:[{n:1,amt:8500,due:'2026-05-28',paid:'2026-05-28',mode:'cash',ref:'CASH-010',st:'paid'}] },
   { email:'kiran@rooman.net', insts:[{n:1,amt:25500,due:'2026-03-01',paid:'2026-03-01',mode:'bank',ref:'BANK-002',st:'paid'}] },
   { email:'divya@rooman.net', insts:[{n:1,amt:9333,due:'2026-06-09',paid:'2026-06-09',mode:'upi',ref:'UPI-010',st:'paid'},{n:2,amt:9333,due:'2026-07-09',st:'pending'},{n:3,amt:9334,due:'2026-08-09',st:'pending'}] },
   { email:'meenast@rooman.net', insts:[{n:1,amt:9333,due:'2026-06-09',paid:'2026-06-09',mode:'upi',ref:'UPI-011',st:'paid'},{n:2,amt:9333,due:'2026-07-09',st:'pending'},{n:3,amt:9334,due:'2026-08-09',st:'pending'}] }]
  .forEach(({ email, insts }) => {
    const sid = sids[email]; if (!sid) return;
    insts.forEach(i => { const rec = i.st === 'paid' ? 'REC-2026-'+String(recNum++).padStart(3,'0') : null; db.prepare('INSERT INTO installments (student_id,installment_number,amount,due_date,paid_date,payment_mode,reference_number,receipt_number,status) VALUES (?,?,?,?,?,?,?,?,?)').run(sid, i.n, i.amt, i.due, i.paid||null, i.mode||null, i.ref||null, rec, i.st); });
  });

  // Leaves
  // Santosh on approved leave today — offline sub: Priya, online sub: Anil
  db.prepare('INSERT INTO leaves (applicant_id,applicant_type,leave_type,start_date,end_date,reason,status,substitute_trainer_id,substitute_trainer_id_online) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(uids['santosh@rooman.net'], 'trainer', 'long', '2026-06-27', '2026-07-03', 'Family emergency', 'approved', tids['priya@rooman.net'], tids['anil@rooman.net']);
  [{ email:'farooq@rooman.net', type:'student', ltype:'short', start:'2026-06-27', end:'2026-06-28', reason:'Medical', st:'pending' },
   { email:'jilan@rooman.net', type:'student', ltype:'short', start:'2026-06-27', end:'2026-06-27', reason:'Family function', st:'pending' },
   { email:'kiran@rooman.net', type:'student', ltype:'short', start:'2026-06-20', end:'2026-06-21', reason:'Sick leave', st:'approved' },
   { email:'priya@rooman.net', type:'trainer', ltype:'short', start:'2026-06-15', end:'2026-06-15', reason:'Personal', st:'approved' },
   { email:'riya@rooman.net', type:'student', ltype:'short', start:'2026-06-10', end:'2026-06-10', reason:'Medical', st:'approved' },
   { email:'suresh@rooman.net', type:'student', ltype:'short', start:'2026-06-05', end:'2026-06-06', reason:'Family', st:'approved' },
   { email:'kartik@rooman.net', type:'student', ltype:'short', start:'2026-06-22', end:'2026-06-22', reason:'Vacation', st:'rejected' }]
  .forEach(l => { db.prepare('INSERT INTO leaves (applicant_id,applicant_type,leave_type,start_date,end_date,reason,status,rejection_reason) VALUES (?,?,?,?,?,?,?,?)').run(uids[l.email], l.type, l.ltype, l.start, l.end, l.reason, l.st, l.st==='rejected'?'Insufficient leave balance':null); });

  // Assessments
  const aids = {};
  [{ batch:'Python Fullstack A', title:'Module 3 Functions', type:'assignment', due:'2026-06-24', marks:100, st:'closed' },
   { batch:'Data Science B', title:'SQL Joins Quiz', type:'quiz', due:'2026-06-25', marks:50, st:'closed' },
   { batch:'Core Java C', title:'OOP Assignment 2', type:'assignment', due:'2026-06-26', marks:100, st:'open' },
   { batch:'Python Fullstack A', title:'Django Models', type:'assignment', due:'2026-06-30', marks:100, st:'upcoming' },
   { batch:'Data Science B', title:'Pandas Analysis', type:'assignment', due:'2026-07-01', marks:100, st:'upcoming' },
   { batch:'Core Java A', title:'Java Collections', type:'assignment', due:'2026-06-28', marks:100, st:'open' }]
  .forEach((a, i) => { const r = db.prepare('INSERT INTO assessments (batch_id,title,type,due_date,total_marks,status) VALUES (?,?,?,?,?,?)').run(bids[a.batch], a.title, a.type, a.due, a.marks, a.st); aids[i] = r.lastInsertRowid; });

  // Submissions
  [{ ai:0, emails:['riya@rooman.net','rakshit@rooman.net','kiran@rooman.net'] },
   { ai:1, emails:['kartik@rooman.net','jilan@rooman.net','divya@rooman.net'] }]
  .forEach(({ ai, emails }) => {
    emails.forEach(email => {
      const sid = sids[email]; if (!sid) return;
      const score = 60 + Math.floor(Math.random() * 35);
      const grade = score >= 90 ? 'A' : score >= 80 ? 'B' : score >= 70 ? 'C' : 'D';
      db.prepare("INSERT INTO submissions (assessment_id,student_id,content,score,grade,submitted_at) VALUES (?,?,?,?,?,datetime('now','-2 days'))").run(aids[ai], sid, 'Sample submission.', score, grade);
    });
  });

  // Leads
  [{ name:'Rahul M', phone:'9812345678', email:'rahul@gmail.com', course:'Python Fullstack', src:'instagram', stage:'hot-lead', assigned:'santosh@rooman.net' },
   { name:'Sneha K', phone:'9823456789', email:'sneha@gmail.com', course:'Data Science', src:'walk-in', stage:'enquiry', assigned:'coord@rooman.net' },
   { name:'Vijay R', phone:'9834567890', email:'vijay@gmail.com', course:'Core Java', src:'reference', stage:'converted', assigned:'anil@rooman.net' },
   { name:'Deepa S', phone:'9845678901', email:'deepa@gmail.com', course:'Python Fullstack', src:'facebook', stage:'lead', assigned:'santosh@rooman.net' },
   { name:'Amit P', phone:'9856789012', email:'amit@gmail.com', course:'Data Science', src:'instagram', stage:'hot-lead', assigned:'priya@rooman.net' },
   { name:'Preethi V', phone:'9867890123', email:'preethi@gmail.com', course:'Python Fullstack', src:'google', stage:'lead', assigned:'coord@rooman.net' },
   { name:'Sanjay B', phone:'9878901234', email:'sanjay@gmail.com', course:'Core Java', src:'reference', stage:'converted', assigned:'anil@rooman.net' },
   { name:'Kavya N', phone:'9889012345', email:'kavya@gmail.com', course:'Python Fullstack', src:'walk-in', stage:'enquiry', assigned:'coord@rooman.net' },
   { name:'Rohan S', phone:'9890123456', email:'rohan@gmail.com', course:'Data Science', src:'facebook', stage:'lead', assigned:'priya@rooman.net' },
   { name:'Lakshmi T', phone:'9901234567', email:'lakshmi@gmail.com', course:'Core Java', src:'instagram', stage:'hot-lead', assigned:'anil@rooman.net' }]
  .forEach(l => {
    const lc = l.stage === 'enquiry' ? null : new Date(Date.now() - (l.stage==='hot-lead'?1:4)*86400000).toISOString().split('T')[0];
    db.prepare('INSERT INTO leads (name,phone,email,course_interest,source,stage,assigned_to,last_contact) VALUES (?,?,?,?,?,?,?,?)').run(l.name, l.phone, l.email, l.course, l.src, l.stage, uids[l.assigned], lc);
  });

  // Syllabus modules
  [{ num:1, title:'Python Basics', topics:['Variables & Data Types','Control Flow','Functions','Modules & Packages','File Handling','Exception Handling','List Comprehensions','Generators','Iterators','Built-in Functions'] },
   { num:2, title:'OOP', topics:['Classes & Objects','Inheritance','Polymorphism','Encapsulation','Abstraction','Magic Methods','Class Methods','Static Methods'] },
   { num:3, title:'Advanced Python', topics:['Decorators','Context Managers','Regular Expressions','Multithreading','Multiprocessing','Async Programming','Type Hints','Dataclasses','Testing with pytest','Design Patterns','Performance Optimization','Memory Management'] },
   { num:4, title:'Django Web Framework', topics:['Django Basics','URL Routing','Views','Models','Forms','Templates','Admin Panel','Authentication','REST API','Deployment','Middleware','Signals','Celery','Static Files','Testing'] },
   { num:5, title:'APIs & Deployment', topics:['REST API Design','FastAPI Basics','Docker','AWS EC2','Nginx','CI/CD','GitHub Actions','Environment Variables','Monitoring','Security Best Practices'] }]
  .forEach(m => {
    const mr = db.prepare('INSERT INTO syllabus_modules (course_id,module_number,title,total_topics) VALUES (?,?,?,?)').run(courseIds['Python Fullstack'], m.num, m.title, m.topics.length);
    m.topics.forEach((t, i) => {
      const cov = (m.num <= 2) || (m.num === 3 && i < 9) || (m.num === 4 && i < 3);
      db.prepare('INSERT INTO syllabus_topics (module_id,topic_number,title,status,covered_date) VALUES (?,?,?,?,?)').run(mr.lastInsertRowid, i+1, t, cov ? 'covered' : 'pending', cov ? '2026-06-20' : null);
    });
  });

  // Default app_settings (integration config)
  [['EMAIL_HOST','smtp.office365.com'],['EMAIL_PORT','587'],['EMAIL_USER','erp@rooman.net'],
   ['EMAIL_PASS',''],['EMAIL_FROM_NAME','Rooman ERP'],
   ['WATI_API_URL',''],['WATI_API_TOKEN',''],
   ['SMS_PROVIDER',''],['SMS_API_KEY',''],['SMS_SENDER_ID','ROOMAN'],
   ['GOOGLE_CALENDAR_CLIENT_ID',''],['GOOGLE_CALENDAR_CLIENT_SECRET',''],['GOOGLE_CALENDAR_REFRESH_TOKEN',''],['GOOGLE_CALENDAR_ID',''],
   ['RAZORPAY_KEY_ID',''],['RAZORPAY_KEY_SECRET',''],
   ['DIGILOCKER_CLIENT_ID',''],['DIGILOCKER_CLIENT_SECRET',''],
   ['MOODLE_URL',''],['MOODLE_TOKEN',''],
   ['EXOTEL_SID',''],['EXOTEL_API_KEY',''],['EXOTEL_API_TOKEN',''],['EXOTEL_CALLER_ID',''],['EXOTEL_SUBDOMAIN','api.exotel.com']]
  .forEach(([k,v]) => db.prepare('INSERT OR IGNORE INTO app_settings (key,value) VALUES (?,?)').run(k,v));

  // Default notification templates
  [{ name:'Attendance Absent Alert', channel:'whatsapp', subject:null,
     body:'Dear Parent, {{student_name}} was absent on {{date}}. Please ensure regular attendance. Contact us at 080-12345678.',
     vars:'student_name,date' },
   { name:'Low Attendance Warning', channel:'whatsapp', subject:null,
     body:'Dear Parent, {{student_name}} attendance is {{percentage}}%, below the required 70% threshold. Please ensure regular attendance to avoid being debarred.',
     vars:'student_name,percentage' },
   { name:'Fee Overdue Reminder', channel:'whatsapp', subject:null,
     body:'Dear {{student_name}}, your installment of ₹{{amount}} was due on {{due_date}}. Please make the payment at the earliest to avoid penalties.',
     vars:'student_name,amount,due_date' },
   { name:'Payment Received', channel:'email', subject:'Payment Received — Rooman ERP',
     body:'Dear {{student_name}},\n\nWe have received your payment of ₹{{amount}} (Receipt No: {{receipt_no}}).\n\nThank you!\nRooman Technologies',
     vars:'student_name,amount,receipt_no' },
   { name:'Leave Approved', channel:'whatsapp+email', subject:'Leave Approved — Rooman ERP',
     body:'Dear {{student_name}}, your leave from {{start_date}} to {{end_date}} has been approved.',
     vars:'student_name,start_date,end_date' },
   { name:'Leave Rejected', channel:'whatsapp+email', subject:'Leave Request Rejected — Rooman ERP',
     body:'Dear {{student_name}}, your leave request from {{start_date}} to {{end_date}} has been rejected. Reason: {{reason}}.',
     vars:'student_name,start_date,end_date,reason' },
   { name:'Certificate Issued', channel:'whatsapp+email', subject:'Your Certificate is Ready — Rooman ERP',
     body:'Congratulations {{student_name}}! Your certificate for {{course_name}} (No: {{cert_no}}) is ready. Please visit our center or download from the portal.',
     vars:'student_name,course_name,cert_no' },
   { name:'Assignment Graded', channel:'email', subject:'Assignment Graded — Rooman ERP',
     body:'Dear {{student_name}}, your assignment "{{assignment_title}}" has been graded. Score: {{score}}/{{total}}. Feedback: {{feedback}}',
     vars:'student_name,assignment_title,score,total,feedback' },
   { name:'Unplanned Absence', channel:'whatsapp', subject:null,
     body:'Dear Parent, {{student_name}} is absent today without prior leave application. Please contact us immediately if there is an emergency.',
     vars:'student_name' }]
  .forEach(t => db.prepare('INSERT OR IGNORE INTO notification_templates (name,channel,subject,body,variables) VALUES (?,?,?,?,?)').run(t.name,t.channel,t.subject||null,t.body,t.vars));

  console.log('Database seeded successfully!');
  console.log('');
  console.log('Login credentials:');
  console.log('  Admin:       admin@rooman.net    / Admin@123');
  console.log('  Coordinator: coord@rooman.net    / Coord@123');
  console.log('  Trainer:     santosh@rooman.net  / Trainer@123');
  console.log('  Student:     riya@rooman.net     / Student@123');
}

run();
