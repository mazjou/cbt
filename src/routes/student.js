const express = require('express');
const pool = require('../db/pool');
const { requireRole } = require('../middleware/auth');
const { finalizeAttemptWithBackup } = require('../utils/submission-utils');

const router = express.Router();
router.use(requireRole('STUDENT'));

// ── Rate limiter berbasis Redis (fallback ke memory jika Redis tidak ada) ─────
// Menggunakan Redis agar konsisten di semua worker PM2 cluster
const _memRateMap = new Map(); // fallback jika Redis tidak tersedia

async function checkRateLimitRedis(req, key, maxCount, windowSec) {
  try {
    const redis = req.app.locals.redisClient;
    if (redis && req.app.locals.isRedisConnected) {
      const rkey = `rl:${key}`;
      const multi = redis.multi();
      multi.incr(rkey);
      multi.expire(rkey, windowSec);
      const [count] = await multi.exec();
      return count <= maxCount;
    }
  } catch (_) { /* fallback ke memory */ }

  // Fallback memory (single worker)
  const now = Date.now();
  const entry = _memRateMap.get(key);
  if (!entry || now > entry.resetAt) {
    _memRateMap.set(key, { count: 1, resetAt: now + windowSec * 1000 });
    return true;
  }
  if (entry.count >= maxCount) return false;
  entry.count++;
  return true;
}
// Bersihkan memory fallback setiap 30 menit
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of _memRateMap) { if (now > v.resetAt) _memRateMap.delete(k); }
}, 30 * 60 * 1000);

// ── Helper: ambil counts materi/tugas/ujian/live-class untuk badge navigasi ──
async function getStudentCounts(classId) {
  try {
    const cid = classId || 0;
    const [[mc]] = await pool.query(
      `SELECT COUNT(*) AS cnt FROM materials m
       WHERE m.is_published=true
         AND (
           EXISTS (SELECT 1 FROM material_classes mc2 WHERE mc2.material_id = m.id AND mc2.class_id = :cid)
           OR
           (NOT EXISTS (SELECT 1 FROM material_classes mc2 WHERE mc2.material_id = m.id)
            AND (m.class_id IS NULL OR m.class_id = :cid))
         )`,
      { cid }
    );
    const [[ac]] = await pool.query(
      `SELECT COUNT(*) AS cnt FROM assignments a
       INNER JOIN assignment_classes ac ON ac.assignment_id=a.id
       WHERE a.is_published=true AND ac.class_id=:cid`,
      { cid }
    );
    const [[ec]] = await pool.query(
      `SELECT COUNT(*) AS cnt FROM exams e
       WHERE e.is_published=true
         AND (
           NOT EXISTS (SELECT 1 FROM exam_classes ec WHERE ec.exam_id=e.id)
           OR EXISTS (SELECT 1 FROM exam_classes ec WHERE ec.exam_id=e.id AND ec.class_id=:cid)
         )`,
      { cid }
    );
    const [[lc]] = await pool.query(
      `SELECT COUNT(*) AS cnt FROM live_classes
       WHERE class_id=:cid AND status IN ('LIVE','SCHEDULED')`,
      { cid }
    );
    return {
      materials:   Number(mc?.cnt || 0),
      assignments: Number(ac?.cnt || 0),
      exams:       Number(ec?.cnt || 0),
      liveClasses: Number(lc?.cnt || 0),
    };
  } catch (e) {
    console.error('getStudentCounts error:', e.message);
    return { materials: 0, assignments: 0, exams: 0, liveClasses: 0 };
  }
}

// ── Cache soal ujian di Redis (TTL 10 menit) ─────────────────────────────────
// Mengurangi query DB saat banyak siswa mulai ujian bersamaan
const EXAM_CACHE_TTL = 600; // 10 menit
const examQuestionsCache = new Map(); // fallback in-memory
const examOptionsCache   = new Map(); // cache opsi soal (tidak berubah selama ujian)

async function getCachedExamQuestions(examId, shuffleQuestions, maxQuestions, redisClient) {
  // Soal tidak di-cache jika shuffle aktif (tiap siswa dapat urutan berbeda)
  if (shuffleQuestions) return null;

  const cacheKey = `exam:q:${examId}:${maxQuestions||'all'}`;

  // Coba Redis dulu
  if (redisClient && redisClient.isReady) {
    try {
      const cached = await redisClient.get(cacheKey);
      if (cached) return JSON.parse(cached);
    } catch (_) {}
  }

  // Coba in-memory cache
  const mem = examQuestionsCache.get(cacheKey);
  if (mem && Date.now() < mem.exp) return mem.data;

  return null;
}

async function setCachedExamQuestions(examId, shuffleQuestions, maxQuestions, data, redisClient) {
  if (shuffleQuestions) return; // Jangan cache soal acak
  const cacheKey = `exam:q:${examId}:${maxQuestions||'all'}`;

  if (redisClient && redisClient.isReady) {
    try {
      await redisClient.setEx(cacheKey, EXAM_CACHE_TTL, JSON.stringify(data));
    } catch (_) {}
  }
  // Selalu simpan in-memory sebagai fallback
  examQuestionsCache.set(cacheKey, { data, exp: Date.now() + EXAM_CACHE_TTL * 1000 });
}

// Cleanup in-memory cache setiap 15 menit
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of examQuestionsCache) {
    if (now > v.exp) examQuestionsCache.delete(k);
  }
  for (const [k, v] of examOptionsCache) {
    if (now > v.exp) examOptionsCache.delete(k);
  }
}, 900000);

// Anti-cheat: jumlah pelanggaran maksimal sebelum attempt dikunci (per ujian, default 3)
// Nilai ini sekarang diambil dari kolom max_violations di tabel exams

function toMySqlDatetime(d) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

router.get('/', async (req, res) => {
  res.redirect('/student/exams');
});

// ===== MATERI =====
router.get('/materials', async (req, res) => {
  const user = req.session.user;
  const [materials] = await pool.query(
    `SELECT m.id, m.title, m.description, m.created_at, m.is_published,
            s.name AS subject_name,
            COALESCE(
              (SELECT STRING_AGG(c2.name, ', ' ORDER BY c2.name)
               FROM material_classes mc2
               JOIN classes c2 ON c2.id = mc2.class_id
               WHERE mc2.material_id = m.id),
              c.name
            ) AS class_name,
            mr.first_opened_at, mr.completed_at
     FROM materials m
     JOIN subjects s ON s.id=m.subject_id
     LEFT JOIN classes c ON c.id=m.class_id
     LEFT JOIN material_reads mr ON mr.material_id=m.id AND mr.student_id=:sid
     WHERE m.is_published=true
       AND (
         -- materi baru (pakai material_classes)
         EXISTS (SELECT 1 FROM material_classes mc WHERE mc.material_id = m.id AND mc.class_id = :class_id)
         OR
         -- materi lama (pakai kolom class_id langsung, belum di-migrasi)
         (NOT EXISTS (SELECT 1 FROM material_classes mc WHERE mc.material_id = m.id)
          AND (m.class_id IS NULL OR m.class_id = :class_id))
       )
     ORDER BY m.id DESC;`,
    { sid: user.id, class_id: user.class_id || 0 }
  );
  const counts = await getStudentCounts(user.class_id);
  res.render('student/materials', { title: 'Materi', materials, counts });
});

router.get('/materials/:id', async (req, res) => {
  const user = req.session.user;
  const materialId = req.params.id;

  const [[material]] = await pool.query(
    `SELECT m.*, s.name AS subject_name,
            COALESCE(
              (SELECT STRING_AGG(c2.name, ', ' ORDER BY c2.name)
               FROM material_classes mc2
               JOIN classes c2 ON c2.id = mc2.class_id
               WHERE mc2.material_id = m.id),
              c.name
            ) AS class_name,
            u.full_name AS teacher_name
     FROM materials m
     JOIN subjects s ON s.id=m.subject_id
     JOIN users u ON u.id=m.teacher_id
     LEFT JOIN classes c ON c.id=m.class_id
     WHERE m.id=:id AND m.is_published=true
       AND (
         EXISTS (SELECT 1 FROM material_classes mc WHERE mc.material_id = m.id AND mc.class_id = :class_id)
         OR
         (NOT EXISTS (SELECT 1 FROM material_classes mc WHERE mc.material_id = m.id)
          AND (m.class_id IS NULL OR m.class_id = :class_id))
       )
     LIMIT 1;`,
    { id: materialId, class_id: user.class_id || 0 }
  );
  if (!material) return res.status(404).render('error', { title: 'Tidak ditemukan', message: 'Materi tidak tersedia.', user });

  // Upsert read log
  try {
    await pool.query(
      `INSERT INTO material_reads (material_id, student_id, first_opened_at, last_opened_at)
       VALUES (:mid,:sid,NOW(),NOW())
       ON CONFLICT (material_id, student_id) DO UPDATE SET last_opened_at=NOW()`,
      { mid: materialId, sid: user.id }
    );
  } catch (e) {
    console.error(e);
  }

  const [[mr]] = await pool.query(
    `SELECT first_opened_at, last_opened_at, completed_at
     FROM material_reads
     WHERE material_id=:mid AND student_id=:sid
     LIMIT 1;`,
    { mid: materialId, sid: user.id }
  );

  res.render('student/material_detail', { 
    title: material.title, 
    material, 
    read: mr || null,
    user
  });
});

router.post('/materials/:id/complete', async (req, res) => {
  const user = req.session.user;
  const materialId = req.params.id;
  try {
    await pool.query(
      `INSERT INTO material_reads (material_id, student_id, first_opened_at, last_opened_at, completed_at)
       VALUES (:mid,:sid,NOW(),NOW(),NOW())
       ON CONFLICT (material_id, student_id) DO UPDATE SET last_opened_at=NOW(), completed_at=CASE WHEN material_reads.completed_at IS NULL THEN NOW() ELSE material_reads.completed_at END`,
      { mid: materialId, sid: user.id }
    );
    req.flash('success', 'Materi ditandai selesai.');
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal menandai materi.');
  }
  res.redirect(`/student/materials/${materialId}`);
});

router.get('/exams', async (req, res) => {
  const user = req.session.user;

  // Cache daftar ujian per kelas di Redis (TTL 30 detik) — saat 1000 siswa buka bersamaan
  // hanya 1 query ke DB per kelas per 30 detik
  const redisClient = req.app.locals.redisClient;
  const classId = user.class_id || 0;
  const examListCacheKey = `student:exams:${classId}:${user.id}`;
  // Cache per user karena attempts_count berbeda per siswa — tapi cache exam metadata per kelas
  const examMetaCacheKey = `student:exams:meta:${classId}`;
  let exams = null;

  // Coba cache metadata exam (tanpa attempts_count) dari Redis
  if (redisClient && redisClient.isReady) {
    try {
      const cached = await redisClient.get(examMetaCacheKey);
      if (cached) {
        const cachedExams = JSON.parse(cached);
        // Tambahkan attempts_count per siswa secara terpisah (1 query ringan)
        const examIds = cachedExams.map(e => e.id);
        if (examIds.length > 0) {
          const ph = examIds.map((_, i) => `$${i + 1}`).join(',');
          const [attRows] = await pool.query(
            `SELECT exam_id, COUNT(*) AS cnt FROM attempts a
             JOIN exams e ON e.id = a.exam_id
             WHERE a.student_id=:sid AND a.exam_id IN (${ph})
               AND (a.status='SUBMITTED'
                 OR (a.status='IN_PROGRESS' AND EXTRACT(EPOCH FROM (NOW() - a.started_at))/60 > (e.duration_minutes + 10)))
             GROUP BY a.exam_id`,
            { sid: user.id, ...Object.fromEntries(examIds.map((id, i) => [i, id])) }
          );
          const attMap = {};
          for (const r of attRows) attMap[r.exam_id] = Number(r.cnt);
          exams = cachedExams.map(e => ({ ...e, attempts_count: attMap[e.id] || 0 }));
        } else {
          exams = cachedExams;
        }
      }
    } catch (_) {}
  }

  if (!exams) {
    const [fresh] = await pool.query(
    `SELECT e.id, e.title, e.description,
            e.start_at, e.end_at, e.duration_minutes,
            e.pass_score, e.max_attempts, e.access_code,
            s.name AS subject_name, u.full_name AS teacher_name,
            (SELECT STRING_AGG(c.name, ', ')
             FROM exam_classes ec
             JOIN classes c ON c.id=ec.class_id
             WHERE ec.exam_id=e.id) AS class_names,
            (SELECT COUNT(*) FROM questions q WHERE q.exam_id=e.id) AS question_count,
            (SELECT COUNT(*) FROM attempts a WHERE a.exam_id=e.id AND a.student_id=:sid
               AND (a.status='SUBMITTED'
                 OR (a.status='IN_PROGRESS' AND EXTRACT(EPOCH FROM (NOW() - a.started_at))/60 > (e.duration_minutes + 10)))
            ) AS attempts_count
     FROM exams e
     JOIN subjects s ON s.id=e.subject_id
     JOIN users u ON u.id=e.teacher_id
     WHERE e.is_published = true
       AND (
         NOT EXISTS (SELECT 1 FROM exam_classes ec WHERE ec.exam_id=e.id)
         OR EXISTS (SELECT 1 FROM exam_classes ec WHERE ec.exam_id=e.id AND ec.class_id=:class_id)
       )
       AND (
         -- Kasus 1: Tidak ada jadwal sama sekali (global maupun per kelas) — tampil langsung
         (
           e.start_at IS NULL AND e.end_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM exam_classes ec2 WHERE ec2.exam_id = e.id)
         )
         OR
         -- Kasus 2: Ada jadwal global dan tidak ada jadwal per kelas — cek waktu global
         (
           (e.start_at IS NOT NULL OR e.end_at IS NOT NULL)
           AND (e.start_at IS NULL OR NOW() >= e.start_at)
           AND (e.end_at   IS NULL OR NOW() <= e.end_at)
           AND NOT EXISTS (
             SELECT 1 FROM exam_classes ec3
             WHERE ec3.exam_id=e.id AND ec3.class_id=:class_id
               AND (ec3.start_at IS NOT NULL OR ec3.end_at IS NOT NULL)
           )
         )
         OR
         -- Kasus 3: Ada jadwal per kelas untuk kelas siswa ini — cek waktu per kelas
         (
           EXISTS (
             SELECT 1 FROM exam_classes ec4
             WHERE ec4.exam_id=e.id AND ec4.class_id=:class_id
               AND (ec4.start_at IS NOT NULL OR ec4.end_at IS NOT NULL)
               AND (ec4.start_at IS NULL OR NOW() >= ec4.start_at)
               AND (ec4.end_at   IS NULL OR NOW() <= ec4.end_at)
           )
         )
         OR
         -- Kasus 4: Ada kelas tapi tidak ada jadwal per kelas, pakai waktu global
         (
           e.start_at IS NULL AND e.end_at IS NULL
           AND EXISTS (
             SELECT 1 FROM exam_classes ec5
             WHERE ec5.exam_id=e.id AND ec5.class_id=:class_id
               AND ec5.start_at IS NULL AND ec5.end_at IS NULL
           )
         )
       )
     ORDER BY e.id DESC;`,
    { sid: user.id, class_id: classId }
  );
    exams = fresh;
    // Simpan ke cache tanpa attempts_count untuk sharing antar siswa sekelas
    if (redisClient && redisClient.isReady) {
      try {
        const metaOnly = fresh.map(e => ({ ...e, attempts_count: 0 }));
        await redisClient.setEx(examMetaCacheKey, 30, JSON.stringify(metaOnly)); // 30 detik
      } catch (_) {}
    }
  }

  res.render('student/exams', { title: 'Daftar Ujian', exams, counts: await getStudentCounts(user.class_id) });
});

router.get('/exams/:id', async (req, res) => {
  const user = req.session.user;
  const [[exam]] = await pool.query(
    `SELECT e.*, s.name AS subject_name, c.name AS class_name, u.full_name AS teacher_name,
            (SELECT COUNT(*) FROM questions q WHERE q.exam_id=e.id) AS question_count,
            (SELECT COUNT(*) FROM attempts a WHERE a.exam_id=e.id AND a.student_id=:sid
               AND (a.status='SUBMITTED'
                 OR (a.status='IN_PROGRESS' AND EXTRACT(EPOCH FROM (NOW() - a.started_at))/60 > (e.duration_minutes + 10)))
            ) AS attempts_count
     FROM exams e
     JOIN subjects s ON s.id=e.subject_id
     JOIN users u ON u.id=e.teacher_id
     LEFT JOIN classes c ON c.id=e.class_id
     WHERE e.id=:id AND e.is_published=true
       AND (
         NOT EXISTS (SELECT 1 FROM exam_classes ec WHERE ec.exam_id=e.id)
         OR EXISTS (SELECT 1 FROM exam_classes ec WHERE ec.exam_id=e.id AND ec.class_id=:class_id)
       )
       AND (
         e.start_at IS NULL
         OR NOW() >= e.start_at
       )
       AND (
         e.end_at IS NULL
         OR NOW() <= e.end_at
       )
     LIMIT 1;`,
    { id: req.params.id, sid: user.id, class_id: user.class_id || 0 }
  );
  if (!exam) return res.status(404).render('error', { title: 'Tidak ditemukan', message: 'Ujian tidak tersedia.', user });
  
  // Override waktu ujian dengan jadwal kelas siswa jika ada
  // Override waktu ujian dengan jadwal kelas siswa jika ada
  if (user.class_id) {
    const [[classSchedule]] = await pool.query(
      `SELECT start_at, end_at, duration_minutes
       FROM exam_classes
       WHERE exam_id=:exam_id AND class_id=:class_id
       LIMIT 1;`,
      { exam_id: req.params.id, class_id: user.class_id }
    ).catch(() => [[null]]);
    if (classSchedule) {
      if (classSchedule.start_at)         exam.start_at = classSchedule.start_at;
      if (classSchedule.end_at)           exam.end_at   = classSchedule.end_at;
      if (classSchedule.duration_minutes) exam.duration_minutes = classSchedule.duration_minutes;
    }
  }

  // Fetch attempt results — hanya jika max attempts tercapai DAN guru izinkan tampil nilai
  let attemptResults = [];
  if (exam.attempts_count >= exam.max_attempts && exam.show_score_to_student) {
    attemptResults = await pool.query(
      `SELECT id, score, finished_at, 
              CASE WHEN score >= :pass_score THEN 'Lulus' ELSE 'Tidak Lulus' END AS status
       FROM attempts 
       WHERE exam_id=:exam_id AND student_id=:student_id AND status='SUBMITTED'
       ORDER BY score DESC, finished_at DESC`,
      { exam_id: exam.id, student_id: user.id, pass_score: exam.pass_score }
    );
  }
  
  res.render('student/exam_detail', {
    title: exam.title,
    exam,
    attemptResults: attemptResults[0] || [],
    user,
    flash: {
      error: req.flash('error'),
      success: req.flash('success'),
      info: req.flash('info')
    },
    canStart: exam.attempts_count < exam.max_attempts,
    hasActiveAttempt: null,
    totalAttempts: exam.attempts_count || 0
  });
});

router.post('/exams/:id/start', async (req, res) => {
  const user = req.session.user;
  const examId = req.params.id;
  const access_code_input = (req.body.access_code || '').trim();

  console.log(`[START EXAM] User: ${user.id}, Exam: ${examId}, Class: ${user.class_id}`);

  const [[exam]] = await pool.query(
    `SELECT * FROM exams
     WHERE id=:id AND is_published=true
       AND (
         NOT EXISTS (SELECT 1 FROM exam_classes ec WHERE ec.exam_id=:id)
         OR EXISTS (SELECT 1 FROM exam_classes ec WHERE ec.exam_id=:id AND ec.class_id=:class_id)
       )
       AND (start_at IS NULL OR NOW() >= start_at)
       AND (end_at IS NULL OR NOW() <= end_at)
     LIMIT 1;`,
    { id: examId, class_id: user.class_id || 0 }
  );
  
  if (!exam) {
    console.log(`[START EXAM] Exam not found or not accessible for user ${user.id}`);
    req.flash('error', 'Ujian tidak tersedia.');
    return res.redirect('/student/exams');
  }

  console.log(`[START EXAM] Exam found: ${exam.title}`);

  // Override waktu ujian dengan jadwal kelas siswa jika ada
  if (user.class_id) {
    const [[classSchedule]] = await pool.query(
      `SELECT start_at, end_at, duration_minutes
       FROM exam_classes
       WHERE exam_id=:id AND class_id=:class_id
       LIMIT 1;`,
      { id: examId, class_id: user.class_id }
    ).catch(() => [[null]]);
    if (classSchedule) {
      if (classSchedule.start_at)         exam.start_at = classSchedule.start_at;
      if (classSchedule.end_at)           exam.end_at   = classSchedule.end_at;
      if (classSchedule.duration_minutes) exam.duration_minutes = classSchedule.duration_minutes;
    }
  }

  const now = new Date();
  if (exam.start_at && now < new Date(exam.start_at)) {
    console.log(`[START EXAM] Exam not started yet. Start: ${exam.start_at}, Now: ${now}`);
    req.flash('info', 'Ujian belum dimulai.');
    return res.redirect(`/student/exams/${examId}`);
  }
  if (exam.end_at && now > new Date(exam.end_at)) {
    console.log(`[START EXAM] Exam already ended. End: ${exam.end_at}, Now: ${now}`);
    req.flash('error', 'Ujian sudah berakhir.');
    return res.redirect(`/student/exams/${examId}`);
  }

  // Cegah siswa mulai ujian jika sisa waktu < 5 menit sebelum end_at
  // Tidak adil jika siswa dapat waktu sangat sedikit dibanding durasi ujian
  if (exam.end_at) {
    const endAt = new Date(exam.end_at);
    const sisaWaktuMenit = (endAt - now) / 60000;
    const minWaktu = Math.min(5, exam.duration_minutes * 0.1); // min 5 menit atau 10% durasi
    if (sisaWaktuMenit < minWaktu) {
      console.log(`[START EXAM] Sisa waktu terlalu sedikit: ${sisaWaktuMenit.toFixed(1)} menit`);
      req.flash('error', `Ujian hampir berakhir. Tidak dapat memulai karena sisa waktu kurang dari ${Math.ceil(minWaktu)} menit.`);
      return res.redirect(`/student/exams/${examId}`);
    }
  }

  if (exam.access_code && exam.access_code.length) {
    console.log(`[START EXAM] Checking access code. Expected: ${exam.access_code}, Got: ${access_code_input}`);
    if (access_code_input.toUpperCase() !== String(exam.access_code).toUpperCase()) {
      console.log(`[START EXAM] Access code mismatch`);
      req.flash('error', 'Kode akses salah.');
      return res.redirect(`/student/exams/${examId}`);
    }
  }

  // Hitung attempt yang sudah SUBMITTED sebagai percobaan valid.
  // Attempt IN_PROGRESS yang masih aktif (belum expired) tidak dihitung ke kuota,
  // tapi siswa diarahkan melanjutkan attempt tersebut.
  // Attempt IN_PROGRESS yang sudah expired (lewat durasi + 10 menit grace) dihitung.
  const [[cnt]] = await pool.query(
    `SELECT
       COUNT(*) AS c,
       SUM(CASE WHEN status = 'SUBMITTED' THEN 1 ELSE 0 END) AS submitted_count,
       SUM(CASE
         WHEN status = 'IN_PROGRESS'
           AND EXTRACT(EPOCH FROM (NOW() - started_at))/60 <= (e.duration_minutes + 10)
         THEN 1 ELSE 0
       END) AS active_in_progress
     FROM attempts a
     JOIN exams e ON e.id = a.exam_id
     WHERE a.exam_id=:eid AND a.student_id=:sid;`,
    { eid: examId, sid: user.id }
  );

  const submittedCount   = Number(cnt.submitted_count   || 0);
  const activeInProgress = Number(cnt.active_in_progress || 0);
  // Attempt IN_PROGRESS yang sudah expired dihitung sebagai percobaan
  const expiredCount     = Number(cnt.c || 0) - submittedCount - activeInProgress;
  const effectiveCount   = submittedCount + expiredCount;

  console.log(`[START EXAM] Submitted: ${submittedCount}, ActiveIP: ${activeInProgress}, Expired: ${expiredCount}, Effective: ${effectiveCount}/${exam.max_attempts}`);

  // Jika ada attempt IN_PROGRESS yang masih aktif → arahkan melanjutkan
  if (activeInProgress > 0) {
    const [[activeAttempt]] = await pool.query(
      `SELECT a.id FROM attempts a
       JOIN exams e ON e.id = a.exam_id
       WHERE a.exam_id=:eid AND a.student_id=:sid AND a.status='IN_PROGRESS'
         AND EXTRACT(EPOCH FROM (NOW() - a.started_at))/60 <= (e.duration_minutes + 10)
       ORDER BY a.id DESC LIMIT 1;`,
      { eid: examId, sid: user.id }
    );
    if (activeAttempt) {
      console.log(`[START EXAM] Resuming active attempt ${activeAttempt.id}`);
      return res.redirect(`/student/attempts/${activeAttempt.id}`);
    }
  }

  if (effectiveCount >= exam.max_attempts) {
    console.log(`[START EXAM] Max attempts reached (effective: ${effectiveCount})`);
    req.flash('error', 'Batas percobaan ujian sudah habis.');
    return res.redirect(`/student/exams/${examId}`);
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const started_at = toMySqlDatetime(new Date());
    const [aRes] = await conn.query(
      `INSERT INTO attempts (exam_id, student_id, started_at, status) VALUES (:eid,:sid,:started_at,'IN_PROGRESS');`,
      { eid: examId, sid: user.id, started_at }
    );
    const attemptId = aRes.insertId;

    // Ambil soal - coba dari cache dulu (hemat query DB saat banyak siswa mulai bersamaan)
    const redisClient = req.app.locals.redisClient;
    let qRows = await getCachedExamQuestions(examId, exam.shuffle_questions, exam.max_questions, redisClient);

    if (!qRows) {
      // Cache miss — query ke DB
      let [fresh] = await conn.query(
        `SELECT id FROM questions WHERE exam_id=:eid ORDER BY ${exam.shuffle_questions ? 'RANDOM()' : 'id ASC'};`,
        { eid: examId }
      );
      if (exam.max_questions && exam.max_questions > 0 && fresh.length > exam.max_questions) {
        fresh = fresh.slice(0, exam.max_questions);
      }
      qRows = fresh.map(q => q.id);
      // Simpan ke cache untuk siswa berikutnya (hanya jika tidak shuffle)
      await setCachedExamQuestions(examId, exam.shuffle_questions, exam.max_questions, qRows, redisClient);
    } else {
      // Cache hit — jika shuffle, acak di sini (tidak di-cache karena unik per siswa)
      if (exam.shuffle_questions) {
        qRows = [...qRows].sort(() => Math.random() - 0.5);
      }
    }

    console.log(`[START EXAM] Questions: ${qRows.length}${exam.max_questions ? ` (max: ${exam.max_questions})` : ''}`);

    // ── Batch insert attempt_answers (1 query, bukan loop) ──────────────────
    // Jauh lebih cepat saat banyak siswa mulai ujian bersamaan
    if (qRows.length > 0) {
      const vals   = qRows.map((_, i) => `($${i * 2 + 1}, $${i * 2 + 2})`).join(',');
      const params = qRows.flatMap(qid => [attemptId, qid]);
      await conn.rawQuery(
        `INSERT INTO attempt_answers (attempt_id, question_id) VALUES ${vals}`,
        params
      );
    }

    // ── Simpan urutan opsi acak jika shuffle_options aktif ──────────────────
    if (exam.shuffle_options && qRows.length > 0) {
      const ph = qRows.map((_, i) => `$${i + 1}`).join(',');
      const [allOpts] = await conn.rawQuery(
        `SELECT id, question_id FROM options WHERE question_id IN (${ph}) ORDER BY question_id ASC, option_label ASC`,
        qRows
      );
      // Kelompokkan per question
      const optsByQ = {};
      for (const o of allOpts) {
        if (!optsByQ[o.question_id]) optsByQ[o.question_id] = [];
        optsByQ[o.question_id].push(o.id);
      }
      // Fisher-Yates shuffle per soal, buat bulk UPDATE sekali jalan
      const labels = ['A','B','C','D','E'];
      // Bangun CASE WHEN ... END untuk bulk update 1 query
      const caseWhen = [];
      const qidParams = [];
      for (const qid of Object.keys(optsByQ)) {
        const ids = optsByQ[qid];
        for (let i = ids.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [ids[i], ids[j]] = [ids[j], ids[i]];
        }
        const orderMap = {};
        ids.forEach((id, idx) => { orderMap[id] = labels[idx] || String(idx + 1); });
        caseWhen.push({ qid: Number(qid), order: JSON.stringify(orderMap) });
        qidParams.push(Number(qid));
      }
      // 1 UPDATE dengan CASE WHEN — jauh lebih efisien dari N UPDATE
      if (caseWhen.length > 0) {
        const caseSql = caseWhen.map((_, i) => `WHEN question_id=$${i * 2 + 1} THEN $${i * 2 + 2}::text`).join(' ');
        const caseParams = caseWhen.flatMap(c => [c.qid, c.order]);
        const qph = qidParams.map((_, i) => `$${caseWhen.length * 2 + i + 1}`).join(',');
        await conn.rawQuery(
          `UPDATE attempt_answers SET option_order = CASE ${caseSql} END
           WHERE attempt_id=$${caseWhen.length * 2 + qidParams.length + 1}
             AND question_id IN (${qph})`,
          [...caseParams, ...qidParams, attemptId]
        );
      }
    }

    await conn.commit();
    return res.redirect(`/student/attempts/${attemptId}`);
  } catch (e) {
    await conn.rollback();
    console.error('[START EXAM] Error:', e);
    req.flash('error', 'Gagal memulai ujian.');
    return res.redirect(`/student/exams/${examId}`);
  } finally {
    conn.release();
  }
});

router.get('/attempts/:id', async (req, res) => {
  const user = req.session.user;
  const attemptId = req.params.id;

  // Validasi: attemptId harus angka
  if (!/^\d+$/.test(String(attemptId))) {
    return res.status(404).render('error', { title: 'Tidak ditemukan', message: 'Attempt tidak ditemukan.', user });
  }

  const [[attempt]] = await pool.query(
    `SELECT a.*, e.title, e.description, e.duration_minutes, e.pass_score,
            e.shuffle_options, e.max_violations, e.end_at AS exam_end_at,
            e.one_question_per_page, e.submit_unlock_before
     FROM attempts a
     JOIN exams e ON e.id=a.exam_id
     WHERE a.id=:aid AND a.student_id=:sid
     LIMIT 1;`,
    { aid: attemptId, sid: user.id }
  );

  if (!attempt) return res.status(404).render('error', { title: 'Tidak ditemukan', message: 'Attempt tidak ditemukan.', user });

  if (attempt.status !== 'IN_PROGRESS') {
    return res.redirect(`/student/attempts/${attemptId}/result`);
  }

  // Override waktu ujian dengan jadwal kelas siswa jika ada
  if (user.class_id) {
    const [[classSchedule]] = await pool.query(
      `SELECT start_at, end_at, duration_minutes
       FROM exam_classes
       WHERE exam_id=:exam_id AND class_id=:class_id
       LIMIT 1;`,
      { exam_id: attempt.exam_id, class_id: user.class_id }
    ).catch(() => [[null]]);
    if (classSchedule) {
      if (classSchedule.end_at)           attempt.exam_end_at = classSchedule.end_at;
      if (classSchedule.duration_minutes) attempt.duration_minutes = classSchedule.duration_minutes;
    }
  }

  const [rows] = await pool.query(
    `SELECT aa.question_id, aa.option_id AS chosen_option_id, aa.selected_option_ids,
            aa.option_order,
            q.question_text, q.question_image, q.question_pdf, q.points, q.question_type
     FROM attempt_answers aa
     JOIN questions q ON q.id=aa.question_id
     WHERE aa.attempt_id=:aid
     ORDER BY aa.id ASC;`,
    { aid: attemptId }
  );

  const questionIds = rows.map((r) => r.question_id);
  let optionsMap = {};
  if (questionIds.length) {
    const placeholders = questionIds.map((_, i) => `$${i + 1}`).join(',');

    // Cache opsi soal per exam — opsi tidak berubah selama ujian berlangsung
    const examId = attempt.exam_id;
    const optCacheKey = `exam:opts:${examId}`;
    let opts;
    const cached = examOptionsCache.get(optCacheKey);
    if (cached && Date.now() < cached.exp) {
      // Filter dari cache hanya untuk soal yang ada di attempt ini
      const qidSet = new Set(questionIds.map(String));
      opts = cached.data.filter(o => qidSet.has(String(o.question_id)));
    } else {
      // Query semua opsi untuk exam ini sekaligus (bukan per soal)
      const [allExamOpts] = await pool.query(
        `SELECT o.id, o.question_id, o.option_label, o.option_text, o.option_image
         FROM options o
         JOIN questions q ON q.id = o.question_id
         WHERE q.exam_id=:eid
         ORDER BY o.question_id ASC, o.option_label ASC;`,
        { eid: examId }
      );
      // Simpan semua opsi exam ke cache
      examOptionsCache.set(optCacheKey, { data: allExamOpts, exp: Date.now() + EXAM_CACHE_TTL * 1000 });
      const qidSet = new Set(questionIds.map(String));
      opts = allExamOpts.filter(o => qidSet.has(String(o.question_id)));
    }

    // Group options by question_id
    for (const o of opts) {
      if (!optionsMap[o.question_id]) optionsMap[o.question_id] = [];
      optionsMap[o.question_id].push(o);
    }

    // Terapkan urutan dari option_order jika ada (shuffle persisten)
    // Fallback ke urutan label ASC untuk attempt lama tanpa option_order
    const orderByRow = {};
    for (const r of rows) {
      if (r.option_order) {
        try { orderByRow[r.question_id] = JSON.parse(r.option_order); } catch(_) {}
      }
    }

    const labels = ['A','B','C','D','E'];
    for (const qid in optionsMap) {
      const orderMap = orderByRow[qid]; // { option_id: display_label }
      if (orderMap) {
        // Urutkan opsi sesuai urutan yang tersimpan
        optionsMap[qid].sort((a, b) => {
          const la = labels.indexOf(orderMap[a.id]);
          const lb = labels.indexOf(orderMap[b.id]);
          return la - lb;
        });
        // Assign label tampilan dari penyimpanan
        optionsMap[qid].forEach(opt => {
          opt.option_label = orderMap[opt.id] || opt.option_label;
        });
      }
      // else: gunakan urutan ASC yang sudah ada (fallback)
    }
  }

  const questions = rows.map((r, idx) => {
    // Normalisasi path gambar: jika hanya nama file, tambahkan path lengkap
    const normalizeImg = (img) => {
      if (!img) return null;
      const v = String(img).trim();
      if (!v) return null;
      if (/^https?:\/\//i.test(v)) return v;           // URL eksternal
      if (v.startsWith('/public/')) return v;           // Sudah path lengkap
      return `/public/uploads/questions/${v}`;          // Hanya nama file → tambah path
    };
    return {
      no: idx + 1,
      id: r.question_id,
      text: r.question_text,
      image: normalizeImg(r.question_image),
      pdf: r.question_pdf,
      points: r.points,
      question_type: r.question_type || 'MCQ',
      chosen_option_id: r.chosen_option_id,
      chosen_option_ids: (() => {
        if (r.selected_option_ids === null || r.selected_option_ids === undefined) return null;
        try { return JSON.parse(r.selected_option_ids); }
        catch(_) { return null; }
      })(),
      options: optionsMap[r.question_id] || []
    };
  });

  res.render('student/attempt_take', { title: 'Mengerjakan Ujian', attempt, questions, user, isExamPage: true });
});

router.post('/attempts/:id/answer', async (req, res) => {
  const user = req.session.user;
  const attemptId = req.params.id;
  const { question_id, option_id, option_ids } = req.body; // option_ids untuk COMPLEX

  // Rate limit: maks 120 request per menit per user (Redis-based, konsisten di semua worker)
  if (!(await checkRateLimitRedis(req, `autosave:${user.id}`, 120, 60))) {
    return res.status(429).json({ ok: false, message: 'Terlalu banyak permintaan. Coba lagi sebentar.' });
  }

  // 1 query: validasi attempt + ambil tipe soal sekaligus
  const [[attemptQ]] = await pool.query(
    `SELECT a.id, a.exam_id, a.status, q.question_type
     FROM attempts a
     JOIN questions q ON q.id=:qid
     WHERE a.id=:aid AND a.student_id=:sid LIMIT 1;`,
    { aid: attemptId, sid: user.id, qid: question_id }
  );
  if (!attemptQ) return res.status(404).json({ ok: false, message: 'Attempt tidak ditemukan' });
  if (attemptQ.status !== 'IN_PROGRESS') return res.status(400).json({ ok: false, message: 'Attempt sudah selesai' });

  try {
    const qtype = attemptQ.question_type || 'MCQ';

    if (qtype === 'COMPLEX' || qtype === 'CHECKBOX' || qtype === 'MULTI_TF') {
      const selectedIds = Array.isArray(option_ids) ? option_ids.map(Number).filter(Boolean)
        : (option_ids ? [Number(option_ids)].filter(Boolean) : []);

      await pool.query(
        `UPDATE attempt_answers
         SET selected_option_ids=:ids, option_id=:first_id, answered_at=NOW()
         WHERE attempt_id=:aid AND question_id=:qid`,
        {
          ids: JSON.stringify(selectedIds),
          first_id: selectedIds[0] || null,
          aid: attemptId,
          qid: question_id
        }
      );
    } else {
      // MCQ / TRUE_FALSE: ambil is_correct sekaligus dengan UPDATE RETURNING
      // atau pakai subquery agar 1 query saja
      await pool.query(
        `UPDATE attempt_answers
         SET option_id=:oid,
             is_correct=(SELECT is_correct FROM options WHERE id=:oid AND question_id=:qid LIMIT 1),
             answered_at=NOW()
         WHERE attempt_id=:aid AND question_id=:qid;`,
        { oid: option_id, aid: attemptId, qid: question_id }
      );
    }
    return res.json({ ok: true });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ ok: false, message: 'Gagal menyimpan jawaban' });
  }
});

// Catat pelanggaran anti-cheat (frontend memanggil endpoint ini).
router.post('/attempts/:id/violation', async (req, res) => {
  const user = req.session.user;
  const attemptId = req.params.id;
  if (!/^\d+$/.test(String(attemptId))) return res.status(404).json({ ok: false });

  const type = String(req.body?.type || '').slice(0, 50);
  const details = req.body?.details ? String(req.body.details).slice(0, 255) : null;
  if (!type) return res.status(400).json({ ok: false, message: 'type wajib' });

  const [[attempt]] = await pool.query(
    `SELECT a.id, a.status, a.is_locked, a.student_id, a.exam_id,
            COALESCE(e.max_violations, 0) AS max_violations
     FROM attempts a
     JOIN exams e ON e.id = a.exam_id
     WHERE a.id=:aid AND a.student_id=:sid LIMIT 1;`,
    { aid: attemptId, sid: user.id }
  );
  if (!attempt) return res.status(404).json({ ok: false, message: 'Attempt tidak ditemukan' });

  // Jika anti-cheat dinonaktifkan (max_violations = 0), abaikan pelanggaran
  const maxV = Number(attempt.max_violations || 0);
  if (maxV === 0) {
    return res.json({ ok: true, logged: false, locked: false, disabled: true });
  }

  // Jika sudah terkunci, kembalikan status terkunci — jangan catat pelanggaran baru
  if (attempt.is_locked) {
    return res.json({ ok: true, logged: false, locked: true, needToken: true });
  }

  // Guard: hanya catat pelanggaran jika attempt masih IN_PROGRESS
  if (attempt.status !== 'IN_PROGRESS') {
    return res.json({ ok: false, message: 'Attempt tidak aktif' });
  }

  // Catat pelanggaran
  try {
    await pool.query(
      `INSERT INTO attempt_violations (attempt_id, violation_type, details) VALUES (:aid, :t, :d);`,
      { aid: attemptId, t: type, d: details }
    );
  } catch (e) {
    console.error('Anti-cheat log insert failed:', e?.message || e);
    return res.json({ ok: true, logged: false, max: maxV, count: null, locked: false });
  }

  if (attempt.status === 'IN_PROGRESS') {
    // Hitung pelanggaran sejak terakhir dibuka kunci (bukan total akumulasi)
    const [cntRows] = await pool.query(
      `SELECT COUNT(*) AS c FROM attempt_violations
       WHERE attempt_id=:aid
       AND created_at > COALESCE(
         (SELECT locked_at FROM attempts WHERE id=:aid),
         '1970-01-01'
       );`,
      { aid: attemptId }
    );
    const count = Number(cntRows?.[0]?.c || 0);

    if (count >= maxV) {
      // KUNCI layar — JANGAN auto-submit, jawaban tetap tersimpan
      const token = Math.random().toString(36).substring(2, 8).toUpperCase();
      await pool.query(
        `UPDATE attempts SET is_locked=true, unlock_token=:token, locked_at=now(), lock_violation_count=:count
         WHERE id=:aid;`,
        { token, aid: attemptId, count }
      );
      return res.json({ ok: true, logged: true, max: maxV, count, locked: true, needToken: true });
    }
    return res.json({ ok: true, logged: true, max: maxV, count, locked: false });
  }

  return res.json({ ok: true, logged: true, locked: false });
});

// Cek status kunci attempt (polling dari siswa)
router.get('/attempts/:id/lock-status', async (req, res) => {
  const user = req.session.user;
  const attemptId = req.params.id;
  if (!/^\d+$/.test(String(attemptId))) return res.status(404).json({ ok: false });
  const [[attempt]] = await pool.query(
    `SELECT id, status, is_locked, COALESCE(lock_violation_count, 0) AS lock_violation_count
     FROM attempts WHERE id=:aid AND student_id=:sid LIMIT 1;`,
    { aid: attemptId, sid: user.id }
  );
  if (!attempt) return res.status(404).json({ ok: false });
  return res.json({
    ok: true,
    locked: attempt.is_locked === true,
    status: attempt.status,
    violation_count: Number(attempt.lock_violation_count || 0)
  });
});

// Siswa submit token unlock (tidak lagi digunakan — guru membuka kunci langsung dari dashboard)
router.post('/attempts/:id/unlock', (req, res) => {
  return res.status(410).json({ ok: false, message: 'Endpoint ini tidak lagi digunakan. Guru membuka kunci langsung dari dashboard.' });
});

// Heartbeat: siswa masih aktif mengerjakan ujian
// Optimasi untuk 1000+ siswa: pakai Redis sebagai buffer, flush ke DB setiap 2 menit
// Ini mengurangi beban DB dari 1000 query/menit → ~500 query/2 menit (batch)
const _heartbeatBuffer = new Set(); // buffer attemptId yang perlu di-update DB
let _heartbeatFlushTimer = null;
async function flushHeartbeatBuffer(app) {
  if (_heartbeatBuffer.size === 0) return;
  const ids = Array.from(_heartbeatBuffer);
  _heartbeatBuffer.clear();
  try {
    const ph = ids.map((_,i) => `$${i+1}`).join(',');
    await pool.query(
      `UPDATE attempts SET last_heartbeat_at=NOW() WHERE id IN (${ph}) AND status='IN_PROGRESS'`,
      ids
    );
  } catch(e) { console.error('[HEARTBEAT FLUSH]', e.message); }
}

router.post('/attempts/:id/heartbeat', async (req, res) => {
  const user = req.session.user;
  const attemptId = req.params.id;
  if (!/^\d+$/.test(String(attemptId))) return res.status(404).json({ ok: false });
  try {
    const redis = req.app.locals.redisClient;
    const isRedis = redis && req.app.locals.isRedisConnected;

    if (isRedis) {
      // Redis mode: simpan heartbeat di Redis (TTL 3 menit), tidak hit DB sama sekali
      // Key: hb:<attemptId>:<userId> — validasi kepemilikan sekaligus
      const key = `hb:${attemptId}:${user.id}`;
      const existing = await redis.get(key);
      // Jika key belum ada, validasi ke DB sekali lalu set Redis
      if (!existing) {
        const [[attempt]] = await pool.query(
          `SELECT id, status FROM attempts WHERE id=$1 AND student_id=$2 LIMIT 1`,
          [attemptId, user.id]
        );
        if (!attempt || attempt.status !== 'IN_PROGRESS') {
          return res.json({ ok: false });
        }
        await redis.set(key, '1', { EX: 180 }); // TTL 3 menit
      } else {
        await redis.expire(key, 180); // perpanjang TTL
      }
      // Buffer untuk flush DB berkala (tidak langsung update DB)
      _heartbeatBuffer.add(Number(attemptId));
      // Setup flush timer jika belum ada (flush setiap 2 menit)
      if (!_heartbeatFlushTimer) {
        _heartbeatFlushTimer = setInterval(() => flushHeartbeatBuffer(req.app), 120000);
      }
    } else {
      // Fallback: langsung update DB (mode tanpa Redis)
      const [[attempt]] = await pool.query(
        `SELECT id, status FROM attempts WHERE id=$1 AND student_id=$2 LIMIT 1`,
        [attemptId, user.id]
      );
      if (!attempt || attempt.status !== 'IN_PROGRESS') return res.json({ ok: false });
      await pool.query(
        `UPDATE attempts SET last_heartbeat_at=NOW() WHERE id=$1`, [attemptId]
      );
    }
    return res.json({ ok: true });
  } catch (e) {
    console.error('[HEARTBEAT]', e.message);
    return res.status(500).json({ ok: false });
  }
});

router.post('/attempts/:id/submit', async (req, res) => {
  const user = req.session.user;
  const attemptId = req.params.id;
  const clientBackup = req.body.backup_data; // Client-side backup
  const retryCount = parseInt(req.headers['x-retry-count'] || '0');

  console.log(`📥 Submission received for attempt ${attemptId}, retry: ${retryCount}`);

  // Rate limit: maks 10 request per 10 menit per user (cukup untuk retry otomatis)
  if (!(await checkRateLimitRedis(req, `submit:${user.id}`, 10, 600))) {
    return res.status(429).json({ ok: false, message: 'Terlalu banyak permintaan submit. Coba lagi nanti.' });
  }

  const [[attempt]] = await pool.query(
    `SELECT a.id, a.status, a.exam_id, a.submission_status,
            e.duration_minutes, e.end_at, e.submit_unlock_before
     FROM attempts a
     JOIN exams e ON e.id = a.exam_id
     WHERE a.id=:aid AND a.student_id=:sid
     LIMIT 1;`,
    { aid: attemptId, sid: user.id }
  );
  
  if (!attempt) {
    req.flash('error', 'Attempt tidak ditemukan.');
    return res.redirect('/student/exams');
  }

  // ── Validasi waktu server-side ────────────────────────────────────────────
  const isAutoSubmit = req.body.auto_submit === true || req.body.auto_submit === 'true';
  const hasAutoHeader = req.headers['x-auto-submit'] === '1';
  if (!(isAutoSubmit && hasAutoHeader)) {
    // Bukan auto-submit — validasi waktu
    const [[timeCheck]] = await pool.query(
      `SELECT EXTRACT(EPOCH FROM (NOW() - a.started_at))/60 AS elapsed_minutes
       FROM attempts a
       WHERE a.id=:aid LIMIT 1;`,
      { aid: attemptId }
    );
    const elapsedMinutes = parseFloat(timeCheck?.elapsed_minutes || 0);
    const durationMinutes = parseFloat(attempt.duration_minutes || 0);

    if (durationMinutes > 0 && elapsedMinutes > durationMinutes + 5) {
      return res.status(400).json({ ok: false, message: 'Waktu ujian sudah habis.' });
    }

    if (attempt.end_at) {
      const [[endCheck]] = await pool.query(
        `SELECT (NOW() > :end_at::timestamptz + interval '5 minutes') AS expired`,
        { end_at: attempt.end_at }
      );
      if (endCheck?.expired) {
        return res.status(400).json({ ok: false, message: 'Waktu ujian sudah habis.' });
      }
    }

    // Validasi submit_unlock_before — gunakan elapsedMinutes yang sudah dihitung di atas
    const submitUnlockBefore = parseInt(attempt.submit_unlock_before || 0);
    if (submitUnlockBefore > 0) {
      const unlockAfterMinutes = durationMinutes - submitUnlockBefore;
      if (elapsedMinutes < unlockAfterMinutes - 0.5) {
        return res.status(400).json({ ok: false, message: `Belum waktunya mengumpulkan ujian. Tombol Kirim baru aktif ${submitUnlockBefore} menit sebelum waktu habis.` });
      }
    }
  }
  // ─────────────────────────────────────────────────────────────────────────
  
  // If already submitted, just redirect to result
  if (attempt.submission_status === 'SUBMITTED') {
    console.log(`✅ Attempt ${attemptId} already submitted`);
    req.flash('info', 'Jawaban sudah dikumpulkan sebelumnya.');
    return res.redirect(`/student/attempts/${attemptId}/result`);
  }

  // Cek apakah status SUBMITTING sudah stuck (lebih dari 3 menit) — reset agar bisa disubmit ulang
  if (attempt.status === 'IN_PROGRESS' && attempt.submission_status === 'SUBMITTING') {
    try {
      const [[timeCheck]] = await pool.query(
        `SELECT EXTRACT(EPOCH FROM (NOW() - updated_at))/60 AS stuck_minutes
         FROM attempts WHERE id=:aid LIMIT 1`,
        { aid: attemptId }
      );
      const stuckMinutes = parseFloat(timeCheck?.stuck_minutes || 0);
      if (stuckMinutes > 3) {
        // Reset SUBMITTING ke IN_PROGRESS agar bisa dicoba ulang
        await pool.query(
          `UPDATE attempts SET submission_status='IN_PROGRESS' WHERE id=:aid AND submission_status='SUBMITTING'`,
          { aid: attemptId }
        );
        attempt.submission_status = 'IN_PROGRESS';
        console.log(`🔄 Reset stuck SUBMITTING for attempt ${attemptId} (stuck ${stuckMinutes.toFixed(1)} min)`);
      }
    } catch(_) {}
  }

  if (attempt.status === 'IN_PROGRESS' && attempt.submission_status !== 'SUBMITTING') {
    try {
      if (clientBackup) {
        console.log(`📦 Client backup received: ${clientBackup.answers?.length || 0} answers`);
      }

      await finalizeAttemptWithBackup(attemptId, user.id, attempt.exam_id);

      console.log(`✅ Attempt ${attemptId} submitted successfully`);
      req.flash('success', 'Jawaban berhasil dikumpulkan.');

      if (req.headers['content-type']?.includes('application/json')) {
        return res.json({ success: true, message: 'Submission successful' });
      }
      
    } catch (e) {
      console.error(`❌ Submission failed for attempt ${attemptId}:`, e);
      
      // Update status to FAILED for recovery
      await pool.query(
        `UPDATE attempts SET submission_status = 'FAILED' WHERE id = :aid`,
        { aid: attemptId }
      );
      
      // Store client backup if provided
      if (clientBackup && clientBackup.answers) {
        try {
          await pool.query(
            `INSERT INTO submission_backups (attempt_id, student_id, exam_id, backup_data, status)
             VALUES (:aid, :sid, :eid, :data, 'ACTIVE')
             ON CONFLICT (attempt_id) DO UPDATE SET backup_data=EXCLUDED.backup_data, status='ACTIVE'`,
            {
              aid: attemptId,
              sid: user.id,
              eid: attempt.exam_id,
              data: JSON.stringify(clientBackup)
            }
          );
          console.log(`💾 Client backup stored for attempt ${attemptId}`);
        } catch (backupError) {
          console.error('Failed to store client backup:', backupError);
        }
      }
      
      req.flash('error', 'Gagal submit jawaban. Jawaban Anda telah disimpan dan dapat dipulihkan oleh admin. Silakan hubungi guru atau admin.');
      
      // Return JSON error for AJAX requests
      if (req.headers['content-type']?.includes('application/json')) {
        return res.status(500).json({ 
          success: false, 
          message: 'Submission failed',
          retry: retryCount < 3 
        });
      }
    }
  } else if (attempt.submission_status === 'SUBMITTING') {
    console.log(`⏳ Attempt ${attemptId} is still being submitted`);
    if (req.headers['content-type']?.includes('application/json')) {
      return res.json({ success: false, submitting: true, message: 'Submission sedang diproses, mohon tunggu...' });
    }
    req.flash('info', 'Submission sedang diproses. Mohon tunggu...');
  }
  
  res.redirect(`/student/attempts/${attemptId}/result`);
});

router.get('/attempts/:id/result', async (req, res) => {
  const user = req.session.user;
  const attemptId = req.params.id;

  const [[attempt]] = await pool.query(
    `SELECT a.*, e.title, e.pass_score, e.show_score_to_student, e.show_review_to_student, s.name AS subject_name
     FROM attempts a
     JOIN exams e ON e.id=a.exam_id
     JOIN subjects s ON s.id=e.subject_id
     WHERE a.id=:aid AND a.student_id=:sid
     LIMIT 1;`,
    { aid: attemptId, sid: user.id }
  );

  if (!attempt) return res.status(404).render('error', { title: 'Tidak ditemukan', message: 'Hasil tidak ditemukan.', user });

  // Only get review data if teacher allows it
  let review = [];
  if (attempt.show_review_to_student) {
    const [reviewData] = await pool.query(
      `SELECT q.id AS question_id, q.question_text, q.question_image, q.points,
              q.question_type,
              aa.is_correct, aa.option_id, aa.selected_option_ids, aa.partial_points,
              o1.option_label || '. ' || o1.option_text AS chosen_text,
              o2.option_label || '. ' || o2.option_text AS correct_text
       FROM attempt_answers aa
       JOIN questions q ON q.id=aa.question_id
       LEFT JOIN options o1 ON o1.id=aa.option_id
       LEFT JOIN options o2 ON o2.question_id=q.id AND o2.is_correct=true
       WHERE aa.attempt_id=:aid
       ORDER BY aa.id ASC;`,
      { aid: attemptId }
    );
    review = reviewData;
  }

  // Supplementary query: detail per-statement for MULTI_TF questions
  let multiTfDetails = {};
  try {
    const multiTfQids = review
      .filter(r => r.question_type === 'MULTI_TF')
      .map(r => r.question_id);
    if (multiTfQids.length > 0) {
      const ph = multiTfQids.map((_, i) => `$${i + 1}`).join(',');
      const [optRows] = await pool.query(
        `SELECT question_id, id AS option_id, option_label, option_text, is_correct
         FROM options WHERE question_id IN (${ph}) ORDER BY question_id, option_label`,
        multiTfQids
      );
      for (const o of optRows) {
        if (!multiTfDetails[o.question_id]) multiTfDetails[o.question_id] = [];
        multiTfDetails[o.question_id].push(o);
      }
    }
  } catch (e) {
    console.error('multiTfDetails query failed:', e.message);
    // graceful degradation: multiTfDetails stays {}
  }

  res.render('student/attempt_result', { title: 'Hasil Ujian', attempt, review, multiTfDetails });
});

router.get('/history', async (req, res) => {
  const user = req.session.user;
  const [rows] = await pool.query(
    `SELECT a.id, a.score, a.status, a.started_at, a.finished_at,
            e.title AS exam_title, e.show_score_to_student,
            s.name AS subject_name
     FROM attempts a
     JOIN exams e ON e.id=a.exam_id
     JOIN subjects s ON s.id=e.subject_id
     WHERE a.student_id=:sid
     ORDER BY a.id DESC
     LIMIT 100;`,
    { sid: user.id }
  );
  res.render('student/history', { title: 'Riwayat Ujian', rows, counts: await getStudentCounts(req.session.user.class_id) });
});

router.get('/material-history', async (req, res) => {
  const user = req.session.user;
  const [rows] = await pool.query(
    `SELECT mr.material_id, mr.first_opened_at, mr.last_opened_at, mr.completed_at,
            m.title AS material_title, s.name AS subject_name, c.name AS class_name
     FROM material_reads mr
     JOIN materials m ON m.id=mr.material_id
     JOIN subjects s ON s.id=m.subject_id
     LEFT JOIN classes c ON c.id=m.class_id
     WHERE mr.student_id=:sid
     ORDER BY mr.last_opened_at DESC
     LIMIT 100;`,
    { sid: user.id }
  );
  res.render('student/material_history', { title: 'Riwayat Materi', rows, counts: await getStudentCounts(req.session.user.class_id) });
});

// ===== ASSIGNMENTS (TUGAS) =====

const path = require('path');
const fs = require('fs');
const multer = require('multer');

// Upload config untuk assignment submissions
const assignmentsDir = path.join(__dirname, '..', 'public', 'uploads', 'assignments');
fs.mkdirSync(assignmentsDir, { recursive: true });

const storageAssignments = multer.diskStorage({
  destination: (req, file, cb) => cb(null, assignmentsDir),
  filename: (req, file, cb) => {
    const safe = String(file.originalname || 'file')
      .replace(/[^a-zA-Z0-9._-]/g, '_')
      .slice(0, 180);
    cb(null, `${Date.now()}_${safe}`);
  }
});

// Ekstensi dan MIME type yang diizinkan (NO VIDEO — terlalu besar)
const ALLOWED_EXTENSIONS = new Set([
  'jpg','jpeg','png','webp','heic','gif',   // gambar
  'pdf',                                     // PDF
  'doc','docx','xls','xlsx','ppt','pptx',   // Office
  'txt','zip','rar'                          // lainnya
]);
const BLOCKED_MIME_PREFIXES = ['video/', 'audio/'];

const uploadAssignments = multer({
  storage: storageAssignments,
  limits: { fileSize: 15 * 1024 * 1024 }, // 15MB (turun dari 50MB)
  fileFilter: (req, file, cb) => {
    // Blokir video dan audio
    const isBlockedMime = BLOCKED_MIME_PREFIXES.some(p => file.mimetype.startsWith(p));
    if (isBlockedMime) {
      return cb(new Error('File video/audio tidak diizinkan. Upload foto atau dokumen (PDF, Word, dll).'));
    }
    // Cek ekstensi
    const ext = (file.originalname.split('.').pop() || '').toLowerCase();
    if (!ALLOWED_EXTENSIONS.has(ext)) {
      return cb(new Error(`Format file .${ext} tidak diizinkan. Gunakan: JPG, PNG, PDF, DOCX, dll.`));
    }
    cb(null, true);
  }
});

// List assignments
router.get('/assignments', async (req, res) => {
  try {
    const user = req.session.user;
    
    const [assignments] = await pool.query(
      `SELECT 
        a.id, a.title, a.description, a.due_date, a.max_score, a.created_at,
        s.name AS subject_name,
        u.full_name AS teacher_name,
        sub.id AS submission_id,
        sub.submitted_at,
        sub.score,
        sub.feedback
       FROM assignments a
       JOIN subjects s ON s.id = a.subject_id
       JOIN users u ON u.id = a.teacher_id
       INNER JOIN assignment_classes ac ON ac.assignment_id = a.id
       LEFT JOIN assignment_submissions sub ON sub.assignment_id = a.id AND sub.student_id = :studentId
       WHERE a.is_published = true
         AND ac.class_id = :classId
       ORDER BY a.due_date ASC, a.created_at DESC;`,
      { studentId: user.id, classId: user.class_id || 0 }
    );
    
    res.render('student/assignments', {
      title: 'Tugas Saya',
      assignments,
      counts: await getStudentCounts(user.class_id)
    });
  } catch (err) {
    console.error('Error loading assignments:', err);
    req.flash('error', 'Gagal memuat daftar tugas');
    res.redirect('/student');
  }
});

// View assignment detail
router.get('/assignments/:id', async (req, res) => {
  try {
    const user = req.session.user;
    const assignmentId = req.params.id;
    
    const [[assignment]] = await pool.query(
      `SELECT 
        a.*,
        s.name AS subject_name,
        u.full_name AS teacher_name
       FROM assignments a
       JOIN subjects s ON s.id = a.subject_id
       JOIN users u ON u.id = a.teacher_id
       WHERE a.id = :id 
         AND a.is_published = true
         AND (a.class_id IS NULL OR a.class_id = :classId);`,
      { id: assignmentId, classId: user.class_id || 0 }
    );
    
    if (!assignment) {
      req.flash('error', 'Tugas tidak ditemukan atau tidak tersedia untuk Anda');
      return res.redirect('/student/assignments');
    }
    
    // Check if already submitted
    const [[submission]] = await pool.query(
      `SELECT * FROM assignment_submissions 
       WHERE assignment_id = :assignmentId AND student_id = :studentId;`,
      { assignmentId, studentId: user.id }
    );
    
    res.render('student/assignment_detail', {
      title: assignment.title,
      assignment,
      submission
    });
  } catch (err) {
    console.error('Error loading assignment detail:', err);
    req.flash('error', 'Gagal memuat detail tugas');
    res.redirect('/student/assignments');
  }
});

// Submit assignment
router.post('/assignments/:id/submit', (req, res, next) => {
  // Handle multer error (file terlalu besar, format tidak diizinkan)
  uploadAssignments.single('file')(req, res, (err) => {
    if (err) {
      let msg = 'Gagal upload file.';
      if (err.code === 'LIMIT_FILE_SIZE') {
        msg = '❌ File terlalu besar. Maksimal 15MB. Kompres file atau gunakan link Google Drive.';
      } else if (err.message) {
        msg = '❌ ' + err.message;
      }
      req.flash('error', msg);
      return res.redirect(`/student/assignments/${req.params.id}`);
    }
    next();
  });
}, async (req, res) => {
  try {
    const user = req.session.user;
    const assignmentId = req.params.id;
    const { notes, link_url } = req.body;
    const file = req.file;
    const linkUrl = String(link_url || '').trim() || null;

    // Validasi: harus ada file ATAU link
    if (!file && !linkUrl) {
      req.flash('error', 'Pilih file atau masukkan link tugas terlebih dahulu.');
      return res.redirect(`/student/assignments/${assignmentId}`);
    }

    const [[assignment]] = await pool.query(
      `SELECT * FROM assignments WHERE id=:id AND is_published=true
       AND (class_id IS NULL OR class_id=:classId);`,
      { id: assignmentId, classId: user.class_id || 0 }
    );
    if (!assignment) {
      if (file) fs.unlinkSync(file.path);
      req.flash('error', 'Tugas tidak ditemukan atau tidak tersedia');
      return res.redirect('/student/assignments');
    }

    const now = new Date();
    if (assignment.due_date && new Date(assignment.due_date) < now && !assignment.allow_late_submission) {
      if (file) fs.unlinkSync(file.path);
      req.flash('error', 'Deadline sudah lewat dan pengumpulan terlambat tidak diizinkan');
      return res.redirect(`/student/assignments/${assignmentId}`);
    }

    const [[existing]] = await pool.query(
      `SELECT id FROM assignment_submissions WHERE assignment_id=:aid AND student_id=:sid;`,
      { aid: assignmentId, sid: user.id }
    );

    if (existing) {
      await pool.query(
        `UPDATE assignment_submissions
         SET file_path=:fp, file_name=:fn, link_url=:lu, notes=:notes,
             submitted_at=NOW(), score=NULL, feedback=NULL, graded_at=NULL, graded_by=NULL
         WHERE assignment_id=:aid AND student_id=:sid;`,
        { fp: file?file.filename:null, fn: file?file.originalname:null,
          lu: linkUrl, notes: notes||null, aid: assignmentId, sid: user.id }
      );
      req.flash('success', 'Tugas berhasil diperbarui');
    } else {
      await pool.query(
        `INSERT INTO assignment_submissions (assignment_id, student_id, file_path, file_name, link_url, notes, submitted_at)
         VALUES (:aid, :sid, :fp, :fn, :lu, :notes, NOW());`,
        { aid: assignmentId, sid: user.id,
          fp: file?file.filename:null, fn: file?file.originalname:null,
          lu: linkUrl, notes: notes||null }
      );
      req.flash('success', 'Tugas berhasil dikumpulkan');
    }

    res.redirect(`/student/assignments/${assignmentId}`);
  } catch (err) {
    console.error('Error submitting assignment:', err);
    if (req.file) { try { fs.unlinkSync(req.file.path); } catch(_) {} }
    req.flash('error', 'Gagal mengumpulkan tugas');
    res.redirect(`/student/assignments/${req.params.id}`);
  }
});

module.exports = router;
