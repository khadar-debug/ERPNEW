/**
 * seed-all-data.js — Run once to populate sample data
 * Usage: node seed-all-data.js
 */
const { db } = require('../database');

let added = { leads:0, sessions:0, attendance:0, assessments:0, timeSlots:0, templates:0 };

// ─── 1. BATCH TIME SLOTS ─────────────────────────────────────────────────────
const slots = [
  {id:1, slot:'09:00 AM - 12:00 PM'},
  {id:2, slot:'02:00 PM - 05:00 PM'},
  {id:3, slot:'06:00 PM - 09:00 PM'},
  {id:4, slot:'09:00 AM - 12:00 PM'},
  {id:5, slot:'02:00 PM - 05:00 PM'},
  {id:6, slot:'06:00 PM - 09:00 PM'},
  {id:7, slot:'10:00 AM - 01:00 PM'},
];
slots.forEach(s => {
  const r = db.prepare("UPDATE batches SET time_slot=? WHERE id=? AND (time_slot IS NULL OR time_slot='')").run(s.slot, s.id);
  if (r.changes) added.timeSlots++;
});

// ─── 2. LEADS ─────────────────────────────────────────────────────────────────
const existingLeads = db.prepare('SELECT COUNT(*) as c FROM leads').get().c;
const staff = db.prepare("SELECT id FROM users WHERE role IN ('admin','coordinator') LIMIT 2").all();
const assignees = staff.map(s => s.id);

if (existingLeads < 10) {
  const courses = db.prepare('SELECT name FROM courses LIMIT 4').all().map(c => c.name);
  const c1 = courses[0]||'Python Fullstack', c2 = courses[1]||'Data Science', c3 = courses[2]||'Core Java', c4 = courses[3]||'Cyber Security';

  const leads = [
    { name:'Priya Nair',    phone:'9876543210', email:'priya.nair@gmail.com',    course:c1, source:'website',     stage:'enquiry',  notes:'Interested in weekend batch',                   nc:'2026-07-03' },
    { name:'Akash Mehta',   phone:'9845123456', email:'akash.mehta@yahoo.com',   course:c2, source:'referral',    stage:'enquiry',  notes:'Referred by existing student',                  nc:'2026-07-04' },
    { name:'Sneha Reddy',   phone:'9901234567', email:'sneha.reddy@gmail.com',   course:c3, source:'walk-in',     stage:'enquiry',  notes:'Visited campus, wants brochure',                nc:'2026-07-05' },
    { name:'Nisha Iyer',    phone:'8887776665', email:'nisha.iyer@gmail.com',    course:c4, source:'website',     stage:'enquiry',  notes:'Asked about certification value in MNCs',       nc:'2026-07-08' },
    { name:'Rahul Verma',   phone:'9988776655', email:'rahul.verma@outlook.com', course:c4, source:'social_media',stage:'lead',     notes:'Attended webinar, asked detailed questions',    nc:'2026-07-02' },
    { name:'Divya Pillai',  phone:'8877665544', email:'divya.pillai@gmail.com',  course:c1, source:'website',     stage:'lead',     notes:'Downloaded course brochure, replied to email',   nc:'2026-07-03' },
    { name:'Arjun Patel',   phone:'9123456789', email:'arjun.patel@gmail.com',   course:c2, source:'referral',    stage:'lead',     notes:'College final year, placement focused',          nc:'2026-07-06' },
    { name:'Meera Krishnan',phone:'9765432109', email:'meera.krishnan@gmail.com',course:c3, source:'walk-in',     stage:'lead',     notes:'Working professional, needs evening batch',      nc:'2026-07-07' },
    { name:'Arun Menon',    phone:'8776665554', email:'arun.menon@outlook.com',  course:c1, source:'walk-in',     stage:'lead',     notes:'Came with enrolled friend. Needs demo class.',   nc:'2026-07-05' },
    { name:'Suresh Babu',   phone:'9654321098', email:'suresh.babu@hotmail.com', course:c1, source:'social_media',stage:'hot-lead', notes:'Very interested, next batch. Confirmed budget.',  nc:'2026-07-02' },
    { name:'Ananya Singh',  phone:'9543210987', email:'ananya.singh@gmail.com',  course:c2, source:'website',     stage:'hot-lead', notes:'ML background, wants advanced track. Price done.',nc:'2026-07-01' },
    { name:'Kiran Kumar',   phone:'9432109876', email:'kiran.kumar@gmail.com',   course:c4, source:'referral',    stage:'hot-lead', notes:'Company sponsoring. Waiting for joining date.',   nc:'2026-07-03' },
    { name:'Pooja Agarwal', phone:'9321098765', email:'pooja.agarwal@gmail.com', course:c3, source:'walk-in',     stage:'hot-lead', notes:'Ready to pay. Needs batch schedule confirmation.',nc:'2026-07-02' },
    { name:'Shalini Desai', phone:'8665554443', email:'shalini.desai@gmail.com', course:c2, source:'referral',    stage:'hot-lead', notes:'Fresher, passionate about AI/ML. Fee done.',     nc:'2026-07-02' },
    { name:'Vikram Nair',   phone:'9210987654', email:'vikram.nair@gmail.com',   course:c1, source:'website',     stage:'converted',notes:'Enrolled in July morning batch. Fees paid.',      nc:null },
    { name:'Lakshmi Raj',   phone:'9109876543', email:'lakshmi.raj@gmail.com',   course:c2, source:'referral',    stage:'converted',notes:'Enrolled. EMI plan selected. Starts 2026-07-07.', nc:null },
    { name:'Rohit Gupta',   phone:'8998887776', email:'rohit.gupta@gmail.com',   course:c3, source:'social_media',stage:'converted',notes:'Online batch enrolled. Fee receipt issued.',       nc:null },
  ];

  const ins = db.prepare('INSERT INTO leads (name,phone,email,course_interest,source,stage,assigned_to,last_contact,notes,created_at,next_contact,whatsapp) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
  leads.forEach((l, i) => {
    const daysAgo = i % 12;
    const lc = new Date(); lc.setDate(lc.getDate() - daysAgo);
    const ca = new Date(); ca.setDate(ca.getDate() - daysAgo - (i%4));
    ins.run(l.name, l.phone, l.email, l.course, l.source, l.stage, assignees[i % assignees.length], lc.toISOString().split('T')[0], l.notes, ca.toISOString(), l.nc, l.phone);
    added.leads++;
  });
} else {
  console.log('Leads already seeded ('+existingLeads+' exist), skipping');
}

// ─── 3. SESSIONS FOR THIS WEEK ───────────────────────────────────────────────
const today = new Date();
const dow = today.getDay(); // 0=Sun
const monday = new Date(today); monday.setDate(today.getDate() - (dow === 0 ? 6 : dow - 1));
const weekDays = [];
for (let i = 0; i < 6; i++) {
  const d = new Date(monday); d.setDate(monday.getDate() + i);
  weekDays.push(d.toISOString().split('T')[0]);
}
const todayStr = today.toISOString().split('T')[0];

const batchTopics = {
  1: ['Django REST Framework','JWT Authentication','API Testing with Postman','Deployment Basics','AWS EC2 Setup','CI/CD Pipeline'],
  2: ['React Hooks Deep Dive','Context API & Redux','Node.js Integration','MongoDB Connectivity','Full Stack Project','Code Review'],
  3: ['Random Forest Algorithm','Model Evaluation Metrics','Cross-Validation','Feature Engineering','XGBoost Intro','Project Workshop'],
  4: ['Spring Boot Annotations','Spring Data JPA','REST with Spring MVC','Microservices Intro','Docker Basics','Kubernetes Overview'],
  5: ['Collections Framework','Generics in Java','Multi-threading','Lambda Expressions','Stream API','Java 17 Features'],
  6: ['Design Patterns','Factory & Builder Pattern','Observer Pattern','SOLID Principles','Code Refactoring','Unit Testing'],
  7: ['Ethical Hacking Fundamentals','Network Security Basics','Penetration Testing Tools','OWASP Top 10','CTF Challenge','Lab Session'],
};
const batchTimes = {1:['09:00','12:00'],2:['14:00','17:00'],3:['18:00','21:00'],4:['09:00','12:00'],5:['14:00','17:00'],6:['18:00','21:00'],7:['10:00','13:00']};
const batchTrainers = {1:1,2:1,3:2,4:3,5:4,6:3,7:null};
const batchRooms = {1:'Room 101',2:'Room 102',3:null,4:'Room 203',5:'Room 204',6:'Room 203',7:'Room 105'};
// Which days each batch runs (index into weekDays array)
const batchSchedule = {1:[0,2,4],2:[1,3,5],3:[0,2,4],4:[1,3,5],5:[0,2,4],6:[1,3],7:[2,5]};

const insS = db.prepare('INSERT INTO sessions (batch_id,session_number,date,start_time,end_time,planned_topic,topic_covered,trainer_id,room,status,attendance_code) VALUES (?,?,?,?,?,?,?,?,?,?,?)');

// Check if active batches exist
const activeBatches = db.prepare("SELECT id FROM batches WHERE status='active'").all().map(b => b.id);

Object.entries(batchSchedule).forEach(([batchId, dayIndices]) => {
  const bid = parseInt(batchId);
  if (!activeBatches.includes(bid)) return;
  const maxSessNum = db.prepare('SELECT MAX(session_number) as m FROM sessions WHERE batch_id=?').get(bid).m || 0;
  let sessNum = maxSessNum;
  dayIndices.forEach((dayIdx, topicIdx) => {
    const date = weekDays[dayIdx];
    if (!date) return;
    const exists = db.prepare('SELECT id FROM sessions WHERE batch_id=? AND date=?').get(bid, date);
    if (exists) return;
    sessNum++;
    const topic = batchTopics[bid] ? batchTopics[bid][topicIdx % batchTopics[bid].length] : 'Class Session';
    const isPast = date < todayStr;
    const isToday = date === todayStr;
    const status = isPast ? 'completed' : isToday ? 'in-progress' : 'scheduled';
    const topicCovered = (isPast || isToday) ? topic : null;
    const attCode = 'ATT-' + bid + '-' + date.replace(/-/g,'').slice(4) + '-' + sessNum;
    insS.run(bid, sessNum, date, batchTimes[bid][0], batchTimes[bid][1], topic, topicCovered, batchTrainers[bid], batchRooms[bid], status, attCode);
    added.sessions++;
  });
});

// ─── 4. ATTENDANCE FOR COMPLETED SESSIONS ────────────────────────────────────
const completedSess = db.prepare("SELECT * FROM sessions WHERE status='completed' AND date >= ?").all(weekDays[0] || todayStr);
const insA = db.prepare('INSERT OR IGNORE INTO attendance (session_id,student_id,batch_id,status,mode,marked_by) VALUES (?,?,?,?,?,?)');
completedSess.forEach(sess => {
  const students = db.prepare('SELECT id FROM students WHERE batch_id=?').all(sess.batch_id);
  students.forEach(s => {
    const isPresent = (s.id + sess.id) % 10 !== 0; // ~90% present
    const r = insA.run(sess.id, s.id, sess.batch_id, isPresent ? 'present' : 'absent', 'trainer', 1);
    if (r.changes) added.attendance++;
  });
});

// ─── 5. QUIZ ASSESSMENTS FOR THIS MONTH ──────────────────────────────────────
const monthStr = new Date().toISOString().slice(0, 7);
const quizCount = db.prepare("SELECT COUNT(*) as c FROM assessments WHERE type='quiz' AND strftime('%Y-%m',due_date)=?").get(monthStr).c;
if (quizCount < 3) {
  const inQ = db.prepare("INSERT INTO assessments (batch_id,title,type,due_date,total_marks,status) VALUES (?,?,?,?,?,?)");
  const quizzes = [
    [1, 'Python Functions & OOP Quiz', 'quiz', monthStr+'-05', 50, 'open'],
    [1, 'Django REST Framework Quiz',  'quiz', monthStr+'-12', 50, 'open'],
    [3, 'NumPy & Pandas Quiz',         'quiz', monthStr+'-07', 40, 'open'],
    [4, 'Spring Boot Annotations Quiz','quiz', monthStr+'-10', 50, 'open'],
    [2, 'React Hooks Assessment',      'quiz', monthStr+'-08', 60, 'open'],
  ];
  quizzes.forEach(q => { inQ.run(...q); added.assessments++; });
}

// ─── 6. NOTIFICATION TEMPLATES ───────────────────────────────────────────────
const ntCount = db.prepare('SELECT COUNT(*) as c FROM notification_templates').get().c;
if (ntCount === 0) {
  const insNT = db.prepare("INSERT INTO notification_templates (name,channel,subject,body,variables,is_active,updated_at) VALUES (?,?,?,?,?,1,datetime('now'))");
  const notifTemplates = [
    ['Student Absent Alert','whatsapp',null,'Dear Parent, your ward {{student_name}} was absent from the {{batch_name}} session on {{date}}. Please ensure regular attendance. — Rooman Technologies','student_name, batch_name, date'],
    ['Low Attendance Warning','whatsapp',null,'ALERT: {{student_name}}\'s attendance in {{batch_name}} has dropped to {{attendance_pct}}%, below the required 75%. Immediate action needed. — Rooman Technologies','student_name, attendance_pct, batch_name'],
    ['Low Attendance Warning','email','⚠️ Low Attendance Alert — {{batch_name}}','Dear {{student_name}},\n\nYour attendance in {{batch_name}} is {{attendance_pct}}%, below the required 75%.\n\nPlease ensure regular attendance.\n\n— Rooman Technologies','student_name, batch_name, attendance_pct'],
    ['Leave Application Submitted','whatsapp',null,'Hi {{applicant_name}}, your {{leave_type}} leave request from {{start_date}} to {{end_date}} has been submitted and is pending approval. — Rooman Technologies','applicant_name, leave_type, start_date, end_date'],
    ['Leave Approved','whatsapp',null,'Good news, {{applicant_name}}! Your leave from {{start_date}} to {{end_date}} has been approved. — Rooman Technologies','applicant_name, start_date, end_date'],
    ['Leave Approved','email','✅ Leave Approved — Rooman ERP','Dear {{applicant_name}},\n\nYour leave from {{start_date}} to {{end_date}} has been approved.\n\nPlease ensure your work is completed before your leave.\n\n— Rooman Technologies','applicant_name, start_date, end_date'],
    ['Leave Rejected','whatsapp',null,'Hi {{applicant_name}}, your leave from {{start_date}} to {{end_date}} has been rejected. Reason: {{reason}}. Please contact your coordinator. — Rooman Technologies','applicant_name, start_date, end_date, reason'],
    ['Leave Rejected','email','❌ Leave Request Rejected — Rooman ERP','Dear {{applicant_name}},\n\nYour leave from {{start_date}} to {{end_date}} has been rejected.\n\nReason: {{reason}}\n\n— Rooman Technologies','applicant_name, start_date, end_date, reason'],
    ['Fee Overdue Reminder','whatsapp',null,'Reminder: {{student_name}}\'s Installment #{{installment_no}} of {{amount}} was due on {{due_date}}. Please pay at the earliest. — Rooman Technologies Finance','student_name, amount, due_date, installment_no'],
    ['Fee Overdue Reminder','email','⚠️ Fee Payment Due — Installment #{{installment_no}}','Dear {{student_name}} / Parent,\n\nInstallment #{{installment_no}} of {{amount}} was due on {{due_date}}.\n\nPlease pay at the earliest to avoid course disruption.\n\n— Rooman Technologies Finance Team','student_name, amount, due_date, installment_no'],
    ['Payment Received','whatsapp',null,'Payment confirmed! We received {{amount}} from {{student_name}}. Receipt No: {{receipt_number}} dated {{paid_date}}. Thank you! — Rooman Technologies','student_name, amount, receipt_number, paid_date'],
    ['Payment Received','email','✅ Payment Received — {{receipt_number}}','Dear {{student_name}},\n\nWe received your payment of {{amount}}.\n\nReceipt No: {{receipt_number}}\nDate: {{paid_date}}\n\nDownload your receipt from the ERP portal.\n\n— Rooman Technologies','student_name, amount, receipt_number, paid_date'],
    ['Certificate Issued','whatsapp',null,'🎓 Congratulations {{student_name}}! Your certificate for {{course_name}} (No: {{cert_number}}, Grade: {{grade}}) is ready. Download from portal or collect from centre. — Rooman Technologies','student_name, course_name, cert_number, grade'],
    ['Certificate Issued','email','🎓 Your Certificate is Ready — {{cert_number}}','Dear {{student_name}},\n\nCongratulations! 🎉 You have successfully completed {{course_name}}.\n\nCertificate No: {{cert_number}}\nGrade: {{grade}}\n\nDownload from the ERP portal or collect from your centre.\n\n— Rooman Technologies','student_name, course_name, cert_number, grade'],
    ['Assignment Graded','email','📝 Assignment Graded — {{assessment_title}}','Dear {{student_name}},\n\nYour submission for {{assessment_title}} has been graded.\n\nScore: {{score}} | Grade: {{grade}}\nFeedback: {{feedback}}\n\nLog in to the ERP portal to view your full report.\n\n— Rooman Technologies','student_name, assessment_title, score, grade, feedback'],
    ['Daily Attendance Digest','whatsapp',null,'Daily Summary for {{date}}: {{batch_name}} had {{present_count}}/{{total_count}} students present ({{attendance_pct}}% attendance). — Rooman Technologies','date, batch_name, present_count, total_count, attendance_pct'],
    ['Student Birthday Greeting','whatsapp',null,'🎂 Happy Birthday, {{student_name}}! Wishing you a wonderful day and a bright future ahead. — Rooman Technologies Family','student_name'],
  ];
  notifTemplates.forEach(t => { insNT.run(...t); added.templates++; });
}

// ─── REPORT ──────────────────────────────────────────────────────────────────
console.log('\n✅ Seed complete:');
console.log('  Leads added:           ', added.leads);
console.log('  Sessions added:        ', added.sessions);
console.log('  Attendance records:    ', added.attendance);
console.log('  Quiz assessments:      ', added.assessments);
console.log('  Notification templates:', added.templates);
console.log('  Batch time slots:      ', added.timeSlots);

// Summary
console.log('\nCurrent DB state:');
console.log('  Leads:', db.prepare('SELECT COUNT(*) as c FROM leads').get().c);
console.log('  Sessions:', db.prepare('SELECT COUNT(*) as c FROM sessions').get().c);
console.log('  Attendance:', db.prepare('SELECT COUNT(*) as c FROM attendance').get().c);
console.log('  Notif templates:', db.prepare('SELECT COUNT(*) as c FROM notification_templates').get().c);
console.log('\nLeads by stage:', JSON.stringify(db.prepare('SELECT stage, COUNT(*) as c FROM leads GROUP BY stage').all()));
console.log('Sessions this week:', db.prepare("SELECT status, COUNT(*) as c FROM sessions WHERE date >= ? AND date <= ? GROUP BY status").all(weekDays[0]||todayStr, weekDays[5]||todayStr));
