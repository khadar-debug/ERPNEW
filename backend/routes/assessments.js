const express = require('express');
const { db } = require('../database');
const { authenticate, requireRole } = require('../middleware/auth');
const { trainerScope, inClause } = require('../middleware/trainer-scope');
const notify = require('../notifications');
const { monthIST } = require('../lib/ist');
const router = express.Router();
router.use(authenticate);

function computeGrade(score, total) {
  const pct = (score / total) * 100;
  if (pct >= 90) return 'A+'; if (pct >= 80) return 'A'; if (pct >= 70) return 'B';
  if (pct >= 60) return 'C'; if (pct >= 50) return 'D'; return 'F';
}

router.get('/', async (req, res) => {
  try {
    const { batch_id } = req.query;
    let q = `SELECT a.*, b.name as batch_name,
      COUNT(sub.id) as submission_count,
      SUM(CASE WHEN sub.score IS NOT NULL THEN 1 ELSE 0 END) as graded_count,
      ROUND(AVG(sub.score * 100.0 / a.total_marks), 1) as avg_score
      FROM assessments a LEFT JOIN batches b ON a.batch_id=b.id
      LEFT JOIN submissions sub ON sub.assessment_id=a.id WHERE 1=1`;
    const params = [];
    if (batch_id) { q += ' AND a.batch_id=?'; params.push(batch_id); }
    if (req.user.role === 'trainer') {
      const scope = await trainerScope(req.user.id);
      q += ' AND a.batch_id IN (' + inClause(scope ? scope.batchIds : []) + ')';
    }
    q += ' GROUP BY a.id, b.name ORDER BY a.due_date DESC';
    res.json(await db.prepare(q).all(...params));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /assessments/my — logged-in student's own assessments + submission status
router.get('/my', async (req, res) => {
  try {
    const stu = await db.prepare('SELECT id, batch_id FROM students WHERE user_id=?').get(req.user.id);
    if (!stu) return res.status(403).json({ error: 'No student record is linked to your account.' });
    const rows = await db.prepare(`SELECT a.*, b.name as batch_name,
      sub.id as submission_id, sub.score, sub.grade, sub.feedback, sub.submitted_at
      FROM assessments a LEFT JOIN batches b ON a.batch_id=b.id
      LEFT JOIN submissions sub ON sub.assessment_id=a.id AND sub.student_id=?
      WHERE a.batch_id=?
      ORDER BY a.due_date DESC`).all(stu.id, stu.batch_id);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/', requireRole('admin', 'coordinator', 'trainer'), async (req, res) => {
  try {
    const { batch_id, title, type, due_date, total_marks } = req.body;
    if (!batch_id) return res.status(400).json({ error: 'A batch is required' });
    // Trainers may only create assessments for the batches they actually teach.
    // Without this a trainer could target any batch_id via a crafted request.
    if (req.user.role === 'trainer') {
      const scope = await trainerScope(req.user.id);
      const allowed = scope && scope.batchIds.includes(Number(batch_id));
      if (!allowed) return res.status(403).json({ error: 'You can only create assessments for your own batches' });
    }
    const r = await db.prepare('INSERT INTO assessments (batch_id,title,type,due_date,total_marks,status) VALUES (?,?,?,?,?,?)').run(batch_id, title, type || 'assignment', due_date, total_marks || 100, 'open');
    res.status(201).json({ id: r.lastInsertRowid, message: 'Assessment created' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/:id/submit', async (req, res) => {
  try {
    const { content } = req.body;
    const stu = await db.prepare('SELECT id FROM students WHERE user_id=?').get(req.user.id);
    if (!stu) return res.status(403).json({ error: 'Only students can submit' });
    const r = await db.prepare("INSERT INTO submissions (assessment_id,student_id,content,submitted_at) VALUES (?,?,?,to_char(now(),'YYYY-MM-DD HH24:MI:SS'))").run(req.params.id, stu.id, content);
    res.status(201).json({ id: r.lastInsertRowid, message: 'Submitted successfully' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/grading-queue', requireRole('admin', 'coordinator', 'trainer'), async (req, res) => {
  try {
    let q = `SELECT sub.*, u.name as student_name, a.title as assessment_title,
      a.total_marks, b.name as batch_name
      FROM submissions sub JOIN students s ON sub.student_id=s.id JOIN users u ON s.user_id=u.id
      JOIN assessments a ON sub.assessment_id=a.id JOIN batches b ON a.batch_id=b.id
      WHERE sub.score IS NULL`;
    if (req.user.role === 'trainer') {
      const scope = await trainerScope(req.user.id);
      q += ' AND a.batch_id IN (' + inClause(scope ? scope.batchIds : []) + ')';
    }
    q += ' ORDER BY sub.submitted_at ASC';
    const rows = await db.prepare(q).all();
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/submissions/:id/grade', requireRole('admin', 'coordinator', 'trainer'), async (req, res) => {
  try {
    const { score, feedback } = req.body;
    const sub = await db.prepare('SELECT * FROM submissions WHERE id=?').get(req.params.id);
    if (!sub) return res.status(404).json({ error: 'Submission not found' });
    const assessment = await db.prepare('SELECT * FROM assessments WHERE id=?').get(sub.assessment_id);
    const grade = computeGrade(score, assessment.total_marks);
    await db.prepare("UPDATE submissions SET score=?, grade=?, feedback=?, graded_by=?, graded_at=to_char(now(),'YYYY-MM-DD HH24:MI:SS') WHERE id=?").run(score, grade, feedback, req.user.id, req.params.id);
    const stuInfo = await db.prepare('SELECT u.name, u.email FROM students s JOIN users u ON s.user_id=u.id WHERE s.id=?').get(sub.student_id);
    if (stuInfo && stuInfo.email) {
      notify.notifyAssignmentGraded({ studentName: stuInfo.name, studentEmail: stuInfo.email, assessmentTitle: assessment.title, score, grade, feedback }).catch(() => {});
    }
    res.json({ message: 'Graded', grade });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /assessments/summary
router.get('/summary', async (req, res) => {
  try {
    const monthStr = monthIST();
    // Trainers only see numbers for their own batches
    let bf = '';
    if (req.user.role === 'trainer') {
      const scope = await trainerScope(req.user.id);
      bf = ' (' + inClause(scope ? scope.batchIds : []) + ')';
    }
    // No created_at on assessments — use due_date as month proxy
    const quizzesThisMonth = (await db.prepare(
      "SELECT COUNT(*) as cnt FROM assessments WHERE type='quiz' AND to_char(due_date::date,'YYYY-MM')=?" + (bf ? ' AND batch_id IN' + bf : '')
    ).get(monthStr)).cnt;
    const subJoin = bf ? ' JOIN assessments a ON submissions.assessment_id=a.id AND a.batch_id IN' + bf : '';
    const totalSubs = (await db.prepare('SELECT COUNT(*) as cnt FROM submissions' + subJoin).get()).cnt;
    const gradedSubs = (await db.prepare('SELECT COUNT(*) as cnt FROM submissions' + subJoin + ' WHERE score IS NOT NULL').get()).cnt;
    const submissionRate = totalSubs > 0 ? Math.round((gradedSubs / totalSubs) * 100) : 0;
    res.json({ quizzes_this_month: quizzesThisMonth, submission_rate: submissionRate, total_submissions: totalSubs, graded_submissions: gradedSubs });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
