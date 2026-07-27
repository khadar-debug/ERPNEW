// One-time seed script for notification_templates
const { db } = require('../database');

const templates = [
  {
    name: 'Student Absent Alert',
    channel: 'whatsapp',
    subject: null,
    body: 'Dear Parent, your ward {{student_name}} was absent from the {{batch_name}} session on {{date}}. Please ensure regular attendance. — Rooman Technologies',
    variables: 'student_name, batch_name, date'
  },
  {
    name: 'Low Attendance Warning',
    channel: 'whatsapp',
    subject: null,
    body: 'ALERT: {{student_name}}\'s attendance in {{batch_name}} has dropped to {{attendance_pct}}%, below the required 75%. Immediate action needed. — Rooman Technologies',
    variables: 'student_name, attendance_pct, batch_name'
  },
  {
    name: 'Low Attendance Warning',
    channel: 'email',
    subject: '⚠️ Low Attendance Alert — {{batch_name}}',
    body: 'Dear {{student_name}},\n\nYour current attendance in {{batch_name}} is {{attendance_pct}}%, which is below the required 75%.\n\nPlease ensure regular attendance to avoid debarment from exams and certificate issuance. Contact your coordinator if you need support.\n\n— Rooman Technologies',
    variables: 'student_name, batch_name, attendance_pct'
  },
  {
    name: 'Leave Application Submitted',
    channel: 'whatsapp',
    subject: null,
    body: 'Hi {{applicant_name}}, your {{leave_type}} leave request from {{start_date}} to {{end_date}} has been submitted and is pending approval. — Rooman Technologies',
    variables: 'applicant_name, leave_type, start_date, end_date'
  },
  {
    name: 'Leave Approved',
    channel: 'whatsapp',
    subject: null,
    body: 'Good news, {{applicant_name}}! Your leave from {{start_date}} to {{end_date}} has been approved. — Rooman Technologies',
    variables: 'applicant_name, start_date, end_date'
  },
  {
    name: 'Leave Approved',
    channel: 'email',
    subject: '✅ Leave Approved — Rooman ERP',
    body: 'Dear {{applicant_name}},\n\nYour leave request from {{start_date}} to {{end_date}} has been approved.\n\nPlease ensure your work/assignments are completed before your leave.\n\n— Rooman Technologies',
    variables: 'applicant_name, start_date, end_date'
  },
  {
    name: 'Leave Rejected',
    channel: 'whatsapp',
    subject: null,
    body: 'Hi {{applicant_name}}, your leave request from {{start_date}} to {{end_date}} has been rejected. Reason: {{reason}}. Please contact your coordinator. — Rooman Technologies',
    variables: 'applicant_name, start_date, end_date, reason'
  },
  {
    name: 'Leave Rejected',
    channel: 'email',
    subject: '❌ Leave Request Rejected — Rooman ERP',
    body: 'Dear {{applicant_name}},\n\nYour leave request from {{start_date}} to {{end_date}} has been rejected.\n\nReason: {{reason}}\n\nPlease contact your coordinator for more details.\n\n— Rooman Technologies',
    variables: 'applicant_name, start_date, end_date, reason'
  },
  {
    name: 'Fee Overdue Reminder',
    channel: 'whatsapp',
    subject: null,
    body: 'Reminder: {{student_name}}\'s Installment #{{installment_no}} of {{amount}} was due on {{due_date}}. Please pay at the earliest to avoid course disruption. — Rooman Technologies Finance',
    variables: 'student_name, amount, due_date, installment_no'
  },
  {
    name: 'Fee Overdue Reminder',
    channel: 'email',
    subject: '⚠️ Fee Payment Due — Installment #{{installment_no}}',
    body: 'Dear {{student_name}} / Parent,\n\nThis is a reminder that installment #{{installment_no}} of {{amount}} was due on {{due_date}}.\n\nPlease make the payment at the earliest to avoid any disruption to your course. You can pay at the centre or contact us on WhatsApp.\n\n— Rooman Technologies Finance Team',
    variables: 'student_name, amount, due_date, installment_no'
  },
  {
    name: 'Payment Received',
    channel: 'whatsapp',
    subject: null,
    body: 'Payment confirmed! We received {{amount}} from {{student_name}}. Receipt No: {{receipt_number}} dated {{paid_date}}. Thank you! — Rooman Technologies',
    variables: 'student_name, amount, receipt_number, paid_date'
  },
  {
    name: 'Payment Received',
    channel: 'email',
    subject: '✅ Payment Received — {{receipt_number}}',
    body: 'Dear {{student_name}},\n\nWe have received your payment of {{amount}}.\n\nReceipt No: {{receipt_number}}\nDate: {{paid_date}}\n\nLog in to the ERP portal to download your receipt.\n\n— Rooman Technologies',
    variables: 'student_name, amount, receipt_number, paid_date'
  },
  {
    name: 'Certificate Issued',
    channel: 'whatsapp',
    subject: null,
    body: '🎓 Congratulations {{student_name}}! Your certificate for {{course_name}} (No: {{cert_number}}, Grade: {{grade}}) is ready. Collect it from your centre or download from the portal. — Rooman Technologies',
    variables: 'student_name, course_name, cert_number, grade'
  },
  {
    name: 'Certificate Issued',
    channel: 'email',
    subject: '🎓 Your Certificate is Ready — {{cert_number}}',
    body: 'Dear {{student_name}},\n\nCongratulations! 🎉 You have successfully completed {{course_name}}.\n\nCertificate No: {{cert_number}}\nGrade: {{grade}}\n\nYou can download your certificate from the ERP portal or collect it from your centre.\n\n— Rooman Technologies',
    variables: 'student_name, course_name, cert_number, grade'
  },
  {
    name: 'Assignment Graded',
    channel: 'email',
    subject: '📝 Assignment Graded — {{assessment_title}}',
    body: 'Dear {{student_name}},\n\nYour submission for {{assessment_title}} has been graded.\n\nScore: {{score}}\nGrade: {{grade}}\nFeedback: {{feedback}}\n\nLog in to the ERP portal to view your full report.\n\n— Rooman Technologies',
    variables: 'student_name, assessment_title, score, grade, feedback'
  },
  {
    name: 'Daily Attendance Digest',
    channel: 'whatsapp',
    subject: null,
    body: 'Daily Summary for {{date}}: {{batch_name}} had {{present_count}}/{{total_count}} students present ({{attendance_pct}}% attendance). — Rooman Technologies',
    variables: 'date, batch_name, present_count, total_count, attendance_pct'
  },
  {
    name: 'Student Birthday Greeting',
    channel: 'whatsapp',
    subject: null,
    body: '🎂 Happy Birthday, {{student_name}}! Wishing you a wonderful day and a bright future ahead. — Rooman Technologies Family',
    variables: 'student_name'
  },
];

const existing = db.prepare('SELECT COUNT(*) as c FROM notification_templates').get().c;
if (existing > 0) {
  console.log('Templates already exist:', existing, '— run with --force to re-seed');
  if (!process.argv.includes('--force')) process.exit(0);
  db.prepare('DELETE FROM notification_templates').run();
  console.log('Cleared existing templates');
}

const insert = db.prepare(`
  INSERT INTO notification_templates (name, channel, subject, body, variables, is_active, updated_at)
  VALUES (?, ?, ?, ?, ?, 1, datetime('now'))
`);

templates.forEach(t => insert.run(t.name, t.channel, t.subject || null, t.body, t.variables));
console.log('Seeded', templates.length, 'notification templates');

const result = db.prepare('SELECT channel, COUNT(*) as c FROM notification_templates GROUP BY channel').all();
console.log('By channel:', JSON.stringify(result));
