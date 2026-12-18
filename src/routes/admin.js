const express = require('express');
const bcrypt = require('bcryptjs');
const { nanoid } = require('nanoid');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const XLSX = require('xlsx');
const pool = require('../db/pool');
const { requireRole } = require('../middleware/auth');
const { finalizeAttemptWithBackup } = require('../utils/submission-utils');

const router = express.Router();
router.use(requireRole('ADMIN', 'SUPERADMIN'));

// ── Helper: baca/simpan setting sekolah dari DB (persistent) ─────────────────
async function getSetting(key, fallback = null) {
  try {
    const result = await pool.query(`SELECT value FROM school_settings WHERE key=$1`, [key]);
    const row = result[0]?.[0] || result.rows?.[0];
    return row?.value || fallback;
  } catch (_) { return fallback; }
}
async function setSetting(key, value) {
  try {
    await pool.query(
      `INSERT INTO school_settings (key, value, updated_at) VALUES ($1,$2,NOW())
       ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=NOW()`,
      [key, value]
    );
    return true;
  } catch (_) { return false; }
}

// SQL untuk urut kelas natural: X < XI < XII, lalu jurusan alfabet, lalu nomor
const CLASS_ORDER_SQL = `
  CASE
    WHEN name ~* '^XII' THEN 3
    WHEN name ~* '^XI'  THEN 2
    WHEN name ~* '^X'   THEN 1
    ELSE 4
  END,
  regexp_replace(upper(name), '^(XII|XI|X)\\s+', '') ASC,
  (regexp_match(name, '(\\d+)\\s*$'))[1]::int NULLS LAST
`;

// pool.js sudah handle konversi MySQL→PostgreSQL dan return [rows, fields]
// Semua query: const [rows] = await pool.query(...) atau xResult[0][0] untuk single row
const pq = pool.query.bind(pool);

// ─── Helper tanggal/kota untuk baris "kota, tanggal" di cetak raport ───────────
// Format tanggal Indonesia: "3 November 2025". '' jika null/invalid.
function formatTanggalIndonesia(date) {
  if (!date) return '';
  const bulan = ['Januari','Februari','Maret','April','Mei','Juni','Juli','Agustus','September','Oktober','November','Desember'];
  const d = new Date(date);
  if (isNaN(d.getTime())) return '';
  return d.getDate() + ' ' + bulan[d.getMonth()] + ' ' + d.getFullYear();
}

// Kota untuk cetak raport: SCHOOL_CITY → bagian pertama SCHOOL_ADDRESS → 'Kota'
function getSchoolCity() {
  if (process.env.SCHOOL_CITY) return process.env.SCHOOL_CITY;
  const addr = process.env.SCHOOL_ADDRESS || '';
  if (addr) {
    const firstPart = addr.split(',')[0].trim();
    if (firstPart) return firstPart;
  }
  return 'Kota';
}

// YYYY-MM-DD (tanggal lokal) untuk value <input type="date>. '' jika null/invalid.
// Pakai getFullYear/getMonth/getDate lokal (bukan toISOString) agar tidak geser hari
// akibat offset UTC+7 Asia/Jakarta.
function toISODate(date) {
  if (!date) return '';
  const d = date instanceof Date ? date : new Date(date);
  if (isNaN(d.getTime())) return '';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return y + '-' + m + '-' + day;
}

// Extract tingkat kelas (X/XI/XII) from class_name string
function getLevelFromClassName(className) {
  if (!className) return null;
  const s = String(className).trim();
  if (/^XII/i.test(s)) return 'XII';
  if (/^XI/i.test(s)) return 'XI';
  if (/^X/i.test(s)) return 'X';
  return null;
}
// Upload config for admin imports
const importDir = path.join(__dirname, '..', 'public', 'uploads', 'imports');
fs.mkdirSync(importDir, { recursive: true });

const storageImport = multer.diskStorage({
  destination: (req, file, cb) => cb(null, importDir),
  filename: (req, file, cb) => {
    const safe = String(file.originalname || 'file')
      .replace(/[^a-zA-Z0-9._-]/g, '_')
      .slice(0, 180);
    cb(null, `${Date.now()}_${safe}`);
  }
});

const uploadImport = multer({
  storage: storageImport,
  limits: { fileSize: 5 * 1024 * 1024 } // 5MB
});

function pickRowValue(row, keys) {
  const lowered = {};
  for (const k of Object.keys(row || {})) lowered[String(k).trim().toLowerCase()] = row[k];
  for (const k of keys) {
    const v = lowered[String(k).trim().toLowerCase()];
    if (v !== undefined) return v;
  }
  return '';
}

function normalizeClassKey(s) {
  return String(s || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function buildStudentImportPreview(rows, classesMap, existingUsernamesSet) {
  const preview = [];
  const errors = [];

  rows.forEach((row, idx) => {
    const rowNo = idx + 2;
    const reasons = [];

    const username = String(pickRowValue(row, ['username', 'user', 'nis', 'nisn', 'Username'])).trim();
    const full_name = String(pickRowValue(row, ['full_name', 'nama', 'name', 'nama_lengkap', 'Nama Lengkap', 'Nama', 'full name'])).trim();
    const classRaw = pickRowValue(row, ['class', 'kelas', 'class_code', 'kelas_kode', 'class_name', 'kelas_nama']);
    const classText = String(classRaw || '').trim();
    const passwordRaw = pickRowValue(row, ['password', 'pwd', 'pass']);
    const password = String(passwordRaw || '').trim();
    const nomor_peserta = String(pickRowValue(row, ['nomor_peserta', 'no_peserta', 'nomor', 'no_ujian']) || '').trim() || null;
    const sesiRaw = pickRowValue(row, ['sesi', 'session', 'sesi_ujian']);
    const sesi = sesiRaw !== '' && sesiRaw !== null && sesiRaw !== undefined ? parseInt(String(sesiRaw).trim(), 10) || null : null;

    if (!username) reasons.push('Kolom username/nis wajib diisi');
    if (!full_name) reasons.push('Kolom full_name/nama wajib diisi');

    let class_id = null;
    if (classText) {
      const key = normalizeClassKey(classText);
      const hit = classesMap.get(key);
      if (hit) class_id = hit.id;
      else reasons.push(`Kelas tidak ditemukan: "${classText}" (gunakan kode/nama yang ada di menu Kelas)`);
    }

    const action = existingUsernamesSet.has(username) ? 'UPDATE' : 'INSERT';

    const item = {
      rowNo,
      username,
      full_name,
      classText: classText || '-',
      class_id,
      nomor_peserta,
      sesi,
      passwordProvided: Boolean(password),
      action
    };

    if (reasons.length) errors.push({ rowNo, reasons, snapshot: item });
    else preview.push({ ...item, password });
  });

  return { preview, errors };
}

function buildCodeNameImportPreview(rows, existingCodesSet) {
  const preview = [];
  const errors = [];

  rows.forEach((row, idx) => {
    const rowNo = idx + 2;
    const reasons = [];

    const code = String(pickRowValue(row, ['code', 'kode'])).trim();
    const name = String(pickRowValue(row, ['name', 'nama'])).trim();

    if (!code) reasons.push('Kolom code/kode wajib diisi');
    if (!name) reasons.push('Kolom name/nama wajib diisi');

    const action = existingCodesSet.has(code) ? 'UPDATE' : 'INSERT';
    const item = { rowNo, code, name, action };

    if (reasons.length) errors.push({ rowNo, reasons, snapshot: item });
    else preview.push(item);
  });

  return { preview, errors };
}

function buildTeacherImportPreview(rows, existingUsernamesSet) {
  const preview = [];
  const errors = [];

  rows.forEach((row, idx) => {
    const rowNo = idx + 2;
    const reasons = [];

    const username = String(pickRowValue(row, ['username', 'user', 'nip', 'nuptk', 'email', 'Username'])).trim();
    const full_name = String(pickRowValue(row, ['full_name', 'nama', 'name', 'nama_lengkap', 'Nama Lengkap', 'Nama', 'full name'])).trim();
    const passwordRaw = pickRowValue(row, ['password', 'pwd', 'pass']);
    const password = String(passwordRaw || '').trim();

    if (!username) reasons.push('Kolom username/nip wajib diisi');
    if (!full_name) reasons.push('Kolom full_name/nama wajib diisi');

    const action = existingUsernamesSet.has(username) ? 'UPDATE' : 'INSERT';
    const item = { rowNo, username, full_name, passwordProvided: Boolean(password), action };

    if (reasons.length) errors.push({ rowNo, reasons, snapshot: item });
    else preview.push({ ...item, password });
  });

  return { preview, errors };
}

router.get('/', async (req, res) => {
  try {
    const [[counts]] = await pq(`
      SELECT
        COUNT(*) FILTER (WHERE role = 'STUDENT'    AND is_active = true) AS total_siswa,
        COUNT(*) FILTER (WHERE role = 'TEACHER'    AND is_active = true) AS total_guru,
        COUNT(*) FILTER (WHERE role = 'TATA_USAHA' AND is_active = true) AS total_pegawai
      FROM users
    `);
    const [[total_kelas]]   = await pq(`SELECT COUNT(*) AS total FROM classes`);
    const [[total_mapel]]   = await pq(`SELECT COUNT(*) AS total FROM subjects`);
    const [[total_ujian]]   = await pq(`SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE is_published=true) AS published FROM exams`);
    const [[total_materi]]  = await pq(`SELECT COUNT(*) AS total FROM materials`);
    const [[total_tugas]]   = await pq(`SELECT COUNT(*) AS total FROM assignments`);
    const [[total_bank]]    = await pq(`SELECT COUNT(*) AS total FROM question_bank`);
    const stats = {
      siswa:    Number(counts?.total_siswa    || 0),
      guru:     Number(counts?.total_guru     || 0),
      pegawai:  Number(counts?.total_pegawai  || 0),
      kelas:    Number(total_kelas?.total   || 0),
      mapel:    Number(total_mapel?.total   || 0),
      ujian:    Number(total_ujian?.total   || 0),
      ujian_published: Number(total_ujian?.published || 0),
      materi:   Number(total_materi?.total  || 0),
      tugas:    Number(total_tugas?.total   || 0),
      bank:     Number(total_bank?.total    || 0),
    };

    res.render('admin/index', { title: 'Panel Admin', stats });
  } catch(e) {
    console.error(e);
    res.render('admin/index', { title: 'Panel Admin', stats: { siswa: 0, guru: 0, kelas: 0, mapel: 0, ujian: 0, ujian_published: 0, materi: 0, tugas: 0, bank: 0 } });
  }
});

// ===== REPORTS =====
router.get('/reports', async (req, res) => {
  try {
    // Parse filter parameters
    const startDate = req.query.start_date || new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
    const endDate = req.query.end_date || new Date().toISOString().split('T')[0];
    const exportExcel = req.query.export === 'excel';

    const filters = { start_date: startDate, end_date: endDate };

    // Get summary statistics
    const summaryResult = await pool.query(`
      SELECT 
        (SELECT COUNT(*) FROM exams WHERE created_at BETWEEN $1 AND $2) as total_exams,
        (SELECT COUNT(*) FROM materials WHERE created_at BETWEEN $1 AND $2) as total_materials,
        (SELECT COUNT(*) FROM assignments WHERE created_at BETWEEN $1 AND $2) as total_assignments,
        (SELECT COUNT(*) FROM attempts WHERE created_at BETWEEN $1 AND $2) as total_attempts,
        (SELECT COALESCE(AVG(score), 0) FROM attempts WHERE created_at BETWEEN $1 AND $2 AND score IS NOT NULL) as avg_score,
        (SELECT COUNT(*) FROM attempts WHERE created_at BETWEEN $1 AND $2 AND score >= (SELECT pass_score FROM exams WHERE id = attempts.exam_id)) as passed_attempts,
        (SELECT COUNT(*) FROM material_reads WHERE created_at BETWEEN $1 AND $2) as total_material_reads,
        (SELECT COUNT(*) FROM assignment_submissions WHERE created_at BETWEEN $1 AND $2) as total_submissions,
        (SELECT COUNT(DISTINCT student_id) FROM attempts WHERE created_at BETWEEN $1 AND $2) as active_students,
        (SELECT COUNT(*) FROM users WHERE role = 'STUDENT' AND is_active = true) as total_students
    `, [startDate, endDate]);
    const summaryRow = summaryResult[0][0];

    const summary = {
      total_exams: summaryRow.total_exams || 0,
      total_materials: summaryRow.total_materials || 0,
      total_assignments: summaryRow.total_assignments || 0,
      total_attempts: summaryRow.total_attempts || 0,
      avg_score: parseFloat(summaryRow.avg_score) || 0,
      pass_rate: summaryRow.total_attempts > 0 ? Math.round((summaryRow.passed_attempts / summaryRow.total_attempts) * 100) : 0,
      total_material_reads: summaryRow.total_material_reads || 0,
      avg_reads_per_material: summaryRow.total_materials > 0 ? (summaryRow.total_material_reads / summaryRow.total_materials) : 0,
      total_submissions: summaryRow.total_submissions || 0,
      submission_rate: summaryRow.total_assignments > 0 ? Math.round((summaryRow.total_submissions / summaryRow.total_assignments) * 100) : 0,
      student_participation: summaryRow.total_students > 0 ? Math.round((summaryRow.active_students / summaryRow.total_students) * 100) : 0
    };

    // Get active teachers
    const activeTeachersResult = await pool.query(`
      SELECT 
        u.id, u.full_name,
        COUNT(DISTINCT e.id) as total_exams,
        COUNT(DISTINCT m.id) as total_materials,
        COUNT(DISTINCT a.id) as total_assignments,
        (COUNT(DISTINCT e.id) * 3 + COUNT(DISTINCT m.id) * 2 + COUNT(DISTINCT a.id) * 2) as activity_score
      FROM users u
      LEFT JOIN exams e ON e.teacher_id = u.id AND e.created_at BETWEEN $1 AND $2
      LEFT JOIN materials m ON m.teacher_id = u.id AND m.created_at BETWEEN $1 AND $2
      LEFT JOIN assignments a ON a.teacher_id = u.id AND a.created_at BETWEEN $1 AND $2
      WHERE u.role = 'TEACHER' AND u.is_active = true
      GROUP BY u.id, u.full_name
      HAVING (COUNT(DISTINCT e.id) * 3 + COUNT(DISTINCT m.id) * 2 + COUNT(DISTINCT a.id) * 2) > 0
      ORDER BY activity_score DESC, u.full_name ASC
      LIMIT 10
    `, [startDate, endDate]);
    const activeTeachers = activeTeachersResult[0];

    // Get active students
    const activeStudentsResult = await pool.query(`
      SELECT 
        u.id, u.full_name, c.name as class_name,
        COUNT(DISTINCT at.id) as total_attempts,
        COUNT(DISTINCT asub.id) as total_submissions,
        COUNT(DISTINCT mr.id) as total_reads,
        (COUNT(DISTINCT at.id) * 3 + COUNT(DISTINCT asub.id) * 2 + COUNT(DISTINCT mr.id) * 1) as activity_score
      FROM users u
      LEFT JOIN classes c ON c.id = u.class_id
      LEFT JOIN attempts at ON at.student_id = u.id AND at.created_at BETWEEN $1 AND $2
      LEFT JOIN assignment_submissions asub ON asub.student_id = u.id AND asub.created_at BETWEEN $1 AND $2
      LEFT JOIN material_reads mr ON mr.student_id = u.id AND mr.created_at BETWEEN $1 AND $2
      WHERE u.role = 'STUDENT' AND u.is_active = true
      GROUP BY u.id, u.full_name, c.name
      HAVING (COUNT(DISTINCT at.id) * 3 + COUNT(DISTINCT asub.id) * 2 + COUNT(DISTINCT mr.id)) > 0
      ORDER BY activity_score DESC, u.full_name ASC
      LIMIT 10
    `, [startDate, endDate]);
    const activeStudents = activeStudentsResult[0];

    // Get active classes
    const activeClassesResult = await pool.query(`
      SELECT 
        c.id, c.name as class_name,
        COUNT(DISTINCT u.id) as total_students,
        COUNT(DISTINCT at.id) as total_exams,
        COUNT(DISTINCT asub_filtered.id) as total_assignments,
        COUNT(DISTINCT mr.id) as total_material_reads,
        COALESCE(AVG(at.score), 0) as avg_score,
        (COUNT(DISTINCT at.id) + COUNT(DISTINCT asub_filtered.id) + COUNT(DISTINCT mr.id)) as total_activities,
        CASE 
          WHEN COUNT(DISTINCT u.id) > 0 THEN 
            ROUND(((COUNT(DISTINCT at.student_id) + COUNT(DISTINCT asub_filtered.student_id) + COUNT(DISTINCT mr.student_id)) / (COUNT(DISTINCT u.id) * 3)) * 100)
          ELSE 0 
        END as participation_rate
      FROM classes c
      LEFT JOIN users u ON u.class_id = c.id AND u.role = 'STUDENT' AND u.is_active = true
      LEFT JOIN attempts at ON at.student_id = u.id AND at.created_at BETWEEN $1 AND $2
      LEFT JOIN (
        SELECT asub.*, ac.class_id as target_class_id
        FROM assignment_submissions asub
        INNER JOIN assignment_classes ac ON ac.assignment_id = asub.assignment_id
        WHERE asub.created_at BETWEEN $1 AND $2
      ) asub_filtered ON asub_filtered.student_id = u.id AND asub_filtered.target_class_id = c.id
      LEFT JOIN material_reads mr ON mr.student_id = u.id AND mr.created_at BETWEEN $1 AND $2
      GROUP BY c.id, c.name
      HAVING COUNT(DISTINCT u.id) > 0
      ORDER BY total_activities DESC, participation_rate DESC, c.name ASC
    `, [startDate, endDate]);
    const activeClassesRaw = activeClassesResult[0];

    // Convert avg_score to numbers
    const activeClasses = activeClassesRaw.map(cls => ({
      ...cls,
      avg_score: parseFloat(cls.avg_score) || 0
    }));

    // Get popular subjects
    const popularSubjectsResult = await pool.query(`
      SELECT 
        s.id, s.name as subject_name,
        COUNT(DISTINCT e.id) as total_exams,
        COUNT(DISTINCT m.id) as total_materials,
        COUNT(DISTINCT at.id) as total_attempts,
        COALESCE(AVG(at.score), 0) as avg_score
      FROM subjects s
      LEFT JOIN exams e ON e.subject_id = s.id AND e.created_at BETWEEN $1 AND $2
      LEFT JOIN materials m ON m.subject_id = s.id AND m.created_at BETWEEN $1 AND $2
      LEFT JOIN attempts at ON at.exam_id = e.id AND at.created_at BETWEEN $1 AND $2
      GROUP BY s.id, s.name
      HAVING (COUNT(DISTINCT e.id) + COUNT(DISTINCT m.id) + COUNT(DISTINCT at.id)) > 0
      ORDER BY (COUNT(DISTINCT e.id) + COUNT(DISTINCT m.id) + COUNT(DISTINCT at.id)) DESC, avg_score DESC
      LIMIT 10
    `, [startDate, endDate]);
    const popularSubjectsRaw = popularSubjectsResult[0];

    // Convert avg_score to numbers
    const popularSubjects = popularSubjectsRaw.map(subj => ({
      ...subj,
      avg_score: parseFloat(subj.avg_score) || 0
    }));

    // Export to Excel if requested
    if (exportExcel) {
      const wb = XLSX.utils.book_new();
      
      // Summary sheet
      const summaryData = [
        ['Metrik', 'Nilai'],
        ['Total Ujian', summary.total_exams],
        ['Total Materi', summary.total_materials],
        ['Total Tugas', summary.total_assignments],
        ['Total Percobaan Ujian', summary.total_attempts],
        ['Rata-rata Nilai', summary.avg_score.toFixed(2)],
        ['Tingkat Kelulusan (%)', summary.pass_rate],
        ['Total Pembacaan Materi', summary.total_material_reads],
        ['Rata-rata Pembacaan per Materi', summary.avg_reads_per_material.toFixed(2)],
        ['Total Pengumpulan Tugas', summary.total_submissions],
        ['Tingkat Pengumpulan Tugas (%)', summary.submission_rate],
        ['Partisipasi Siswa (%)', summary.student_participation]
      ];
      const summaryWs = XLSX.utils.aoa_to_sheet(summaryData);
      XLSX.utils.book_append_sheet(wb, summaryWs, 'Ringkasan');

      // Active teachers sheet
      const teachersData = [
        ['Ranking', 'Nama Guru', 'Total Ujian', 'Total Materi', 'Total Tugas', 'Skor Aktivitas'],
        ...activeTeachers.map((teacher, index) => [
          index + 1,
          teacher.full_name,
          teacher.total_exams,
          teacher.total_materials,
          teacher.total_assignments,
          teacher.activity_score
        ])
      ];
      const teachersWs = XLSX.utils.aoa_to_sheet(teachersData);
      XLSX.utils.book_append_sheet(wb, teachersWs, 'Guru Teraktif');

      // Active students sheet
      const studentsData = [
        ['Ranking', 'Nama Siswa', 'Kelas', 'Total Ujian', 'Total Tugas', 'Skor Aktivitas'],
        ...activeStudents.map((student, index) => [
          index + 1,
          student.full_name,
          student.class_name || 'Tanpa Kelas',
          student.total_attempts,
          student.total_submissions,
          student.activity_score
        ])
      ];
      const studentsWs = XLSX.utils.aoa_to_sheet(studentsData);
      XLSX.utils.book_append_sheet(wb, studentsWs, 'Siswa Teraktif');

      // Active classes sheet
      const classesData = [
        ['Ranking', 'Nama Kelas', 'Total Siswa', 'Total Ujian', 'Total Tugas', 'Total Baca Materi', 'Total Aktivitas', 'Rata-rata Nilai', 'Partisipasi (%)'],
        ...activeClasses.map((classData, index) => [
          index + 1,
          classData.class_name,
          classData.total_students,
          classData.total_exams,
          classData.total_assignments,
          classData.total_material_reads,
          classData.total_activities,
          classData.avg_score.toFixed(2),
          classData.participation_rate
        ])
      ];
      const classesWs = XLSX.utils.aoa_to_sheet(classesData);
      XLSX.utils.book_append_sheet(wb, classesWs, 'Kelas Teraktif');

      // Popular subjects sheet
      const subjectsData = [
        ['Ranking', 'Mata Pelajaran', 'Total Ujian', 'Total Materi', 'Total Percobaan', 'Rata-rata Nilai'],
        ...popularSubjects.map((subject, index) => [
          index + 1,
          subject.subject_name,
          subject.total_exams,
          subject.total_materials,
          subject.total_attempts,
          subject.avg_score.toFixed(2)
        ])
      ];
      const subjectsWs = XLSX.utils.aoa_to_sheet(subjectsData);
      XLSX.utils.book_append_sheet(wb, subjectsWs, 'Mata Pelajaran Populer');

      // Generate buffer and send file
      const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
      const filename = `Rekap_LMS_${startDate}_${endDate}_${Date.now()}.xlsx`;
      
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      return res.send(buffer);
    }

    res.render('admin/reports', {
      title: 'Rekap Penggunaan LMS',
      filters,
      summary,
      activeTeachers,
      activeStudents,
      activeClasses,
      popularSubjects
    });

  } catch (error) {
    console.error('Error generating reports:', error);
    console.error('Error stack:', error.stack);
    console.error('Error details:', {
      message: error.message,
      name: error.name,
      code: error.code
    });
    req.flash('error', 'Gagal memuat laporan rekap: ' + error.message);
    res.redirect('/admin');
  }
});

// ===== CLASSES =====
router.get('/classes', async (req, res) => {
  try {
  const page = parseInt(req.query.page) || 1;
  const limit = parseInt(req.query.limit) || 10;
  const offset = (page - 1) * limit;
  const search = req.query.search || '';

  let whereClause = '';
  let queryParams = [];

  if (search) {
    queryParams.push(`%${search}%`);
    whereClause = `WHERE code ILIKE $${queryParams.length} OR name ILIKE $${queryParams.length}`;
  }

  const countResult = await pool.query(
    `SELECT COUNT(*) as total FROM classes ${whereClause}`,
    queryParams
  );
  const total = countResult[0][0].total;

  const classesResult = await pool.query(
    `SELECT * FROM classes ${whereClause} ORDER BY ${CLASS_ORDER_SQL} LIMIT $${queryParams.length + 1} OFFSET $${queryParams.length + 2}`,
    [...queryParams, limit, offset]
  );
  const classes = classesResult[0];

  const totalPages = Math.ceil(total / limit);

  const [teachers] = await pq(
    `SELECT id, username, full_name FROM users WHERE role = 'TEACHER' AND is_active = true ORDER BY full_name ASC`
  );

  res.render('admin/classes', { 
    title: 'Kelola Kelas', 
    classes,
    teachers,
    pagination: {
      page,
      limit,
      total,
      totalPages
    },
    filters: {
      search
    }
  });
  } catch (e) {
    console.error('[CLASSES] Error:', e.message);
    req.flash('error', 'Gagal memuat data kelas: ' + e.message);
    res.redirect('/admin');
  }
});

// Download classes as Excel
router.get('/classes/download', async (req, res) => {
  try {
    const [classes] = await pq(`SELECT code, name FROM classes ORDER BY ${CLASS_ORDER_SQL};`);
    
    const data = classes.map(c => ({
      'code': c.code,
      'name': c.name
    }));
    
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet(data);
    ws['!cols'] = [{ wch: 20 }, { wch: 40 }];
    XLSX.utils.book_append_sheet(wb, ws, 'Kelas');
    
    const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Disposition', `attachment; filename="data_kelas_${Date.now()}.xlsx"`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buffer);
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal mengunduh data kelas.');
    res.redirect('/admin/classes');
  }
});

router.get('/classes/import', async (req, res) => {
  res.render('admin/classes_import', { title: 'Import Masal Kelas' });
});

router.post('/classes/import/preview', uploadImport.single('file'), async (req, res) => {
  const file = req.file;
  if (!file) {
    req.flash('error', 'File import belum dipilih.');
    return res.redirect('/admin/classes/import');
  }

  try {
    const wb = XLSX.readFile(file.path, { cellDates: true });
    const sheetName = wb.SheetNames[0];
    const ws = wb.Sheets[sheetName];
    const rows = XLSX.utils.sheet_to_json(ws, { defval: '' });

    if (!rows.length) {
      req.flash('error', 'File kosong / tidak ada data.');
      return res.redirect('/admin/classes/import');
    }

    const [existing] = await pq(`SELECT code FROM classes;`);
    const existingCodesSet = new Set((existing || []).map((x) => x.code));

    const { preview, errors } = buildCodeNameImportPreview(rows, existingCodesSet);
    const importId = nanoid(12);

    req.session.classImportPreview = { importId, preview, errors, createdAt: Date.now() };
    try {
      fs.unlinkSync(file.path);
    } catch (_) {}

    return res.render('admin/classes_import_preview', {
      title: 'Preview Import Kelas',
      importId,
      preview,
      errors
    });
  } catch (e) {
    console.error(e);
    try {
      fs.unlinkSync(file.path);
    } catch (_) {}
    req.flash('error', 'Gagal membaca file. Pastikan format Excel/CSV sesuai template.');
    return res.redirect('/admin/classes/import');
  }
});

router.get('/classes/import/errors.csv', async (req, res) => {
  const sess = req.session.classImportPreview;
  if (!sess || !Array.isArray(sess.errors)) return res.status(404).send('Tidak ada data error.');

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="import_kelas_errors.csv"');
  res.write('row_no,reasons\n');
  for (const e of sess.errors) {
    const reasons = (e.reasons || []).join(' | ').replace(/\r?\n/g, ' ').replace(/"/g, '""');
    res.write(`${e.rowNo},"${reasons}"\n`);
  }
  res.end();
});

router.post('/classes/import/commit', async (req, res) => {
  const { importId } = req.body;
  const sess = req.session.classImportPreview;

  if (!sess || sess.importId !== importId) {
    req.flash('error', 'Sesi preview tidak valid / sudah kedaluwarsa. Silakan upload ulang.');
    return res.redirect('/admin/classes/import');
  }

  const items = Array.isArray(sess.preview) ? sess.preview : [];
  if (!items.length) {
    req.flash('error', 'Tidak ada data valid untuk di-import (periksa error).');
    return res.redirect('/admin/classes/import');
  }

  const client = await pool.getConnection();
  let inserted = 0;
  let updated = 0;
  try {
    // begin (no-transaction);
    for (const it of items) {
      await pool.query(
        `INSERT INTO classes (code, name) VALUES ($1,$2)
         ON CONFLICT (code) DO UPDATE SET name=EXCLUDED.name`,
        [it.code, it.name]
      );
      if (it.action === 'UPDATE') updated += 1;
      else inserted += 1;
    }
    // commit done (no-transaction);
  } catch (e) {
    // rollback done (no-transaction);
    console.error(e);
    req.flash('error', 'Gagal commit import kelas. Coba ulangi / pecah file.');
    return res.redirect('/admin/classes/import');
  } finally {
    // release (no-transaction);
  }

  req.session.classImportPreview = null;
  req.flash('success', `Import kelas berhasil. Insert: ${inserted}, Update: ${updated}.`);
  return res.redirect('/admin/classes');
});

router.post('/classes', async (req, res) => {
  const { code, name } = req.body;
  try {
    await pool.query(`INSERT INTO classes (code, name) VALUES ($1,$2)`, [code, name]);
    req.flash('success', 'Kelas ditambahkan.');
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal menambahkan kelas (mungkin kode sudah ada).');
  }
  res.redirect('/admin/classes');
});

router.post('/classes/:id/update', async (req, res) => {
  const { code, name } = req.body;
  try {
    await pool.query(`UPDATE classes SET code=$1, name=$2 WHERE id=$3`, [code, name, req.params.id]);
    req.flash('success', 'Kelas diperbarui.');
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal memperbarui kelas (mungkin kode sudah dipakai).');
  }
  res.redirect('/admin/classes');
});

// JSON endpoint untuk modal edit kelas (AJAX)
router.get('/classes/:id/json', async (req, res) => {
  try {
    const result = await pool.query(`SELECT id, code, name FROM classes WHERE id=$1 LIMIT 1`, [req.params.id]);
    const item = result[0] && result[0][0];
    if (!item) return res.status(404).json({ ok: false, message: 'Kelas tidak ditemukan.' });
    return res.json({ ok: true, item });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ ok: false, message: 'Gagal memuat data kelas.' });
  }
});

// Update via AJAX untuk modal edit kelas
router.post('/classes/:id/ajax-update', async (req, res) => {
  const { code, name } = req.body || {};
  try {
    await pool.query(`UPDATE classes SET code=$1, name=$2 WHERE id=$3`, [
      String(code || '').trim(),
      String(name || '').trim(),
      req.params.id
    ]);
    const result = await pool.query(`SELECT id, code, name FROM classes WHERE id=$1 LIMIT 1`, [req.params.id]);
    return res.json({ ok: true, item: result[0] && result[0][0] });
  } catch (e) {
    console.error(e);
    if (e.code === '23505') {
      return res.status(409).json({ ok: false, message: 'Kode kelas sudah dipakai.' });
    }
    return res.status(500).json({ ok: false, message: 'Gagal menyimpan perubahan kelas.' });
  }
});

// POST /admin/classes/:id/homeroom - update wali kelas
router.post('/classes/:id/homeroom', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) {
    req.flash('error', 'ID kelas tidak valid.');
    return res.redirect('/admin/classes');
  }
  const { homeroom_teacher_name, homeroom_teacher_nip } = req.body;
  const name = homeroom_teacher_name ? homeroom_teacher_name.trim() : null;
  const nip  = homeroom_teacher_nip  ? homeroom_teacher_nip.trim()  : null;
  try {
    await pq(
      `UPDATE classes SET homeroom_teacher_name = $1, homeroom_teacher_nip = $2 WHERE id = $3`,
      [name || null, nip || null, id]
    );
    req.flash('success', 'Wali kelas berhasil diperbarui.');
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal memperbarui wali kelas.');
  }
  res.redirect('/admin/classes');
});

router.delete('/classes/:id', async (req, res) => {
  const id = req.params.id;
  try {
    await pool.query(`UPDATE users SET class_id = NULL WHERE class_id = $1`, [id]);
    await pool.query(`UPDATE assignments SET class_id = NULL WHERE class_id = $1`, [id]);
    await pool.query(`UPDATE exams SET class_id = NULL WHERE class_id = $1`, [id]);
    await pool.query(`UPDATE materials SET class_id = NULL WHERE class_id = $1`, [id]);
    await pool.query(`UPDATE live_classes SET class_id = NULL WHERE class_id = $1`, [id]);
    await pool.query(`UPDATE notifications SET class_id = NULL WHERE class_id = $1`, [id]);
    await pool.query(`DELETE FROM exam_classes WHERE class_id = $1`, [id]);
    await pool.query(`DELETE FROM assignment_classes WHERE class_id = $1`, [id]);
    await pool.query(`DELETE FROM classes WHERE id = $1`, [id]);
    req.flash('success', 'Kelas dihapus.');
  } catch (e) {
    console.error('Delete class error:', e.message, e.code);
    req.flash('error', 'Gagal menghapus kelas.');
  }
  res.redirect('/admin/classes');
});

// Bulk delete classes
router.post('/classes/bulk-delete', async (req, res) => {
  let class_ids = req.body.class_ids;
  
  if (typeof class_ids === 'string') {
    try {
      class_ids = JSON.parse(class_ids);
    } catch (e) {
      req.flash('error', 'Format data tidak valid.');
      return res.redirect('/admin/classes');
    }
  }
  
  if (!class_ids || !Array.isArray(class_ids) || class_ids.length === 0) {
    req.flash('error', 'Tidak ada kelas yang dipilih untuk dihapus.');
    return res.redirect('/admin/classes');
  }

  const validIds = class_ids.map(id => parseInt(id)).filter(id => !isNaN(id) && id > 0);
  
  if (validIds.length === 0) {
    req.flash('error', 'Tidak ada ID kelas yang valid.');
    return res.redirect('/admin/classes');
  }

  try {
    const placeholders = validIds.map((_, i) => `$${i + 1}`).join(',');
    
    // Helper - abaikan error (tabel tidak ada, kolom tidak ada, dll)
    const safe = async (sql) => {
      try { await pool.query(sql, validIds); } catch(err) {
        console.log('[delete-classes] skip:', err.message.substring(0, 100));
      }
    };

    // NULL-kan semua FK yang allow NULL
    await safe(`UPDATE users SET class_id = NULL WHERE class_id IN (${placeholders})`);
    await safe(`UPDATE assignments SET class_id = NULL WHERE class_id IN (${placeholders})`);
    await safe(`UPDATE exams SET class_id = NULL WHERE class_id IN (${placeholders})`);
    await safe(`UPDATE materials SET class_id = NULL WHERE class_id IN (${placeholders})`);
    await safe(`UPDATE live_classes SET class_id = NULL WHERE class_id IN (${placeholders})`);
    await safe(`UPDATE notifications SET class_id = NULL WHERE class_id IN (${placeholders})`);
    
    // Hapus tabel junction
    await safe(`DELETE FROM exam_classes WHERE class_id IN (${placeholders})`);
    await safe(`DELETE FROM assignment_classes WHERE class_id IN (${placeholders})`);
    await safe(`DELETE FROM material_classes WHERE class_id IN (${placeholders})`);
    
    // Hapus kelas
    const result = await pool.query(`DELETE FROM classes WHERE id IN (${placeholders})`, validIds);
    const deleted = result.affectedRows || 0;
    
    req.flash('success', `Berhasil menghapus ${deleted} kelas dan data terkait.`);
  } catch (e) {
    console.error('Bulk delete classes error:', e.message, e.code, e.detail);
    req.flash('error', 'Gagal menghapus kelas. Terjadi kesalahan pada database.');
  }
  
  res.redirect('/admin/classes');
});

// ===== SUBJECTS =====
router.get('/subjects', async (req, res) => {
  const page = parseInt(req.query.page) || 1;
  const limit = parseInt(req.query.limit) || 10;
  const offset = (page - 1) * limit;
  const search = req.query.search || '';

  let whereClause = '';
  let queryParams = [];
  
  if (search) {
    queryParams.push(`%${search}%`);
    whereClause = `WHERE code ILIKE $${queryParams.length} OR name ILIKE $${queryParams.length}`;
  }

  const subjectCountResult = await pool.query(
    `SELECT COUNT(*) as total FROM subjects ${whereClause}`,
    queryParams
  );
  const total = subjectCountResult[0][0].total;

  const subjectsResult = await pool.query(
    `SELECT s.*, COUNT(e.id) AS exam_count
     FROM subjects s
     LEFT JOIN exams e ON e.subject_id = s.id
     ${whereClause}
     GROUP BY s.id
     ORDER BY s.name ASC LIMIT $${queryParams.length + 1} OFFSET $${queryParams.length + 2}`,
    [...queryParams, limit, offset]
  );
  const subjects = subjectsResult[0];

  const totalPages = Math.ceil(total / limit);

  res.render('admin/subjects', { 
    title: 'Kelola Mapel', 
    subjects,
    pagination: {
      page,
      limit,
      total,
      totalPages
    },
    filters: {
      search
    }
  });
});

// Download subjects as Excel
router.get('/subjects/download', async (req, res) => {
  try {
    const [subjects] = await pq(`SELECT code, name FROM subjects ORDER BY name ASC;`);
    
    const data = subjects.map(s => ({
      'code': s.code,
      'name': s.name
    }));
    
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet(data);
    ws['!cols'] = [{ wch: 20 }, { wch: 50 }];
    XLSX.utils.book_append_sheet(wb, ws, 'Mata Pelajaran');
    
    const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Disposition', `attachment; filename="data_mata_pelajaran_${Date.now()}.xlsx"`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buffer);
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal mengunduh data mata pelajaran.');
    res.redirect('/admin/subjects');
  }
});

router.get('/subjects/import', async (req, res) => {
  res.render('admin/subjects_import', { title: 'Import Masal Mapel' });
});

router.post('/subjects/import/preview', uploadImport.single('file'), async (req, res) => {
  const file = req.file;
  if (!file) {
    req.flash('error', 'File import belum dipilih.');
    return res.redirect('/admin/subjects/import');
  }

  try {
    const wb = XLSX.readFile(file.path, { cellDates: true });
    const sheetName = wb.SheetNames[0];
    const ws = wb.Sheets[sheetName];
    const rows = XLSX.utils.sheet_to_json(ws, { defval: '' });

    if (!rows.length) {
      req.flash('error', 'File kosong / tidak ada data.');
      return res.redirect('/admin/subjects/import');
    }

    const [existing] = await pq(`SELECT code FROM subjects;`);
    const existingCodesSet = new Set((existing || []).map((x) => x.code));

    const { preview, errors } = buildCodeNameImportPreview(rows, existingCodesSet);
    const importId = nanoid(12);

    req.session.subjectImportPreview = { importId, preview, errors, createdAt: Date.now() };
    try {
      fs.unlinkSync(file.path);
    } catch (_) {}

    return res.render('admin/subjects_import_preview', {
      title: 'Preview Import Mapel',
      importId,
      preview,
      errors
    });
  } catch (e) {
    console.error(e);
    try {
      fs.unlinkSync(file.path);
    } catch (_) {}
    req.flash('error', 'Gagal membaca file. Pastikan format Excel/CSV sesuai template.');
    return res.redirect('/admin/subjects/import');
  }
});

router.get('/subjects/import/errors.csv', async (req, res) => {
  const sess = req.session.subjectImportPreview;
  if (!sess || !Array.isArray(sess.errors)) return res.status(404).send('Tidak ada data error.');

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="import_mapel_errors.csv"');
  res.write('row_no,reasons\n');
  for (const e of sess.errors) {
    const reasons = (e.reasons || []).join(' | ').replace(/\r?\n/g, ' ').replace(/"/g, '""');
    res.write(`${e.rowNo},"${reasons}"\n`);
  }
  res.end();
});

router.post('/subjects/import/commit', async (req, res) => {
  const { importId } = req.body;
  const sess = req.session.subjectImportPreview;

  if (!sess || sess.importId !== importId) {
    req.flash('error', 'Sesi preview tidak valid / sudah kedaluwarsa. Silakan upload ulang.');
    return res.redirect('/admin/subjects/import');
  }

  const items = Array.isArray(sess.preview) ? sess.preview : [];
  if (!items.length) {
    req.flash('error', 'Tidak ada data valid untuk di-import (periksa error).');
    return res.redirect('/admin/subjects/import');
  }

  const client = await pool.getConnection();
  let inserted = 0;
  let updated = 0;
  try {
    // begin (no-transaction);
    for (const it of items) {
      await pool.query(
        `INSERT INTO subjects (code, name) VALUES ($1,$2)
         ON CONFLICT (code) DO UPDATE SET name=EXCLUDED.name`,
        [it.code, it.name]
      );
      if (it.action === 'UPDATE') updated += 1;
      else inserted += 1;
    }
    // commit done (no-transaction);
  } catch (e) {
    // rollback done (no-transaction);
    console.error(e);
    req.flash('error', 'Gagal commit import mapel. Coba ulangi / pecah file.');
    return res.redirect('/admin/subjects/import');
  } finally {
    // release (no-transaction);
  }

  req.session.subjectImportPreview = null;
  req.flash('success', `Import mapel berhasil. Insert: ${inserted}, Update: ${updated}.`);
  return res.redirect('/admin/subjects');
});

router.post('/subjects', async (req, res) => {
  const { code, name } = req.body;
  try {
    await pool.query(`INSERT INTO subjects (code, name) VALUES ($1,$2)`, [code, name]);
    req.flash('success', 'Mapel ditambahkan.');
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal menambahkan mapel (mungkin kode sudah ada).');
  }
  res.redirect('/admin/subjects');
});

router.post('/subjects/:id/update', async (req, res) => {
  const { code, name } = req.body;
  try {
    await pool.query(`UPDATE subjects SET code=$1, name=$2 WHERE id=$3`, [code, name, req.params.id]);
    req.flash('success', 'Mapel diperbarui.');
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal memperbarui mapel (mungkin kode sudah dipakai).');
  }
  res.redirect('/admin/subjects');
});

// JSON endpoint untuk modal edit mapel (AJAX)
router.get('/subjects/:id/json', async (req, res) => {
  try {
    const result = await pool.query(`SELECT id, code, name FROM subjects WHERE id=$1 LIMIT 1`, [req.params.id]);
    const item = result[0] && result[0][0];
    if (!item) return res.status(404).json({ ok: false, message: 'Mapel tidak ditemukan.' });
    return res.json({ ok: true, item });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ ok: false, message: 'Gagal memuat data mapel.' });
  }
});

// Update via AJAX untuk modal edit mapel
router.post('/subjects/:id/ajax-update', async (req, res) => {
  const { code, name } = req.body || {};
  try {
    await pool.query(`UPDATE subjects SET code=$1, name=$2 WHERE id=$3`, [
      String(code || '').trim(),
      String(name || '').trim(),
      req.params.id
    ]);
    const result = await pool.query(`SELECT id, code, name FROM subjects WHERE id=$1 LIMIT 1`, [req.params.id]);
    return res.json({ ok: true, item: result[0] && result[0][0] });
  } catch (e) {
    console.error(e);
    if (e.code === '23505') {
      return res.status(409).json({ ok: false, message: 'Kode mapel sudah dipakai.' });
    }
    return res.status(500).json({ ok: false, message: 'Gagal menyimpan perubahan mapel.' });
  }
});

// ===== TEACHERS =====
router.get('/teachers', async (req, res) => {
  const search = (req.query.search || '').trim();
  let query = `SELECT u.id, u.username, u.full_name, u.role, u.is_active, u.created_at,
            COUNT(DISTINCT e.id) AS jumlah_mapel
     FROM users u
     LEFT JOIN exams e ON e.teacher_id = u.id
     WHERE u.role='TEACHER'`;
  const params = [];
  if (search) {
    params.push(`%${search}%`);
    query += ` AND (u.full_name ILIKE $${params.length} OR u.username ILIKE $${params.length})`;
  }
  query += ` GROUP BY u.id ORDER BY u.full_name ASC`;
  const [teachers] = await pq(query, params);
  res.render('admin/teachers', { title: 'Kelola Guru', teachers, search });
});

// Download teachers as Excel
router.get('/teachers/download', async (req, res) => {
  try {
    const [teachers] = await pq(
      `SELECT username, full_name, plain_password FROM users WHERE role='TEACHER' ORDER BY full_name ASC;`
    );
    
    const data = teachers.map(t => ({
      'username': t.username,
      'full_name': t.full_name,
      // Gunakan plain_password jika ada, fallback ke username (default saat import)
      'password': t.plain_password || t.username
    }));
    
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet(data);
    ws['!cols'] = [{ wch: 30 }, { wch: 40 }, { wch: 20 }];
    XLSX.utils.book_append_sheet(wb, ws, 'Guru');
    
    const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Disposition', `attachment; filename="data_guru_${Date.now()}.xlsx"`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buffer);
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal mengunduh data guru.');
    res.redirect('/admin/teachers');
  }
});

router.post('/teachers', async (req, res) => {
  const { username, full_name, password } = req.body;
  try {
    const password_hash = await bcrypt.hash(password || '123456', 10);
    await pool.query(
      `INSERT INTO users (username, full_name, role, class_id, password_hash, is_active)
       VALUES ($1,$2,'TEACHER',NULL,$3,true)`,
      [username, full_name, password_hash]
    );
    req.flash('success', 'Guru ditambahkan.');
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal menambahkan guru (mungkin username sudah ada).');
  }
  res.redirect('/admin/teachers');
});

router.post('/teachers/:id/update', async (req, res) => {
  const { username, full_name, is_active, password } = req.body;
  try {
    const plain = String(password || '').trim();
    if (plain) {
      const password_hash = await bcrypt.hash(plain, 10);
      await pool.query(
        `UPDATE users SET username=$1, full_name=$2, is_active=$3, password_hash=$4, plain_password=$5
         WHERE id=$6 AND role='TEACHER'`,
        [username, full_name, Boolean(Number(is_active)), password_hash, plain, req.params.id]
      );
    } else {
      await pool.query(
        `UPDATE users SET username=$1, full_name=$2, is_active=$3 WHERE id=$4 AND role='TEACHER'`,
        [username, full_name, Boolean(Number(is_active)), req.params.id]
      );
    }
    req.flash('success', 'Data guru diperbarui.');
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal memperbarui guru (mungkin username sudah dipakai).');
  }
  res.redirect('/admin/teachers');
});

// JSON endpoint untuk modal edit guru (AJAX)
router.get('/teachers/:id/json', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, username, full_name, is_active FROM users WHERE id=$1 AND role='TEACHER' LIMIT 1`,
      [req.params.id]
    );
    const item = result[0] && result[0][0];
    if (!item) return res.status(404).json({ ok: false, message: 'Guru tidak ditemukan.' });
    return res.json({ ok: true, item });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ ok: false, message: 'Gagal memuat data guru.' });
  }
});

// Update via AJAX untuk modal edit guru
router.post('/teachers/:id/ajax-update', async (req, res) => {
  const { username, full_name, is_active, new_password } = req.body || {};
  try {
    const plainPwd = new_password && String(new_password).trim().length > 0 ? String(new_password).trim() : null;

    if (plainPwd) {
      const password_hash = await bcrypt.hash(plainPwd, 10);
      await pool.query(
        `UPDATE users SET username=$1, full_name=$2, is_active=$3, password_hash=$4, plain_password=$5
         WHERE id=$6 AND role='TEACHER'`,
        [String(username || '').trim(), String(full_name || '').trim(),
         String(is_active) === '1' || is_active === true,
         password_hash, plainPwd, req.params.id]
      );
    } else {
      await pool.query(
        `UPDATE users SET username=$1, full_name=$2, is_active=$3 WHERE id=$4 AND role='TEACHER'`,
        [String(username || '').trim(), String(full_name || '').trim(),
         String(is_active) === '1' || is_active === true,
         req.params.id]
      );
    }

    const result = await pool.query(
      `SELECT id, username, full_name, is_active FROM users WHERE id=$1 AND role='TEACHER' LIMIT 1`,
      [req.params.id]
    );
    return res.json({ ok: true, item: result[0] && result[0][0] });
  } catch (e) {
    console.error(e);
    if (e.code === '23505') {
      return res.status(409).json({ ok: false, message: 'Username sudah dipakai pengguna lain.' });
    }
    return res.status(500).json({ ok: false, message: 'Gagal menyimpan perubahan guru.' });
  }
});

router.post('/teachers/:id/reset', async (req, res) => {
  try {
    const plain = String(req.body.new_password || '123456').trim();
    const password_hash = await bcrypt.hash(plain, 10);
    await pool.query(
      `UPDATE users SET password_hash=$1, plain_password=$2 WHERE id=$3 AND role='TEACHER'`,
      [password_hash, plain, req.params.id]
    );
    req.flash('success', 'Password guru direset.');
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal reset password.');
  }
  res.redirect('/admin/teachers');
});

router.post('/teachers/:id/toggle', async (req, res) => {
  try {
    const result = await pool.query(
      `UPDATE users SET is_active = NOT is_active WHERE id=$1 AND role='TEACHER' RETURNING id, is_active`,
      [req.params.id]
    );
    const user = result[0] && result[0][0];
    return res.json({ success: true, is_active: user.is_active });
  } catch (e) {
    console.error(e);
    return res.json({ success: false, message: 'Gagal memperbarui status.' });
  }
});

router.delete('/teachers/:id', async (req, res) => {
  try {
    await pool.query(`DELETE FROM users WHERE id=$1 AND role='TEACHER'`, [req.params.id]);
    req.flash('success', 'Guru dihapus.');
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal menghapus guru.');
  }
  res.redirect('/admin/teachers');
});

router.post('/teachers/:id/delete', async (req, res) => {
  try {
    await pool.query(`DELETE FROM users WHERE id=$1 AND role='TEACHER'`, [req.params.id]);
    req.flash('success', 'Guru berhasil dihapus.');
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal menghapus guru.');
  }
  res.redirect('/admin/teachers');
});

router.get('/teachers/import', async (req, res) => {
  res.render('admin/teachers_import', { title: 'Import Masal Guru' });
});

router.post('/teachers/import/preview', uploadImport.single('file'), async (req, res) => {
  const file = req.file;
  if (!file) {
    req.flash('error', 'File import belum dipilih.');
    return res.redirect('/admin/teachers/import');
  }

  try {
    const wb = XLSX.readFile(file.path, { cellDates: true });
    const sheetName = wb.SheetNames[0];
    const ws = wb.Sheets[sheetName];
    const rows = XLSX.utils.sheet_to_json(ws, { defval: '' });

    if (!rows.length) {
      req.flash('error', 'File kosong / tidak ada data.');
      return res.redirect('/admin/teachers/import');
    }

    const usernames = rows
      .map((r) => String(pickRowValue(r, ['username', 'user', 'nip', 'nuptk', 'email'])).trim())
      .filter(Boolean);
    const uniq = Array.from(new Set(usernames));
    let existingUsernamesSet = new Set();
    if (uniq.length) {
      const placeholders = uniq.map(() => '?').join(',');
      const [exists] = await pq(`SELECT username FROM users WHERE username IN (${placeholders});`, uniq);
      existingUsernamesSet = new Set((exists || []).map((x) => x.username));
    }

    const { preview, errors } = buildTeacherImportPreview(rows, existingUsernamesSet);
    const importId = nanoid(12);
    req.session.teacherImportPreview = { importId, preview, errors, createdAt: Date.now() };

    try {
      fs.unlinkSync(file.path);
    } catch (_) {}

    return res.render('admin/teachers_import_preview', {
      title: 'Preview Import Guru',
      importId,
      preview,
      errors
    });
  } catch (e) {
    console.error(e);
    try {
      fs.unlinkSync(file.path);
    } catch (_) {}
    req.flash('error', 'Gagal membaca file. Pastikan format Excel/CSV sesuai template.');
    return res.redirect('/admin/teachers/import');
  }
});

router.get('/teachers/import/errors.csv', async (req, res) => {
  const sess = req.session.teacherImportPreview;
  if (!sess || !Array.isArray(sess.errors)) return res.status(404).send('Tidak ada data error.');

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="import_guru_errors.csv"');
  res.write('row_no,reasons\n');
  for (const e of sess.errors) {
    const reasons = (e.reasons || []).join(' | ').replace(/\r?\n/g, ' ').replace(/"/g, '""');
    res.write(`${e.rowNo},"${reasons}"\n`);
  }
  res.end();
});

router.post('/teachers/import/commit', async (req, res) => {
  const { importId } = req.body;
  const sess = req.session.teacherImportPreview;

  if (!sess || sess.importId !== importId) {
    req.flash('error', 'Sesi preview tidak valid / sudah kedaluwarsa. Silakan upload ulang.');
    return res.redirect('/admin/teachers/import');
  }

  const items = Array.isArray(sess.preview) ? sess.preview : [];
  if (!items.length) {
    req.flash('error', 'Tidak ada data valid untuk di-import (periksa error).');
    return res.redirect('/admin/teachers/import');
  }

  const client = await pool.getConnection();
  let inserted = 0;
  let updated = 0;
  try {
    // begin (no-transaction);
    for (const it of items) {
      const pwd = String(it.password || '').trim();
      const plainPwd = pwd || it.username;
      const password_hash = await bcrypt.hash(plainPwd, 10);
      const setPassword = pwd ? true : false;

      await pool.query(
        `INSERT INTO users (username, full_name, role, class_id, password_hash, plain_password, is_active)
         VALUES ($1,$2,'TEACHER',NULL,$3,$4,true)
         ON CONFLICT (username) DO UPDATE SET
           full_name=EXCLUDED.full_name,
           role='TEACHER',
           class_id=NULL,
           is_active=true,
           password_hash=CASE WHEN $5 THEN EXCLUDED.password_hash ELSE users.password_hash END,
           plain_password=CASE WHEN $5 THEN EXCLUDED.plain_password ELSE users.plain_password END`,
        [it.username, it.full_name, password_hash, plainPwd, setPassword]
      );

      if (it.action === 'UPDATE') updated += 1;
      else inserted += 1;
    }
    // commit done (no-transaction);
  } catch (e) {
    // rollback done (no-transaction);
    console.error(e);
    req.flash('error', 'Gagal commit import guru. Coba ulangi / pecah file.');
    return res.redirect('/admin/teachers/import');
  } finally {
    // release (no-transaction);
  }

  req.session.teacherImportPreview = null;
  req.flash('success', `Import guru berhasil. Insert: ${inserted}, Update: ${updated}.`);
  return res.redirect('/admin/teachers');
});

router.delete('/subjects/:id', async (req, res) => {
  try {
    const id = req.params.id;

    // Cek apakah masih ada data terkait
    const [examCount] = await pool.query(
      `SELECT COUNT(*) AS cnt FROM exams WHERE subject_id=$1`, [id]
    );
    const [matCount] = await pool.query(
      `SELECT COUNT(*) AS cnt FROM materials WHERE subject_id=$1`, [id]
    );
    const [qbCount] = await pool.query(
      `SELECT COUNT(*) AS cnt FROM question_bank WHERE subject_id=$1`, [id]
    );

    const ujianAda = Number(examCount[0].cnt) > 0;
    const materiAda = Number(matCount[0].cnt) > 0;
    const soalAda = Number(qbCount[0].cnt) > 0;

    if (ujianAda || materiAda || soalAda) {
      const info = [];
      if (ujianAda) info.push(`${examCount[0].cnt} ujian`);
      if (materiAda) info.push(`${matCount[0].cnt} materi`);
      if (soalAda) info.push(`${qbCount[0].cnt} soal bank`);
      req.flash('error', `Mapel tidak bisa dihapus karena masih memiliki: ${info.join(', ')}. Hapus data tersebut terlebih dahulu.`);
      return res.redirect('/admin/subjects');
    }

    // Aman dihapus — tidak ada data terkait
    await pool.query(`DELETE FROM assignments WHERE subject_id=$1`, [id]);
    await pool.query(`DELETE FROM live_classes WHERE subject_id=$1`, [id]);
    await pool.query(`DELETE FROM subjects WHERE id=$1`, [id]);
    req.flash('success', 'Mapel berhasil dihapus.');
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal menghapus mapel: ' + e.message);
  }
  res.redirect('/admin/subjects');
});

// Bulk delete subjects
router.post('/subjects/bulk-delete', async (req, res) => {
  let subject_ids = req.body.subject_ids;
  
  if (typeof subject_ids === 'string') {
    try {
      subject_ids = JSON.parse(subject_ids);
    } catch (e) {
      req.flash('error', 'Format data tidak valid.');
      return res.redirect('/admin/subjects');
    }
  }
  
  if (!subject_ids || !Array.isArray(subject_ids) || subject_ids.length === 0) {
    req.flash('error', 'Tidak ada mata pelajaran yang dipilih untuk dihapus.');
    return res.redirect('/admin/subjects');
  }

  const validIds = subject_ids.map(id => parseInt(id)).filter(id => !isNaN(id) && id > 0);
  
  if (validIds.length === 0) {
    req.flash('error', 'Tidak ada ID mata pelajaran yang valid.');
    return res.redirect('/admin/subjects');
  }

  const client = await pool.getConnection();
  let deleted = 0;
  
  try {
    // begin (no-transaction);
    
    const placeholders = validIds.map((_, i) => `$${i + 1}`).join(',');
    
    // Delete related data
    await pool.query(`DELETE FROM exams WHERE subject_id IN (${placeholders})`, validIds);
    await pool.query(`DELETE FROM materials WHERE subject_id IN (${placeholders})`, validIds);
    await pool.query(`DELETE FROM question_bank WHERE subject_id IN (${placeholders})`, validIds);
    
    // Delete subjects
    const result = await pool.query(`DELETE FROM subjects WHERE id IN (${placeholders})`, validIds);
    deleted = result.affectedRows || 0;
    
    // commit done (no-transaction);
    req.flash('success', `Berhasil menghapus ${deleted} mata pelajaran dan data terkait.`);
  } catch (e) {
    // rollback done (no-transaction);
    console.error(e);
    req.flash('error', 'Gagal menghapus mata pelajaran. Terjadi kesalahan pada database.');
  } finally {
    // release (no-transaction);
  }
  
  res.redirect('/admin/subjects');
});

// ===== USERS =====
router.get('/users', async (req, res) => {
  const page = parseInt(req.query.page) || 1;
  const limit = parseInt(req.query.limit) || 10;
  const offset = (page - 1) * limit;
  const search = (req.query.search || '').trim();
  const roleFilter = (req.query.role || '').trim();
  const classFilter = (req.query.class || '').trim();
  const statusFilter = (req.query.status || '').trim();
  const sdmsFilter = (req.query.sdms_status || '').trim(); // 'ok' | 'missing' | 'inactive'

  const [classes] = await pq(`SELECT id, code, name FROM classes ORDER BY ${CLASS_ORDER_SQL};`);
  
  // Build WHERE clause - PostgreSQL style
  let whereConditions = [];
  let queryParams = [];
  
  if (search) {
    queryParams.push(`%${search}%`);
    whereConditions.push(`(u.username ILIKE $${queryParams.length} OR u.full_name ILIKE $${queryParams.length})`);
  }
  
  if (roleFilter) {
    queryParams.push(roleFilter);
    whereConditions.push(`u.role = $${queryParams.length}`);
  }
  
  if (classFilter) {
    queryParams.push(parseInt(classFilter));
    whereConditions.push(`u.class_id = $${queryParams.length}`);
  }
  
  if (statusFilter) {
    queryParams.push(statusFilter === 'active');
    whereConditions.push(`u.is_active = $${queryParams.length}`);
  }

  // Filter berdasarkan status SDMS (hanya berlaku untuk STUDENT)
  if (sdmsFilter === 'missing') {
    // Siswa yang NISN-nya tidak ada di sdms_siswa sama sekali
    whereConditions.push(`u.role = 'STUDENT' AND u.username NOT LIKE '%@%'
      AND NOT EXISTS (SELECT 1 FROM sdms_siswa ss WHERE ss.nisn = u.username OR ss.nis = u.username)`);
  } else if (sdmsFilter === 'inactive') {
    // Siswa yang ada di sdms_siswa tapi sudah dihapus/tidak aktif
    whereConditions.push(`u.role = 'STUDENT' AND u.username NOT LIKE '%@%'
      AND EXISTS (
        SELECT 1 FROM sdms_siswa ss
        WHERE (ss.nisn = u.username OR ss.nis = u.username)
          AND (ss.is_active = false OR LOWER(ss.status) IN ('tidak aktif','non aktif','lulus','keluar','pindah','mutasi'))
      )`);
  }
  
  const whereClause = whereConditions.length > 0 ? 'WHERE ' + whereConditions.join(' AND ') : '';

  // ADMIN (bukan SUPERADMIN) tidak boleh melihat akun SUPERADMIN
  const isSuperAdmin = req.session.user.role === 'SUPERADMIN';
  const superAdminFilter = !isSuperAdmin ? (whereClause ? ` AND u.role != 'SUPERADMIN'` : ` WHERE u.role != 'SUPERADMIN'`) : '';
  const whereClauseFinal = whereClause + superAdminFilter;
  
  // Get total count
  const userCountResult = await pool.query(
    `SELECT COUNT(*) as total FROM users u ${whereClauseFinal}`,
    queryParams
  );
  const total = userCountResult[0][0].total;
  
  // Get paginated users — sertakan sdms_status untuk indikator
  const usersResult = await pool.query(
    `SELECT u.id, u.username, u.full_name, u.role, u.is_active, u.class_id, u.sesi, c.name AS class_name,
            -- Deteksi status SDMS untuk siswa NISN plain
            CASE
              WHEN u.role != 'STUDENT' OR u.username LIKE '%@%' THEN NULL
              WHEN NOT EXISTS (SELECT 1 FROM sdms_siswa ss WHERE ss.nisn = u.username OR ss.nis = u.username)
                THEN 'missing'
              WHEN EXISTS (
                SELECT 1 FROM sdms_siswa ss
                WHERE (ss.nisn = u.username OR ss.nis = u.username)
                  AND (ss.is_active = false OR LOWER(ss.status) IN ('tidak aktif','non aktif','lulus','keluar','pindah','mutasi'))
              ) THEN 'inactive'
              ELSE 'ok'
            END AS sdms_status,
            -- Ambil status text dari sdms_siswa jika ada
            (SELECT ss.status FROM sdms_siswa ss
             WHERE (ss.nisn = u.username OR ss.nis = u.username)
             LIMIT 1) AS sdms_status_text
     FROM users u
     LEFT JOIN classes c ON c.id=u.class_id
     ${whereClauseFinal}
     ORDER BY
       CASE
         WHEN c.name ~* '^XII' THEN 3
         WHEN c.name ~* '^XI'  THEN 2
         WHEN c.name ~* '^X'   THEN 1
         ELSE 5
       END,
       regexp_replace(upper(COALESCE(c.name,'')), '^(XII|XI|X)\\s+', '') ASC,
       (regexp_match(c.name, '(\\d+)\\s*$'))[1]::int NULLS LAST,
       u.full_name ASC
     LIMIT $${queryParams.length + 1} OFFSET $${queryParams.length + 2}`,
    [...queryParams, limit, offset]
  );
  const users = usersResult[0];

  // Hitung jumlah siswa bermasalah (untuk badge di filter)
  let sdmsMissingCount = 0, sdmsInactiveCount = 0;
  try {
    const [[mc]] = await pq(`
      SELECT COUNT(*) AS c FROM users u
      WHERE u.role = 'STUDENT' AND u.is_active = true AND u.username NOT LIKE '%@%'
        AND NOT EXISTS (SELECT 1 FROM sdms_siswa ss WHERE ss.nisn = u.username OR ss.nis = u.username)
    `);
    sdmsMissingCount = Number(mc?.c || 0);

    const [[ic]] = await pq(`
      SELECT COUNT(*) AS c FROM users u
      WHERE u.role = 'STUDENT' AND u.is_active = true AND u.username NOT LIKE '%@%'
        AND EXISTS (
          SELECT 1 FROM sdms_siswa ss
          WHERE (ss.nisn = u.username OR ss.nis = u.username)
            AND (ss.is_active = false OR LOWER(ss.status) IN ('tidak aktif','non aktif','lulus','keluar','pindah','mutasi'))
        )
    `);
    sdmsInactiveCount = Number(ic?.c || 0);
  } catch (_) {}
  
  const totalPages = Math.ceil(total / limit);
  
  res.render('admin/users', { 
    title: 'Kelola Pengguna', 
    users, 
    classes,
    pagination: { page, limit, total, totalPages },
    filters: { search, role: roleFilter, class: classFilter, status: statusFilter, sdms_status: sdmsFilter },
    sdmsMissingCount,
    sdmsInactiveCount,
  });
});

// POST /admin/users/sync-nama-ayah — sync nama_ayah dari sdms_siswa ke users
router.post('/users/sync-nama-ayah', async (req, res) => {
  const isAjax = req.headers['x-requested-with'] === 'XMLHttpRequest';
  try {
    const result = await pool.query(`
      UPDATE users u
      SET nama_ayah = ss.nama_ayah, updated_at = NOW()
      FROM sdms_siswa ss
      WHERE (
        u.username = ss.nisn OR
        u.username = ss.nis  OR
        SPLIT_PART(u.username, '@', 1) = ss.nisn OR
        SPLIT_PART(u.username, '@', 1) = ss.nis
      )
        AND u.role = 'STUDENT'
        AND ss.nama_ayah IS NOT NULL
        AND ss.nama_ayah <> ''
      RETURNING u.id
    `);
    const count = result[0]?.length || 0;
    const msg = `${count} data nama orang tua berhasil disinkronkan ke LMS.`;
    if (isAjax) return res.json({ ok: true, message: msg, count });
    req.flash('success', msg);
  } catch (e) {
    console.error(e);
    if (isAjax) return res.json({ ok: false, message: 'Gagal sync: ' + e.message });
    req.flash('error', 'Gagal sync nama orang tua: ' + e.message);
  }
  res.redirect('/admin/users');
});

// POST /admin/users/bulk-deactivate-domain — nonaktifkan massal akun @domain
router.post('/users/bulk-deactivate-domain', async (req, res) => {
  const isAjax = req.headers['x-requested-with'] === 'XMLHttpRequest';
  const { domain_type } = isAjax ? req.body : req.body;
  try {
    let whereClause = '';
    if (domain_type === 'student_domain') {
      whereClause = `role = 'STUDENT' AND username LIKE '%@smkn1kras.sch.id'`;
    } else {
      whereClause = `username LIKE '%@%'`;
    }

    const result = await pool.query(
      `UPDATE users SET is_active = false, updated_at = NOW()
       WHERE ${whereClause} AND is_active = true
       RETURNING id, username`
    );
    const count = result[0]?.length || 0;
    const msg = count > 0
      ? `${count} akun @domain berhasil dinonaktifkan. Data ujian tetap aman.`
      : 'Tidak ada akun aktif yang perlu dinonaktifkan (mungkin sudah dinonaktifkan sebelumnya).';

    if (isAjax) return res.json({ ok: true, message: msg, count });
    req.flash('success', msg);
  } catch (e) {
    console.error(e);
    if (isAjax) return res.json({ ok: false, message: 'Gagal menonaktifkan akun: ' + e.message });
    req.flash('error', 'Gagal menonaktifkan akun: ' + e.message);
  }
  res.redirect('/admin/users');
});

// POST /admin/users/bulk-deactivate-sdms — nonaktifkan semua siswa yg tidak aktif di SDMS
router.post('/users/bulk-deactivate-sdms', async (req, res) => {
  const { type } = req.body; // 'missing' | 'inactive' | 'all'
  try {
    let condition = '';
    if (type === 'missing') {
      condition = `u.role = 'STUDENT' AND u.is_active = true AND u.username NOT LIKE '%@%'
        AND NOT EXISTS (SELECT 1 FROM sdms_siswa ss WHERE ss.nisn = u.username OR ss.nis = u.username)`;
    } else if (type === 'inactive') {
      condition = `u.role = 'STUDENT' AND u.is_active = true AND u.username NOT LIKE '%@%'
        AND EXISTS (
          SELECT 1 FROM sdms_siswa ss
          WHERE (ss.nisn = u.username OR ss.nis = u.username)
            AND (ss.is_active = false OR LOWER(ss.status) IN ('tidak aktif','non aktif','lulus','keluar','pindah','mutasi'))
        )`;
    } else {
      // all = missing + inactive
      condition = `u.role = 'STUDENT' AND u.is_active = true AND u.username NOT LIKE '%@%'
        AND (
          NOT EXISTS (SELECT 1 FROM sdms_siswa ss WHERE ss.nisn = u.username OR ss.nis = u.username)
          OR EXISTS (
            SELECT 1 FROM sdms_siswa ss
            WHERE (ss.nisn = u.username OR ss.nis = u.username)
              AND (ss.is_active = false OR LOWER(ss.status) IN ('tidak aktif','non aktif','lulus','keluar','pindah','mutasi'))
          )
        )`;
    }

    const result = await pool.query(
      `UPDATE users u SET is_active = false, updated_at = NOW()
       WHERE ${condition}
       RETURNING id`
    );
    const count = result[0]?.length || 0;
    req.flash('success', `${count} siswa berhasil dinonaktifkan berdasarkan status SDMS.`);
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal menonaktifkan siswa: ' + e.message);
  }
  res.redirect('/admin/users?role=STUDENT&sdms_status=' + (req.body.type || 'all'));
});

// Download users as Excel
router.get('/users/download', async (req, res) => {
  try {
    const { ids, role, class_id } = req.query;
    const params = [];

    let query = `SELECT u.id, u.username, u.full_name, u.plain_password AS password,
                        u.role, c.name AS class_name, u.nomor_peserta, u.sesi, u.is_active
                 FROM users u
                 LEFT JOIN classes c ON c.id = u.class_id
                 WHERE 1=1`;

    // Filter by specific IDs (bulk select)
    if (ids) {
      const idArray = [...new Set(ids.split(',').map(id => parseInt(id)).filter(id => !isNaN(id)))];
      if (idArray.length > 0) {
        query += ` AND u.id IN (${idArray.join(',')})`;
      }
    }

    // Filter by role
    if (role && ['STUDENT', 'TEACHER', 'ADMIN'].includes(role.toUpperCase())) {
      params.push(role.toUpperCase());
      query += ` AND u.role = $${params.length}`;
    }

    // Filter by class
    if (class_id) {
      params.push(parseInt(class_id));
      query += ` AND u.class_id = $${params.length}`;
    }

    query += ` ORDER BY u.role ASC,
      CASE WHEN c.name ILIKE 'XII%' THEN 3 WHEN c.name ILIKE 'XI%' THEN 2 WHEN c.name ILIKE 'X%' THEN 1 ELSE 4 END ASC,
      c.name ASC, u.full_name ASC`;

    const [users] = await pq(query, params);

    if (users.length === 0) {
      req.flash('error', 'Tidak ada data pengguna untuk diunduh.');
      return res.redirect('/admin/users');
    }

    const data = users.map(u => ({
      'username':       u.username,
      'full_name':      u.full_name,
      'password':       u.password || '',
      'role':           u.role,
      'class':          u.class_name || '',
      'nomor_peserta':  u.nomor_peserta || '',
      'sesi':           u.sesi !== null && u.sesi !== undefined ? u.sesi : '',
      'status':         u.is_active ? 'Aktif' : 'Nonaktif'
    }));

    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet(data, {
      header: ['username','full_name','password','role','class','nomor_peserta','sesi','status']
    });
    ws['!cols'] = [
      { wch: 30 }, // username
      { wch: 35 }, // full_name
      { wch: 20 }, // password
      { wch: 12 }, // role
      { wch: 20 }, // class
      { wch: 20 }, // nomor_peserta
      { wch: 10 }, // sesi
      { wch: 10 }  // status
    ];
    XLSX.utils.book_append_sheet(wb, ws, 'Pengguna');

    const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

    // Nama file sesuai filter
    let filename = 'data_pengguna';
    if (role)     filename += `_${role.toLowerCase()}`;
    if (class_id) {
      const cls = users.find(u => u.class_name)?.class_name || class_id;
      filename += `_${String(cls).replace(/[^a-zA-Z0-9]/g,'_')}`;
    }
    if (ids)      filename += `_terpilih`;
    filename += `_${Date.now()}.xlsx`;

    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buffer);
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal mengunduh data pengguna: ' + e.message);
    res.redirect('/admin/users');
  }
});

// GET Print Login Cards
router.get('/users/print-cards', async (req, res) => {
  try {
    const { ids, role, class_id } = req.query;
    
    let query = 'SELECT u.id, u.username, u.full_name, u.role, u.nomor_peserta, u.profile_photo, u.plain_password, u.sesi, c.name AS class_name FROM users u LEFT JOIN classes c ON c.id = u.class_id WHERE 1=1';
    const params = [];
    
    if (ids) {
      const idArray = [...new Set(ids.split(',').map(id => parseInt(id)).filter(id => !isNaN(id)))];
      if (idArray.length > 0) {
        query += ` AND u.id IN (${idArray.join(',')})`;
      }
    }
    
    if (role && ['TEACHER', 'STUDENT'].includes(role)) {
      params.push(role);
      query += ` AND u.role = $${params.length}`;
    }
    
    if (class_id) {
      params.push(class_id);
      query += ` AND u.class_id = $${params.length}`;
    }
    
    query += ` ORDER BY
      CASE
        WHEN c.name ~* '^XII' THEN 3
        WHEN c.name ~* '^XI'  THEN 2
        WHEN c.name ~* '^X'   THEN 1
        ELSE 4
      END,
      regexp_replace(upper(COALESCE(c.name,'')), '^(XII|XI|X)\\s+', '') ASC,
      (regexp_match(c.name, '(\\d+)\\s*$'))[1]::int NULLS LAST,
      u.full_name ASC`;
    
    const printResult = await pool.query(query, params);
    const users = printResult[0];
    
    if (users.length === 0) {
      req.flash('error', 'Tidak ada pengguna yang dipilih untuk dicetak.');
      return res.redirect('/admin/users');
    }
    
    const [classes] = await pq(`SELECT id, name FROM classes ORDER BY ${CLASS_ORDER_SQL};`);
    
    const schoolInfo = {
      name: process.env.SCHOOL_NAME || 'SMK Negeri 1 Kras',
      address: process.env.SCHOOL_ADDRESS || 'Kediri, Jawa Timur',
      logo: '/images/logo.png'
    };

    const now = new Date();
    const ta = now.getMonth() >= 6
      ? `${now.getFullYear()}/${now.getFullYear() + 1}`
      : `${now.getFullYear() - 1}/${now.getFullYear()}`;
    
    // Fetch exam schedules for jadwal on card
    const [examSchedules] = await pq(`SELECT * FROM exam_schedules ORDER BY level ASC, tanggal ASC NULLS LAST, jam_mulai ASC`);
    // Build a lookup map: key = level + '_' + sesi -> schedule row
    const scheduleMap = {};
    for (const s of examSchedules) {
      scheduleMap[s.level + '_' + s.sesi] = s;
    }

    // Pre-process allSchedules: format waktu dan tanggal, grouping per level, sudah sorted
    function fmtTimeSrv(v) {
      if (!v) return '';
      if (v instanceof Date) return ('0'+v.getHours()).slice(-2)+':'+('0'+v.getMinutes()).slice(-2);
      return String(v).substring(0,5);
    }
    function fmtDateSrv(v) {
      if (!v) return '';
      const d = new Date(v);
      return ('0'+d.getDate()).slice(-2)+'/'+('0'+(d.getMonth()+1)).slice(-2);
    }
    const schedByLevel = {};
    for (const s of examSchedules) {
      if (!schedByLevel[s.level]) schedByLevel[s.level] = [];
      schedByLevel[s.level].push({
        sesi: s.sesi,
        hari: s.hari || '',
        tanggalFmt: fmtDateSrv(s.tanggal),
        jamMulai: fmtTimeSrv(s.jam_mulai),
        jamSelesai: fmtTimeSrv(s.jam_selesai),
        mapel: s.mata_pelajaran
      });
    }
    // schedByLevel sudah sorted dari query ORDER BY
    // Generate QR code server-side sebagai data URL (tidak perlu CDN)
    const QRCode = require('qrcode');
    const appUrl = process.env.APP_URL || 'http://localhost:3000';
    const usersWithQR = await Promise.all(users.map(async (u) => {
      try {
        const qrText = `${appUrl}|${u.username}`;
        const qrDataUrl = await QRCode.toDataURL(qrText, {
          width: 80,
          margin: 1,
          color: { dark: '#000000', light: '#ffffff' },
          errorCorrectionLevel: 'M'
        });
        const level = getLevelFromClassName(u.class_name);
        const scheduleKey = level && u.sesi ? (level + '_' + u.sesi) : null;
        return { ...u, qr_data_url: qrDataUrl, scheduleKey };
      } catch(e) {
        const level = getLevelFromClassName(u.class_name);
        const scheduleKey = level && u.sesi ? (level + '_' + u.sesi) : null;
        return { ...u, qr_data_url: null, scheduleKey };
      }
    }));

    // Render dengan layout: false menggunakan app.render langsung
    res.app.render('admin/print_login_cards', {
      title: 'Cetak Kartu Login',
      users: usersWithQR,
      classes,
      schoolInfo,
      scheduleMap,
      allSchedules: examSchedules || [],
      schedByLevel: schedByLevel || {},
      ta,
      role: role || '',
      class_id: class_id || '',
      settings: { 'view options': { layout: false } }
    }, (err, html) => {
      if (err) {
        console.error('Render error:', err);
        return res.status(500).send('Gagal render halaman cetak.');
      }
      res.send(html);
    });
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal memuat halaman cetak kartu.');
    res.redirect('/admin/users');
  }
});

// GET Print Nomor Bangku
router.get('/users/print-bangku', async (req, res) => {
  try {
    const { ids, class_id, sesi } = req.query;
    
    let query = `SELECT u.id, u.username, u.full_name, u.role, u.nomor_peserta, u.sesi, c.name AS class_name
                 FROM users u LEFT JOIN classes c ON c.id = u.class_id
                 WHERE u.role = 'STUDENT'`;
    const params = [];
    
    if (ids) {
      const idArray = [...new Set(ids.split(',').map(id => parseInt(id)).filter(id => !isNaN(id)))];
      if (idArray.length > 0) {
        query += ` AND u.id IN (${idArray.join(',')})` ;
      }
    }
    
    if (class_id) {
      params.push(class_id);
      query += ` AND u.class_id = $${params.length}`;
    }
    
    if (sesi) {
      const sesiNum = parseInt(sesi, 10);
      if (!isNaN(sesiNum)) {
        params.push(sesiNum);
        query += ` AND u.sesi = $${params.length}`;
      }
    }
    
    query += ` ORDER BY
      CASE
        WHEN c.name ~* '^XII' THEN 3
        WHEN c.name ~* '^XI'  THEN 2
        WHEN c.name ~* '^X'   THEN 1
        ELSE 4
      END,
      regexp_replace(upper(COALESCE(c.name,'')), '^(XII|XI|X)\\\\s+', '') ASC,
      (regexp_match(c.name, '(\\\\d+)\\\\s*$'))[1]::int NULLS LAST,
      u.full_name ASC`;
    
    const printResult = await pool.query(query, params);
    const users = printResult[0];
    
    if (users.length === 0) {
      req.flash('error', 'Tidak ada siswa yang ditemukan.');
      return res.redirect('/admin/users');
    }
    
    const [classes] = await pq(`SELECT id, name FROM classes ORDER BY ${CLASS_ORDER_SQL};`);
    
    // Ambil daftar sesi yang ada di DB
    const [sesiList] = await pq(`SELECT DISTINCT sesi FROM users WHERE role='STUDENT' AND sesi IS NOT NULL ORDER BY sesi ASC;`);
    
    const schoolInfo = {
      name: process.env.SCHOOL_NAME || 'SMK Negeri 1 Kras',
      address: process.env.SCHOOL_ADDRESS || 'Kediri, Jawa Timur'
    };
    
    res.app.render('admin/print_bangku', {
      title: 'Cetak Nomor Bangku',
      users,
      classes,
      sesiList,
      schoolInfo,
      class_id: class_id || '',
      sesi: sesi || '',
      settings: { 'view options': { layout: false } }
    }, (err, html) => {
      if (err) {
        console.error('Render error:', err);
        return res.status(500).send('Gagal render halaman cetak.');
      }
      res.send(html);
    });
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal memuat halaman cetak nomor bangku.');
    res.redirect('/admin/users');
  }
});

// JSON endpoint untuk modal edit (AJAX)
router.get('/users/:id/json', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, username, full_name, role, class_id, is_active, nomor_peserta,
              tempat_lahir, tanggal_lahir, nama_ayah, sesi
       FROM users WHERE id=$1 LIMIT 1`,
      [req.params.id]
    );
    const user = result[0] && result[0][0];
    if (!user) return res.status(404).json({ ok: false, message: 'Pengguna tidak ditemukan.' });
    // ADMIN tidak boleh melihat/mengubah akun SUPERADMIN
    if (user.role === 'SUPERADMIN' && req.session.user.role !== 'SUPERADMIN') {
      return res.status(403).json({ ok: false, message: 'Akses ditolak.' });
    }
    return res.json({ ok: true, user });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ ok: false, message: 'Gagal memuat data pengguna.' });
  }
});

// Update via AJAX untuk modal edit
router.post('/users/:id/ajax-update', async (req, res) => {
  const { username, full_name, role, class_id, is_active, new_password, nomor_peserta, tempat_lahir, tanggal_lahir, nama_ayah, sesi } = req.body || {};
  // ADMIN tidak boleh melihat/mengubah akun SUPERADMIN
  if (req.session.user.role !== 'SUPERADMIN') {
    const [[targetUser]] = await pool.query('SELECT role FROM users WHERE id=$1 LIMIT 1', [req.params.id]);
    if (targetUser && targetUser.role === 'SUPERADMIN') {
      return res.status(403).json({ ok: false, message: 'Akses ditolak: tidak dapat mengubah akun Super Admin.' });
    }
  }
  if (String(role) === 'SUPERADMIN' && req.session.user.role !== 'SUPERADMIN') {
    return res.status(403).json({ ok: false, message: 'Forbidden: hanya SUPERADMIN yang dapat menetapkan role SUPERADMIN.' });
  }
  try {
    const plainPwd = new_password && String(new_password).trim().length > 0 ? String(new_password).trim() : null;
    const noPeserta = String(nomor_peserta || '').trim() || null;
    const tmptLahir = String(tempat_lahir || '').trim() || null;
    const tglLahir  = tanggal_lahir && String(tanggal_lahir).trim() ? String(tanggal_lahir).trim() : null;
    const nmAyah    = String(nama_ayah || '').trim() || null;
    const sesiVal   = sesi !== undefined && sesi !== null && String(sesi).trim() !== '' ? Number(sesi) : null;

    if (plainPwd) {
      const password_hash = await bcrypt.hash(plainPwd, 10);
      await pool.query(
        `UPDATE users SET username=$1, full_name=$2, role=$3, class_id=$4, is_active=$5,
         nomor_peserta=$6, tempat_lahir=$7, tanggal_lahir=$8, nama_ayah=$9, sesi=$10,
         password_hash=$11, plain_password=$12 WHERE id=$13`,
        [String(username||'').trim(), String(full_name||'').trim(), String(role||'STUDENT').trim(),
         class_id ? Number(class_id) : null, String(is_active)==='1'||is_active===true,
         noPeserta, tmptLahir, tglLahir, nmAyah, sesiVal, password_hash, plainPwd, req.params.id]
      );
    } else {
      await pool.query(
        `UPDATE users SET username=$1, full_name=$2, role=$3, class_id=$4, is_active=$5,
         nomor_peserta=$6, tempat_lahir=$7, tanggal_lahir=$8, nama_ayah=$9, sesi=$10 WHERE id=$11`,
        [String(username||'').trim(), String(full_name||'').trim(), String(role||'STUDENT').trim(),
         class_id ? Number(class_id) : null, String(is_active)==='1'||is_active===true,
         noPeserta, tmptLahir, tglLahir, nmAyah, sesiVal, req.params.id]
      );
    }

    const result = await pool.query(
      `SELECT u.id, u.username, u.full_name, u.role, u.is_active, u.class_id, u.nomor_peserta,
              u.tempat_lahir, u.tanggal_lahir, u.nama_ayah, u.sesi, c.name AS class_name
       FROM users u LEFT JOIN classes c ON c.id=u.class_id WHERE u.id=$1 LIMIT 1`,
      [req.params.id]
    );
    return res.json({ ok: true, user: result[0] && result[0][0] });
  } catch (e) {
    console.error(e);
    if (e.code === '23505') {
      return res.status(409).json({ ok: false, message: 'Username atau nomor peserta sudah dipakai.' });
    }
    return res.status(500).json({ ok: false, message: 'Gagal menyimpan perubahan pengguna.' });
  }
});

// ===== EDIT PENGGUNA (terutama siswa) =====
router.get('/users/:id/edit', async (req, res) => {
  try {
    const classResult = await pool.query(`SELECT id, code, name FROM classes ORDER BY ${CLASS_ORDER_SQL}`);
    const classes = classResult[0];
    const userResult = await pool.query(
      `SELECT id, username, full_name, role, class_id, is_active, nomor_peserta FROM users WHERE id=$1 LIMIT 1`,
      [req.params.id]
    );
    const user = userResult[0] && userResult[0][0];
    if (!user) {
      req.flash('error', 'Pengguna tidak ditemukan.');
      return res.redirect('/admin/users');
    }
    return res.render('admin/users_edit', { title: 'Edit Pengguna', user, classes, currentUser: req.session.user });
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal membuka halaman edit pengguna.');
    return res.redirect('/admin/users');
  }
});

router.post('/users/:id/edit', async (req, res) => {
  const { username, full_name, role, class_id, is_active, new_password, nomor_peserta } = req.body;
  if (String(role) === 'SUPERADMIN' && req.session.user.role !== 'SUPERADMIN') {
    return res.status(403).send('Forbidden: hanya SUPERADMIN yang dapat menetapkan role SUPERADMIN.');
  }
  try {
    const plainPwd = new_password && String(new_password).trim().length > 0 ? String(new_password).trim() : null;
    const noPeserta = String(nomor_peserta || '').trim() || null;

    if (plainPwd) {
      const password_hash = await bcrypt.hash(plainPwd, 10);
      await pool.query(
        `UPDATE users SET username=$1, full_name=$2, role=$3, class_id=$4, is_active=$5,
         nomor_peserta=$6, plain_password=$7, password_hash=$8 WHERE id=$9`,
        [String(username||'').trim(), String(full_name||'').trim(), String(role||'STUDENT').trim(),
         class_id ? Number(class_id) : null, String(is_active)==='1',
         noPeserta, plainPwd, password_hash, req.params.id]
      );
    } else {
      await pool.query(
        `UPDATE users SET username=$1, full_name=$2, role=$3, class_id=$4, is_active=$5,
         nomor_peserta=$6 WHERE id=$7`,
        [String(username||'').trim(), String(full_name||'').trim(), String(role||'STUDENT').trim(),
         class_id ? Number(class_id) : null, String(is_active)==='1',
         noPeserta, req.params.id]
      );
    }

    req.flash('success', 'Pengguna berhasil diperbarui.');
    return res.redirect('/admin/users');
  } catch (e) {
    console.error(e);
    if (e.code === '23505') {
      req.flash('error', 'Gagal: username atau nomor peserta sudah dipakai pengguna lain.');
      return res.redirect(`/admin/users/${req.params.id}/edit`);
    }
    req.flash('error', 'Gagal menyimpan perubahan pengguna.');
    return res.redirect(`/admin/users/${req.params.id}/edit`);
  }
});

// ===== IMPORT SISWA (MASS UPLOAD) =====
router.get('/users/import', async (req, res) => {
  const [classes] = await pq(`SELECT id, code, name FROM classes ORDER BY ${CLASS_ORDER_SQL};`);
  res.render('admin/users_import', { title: 'Import Masal Siswa', classes });
});

// ── Cetak Tabel Jadwal Full-Page ─────────────────────────────────────────────
router.get('/exam-schedules/print', async (req, res) => {
  try {
    const filterLevel = req.query.level || '';
    const [examSchedules] = await pq(`SELECT * FROM exam_schedules ORDER BY level ASC, tanggal ASC NULLS LAST, jam_mulai ASC`);
    function fmtT(v){ if(!v)return''; if(v instanceof Date)return('0'+v.getHours()).slice(-2)+':'+('0'+v.getMinutes()).slice(-2); return String(v).substring(0,5); }
    function fmtD(v){ if(!v)return''; var d=new Date(v); return('0'+d.getDate()).slice(-2)+'/'+ ('0'+(d.getMonth()+1)).slice(-2)+'/'+d.getFullYear(); }
    // Group by level, lalu merge baris sesi+hari+tanggal yang sama
    const schedByLevel = {};
    for (const s of examSchedules) {
      if (!schedByLevel[s.level]) schedByLevel[s.level] = [];
      schedByLevel[s.level].push({
        sesi: s.sesi, hari: s.hari||'', tanggalFmt: fmtD(s.tanggal),
        jamMulai: fmtT(s.jam_mulai), jamSelesai: fmtT(s.jam_selesai), mapel: s.mata_pelajaran
      });
    }
    // Hitung rowspan: kelompokkan baris berurutan dengan sesi+hari+tanggal sama
    const schedWithSpan = {};
    for (const lv of Object.keys(schedByLevel)) {
      const rows = schedByLevel[lv];
      const result = [];
      let i = 0, no = 1;
      while (i < rows.length) {
        const cur = rows[i];
        const key = cur.sesi + '|' + cur.hari + '|' + cur.tanggalFmt;
        let span = 1;
        while (i + span < rows.length) {
          const next = rows[i + span];
          if ((next.sesi + '|' + next.hari + '|' + next.tanggalFmt) === key) span++;
          else break;
        }
        for (let j = 0; j < span; j++) {
          result.push({ ...rows[i+j], rowspan: j === 0 ? span : 0, no: j === 0 ? no : null });
        }
        no++;
        i += span;
      }
      schedWithSpan[lv] = result;
    }
    const levels = Object.keys(schedWithSpan).sort();
    const filteredLevels = filterLevel ? levels.filter(l => l === filterLevel) : levels;
    const schoolInfo = { name: process.env.SCHOOL_NAME || 'SMK Negeri 1 Kras' };
    const y = new Date().getFullYear();
    const ta = new Date().getMonth() >= 6 ? `${y}/${y+1}` : `${y-1}/${y}`;
    res.app.render('admin/print_schedule_table', { title:'Jadwal Ujian', schedWithSpan, filteredLevels, filterLevel, schoolInfo, ta, settings:{'view options':{layout:false}} }, (err,html) => {
      if (err) { console.error('Render error:', err.message); return res.status(500).send('Gagal render: '+err.message); }
      res.send(html);
    });
  } catch(e) { console.error(e); res.status(500).send('Gagal memuat jadwal.'); }
});

// ── Cetak Jadwal Ujian (1 lembar, 10 slot sama) ──────────────────────────────
router.get('/users/print-schedule', async (req, res) => {
  try {
    const filterLevel = req.query.level || '';
    const [examSchedules] = await pq(`SELECT * FROM exam_schedules ORDER BY level ASC, tanggal ASC NULLS LAST, jam_mulai ASC`);
    function fmtT(v){ if(!v)return''; if(v instanceof Date)return('0'+v.getHours()).slice(-2)+':'+('0'+v.getMinutes()).slice(-2); return String(v).substring(0,5); }
    function fmtD(v){ if(!v)return''; var d=new Date(v); return('0'+d.getDate()).slice(-2)+'/'+ ('0'+(d.getMonth()+1)).slice(-2)+'/'+d.getFullYear(); }
    const schedByLevel = {};
    for (const s of examSchedules) {
      if (!schedByLevel[s.level]) schedByLevel[s.level] = [];
      schedByLevel[s.level].push({ sesi:s.sesi, hari:s.hari||'', tanggalFmt:fmtD(s.tanggal), jamMulai:fmtT(s.jam_mulai), jamSelesai:fmtT(s.jam_selesai), mapel:s.mata_pelajaran });
    }
    // Hitung rowspan: kelompokkan baris berurutan dengan sesi+hari+tanggal sama
    const schedWithSpan = {};
    for (const lv of Object.keys(schedByLevel)) {
      const rows = schedByLevel[lv];
      const result = [];
      let i = 0, no = 1;
      while (i < rows.length) {
        const cur = rows[i];
        const key = cur.sesi + '|' + cur.hari + '|' + cur.tanggalFmt;
        let span = 1;
        while (i + span < rows.length) {
          const next = rows[i + span];
          if ((next.sesi + '|' + next.hari + '|' + next.tanggalFmt) === key) span++;
          else break;
        }
        for (let j = 0; j < span; j++) {
          result.push({ ...rows[i+j], rowspan: j === 0 ? span : 0, no: j === 0 ? no : null });
        }
        no++;
        i += span;
      }
      schedWithSpan[lv] = result;
    }
    const schoolInfo = { name: process.env.SCHOOL_NAME || 'SMK Negeri 1 Kras' };
    res.app.render('admin/print_schedule', { title:'Jadwal Ujian', schedByLevel, schedWithSpan, schoolInfo, filterLevel, settings:{'view options':{layout:false}} }, (err,html) => {
      if (err) { console.error('Render error:', err.message); return res.status(500).send('Gagal render jadwal.'); }
      res.send(html);
    });
  } catch(e) {
    console.error(e);
    res.status(500).send('Gagal memuat jadwal.');
  }
});

// ── Download Template Import Siswa (selalu sinkron dengan format export) ──────
router.get('/users/import/template', async (req, res) => {
  try {
    const XLSX = require('xlsx');
    const [classes] = await pq(`SELECT code, name FROM classes ORDER BY ${CLASS_ORDER_SQL} LIMIT 3;`);
    const contoh = [
      { username: '0123456789', full_name: 'BUDI SANTOSO', password: '123456', role: 'STUDENT',
        class: classes[0]?.name || 'XII RPL 1', nomor_peserta: '001', sesi: 1, status: 'Aktif' },
      { username: '0123456790', full_name: 'SINTA AYU LESTARI', password: 'sinta2026', role: 'STUDENT',
        class: classes[1]?.name || 'XII TKJ 2', nomor_peserta: '002', sesi: 2, status: 'Aktif' },
      { username: '0123456791', full_name: 'ANDI PRATAMA', password: '', role: 'STUDENT',
        class: classes[2]?.name || 'XII RPL 2', nomor_peserta: '', sesi: '', status: 'Aktif' },
    ];
    const panduan = [
      ['Kolom', 'Keterangan', 'Wajib', 'Contoh'],
      ['username', 'NIS / username login siswa', 'Ya', '0123456789'],
      ['full_name', 'Nama lengkap siswa (huruf kapital dianjurkan)', 'Ya', 'BUDI SANTOSO'],
      ['password', 'Password login. Kosongkan jika tidak ingin ubah password', 'Tidak', '123456'],
      ['role', 'Role akun: STUDENT / TEACHER / ADMIN (default: STUDENT)', 'Tidak', 'STUDENT'],
      ['class', 'Nama kelas sesuai menu Kelas di sistem', 'Ya*', 'XII RPL 1'],
      ['nomor_peserta', 'Nomor peserta ujian (tampil di kartu & bangku)', 'Tidak', '001'],
      ['sesi', 'Sesi ujian: 1 / 2 / 3 / dst. Kosongkan jika tidak ada sesi', 'Tidak', '1'],
      ['status', 'Aktif / Nonaktif (default: Aktif)', 'Tidak', 'Aktif'],
      ['', ''],
      ['Catatan:'],
      ['- Kolom yang ada di file export dapat langsung diimport kembali'],
      ['- Jika username sudah ada, data akan diperbarui (UPDATE)'],
      ['- Jika username belum ada, akun baru dibuat (INSERT)'],
      ['- Kolom status diabaikan saat import (semua aktif)'],
    ];
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet(contoh, {
      header: ['username','full_name','password','role','class','nomor_peserta','sesi','status']
    });
    ws['!cols'] = [{wch:20},{wch:35},{wch:15},{wch:10},{wch:20},{wch:15},{wch:8},{wch:10}];
    XLSX.utils.book_append_sheet(wb, ws, 'Template Import');
    const wsPanduan = XLSX.utils.aoa_to_sheet(panduan);
    wsPanduan['!cols'] = [{wch:18},{wch:55},{wch:8},{wch:20}];
    XLSX.utils.book_append_sheet(wb, wsPanduan, 'Panduan');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Disposition', 'attachment; filename="template_import_siswa.xlsx"');
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buf);
  } catch (e) {
    req.flash('error', 'Gagal membuat template: ' + e.message);
    res.redirect('/admin/users/import');
  }
});

router.post('/users/import/preview', uploadImport.single('file'), async (req, res) => {
  const file = req.file;
  if (!file) {
    req.flash('error', 'File import belum dipilih.');
    return res.redirect('/admin/users/import');
  }

  try {
    const wb = XLSX.readFile(file.path, { cellDates: true });
    const sheetName = wb.SheetNames[0];
    const ws = wb.Sheets[sheetName];
    const rows = XLSX.utils.sheet_to_json(ws, { defval: '' });

    if (!rows.length) {
      req.flash('error', 'File kosong / tidak ada data.');
      return res.redirect('/admin/users/import');
    }

    // Build class map by code and name
    const [classes] = await pq(`SELECT id, code, name FROM classes;`);
    const classesMap = new Map();
    for (const c of classes) {
      if (c.code) classesMap.set(normalizeClassKey(c.code), c);
      if (c.name) classesMap.set(normalizeClassKey(c.name), c);
    }

    // collect usernames to detect insert/update
    const usernames = rows
      .map((r) => String(pickRowValue(r, ['username', 'user', 'nis', 'nisn'])).trim())
      .filter(Boolean);
    const uniq = Array.from(new Set(usernames));

    let existingUsernamesSet = new Set();
    if (uniq.length) {
      const placeholders = uniq.map(() => '?').join(',');
      const [exists] = await pq(`SELECT username FROM users WHERE username IN (${placeholders});`, uniq);
      existingUsernamesSet = new Set((exists || []).map((x) => x.username));
    }

    const { preview, errors } = buildStudentImportPreview(rows, classesMap, existingUsernamesSet);
    const importId = nanoid(12);

    // store on session (keep raw password so we can hash on commit)
    req.session.studentImportPreview = {
      importId,
      preview,
      errors,
      createdAt: Date.now()
    };

    // cleanup temp file
    try {
      fs.unlinkSync(file.path);
    } catch (_) {}

    return res.render('admin/users_import_preview', {
      title: 'Preview Import Siswa',
      importId,
      preview,
      errors
    });
  } catch (e) {
    console.error(e);
    try {
      fs.unlinkSync(file.path);
    } catch (_) {}
    req.flash('error', 'Gagal membaca file. Pastikan format Excel/CSV sesuai template.');
    return res.redirect('/admin/users/import');
  }
});

// Download laporan error (CSV) dari sesi preview terakhir
router.get('/users/import/errors.csv', async (req, res) => {
  const sess = req.session.studentImportPreview;
  if (!sess || !Array.isArray(sess.errors)) {
    return res.status(404).send('Tidak ada data error (jalankan preview import dulu).');
  }

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="import_siswa_errors.csv"');
  res.write('row_no,reasons\n');
  for (const e of sess.errors) {
    const reasons = (e.reasons || []).join(' | ').replace(/\r?\n/g, ' ').replace(/"/g, '""');
    res.write(`${e.rowNo},"${reasons}"\n`);
  }
  res.end();
});

// Commit import dari preview
router.post('/users/import/commit', async (req, res) => {
  const { importId } = req.body;
  const sess = req.session.studentImportPreview;

  if (!sess || sess.importId !== importId) {
    req.flash('error', 'Sesi preview tidak valid / sudah kedaluwarsa. Silakan upload ulang.');
    return res.redirect('/admin/users/import');
  }

  const items = Array.isArray(sess.preview) ? sess.preview : [];
  if (!items.length) {
    req.flash('error', 'Tidak ada data valid untuk di-import (periksa error).');
    return res.redirect('/admin/users/import');
  }

  // Hash semua password secara paralel (jauh lebih cepat dari loop sequential)
  const BCRYPT_ROUNDS = 8; // turunkan dari 10 ke 8 untuk import massal (masih aman)
  const prepared = await Promise.all(
    items.map(async (it) => {
      const pwd = String(it.password || '').trim();
      const plainPwd = pwd || it.username;
      const password_hash = await bcrypt.hash(plainPwd, BCRYPT_ROUNDS);
      return { ...it, plainPwd, password_hash };
    })
  );

  const client = await pool.getConnection();
  let inserted = 0;
  let updated = 0;

  try {
    // begin (no-transaction);

    // Bulk insert menggunakan unnest — 1 query untuk semua baris (sangat cepat)
    const usernames  = prepared.map(it => it.username);
    const fullNames  = prepared.map(it => it.full_name);
    const classIds   = prepared.map(it => it.class_id ? String(it.class_id) : null);
    const hashes     = prepared.map(it => it.password_hash);
    const nomorList  = prepared.map(it => it.nomor_peserta || null);
    const plainPwds  = prepared.map(it => it.plainPwd);
    const sesiList   = prepared.map(it => it.sesi !== undefined && it.sesi !== null ? String(it.sesi) : null);

    await pool.query(
      `INSERT INTO users (username, full_name, role, class_id, password_hash, is_active, nomor_peserta, plain_password, sesi)
       SELECT u, fn, 'STUDENT', ci::int, ph, true, np, pp, CASE WHEN ss IS NOT NULL THEN ss::int ELSE NULL END
       FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[])
         AS t(u, fn, ci, ph, np, pp, ss)
       ON CONFLICT (username) DO UPDATE SET
         full_name      = EXCLUDED.full_name,
         role           = 'STUDENT',
         class_id       = EXCLUDED.class_id,
         is_active      = true,
         nomor_peserta  = COALESCE(EXCLUDED.nomor_peserta, users.nomor_peserta),
         plain_password = EXCLUDED.plain_password,
         password_hash  = EXCLUDED.password_hash,
         sesi           = COALESCE(EXCLUDED.sesi, users.sesi)`,
      [usernames, fullNames, classIds, hashes, nomorList, plainPwds, sesiList]
    );

    for (const it of prepared) {
      if (it.action === 'UPDATE') updated += 1;
      else inserted += 1;
    }

    // commit done (no-transaction);
  } catch (e) {
    // rollback done (no-transaction);
    console.error(e);
    req.flash('error', 'Gagal commit import. Coba ulangi atau pecah file menjadi lebih kecil.');
    return res.redirect('/admin/users/import');
  } finally {
    // release (no-transaction);
  }

  // clear session preview
  req.session.studentImportPreview = null;
  req.flash('success', `Import siswa berhasil. Insert: ${inserted}, Update: ${updated}.`);
  return res.redirect('/admin/users');
});

router.post('/users', async (req, res) => {
  const { username, full_name, role, class_id, password, nomor_peserta } = req.body;
  if (String(role) === 'SUPERADMIN' && req.session.user.role !== 'SUPERADMIN') {
    req.flash('error', 'Forbidden: hanya SUPERADMIN yang dapat menetapkan role SUPERADMIN.');
    return res.redirect('/admin/users');
  }
  try {
    const plain = String(password || username).trim();
    const password_hash = await bcrypt.hash(plain, 10);
    const noPeserta = String(nomor_peserta || '').trim() || null;
    await pool.query(
      `INSERT INTO users (username, full_name, role, class_id, password_hash, nomor_peserta, plain_password)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [username, full_name, role, class_id || null, password_hash, noPeserta, plain]
    );
    req.flash('success', 'Pengguna ditambahkan.');
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal menambahkan pengguna (mungkin username atau nomor peserta sudah ada).');
  }
  res.redirect('/admin/users');
});

router.post('/users/:id/reset', async (req, res) => {
  try {
    const plain = String(req.body.new_password || '123456').trim();
    const password_hash = await bcrypt.hash(plain, 10);
    await pool.query(
      `UPDATE users SET password_hash=$1, plain_password=$2 WHERE id=$3`,
      [password_hash, plain, req.params.id]
    );
    req.flash('success', 'Password direset.');
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal reset password.');
  }
  res.redirect('/admin/users');
});

router.post('/users/:id/toggle', async (req, res) => {
  try {
    const result = await pool.query(
      `UPDATE users SET is_active = NOT is_active WHERE id=$1 RETURNING id, is_active`,
      [req.params.id]
    );
    const user = result[0] && result[0][0];
    return res.json({ success: true, is_active: user.is_active });
  } catch (e) {
    console.error(e);
    return res.json({ success: false, message: 'Gagal memperbarui status akun.' });
  }
});

router.post('/users/:id/delete', async (req, res) => {
  const id = req.params.id;
  try {
    // ADMIN tidak boleh hapus akun SUPERADMIN
    if (req.session.user.role !== 'SUPERADMIN') {
      const [[targetUser]] = await pool.query('SELECT role FROM users WHERE id=$1 LIMIT 1', [id]);
      if (targetUser && targetUser.role === 'SUPERADMIN') {
        req.flash('error', 'Akses ditolak: tidak dapat menghapus akun Super Admin.');
        return res.redirect('/admin/users');
      }
    }
    // NULL-kan FK yang allow NULL dulu (untuk guru yang punya ujian/materi)
    await pool.query(`UPDATE exams SET teacher_id = NULL WHERE teacher_id = $1`, [id]);
    await pool.query(`UPDATE materials SET teacher_id = NULL WHERE teacher_id = $1`, [id]);
    await pool.query(`UPDATE assignments SET teacher_id = NULL WHERE teacher_id = $1`, [id]);
    await pool.query(`UPDATE live_classes SET teacher_id = NULL WHERE teacher_id = $1`, [id]);
    await pool.query(`UPDATE question_bank SET teacher_id = NULL WHERE teacher_id = $1`, [id]);
    await pool.query(`UPDATE notifications SET created_by = NULL WHERE created_by = $1`, [id]);
    // Hapus data siswa (attempts, submissions, dll)
    await pool.query(`DELETE FROM attempt_answers WHERE attempt_id IN (SELECT id FROM attempts WHERE student_id = $1)`, [id]);
    await pool.query(`DELETE FROM attempt_violations WHERE attempt_id IN (SELECT id FROM attempts WHERE student_id = $1)`, [id]);
    await pool.query(`DELETE FROM attempts WHERE student_id = $1`, [id]);
    await pool.query(`DELETE FROM assignment_submissions WHERE student_id = $1`, [id]);
    await pool.query(`DELETE FROM material_reads WHERE student_id = $1`, [id]);
    await pool.query(`DELETE FROM notification_reads WHERE user_id = $1`, [id]);
    await pool.query(`DELETE FROM live_class_participants WHERE student_id = $1`, [id]);
    await pool.query(`DELETE FROM device_tokens WHERE user_id = $1`, [id]);
    await pool.query(`DELETE FROM submission_backups WHERE student_id = $1`, [id]);
    await pool.query(`DELETE FROM users WHERE id=$1`, [id]);
    req.flash('success', 'Pengguna berhasil dihapus.');
  } catch (e) {
    console.error('Delete user error:', e.message, e.code, e.detail);
    req.flash('error', 'Gagal menghapus pengguna.');
  }
  res.redirect('/admin/users');
});

router.delete('/users/:id', async (req, res) => {
  const id = req.params.id;
  try {
    await pool.query(`UPDATE exams SET teacher_id = NULL WHERE teacher_id = $1`, [id]);
    await pool.query(`UPDATE materials SET teacher_id = NULL WHERE teacher_id = $1`, [id]);
    await pool.query(`UPDATE assignments SET teacher_id = NULL WHERE teacher_id = $1`, [id]);
    await pool.query(`UPDATE live_classes SET teacher_id = NULL WHERE teacher_id = $1`, [id]);
    await pool.query(`UPDATE question_bank SET teacher_id = NULL WHERE teacher_id = $1`, [id]);
    await pool.query(`UPDATE notifications SET created_by = NULL WHERE created_by = $1`, [id]);
    await pool.query(`DELETE FROM attempt_answers WHERE attempt_id IN (SELECT id FROM attempts WHERE student_id = $1)`, [id]);
    await pool.query(`DELETE FROM attempt_violations WHERE attempt_id IN (SELECT id FROM attempts WHERE student_id = $1)`, [id]);
    await pool.query(`DELETE FROM attempts WHERE student_id = $1`, [id]);
    await pool.query(`DELETE FROM assignment_submissions WHERE student_id = $1`, [id]);
    await pool.query(`DELETE FROM material_reads WHERE student_id = $1`, [id]);
    await pool.query(`DELETE FROM notification_reads WHERE user_id = $1`, [id]);
    await pool.query(`DELETE FROM live_class_participants WHERE student_id = $1`, [id]);
    await pool.query(`DELETE FROM device_tokens WHERE user_id = $1`, [id]);
    await pool.query(`DELETE FROM submission_backups WHERE student_id = $1`, [id]);
    await pool.query(`DELETE FROM users WHERE id=$1`, [id]);
    req.flash('success', 'Pengguna berhasil dihapus.');
  } catch (e) {
    console.error('Delete user error:', e.message, e.code, e.detail);
    req.flash('error', 'Gagal menghapus pengguna.');
  }
  res.redirect('/admin/users');
});

// Bulk delete users
router.post('/users/bulk-delete', async (req, res) => {
  let user_ids = req.body.user_ids;

  if (typeof user_ids === 'string') {
    try { user_ids = JSON.parse(user_ids); } catch (e) {
      req.flash('error', 'Format data tidak valid.');
      return res.redirect('/admin/users');
    }
  }

  if (!user_ids || !Array.isArray(user_ids) || user_ids.length === 0) {
    req.flash('error', 'Tidak ada pengguna yang dipilih.');
    return res.redirect('/admin/users');
  }

  const validIds = user_ids.map(id => parseInt(id)).filter(id => !isNaN(id) && id > 0);
  if (!validIds.length) {
    req.flash('error', 'ID tidak valid.');
    return res.redirect('/admin/users');
  }

  const ph = validIds.map((_, i) => `$${i+1}`).join(',');
  const client = await pool.getConnection();

  try {
    // begin (no-transaction);

    // Hapus data terkait - pakai nama kolom yang benar sesuai schema
    // attempts & attempt_answers sudah CASCADE dari FK
    // Hapus manual yang tidak CASCADE
    await pool.query(`DELETE FROM material_reads WHERE student_id IN (${ph})`, validIds);
    await pool.query(`DELETE FROM notification_reads WHERE user_id IN (${ph})`, validIds);
    await pool.query(`DELETE FROM assignment_submissions WHERE student_id IN (${ph})`, validIds);
    await pool.query(`DELETE FROM live_class_participants WHERE student_id IN (${ph})`, validIds);
    await pool.query(`DELETE FROM device_tokens WHERE user_id IN (${ph})`, validIds);

    // Hapus attempt_answers dulu (FK ke attempts)
    await pool.query(`
      DELETE FROM attempt_answers WHERE attempt_id IN (
        SELECT id FROM attempts WHERE student_id IN (${ph})
      )`, validIds);
    await pool.query(`
      DELETE FROM attempt_violations WHERE attempt_id IN (
        SELECT id FROM attempts WHERE student_id IN (${ph})
      )`, validIds);
    await pool.query(`DELETE FROM attempts WHERE student_id IN (${ph})`, validIds);

    // Hapus submission_backups
    await pool.query(`DELETE FROM submission_backups WHERE student_id IN (${ph})`, validIds);

    // Hapus users
    const result = await pool.query(`DELETE FROM users WHERE id IN (${ph})`, validIds);
    const deleted = result.affectedRows || 0;

    // commit done (no-transaction);
    req.flash('success', `Berhasil menghapus ${deleted} pengguna.`);
  } catch (e) {
    // rollback done (no-transaction);
    console.error('Bulk delete error:', e.message);
    req.flash('error', `Gagal menghapus: ${e.message}`);
  } finally {
    // release (no-transaction);
  }

  res.redirect('/admin/users');
});

// ===== HAPUS SEMUA PENGGUNA BERDASARKAN ROLE =====
router.post('/users/delete-by-role', async (req, res) => {
  const { role, confirm_text } = req.body;
  const VALID_ROLES = ['STUDENT', 'TEACHER', 'PRINCIPAL', 'TATA_USAHA'];

  if (!role || !VALID_ROLES.includes(role)) {
    req.flash('error', 'Role tidak valid.');
    return res.redirect('/admin/users');
  }

  // Konfirmasi teks wajib sesuai
  const roleLabel = { STUDENT: 'HAPUS SISWA', TEACHER: 'HAPUS GURU', PRINCIPAL: 'HAPUS KEPSEK', TATA_USAHA: 'HAPUS TATA USAHA' };
  if (!confirm_text || confirm_text.trim() !== roleLabel[role]) {
    req.flash('error', 'Teks konfirmasi tidak sesuai. Hapus dibatalkan.');
    return res.redirect('/admin/users');
  }

  try {
    // Ambil semua ID user berdasarkan role
    const [targets] = await pq(`SELECT id FROM users WHERE role = $1`, [role]);
    if (!targets || targets.length === 0) {
      req.flash('error', `Tidak ada pengguna dengan role ${role}.`);
      return res.redirect('/admin/users');
    }

    const ids = targets.map(u => u.id);
    const ph = ids.map((_, i) => `$${i+1}`).join(',');

    // Hapus semua data terkait (sama seperti bulk-delete)
    await pool.query(`DELETE FROM material_reads WHERE student_id IN (${ph})`, ids);
    await pool.query(`DELETE FROM notification_reads WHERE user_id IN (${ph})`, ids);
    await pool.query(`DELETE FROM assignment_submissions WHERE student_id IN (${ph})`, ids);
    await pool.query(`DELETE FROM live_class_participants WHERE student_id IN (${ph})`, ids);
    await pool.query(`DELETE FROM device_tokens WHERE user_id IN (${ph})`, ids);
    await pool.query(`DELETE FROM attempt_answers WHERE attempt_id IN (SELECT id FROM attempts WHERE student_id IN (${ph}))`, ids);
    await pool.query(`DELETE FROM attempt_violations WHERE attempt_id IN (SELECT id FROM attempts WHERE student_id IN (${ph}))`, ids);
    await pool.query(`DELETE FROM attempts WHERE student_id IN (${ph})`, ids);
    await pool.query(`DELETE FROM submission_backups WHERE student_id IN (${ph})`, ids);
    await pool.query(`DELETE FROM users WHERE id IN (${ph})`, ids);

    req.flash('success', `Berhasil menghapus ${ids.length} pengguna dengan role ${role}.`);
  } catch (e) {
    console.error('Delete-by-role error:', e.message);
    req.flash('error', `Gagal menghapus: ${e.message}`);
  }

  res.redirect('/admin/users');
});

// ===== RESET PASSWORD MASSAL =====
router.post('/users/bulk-reset-password', async (req, res) => {
  const { password_type, custom_password, role_filter, class_filter, user_ids } = req.body;

  try {
    // Tentukan password baru
    let newPassword = '';
    if (password_type === 'custom') {
      newPassword = String(custom_password || '').trim();
      if (!newPassword || newPassword.length < 4) {
        req.flash('error', 'Password minimal 4 karakter.');
        return res.redirect('/admin/users');
      }
    } else if (password_type === 'username') {
      newPassword = null; // akan diset per user
    } else {
      req.flash('error', 'Tipe password tidak valid.');
      return res.redirect('/admin/users');
    }

    // Ambil daftar user yang akan direset
    let query = `SELECT id, username FROM users WHERE is_active=true`;
    const params = {};

    if (user_ids) {
      // Reset user terpilih saja
      const ids = (Array.isArray(user_ids) ? user_ids : [user_ids])
        .map(id => parseInt(id)).filter(id => !isNaN(id));
      if (!ids.length) { req.flash('error', 'Tidak ada user dipilih.'); return res.redirect('/admin/users'); }
      const ph = ids.map((_, i) => `$${i+1}`).join(',');
      const [users] = await pq(`SELECT id, username FROM users WHERE id IN (${ph})`, ids);
      
      let updated = 0;
      // Proses paralel per batch 50
      const BATCH = 50;
      for (let i = 0; i < users.length; i += BATCH) {
        const batch = users.slice(i, i + BATCH);
        await Promise.all(batch.map(async (u) => {
          const pwd = password_type === 'username' ? u.username : newPassword;
          const hash = await bcrypt.hash(pwd, 10);
          await pool.query(`UPDATE users SET password_hash=$1, plain_password=$2 WHERE id=$3`,
            [hash, pwd, u.id]);
          updated++;
        }));
      }
      req.flash('success', `Password ${updated} pengguna berhasil direset.`);
      return res.redirect('/admin/users');
    }

    // Reset berdasarkan filter role/kelas
    const filterParams = [];
    if (role_filter) { query += ` AND role=$${filterParams.length+1}`; filterParams.push(role_filter); }
    if (class_filter) { query += ` AND class_id=$${filterParams.length+1}`; filterParams.push(class_filter); }

    const filterResult = await pool.query(query, filterParams);
    const users = filterResult[0];
    if (!users.length) { req.flash('error', 'Tidak ada pengguna yang sesuai filter.'); return res.redirect('/admin/users'); }

    let updated = 0;
    // Proses per batch 50 agar tidak timeout untuk user banyak (1000+)
    const BATCH = 50;
    for (let i = 0; i < users.length; i += BATCH) {
      const batch = users.slice(i, i + BATCH);
      // Hash semua password dalam batch secara paralel
      await Promise.all(batch.map(async (u) => {
        const pwd = password_type === 'username' ? u.username : newPassword;
        const hash = await bcrypt.hash(pwd, 10);
        await pool.query(`UPDATE users SET password_hash=$1, plain_password=$2 WHERE id=$3`,
          [hash, pwd, u.id]);
        updated++;
      }));
    }

    req.flash('success', `Password ${updated} pengguna berhasil direset ke "${password_type === 'username' ? 'username masing-masing' : newPassword}".`);
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal reset password massal: ' + e.message);
  }
  res.redirect('/admin/users');
});

// ===== IMPORT UPDATE PASSWORD DARI EXCEL =====
router.get('/users/import-password', (req, res) => {
  res.render('admin/users_import_password', { title: 'Import Update Password' });
});

router.post('/users/import-password/preview', uploadImport.single('file'), async (req, res) => {
  const file = req.file;
  if (!file) {
    req.flash('error', 'File belum dipilih.');
    return res.redirect('/admin/users/import-password');
  }
  try {
    const wb = XLSX.readFile(file.path, { cellDates: true });
    const ws = wb.Sheets[wb.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(ws, { defval: '' });
    try { fs.unlinkSync(file.path); } catch(_) {}

    if (!rows.length) {
      req.flash('error', 'File kosong.');
      return res.redirect('/admin/users/import-password');
    }

    const preview = [], errors = [];
    for (const [idx, row] of rows.entries()) {
      const rowNo = idx + 2;
      const username = String(pickRowValue(row, ['username','user','nis']) || '').trim();
      const password = String(pickRowValue(row, ['password_baru','password','pwd','pass']) || '').trim();

      if (!username) { errors.push({ rowNo, reason: 'Username kosong' }); continue; }
      if (!password || password.length < 4) { errors.push({ rowNo, reason: `Password terlalu pendek (min 4 karakter): "${username}"` }); continue; }

      preview.push({ rowNo, username, password });
    }

    // Cek username yang ada di DB
    if (preview.length) {
      const usernames = preview.map(p => p.username);
      const ph = usernames.map((_,i) => `$${i+1}`).join(',');
      const [existing] = await pq(`SELECT username FROM users WHERE username IN (${ph})`, usernames);
      const existSet = new Set(existing.map(u => u.username));

      for (const p of preview) {
        p.exists = existSet.has(p.username);
        if (!p.exists) errors.push({ rowNo: p.rowNo, reason: `Username tidak ditemukan: "${p.username}"` });
      }
    }

    const validPreview = preview.filter(p => p.exists);
    const importId = require('nanoid').nanoid(12);
    req.session.passwordImportPreview = { importId, preview: validPreview, errors, createdAt: Date.now() };

    res.render('admin/users_import_password_preview', {
      title: 'Preview Import Password',
      importId, preview: validPreview, errors
    });
  } catch(e) {
    console.error(e);
    try { fs.unlinkSync(file.path); } catch(_) {}
    req.flash('error', 'Gagal membaca file: ' + e.message);
    res.redirect('/admin/users/import-password');
  }
});

router.post('/users/import-password/commit', async (req, res) => {
  const { importId } = req.body;
  const sess = req.session.passwordImportPreview;
  if (!sess || sess.importId !== importId) {
    req.flash('error', 'Sesi preview tidak valid. Upload ulang.');
    return res.redirect('/admin/users/import-password');
  }
  const items = sess.preview || [];
  if (!items.length) {
    req.flash('error', 'Tidak ada data valid.');
    return res.redirect('/admin/users/import-password');
  }

  let updated = 0, failed = 0;
  for (const it of items) {
    try {
      const hash = await bcrypt.hash(it.password, 10);
      await pool.query(
        `UPDATE users SET password_hash=$1, plain_password=$2 WHERE username=$3`,
        [hash, it.password, it.username]
      );
      updated++;
    } catch(e) {
      console.error('Update password error:', e.message);
      failed++;
    }
  }

  req.session.passwordImportPreview = null;
  req.flash('success', `Password berhasil diupdate: ${updated} pengguna.${failed ? ` Gagal: ${failed}.` : ''}`);
  res.redirect('/admin/users');
});

// Bulk move class users
router.post('/users/bulk-move-class', async (req, res) => {
  let user_ids = req.body.user_ids;
  const class_id = req.body.class_id;
  
  // Parse JSON string if needed
  if (typeof user_ids === 'string') {
    try {
      user_ids = JSON.parse(user_ids);
    } catch (e) {
      req.flash('error', 'Format data tidak valid.');
      return res.redirect('/admin/users');
    }
  }
  
  if (!user_ids || !Array.isArray(user_ids) || user_ids.length === 0) {
    req.flash('error', 'Tidak ada pengguna yang dipilih untuk dipindah kelas.');
    return res.redirect('/admin/users');
  }

  // Convert to integers and filter valid IDs
  const validIds = user_ids.map(id => parseInt(id)).filter(id => !isNaN(id) && id > 0);
  
  if (validIds.length === 0) {
    req.flash('error', 'Tidak ada ID pengguna yang valid.');
    return res.redirect('/admin/users');
  }

  // Validate class_id if provided
  let targetClassId = null;
  let targetClassName = 'Tanpa Kelas';
  
  if (class_id && class_id.trim() !== '') {
    targetClassId = parseInt(class_id);
    if (isNaN(targetClassId)) {
      req.flash('error', 'ID kelas tidak valid.');
      return res.redirect('/admin/users');
    }
    
    // Get class name for confirmation message
    try {
      const classResult = await pool.query(`SELECT name FROM classes WHERE id = $1 LIMIT 1`, [targetClassId]);
      if (classResult[0].length === 0) {
        req.flash('error', 'Kelas tujuan tidak ditemukan.');
        return res.redirect('/admin/users');
      }
      targetClassName = classResult[0][0].name;
    } catch (e) {
      console.error(e);
      req.flash('error', 'Gagal memvalidasi kelas tujuan.');
      return res.redirect('/admin/users');
    }
  }

  const client = await pool.getConnection();
  let updated = 0;
  
  try {
    // begin (no-transaction);
    
    const placeholders = validIds.map((_, i) => `$${i + 2}`).join(',');
    
    // Update users' class_id
    const result = await pool.query(
      `UPDATE users SET class_id = $1 WHERE id IN (${placeholders})`, 
      [targetClassId, ...validIds]
    );
    updated = result.affectedRows || 0;
    
    // commit done (no-transaction);
    req.flash('success', `Berhasil memindahkan ${updated} pengguna ke kelas "${targetClassName}".`);
  } catch (e) {
    // rollback done (no-transaction);
    console.error('Bulk move class error:', e);
    req.flash('error', `Gagal memindahkan pengguna ke kelas. Error: ${e.message}`);
  } finally {
    // release (no-transaction);
  }
  
  res.redirect('/admin/users');
});

// ===== EXAMS (UJIAN) =====
router.get('/exams', async (req, res) => {
  const page = parseInt(req.query.page) || 1;
  const limit = parseInt(req.query.limit) || 10;
  const offset = (page - 1) * limit;
  const search = req.query.search || '';
  const subjectFilter = req.query.subject || '';
  const teacherFilter = req.query.teacher || '';
  const classFilter = req.query.class || '';
  const statusFilter = req.query.status || '';

  // Get filter options
  const [subjects] = await pq(`SELECT id, code, name FROM subjects ORDER BY name ASC;`);
  const [teachers] = await pq(`SELECT id, username, full_name FROM users WHERE role='TEACHER' ORDER BY full_name ASC;`);
  const [classes] = await pq(`SELECT id, code, name FROM classes ORDER BY ${CLASS_ORDER_SQL};`);

  // Build WHERE clause - PostgreSQL style
  let whereConditions = [];
  let queryParams = [];

  if (search) {
    queryParams.push(`%${search}%`);
    whereConditions.push(`(e.title ILIKE $${queryParams.length} OR e.description ILIKE $${queryParams.length})`);
  }

  if (subjectFilter) {
    queryParams.push(subjectFilter);
    whereConditions.push(`e.subject_id = $${queryParams.length}`);
  }

  if (teacherFilter) {
    queryParams.push(teacherFilter);
    whereConditions.push(`e.teacher_id = $${queryParams.length}`);
  }

  if (classFilter) {
    queryParams.push(classFilter);
    whereConditions.push(`(EXISTS (SELECT 1 FROM exam_classes ec WHERE ec.exam_id=e.id AND ec.class_id=$${queryParams.length}) OR e.class_id=$${queryParams.length})`);
  }

  if (statusFilter === 'published') {
    whereConditions.push('e.is_published = true');
  } else if (statusFilter === 'draft') {
    whereConditions.push('e.is_published = false');
  }

  const whereClause = whereConditions.length > 0 ? 'WHERE ' + whereConditions.join(' AND ') : '';

  // Get total count
  const countResult = await pool.query(
    `SELECT COUNT(*) as total FROM exams e ${whereClause}`,
    queryParams
  );
  const total = countResult[0][0].total;

  // Get paginated exams with related data
  const examsResult = await pool.query(
    `SELECT 
      e.id, e.title, e.description, e.start_at, e.end_at, 
      e.duration_minutes, e.is_published, e.created_at, e.class_id,
      s.name AS subject_name, s.code AS subject_code,
      u.full_name AS teacher_name,
      COALESCE(
        (SELECT STRING_AGG(c2.name, ', ' ORDER BY c2.name)
         FROM exam_classes ec2
         JOIN classes c2 ON c2.id = ec2.class_id
         WHERE ec2.exam_id = e.id),
        c.name
      ) AS class_name,
      (SELECT COUNT(*) FROM questions WHERE exam_id = e.id) AS question_count,
      (SELECT COUNT(DISTINCT student_id) FROM attempts WHERE exam_id = e.id) AS participant_count,
      (SELECT COUNT(*) FROM exam_classes ec_s WHERE ec_s.exam_id = e.id) AS exam_class_schedule_count,
      (SELECT COUNT(DISTINCT u2.id) FROM users u2
       INNER JOIN exam_classes ec3 ON ec3.class_id = u2.class_id AND ec3.exam_id = e.id
       WHERE u2.role='STUDENT' AND u2.is_active=true
      ) AS total_students
     FROM exams e
     LEFT JOIN subjects s ON s.id = e.subject_id
     LEFT JOIN users u ON u.id = e.teacher_id
     LEFT JOIN classes c ON c.id = e.class_id
     ${whereClause}
     ORDER BY e.created_at DESC
     LIMIT $${queryParams.length + 1} OFFSET $${queryParams.length + 2}`,
    [...queryParams, limit, offset]
  );
  const exams = examsResult[0];
  
  // Calculate participation percentage for each exam
  // Cast COUNT hasil PostgreSQL (bigint/string) ke Number
  exams.forEach(exam => {
    exam.participant_count           = Number(exam.participant_count            || 0);
    exam.total_students              = Number(exam.total_students               || 0);
    exam.question_count              = Number(exam.question_count               || 0);
    exam.attempt_count               = Number(exam.attempt_count                || 0);
    exam.exam_class_schedule_count   = Number(exam.exam_class_schedule_count    || 0);
    exam.participation_percentage = exam.total_students > 0
      ? Math.round((exam.participant_count / exam.total_students) * 100)
      : 0;
  });

  const totalPages = Math.ceil(total / limit);

  res.render('admin/exams', {
    title: 'Kelola Ujian',
    exams,
    subjects,
    teachers,
    classes,
    reqUrl: req.originalUrl,
    pagination: {
      page,
      limit,
      total,
      totalPages
    },
    filters: {
      search,
      subject: subjectFilter,
      teacher: teacherFilter,
      class: classFilter,
      status: statusFilter
    }
  });
});

// Get exam detail JSON for modal
router.get('/exams/:id/json', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT 
        e.id, e.title, e.description, e.subject_id, e.teacher_id, e.class_id,
        e.start_at, e.end_at, e.duration_minutes, e.pass_score, 
        e.shuffle_questions, e.shuffle_options, e.max_attempts, 
        e.access_code, e.is_published,
        s.name AS subject_name,
        u.full_name AS teacher_name,
        c.name AS class_name,
        (SELECT COUNT(*) FROM questions WHERE exam_id = e.id) AS question_count
       FROM exams e
       LEFT JOIN subjects s ON s.id = e.subject_id
       LEFT JOIN users u ON u.id = e.teacher_id
       LEFT JOIN classes c ON c.id = e.class_id
       WHERE e.id = $1
       LIMIT 1`,
      [req.params.id]
    );
    const exam = result[0] && result[0][0];
    if (!exam) return res.status(404).json({ ok: false, message: 'Ujian tidak ditemukan.' });
    return res.json({ ok: true, exam });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ ok: false, message: 'Gagal memuat data ujian.' });
  }
});

// Toggle publish status
router.post('/exams/:id/toggle-publish', async (req, res) => {
  try {
    await pool.query(
      `UPDATE exams SET is_published = NOT is_published WHERE id=$1`,
      [req.params.id]
    );
    req.flash('success', 'Status publikasi ujian diperbarui.');
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal memperbarui status publikasi.');
  }
  // Kembali ke halaman sebelumnya (dengan filter yang sama) jika ada _redirect
  const back = req.body._redirect ? decodeURIComponent(req.body._redirect) : null;
  const safe = back && back.startsWith('/admin/exams') ? back : '/admin/exams';
  res.redirect(safe);
});

// Delete exam
router.delete('/exams/:id', async (req, res) => {
  try {
    // Ambil semua gambar soal & opsi sebelum dihapus
    const [qImages] = await pool.query(
      `SELECT question_image, question_pdf FROM questions WHERE exam_id=$1`, [req.params.id]
    );
    const [oImages] = await pool.query(
      `SELECT o.option_image FROM options o
       JOIN questions q ON q.id=o.question_id
       WHERE q.exam_id=$1`, [req.params.id]
    );

    await pool.query(`DELETE FROM exams WHERE id=$1`, [req.params.id]);

    // Hapus file gambar/PDF dari disk
    const UPLOAD_ROOT = process.env.UPLOAD_ROOT || path.join(__dirname, '..', 'public', 'uploads');
    const deleteFile = (filePath) => {
      if (!filePath || !filePath.startsWith('/public/')) return;
      try {
        const abs = path.join(UPLOAD_ROOT, '..', filePath);
        if (fs.existsSync(abs)) fs.unlinkSync(abs);
      } catch (_) {}
    };
    for (const q of qImages) {
      deleteFile(q.question_image);
      deleteFile(q.question_pdf);
    }
    for (const o of oImages) {
      deleteFile(o.option_image);
    }

    req.flash('success', 'Ujian berhasil dihapus.');
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal menghapus ujian.');
  }
  res.redirect('/admin/exams');
});

// ===== ADMIN EXAM MANAGEMENT (CREATE, EDIT, QUESTIONS) =====

// GET Create New Exam
router.get('/exams/new', async (req, res) => {
  try {
    const [subjects] = await pq(`SELECT * FROM subjects ORDER BY name ASC;`);
    const [teachers] = await pq(`SELECT id, full_name FROM users WHERE role = 'TEACHER' AND is_active = true ORDER BY full_name ASC;`);
    const [classes] = await pq(`SELECT * FROM classes ORDER BY ${CLASS_ORDER_SQL};`);
    
    res.render('admin/exam_new', { 
      title: 'Buat Ujian Baru', 
      subjects, 
      teachers, 
      classes 
    });
  } catch (error) {
    console.error(error);
    req.flash('error', 'Gagal memuat halaman buat ujian.');
    res.redirect('/admin/exams');
  }
});

// POST Create New Exam
router.post('/exams', async (req, res) => {
  const {
    subject_id, teacher_id, title, description, class_ids,
    start_at, end_at, duration_minutes, pass_score, max_attempts,
    shuffle_questions, shuffle_options, access_code,
    show_score_to_student, show_review_to_student, max_questions, max_violations
  } = req.body;

  try {
    const result = await pool.query(
      `INSERT INTO exams
        (subject_id, teacher_id, title, description, class_id, start_at, end_at, duration_minutes, pass_score, max_attempts, shuffle_questions, shuffle_options, access_code, show_score_to_student, show_review_to_student, is_published, max_questions, max_violations, submit_unlock_before, one_question_per_page)
       VALUES ($1,$2,$3,$4,NULL,$5::timestamptz,$6::timestamptz,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
       RETURNING id`,
      [
        subject_id, teacher_id, title, description || null,
        start_at || null, end_at || null,
        Number(duration_minutes || 60), Number(pass_score || 75), Number(max_attempts || 1),
        shuffle_questions ? true : false, shuffle_options ? true : false,
        access_code || null,
        show_score_to_student ? true : false, show_review_to_student ? true : false,
        // Auto-publish: hanya jika start_at dalam 15 menit ke depan atau sudah lewat
        start_at
          ? (new Date(start_at).getTime() - Date.now() <= 15 * 60 * 1000)
          : false,
        max_questions ? Number(max_questions) : null,
        max_violations !== undefined ? Number(max_violations) : 3,
        Math.min(60, Math.max(0, parseInt(req.body.submit_unlock_before) || 0)),
        req.body.one_question_per_page ? true : false
      ]
    );

    const examId = result[0][0].id;

    // class_ids bisa datang sebagai 'class_ids[]' (bracket HTML) atau 'class_ids'
    const rawCidsNew = req.body['class_ids[]'] || req.body['class_ids'] || [];
    const classIdsNew = Array.isArray(rawCidsNew) ? rawCidsNew : (rawCidsNew ? [rawCidsNew] : []);

    // Insert exam_classes if class_ids provided
    if (classIdsNew.length > 0) {
      const classIdsArray = classIdsNew;
      const rawStart    = req.body.class_start_at  || {};
      const rawEnd      = req.body.class_end_at    || {};
      const rawDuration = req.body.class_duration  || {};
      const getVal = (obj, id) => obj[`c_${id}`] !== undefined ? obj[`c_${id}`] : (obj[id] || null);
      for (const classId of classIdsArray) {
        if (!classId) continue;
        const cs = getVal(rawStart, classId)    || null;
        const ce = getVal(rawEnd, classId)      || null;
        if (cs && ce && new Date(cs) >= new Date(ce)) {
          req.flash('error', 'Waktu mulai kelas harus lebih awal dari waktu selesai.');
          return res.redirect('/admin/exams/new');
        }
        const cd = getVal(rawDuration, classId) ? Number(getVal(rawDuration, classId)) : null;
        try {
          await pool.query(
            `INSERT INTO exam_classes (exam_id, class_id, start_at, end_at, duration_minutes)
             VALUES ($1,$2,$3::timestamptz,$4::timestamptz,$5::int)`,
            [examId, classId, cs || null, ce || null, cd || null]
          );
        } catch (e) {
          await pool.query(
            `INSERT INTO exam_classes (exam_id, class_id) VALUES ($1,$2) ON CONFLICT (exam_id, class_id) DO NOTHING`,
            [examId, classId]
          );
        }
      }
    }

    req.flash('success', 'Ujian berhasil dibuat.');
    res.redirect(`/admin/exams/${examId}`);
  } catch (error) {
    console.error(error);
    req.flash('error', 'Gagal membuat ujian.');
    res.redirect('/admin/exams/new');
  }
});

// GET Edit Exam
router.get('/exams/:id/edit', async (req, res) => {
  const examId = req.params.id;

  try {
    // Get exam data
    const examResult = await pool.query(`SELECT * FROM exams WHERE id=$1 LIMIT 1`, [examId]);
    const exam = examResult[0] && examResult[0][0];

    if (!exam) {
      req.flash('error', 'Ujian tidak ditemukan.');
      return res.redirect('/admin/exams');
    }

    // Get exam classes — defensive: kolom schedule mungkin belum ada di DB lama
    let examClassesResult;
    try {
      examClassesResult = await pool.query(
        `SELECT class_id, start_at, end_at, duration_minutes FROM exam_classes WHERE exam_id = $1`, [examId]
      );
    } catch (e) {
      // Fallback jika kolom schedule belum ada (migrasi belum dijalankan)
      examClassesResult = await pool.query(
        `SELECT class_id FROM exam_classes WHERE exam_id = $1`, [examId]
      );
    }
    exam.selected_classes = examClassesResult[0].map(ec => ec.class_id);

    // Build examClassSchedules object keyed by class_id
    const examClassSchedules = {};
    examClassesResult[0].forEach(ec => {
      if (ec.start_at || ec.end_at || ec.duration_minutes) {
        examClassSchedules[ec.class_id] = {
          start_at: ec.start_at || null,
          end_at: ec.end_at || null,
          duration_minutes: ec.duration_minutes || null
        };
      }
    });

    const subjectsResult = await pool.query(`SELECT * FROM subjects ORDER BY name ASC`);
    const teachersResult = await pool.query(`SELECT id, full_name FROM users WHERE role = 'TEACHER' AND is_active = true ORDER BY full_name ASC`);
    const classesResult  = await pool.query(`SELECT * FROM classes ORDER BY ${CLASS_ORDER_SQL}`);

    res.render('admin/exam_edit', { 
      title: `Edit Ujian: ${exam.title}`, 
      exam, 
      examClassSchedules,
      subjects: subjectsResult[0], 
      teachers: teachersResult[0], 
      classes:  classesResult[0]
    });
  } catch (error) {
    console.error(error);
    req.flash('error', 'Gagal memuat halaman edit ujian.');
    res.redirect('/admin/exams');
  }
});

// PUT Update Exam
router.put('/exams/:id', async (req, res) => {
  const examId = req.params.id;
  const {
    subject_id, teacher_id, title, description, class_ids,
    start_at, end_at, duration_minutes, pass_score, max_attempts,
    shuffle_questions, shuffle_options, access_code,
    show_score_to_student, show_review_to_student, max_questions, max_violations
  } = req.body;

  try {
    await pool.query(
      `UPDATE exams SET
        subject_id=$1, teacher_id=$2, title=$3, description=$4,
        start_at=$5::timestamptz, end_at=$6::timestamptz, duration_minutes=$7,
        pass_score=$8, max_attempts=$9,
        shuffle_questions=$10, shuffle_options=$11,
        access_code=$12, show_score_to_student=$13,
        show_review_to_student=$14, max_questions=$15, max_violations=$16,
        submit_unlock_before=$17, one_question_per_page=$18,
        is_published = is_published
       WHERE id=$19`,
      [
        subject_id, teacher_id, title, description || null,
        start_at || null, end_at || null,
        Number(duration_minutes || 60), Number(pass_score || 75), Number(max_attempts || 1),
        shuffle_questions ? true : false, shuffle_options ? true : false,
        access_code || null,
        show_score_to_student ? true : false, show_review_to_student ? true : false,
        max_questions ? Number(max_questions) : null,
        req.body.anticheat_enabled ? Math.max(1, Number(max_violations) || 3) : 0,
        Math.min(60, Math.max(0, parseInt(req.body.submit_unlock_before) || 0)),
        req.body.one_question_per_page ? true : false,
        examId
      ]
    );

    // Update exam_classes
    await pool.query(`DELETE FROM exam_classes WHERE exam_id=$1`, [examId]);

    // class_ids bisa datang sebagai 'class_ids[]' (bracket HTML) atau 'class_ids'
    const rawCidsEdit = req.body['class_ids[]'] || req.body['class_ids'] || [];
    const classIdsEdit = Array.isArray(rawCidsEdit) ? rawCidsEdit : (rawCidsEdit ? [rawCidsEdit] : []);

    if (classIdsEdit.length > 0) {
      const classIdsArray = classIdsEdit;
      const rawStart    = req.body.class_start_at  || {};
      const rawEnd      = req.body.class_end_at    || {};
      const rawDuration = req.body.class_duration  || {};
      const getVal = (obj, id) => obj[`c_${id}`] !== undefined ? obj[`c_${id}`] : (obj[id] || null);
      for (const classId of classIdsArray) {
        if (!classId) continue;
        const cs = getVal(rawStart, classId)    || null;
        const ce = getVal(rawEnd, classId)      || null;
        if (cs && ce && new Date(cs) >= new Date(ce)) {
          req.flash('error', 'Waktu mulai kelas harus lebih awal dari waktu selesai.');
          return res.redirect(`/admin/exams/${examId}/edit`);
        }
        const cd = getVal(rawDuration, classId) ? Number(getVal(rawDuration, classId)) : null;
        try {
          await pool.query(
            `INSERT INTO exam_classes (exam_id, class_id, start_at, end_at, duration_minutes)
             VALUES ($1,$2,$3::timestamptz,$4::timestamptz,$5::int)`,
            [examId, classId, cs || null, ce || null, cd || null]
          );
        } catch (e) {
          // Fallback tanpa schedule
          await pool.query(
            `INSERT INTO exam_classes (exam_id, class_id) VALUES ($1,$2) ON CONFLICT (exam_id, class_id) DO NOTHING`,
            [examId, classId]
          );
        }
      }
    }

    req.flash('success', 'Ujian berhasil diperbarui.');
    // Invalidasi cache metadata ujian per kelas
    try {
      const redisClient = req.app.locals.redisClient;
      if (redisClient && redisClient.isReady) {
        const keys = await redisClient.keys('student:exams:meta:*');
        if (keys.length > 0) await redisClient.del(keys);
        console.log(`[ADMIN EDIT EXAM] Cache invalidated for exam ${examId}, ${keys.length} meta keys cleared`);
      }
    } catch (_) {}
    res.redirect(`/admin/exams/${examId}`);
  } catch (error) {
    console.error(error);
    req.flash('error', 'Gagal memperbarui ujian.');
    res.redirect(`/admin/exams/${examId}/edit`);
  }
});

// GET Exam Detail
router.get('/exams/:id', async (req, res) => {
  const examId = req.params.id;

  try {
    const examResult = await pool.query(
      `SELECT e.*, s.name AS subject_name, u.full_name AS teacher_name
       FROM exams e
       LEFT JOIN subjects s ON s.id = e.subject_id
       LEFT JOIN users u ON u.id = e.teacher_id
       WHERE e.id = $1 LIMIT 1`,
      [examId]
    );
    const exam = examResult[0] && examResult[0][0];

    if (!exam) {
      req.flash('error', 'Ujian tidak ditemukan.');
      return res.redirect('/admin/exams');
    }

    // Get questions
    const questionsResult = await pool.query(
      `SELECT q.*, 
              (SELECT COUNT(*) FROM options WHERE question_id = q.id) as option_count
       FROM questions q 
       WHERE q.exam_id = $1 
       ORDER BY q.id ASC`,
      [examId]
    );
    const questions = questionsResult[0];

    // Populate options per question (termasuk option_image)
    for (const q of questions) {
      const [opts] = await pool.query(
        `SELECT id, option_label, option_text, option_image, is_correct
         FROM options WHERE question_id=$1 ORDER BY option_label ASC`,
        [q.id]
      );
      q.options = opts;
    }

    // Get exam classes
    const examClassesResult = await pool.query(
      `SELECT c.name 
       FROM exam_classes ec
       JOIN classes c ON c.id = ec.class_id
       WHERE ec.exam_id = $1
       ORDER BY c.name`,
      [examId]
    );
    exam.class_names = examClassesResult[0].map(ec => ec.name).join(', ') || 'Semua Kelas';

    // Populate class_schedules for auto-publish info box in view
    let classSchedulesResult;
    try {
      classSchedulesResult = await pool.query(
        `SELECT ec.class_id, c.name AS class_name,
                ec.start_at, ec.end_at, ec.duration_minutes
         FROM exam_classes ec
         JOIN classes c ON c.id = ec.class_id
         WHERE ec.exam_id = $1
         ORDER BY c.name`,
        [examId]
      );
    } catch (e) {
      classSchedulesResult = await pool.query(
        `SELECT ec.class_id, c.name AS class_name
         FROM exam_classes ec
         JOIN classes c ON c.id = ec.class_id
         WHERE ec.exam_id = $1
         ORDER BY c.name`,
        [examId]
      );
    }
    exam.class_schedules = classSchedulesResult[0];
    exam.class_names = exam.class_schedules.map(ec => ec.class_name).join(', ') || 'Semua Kelas';

    // Get participation statistics
    const examClassesCountResult = await pool.query(
      `SELECT COUNT(*) as count FROM exam_classes WHERE exam_id = $1`, [examId]
    );
    const examClassesCount = examClassesCountResult[0][0].count;

    let totalStudentsQuery;
    let queryParams;
    
    if (Number(examClassesCount) > 0) {
      totalStudentsQuery = `
        SELECT COUNT(DISTINCT u.id) as total 
        FROM users u
        INNER JOIN exam_classes ec ON ec.class_id = u.class_id
        WHERE u.role = 'STUDENT' AND u.is_active = true AND ec.exam_id = $1
      `;
      queryParams = [examId];
    } else if (exam.class_id) {
      totalStudentsQuery = `
        SELECT COUNT(*) as total FROM users 
        WHERE role = 'STUDENT' AND is_active = true AND class_id = $1
      `;
      queryParams = [exam.class_id];
    } else {
      totalStudentsQuery = `SELECT COUNT(*) as total FROM users WHERE role = 'STUDENT' AND is_active = true`;
      queryParams = [];
    }
    
    const totalResult    = await pool.query(totalStudentsQuery, queryParams);
    const completedResult = await pool.query(
      `SELECT COUNT(DISTINCT student_id) as completed FROM attempts WHERE exam_id = $1`, [examId]
    );
    
    exam.completed_count = completedResult[0][0].completed || 0;
    exam.total_students = totalResult[0][0].total || 0;
    exam.not_completed_count = exam.total_students - exam.completed_count;
    exam.completed_percentage = exam.total_students > 0 ? Math.round((exam.completed_count / exam.total_students) * 100) : 0;
    exam.not_completed_percentage = 100 - exam.completed_percentage;

    res.render('admin/exam_detail', { 
      title: `Ujian: ${exam.title}`, 
      exam, 
      questions 
    });
  } catch (error) {
    console.error(error);
    req.flash('error', 'Gagal memuat detail ujian.');
    res.redirect('/admin/exams');
  }
});

// Route admin untuk tambah soal, import, upload gambar - redirect ke teacher routes
router.get('/exams/:id/questions/new', (req, res) => {
  res.redirect(`/teacher/exams/${req.params.id}`);
});
router.get('/exams/:id/import', (req, res) => {
  res.redirect(`/teacher/exams/${req.params.id}/import`);
});

// Cetak soal — tampilkan halaman print-friendly
router.get('/exams/:id/print', async (req, res) => {
  const examId = req.params.id;
  try {
    const [[exam]] = await pool.query(
      `SELECT e.*, s.name AS subject_name, c.name AS class_name
       FROM exams e
       LEFT JOIN subjects s ON s.id = e.subject_id
       LEFT JOIN classes c ON c.id = e.class_id
       WHERE e.id = $1 LIMIT 1`,
      [examId]
    );
    if (!exam) {
      req.flash('error', 'Ujian tidak ditemukan.');
      return res.redirect('/admin/exams');
    }

    const [questions] = await pool.query(
      `SELECT q.id, q.question_text, q.question_image, q.question_type, q.points,
              json_agg(
                json_build_object(
                  'id', o.id,
                  'option_label', o.option_label,
                  'option_text', o.option_text,
                  'option_image', o.option_image,
                  'is_correct', o.is_correct
                ) ORDER BY o.option_label
              ) FILTER (WHERE o.id IS NOT NULL) AS options
       FROM questions q
       LEFT JOIN options o ON o.question_id = q.id
       WHERE q.exam_id = $1
       GROUP BY q.id
       ORDER BY q.id`,
      [examId]
    );

    // Pastikan options adalah array (bukan null)
    questions.forEach(q => {
      if (!q.options) q.options = [];
    });

    res.render('admin/exam_print', {
      title: `Cetak Soal - ${exam.title}`,
      exam,
      questions,
      layout: false  // pakai layout kosong agar tidak ada navbar
    });
  } catch (error) {
    console.error('Print error:', error);
    req.flash('error', 'Gagal memuat soal untuk dicetak.');
    res.redirect(`/admin/exams/${examId}`);
  }
});
router.get('/exams/:id/questions/upload-images', (req, res) => {
  res.redirect(`/teacher/exams/${req.params.id}/questions/upload-images`);
});
router.get('/exams/:id/questions/export', (req, res) => {
  res.redirect(`/teacher/exams/${req.params.id}/questions/export`);
});
router.get('/exams/:id/export', (req, res) => {
  res.redirect(`/teacher/exams/${req.params.id}/export`);
});
router.get('/questions/:id/edit', (req, res) => {
  res.redirect(`/teacher/questions/${req.params.id}/edit`);
});

// Bulk delete exams
router.post('/exams/bulk-delete', async (req, res) => {
  let exam_ids = req.body.exam_ids;
  
  if (typeof exam_ids === 'string') {
    try {
      exam_ids = JSON.parse(exam_ids);
    } catch (e) {
      req.flash('error', 'Format data tidak valid.');
      return res.redirect('/admin/exams');
    }
  }
  
  if (!exam_ids || !Array.isArray(exam_ids) || exam_ids.length === 0) {
    req.flash('error', 'Tidak ada ujian yang dipilih untuk dihapus.');
    return res.redirect('/admin/exams');
  }

  const validIds = exam_ids.map(id => parseInt(id)).filter(id => !isNaN(id) && id > 0);
  
  if (validIds.length === 0) {
    req.flash('error', 'Tidak ada ID ujian yang valid.');
    return res.redirect('/admin/exams');
  }

  const client = await pool.getConnection();
  let deleted = 0;
  const UPLOAD_ROOT = process.env.UPLOAD_ROOT || path.join(__dirname, '..', 'public', 'uploads');
  const deleteFile = (filePath) => {
    if (!filePath || !filePath.startsWith('/public/')) return;
    try {
      const abs = path.join(UPLOAD_ROOT, '..', filePath);
      if (fs.existsSync(abs)) fs.unlinkSync(abs);
    } catch (_) {}
  };

  try {
    const placeholders = validIds.map((_, i) => `$${i + 1}`).join(',');

    // Kumpulkan gambar sebelum dihapus
    const [qImages] = await pool.query(
      `SELECT question_image, question_pdf FROM questions WHERE exam_id IN (${placeholders})`, validIds
    );
    const [oImages] = await pool.query(
      `SELECT o.option_image FROM options o
       JOIN questions q ON q.id=o.question_id
       WHERE q.exam_id IN (${placeholders})`, validIds
    );

    // Delete related data
    await pool.query(`DELETE FROM attempts WHERE exam_id IN (${placeholders})`, validIds);
    await pool.query(`DELETE FROM questions WHERE exam_id IN (${placeholders})`, validIds);
    await pool.query(`DELETE FROM exam_classes WHERE exam_id IN (${placeholders})`, validIds);
    
    // Delete exams
    const result = await pool.query(`DELETE FROM exams WHERE id IN (${placeholders})`, validIds);
    deleted = result.affectedRows || 0;

    // Hapus file gambar dari disk
    for (const q of qImages) { deleteFile(q.question_image); deleteFile(q.question_pdf); }
    for (const o of oImages) { deleteFile(o.option_image); }

    req.flash('success', `Berhasil menghapus ${deleted} ujian dan data terkait.`);
  } catch (e) {
    // rollback done (no-transaction);
    console.error(e);
    req.flash('error', 'Gagal menghapus ujian. Terjadi kesalahan pada database.');
  } finally {
    // release (no-transaction);
  }
  
  res.redirect('/admin/exams');
});

// ===== MATERIALS =====
router.get('/materials', async (req, res) => {
  const page = parseInt(req.query.page) || 1;
  const limit = parseInt(req.query.limit) || 10;
  const offset = (page - 1) * limit;
  
  const search = (req.query.search || '').trim();
  const subjectFilter = (req.query.subject || '').trim();
  const teacherFilter = (req.query.teacher || '').trim();
  const classFilter = (req.query.class || '').trim();
  const statusFilter = (req.query.status || '').trim();

  // Get filter options
  const [subjects] = await pq(`SELECT id, code, name FROM subjects ORDER BY name ASC;`);
  const [teachers] = await pq(`SELECT id, full_name FROM users WHERE role='TEACHER' ORDER BY full_name ASC;`);
  const [classes] = await pq(`SELECT id, name FROM classes ORDER BY ${CLASS_ORDER_SQL};`);

  // Build WHERE clause - PostgreSQL style
  let whereConditions = [];
  let queryParams = [];
  
  if (search) {
    queryParams.push(`%${search}%`);
    whereConditions.push(`(m.title ILIKE $${queryParams.length} OR m.description ILIKE $${queryParams.length})`);
  }
  
  if (subjectFilter) {
    queryParams.push(parseInt(subjectFilter));
    whereConditions.push(`m.subject_id = $${queryParams.length}`);
  }
  
  if (teacherFilter) {
    queryParams.push(parseInt(teacherFilter));
    whereConditions.push(`m.teacher_id = $${queryParams.length}`);
  }
  
  if (classFilter) {
    queryParams.push(parseInt(classFilter));
    whereConditions.push(`m.class_id = $${queryParams.length}`);
  }
  
  if (statusFilter === 'published') {
    whereConditions.push('m.is_published = true');
  } else if (statusFilter === 'draft') {
    whereConditions.push('m.is_published = false');
  }
  
  const whereClause = whereConditions.length > 0 ? 'WHERE ' + whereConditions.join(' AND ') : '';
  
  // Get total count
  const matCountResult = await pool.query(
    `SELECT COUNT(*) as total FROM materials m ${whereClause}`,
    queryParams
  );
  const total = matCountResult[0][0].total;
  
  // Get paginated materials
  const materialsResult = await pool.query(
    `SELECT 
      m.id, m.title, m.description, m.embed_type, m.embed_url, m.is_published, m.created_at,
      s.code AS subject_code, s.name AS subject_name,
      u.full_name AS teacher_name,
      COALESCE(
        (SELECT STRING_AGG(c2.name, ', ' ORDER BY c2.name)
         FROM material_classes mc2
         JOIN classes c2 ON c2.id = mc2.class_id
         WHERE mc2.material_id = m.id),
        c.name
      ) AS class_name,
      m.class_id,
      (SELECT COUNT(*)::int FROM material_reads WHERE material_id = m.id) AS read_count,
      (
        SELECT COUNT(*)::int FROM users u2
        WHERE u2.role = 'STUDENT' AND u2.is_active = true
          AND (
            -- multi-kelas: ada di material_classes
            EXISTS (SELECT 1 FROM material_classes mc WHERE mc.material_id = m.id AND mc.class_id = u2.class_id)
            OR
            -- fallback: pakai class_id lama di kolom materials (untuk materi lama)
            (NOT EXISTS (SELECT 1 FROM material_classes mc WHERE mc.material_id = m.id)
             AND (m.class_id IS NULL OR m.class_id = u2.class_id))
          )
      ) AS total_students
     FROM materials m
     LEFT JOIN subjects s ON s.id = m.subject_id
     LEFT JOIN users u ON u.id = m.teacher_id
     LEFT JOIN classes c ON c.id = m.class_id
     ${whereClause}
     ORDER BY m.created_at DESC
     LIMIT $${queryParams.length + 1} OFFSET $${queryParams.length + 2}`,
    [...queryParams, limit, offset]
  );
  const materials = materialsResult[0];
  
  // Calculate read percentage for each material (cast ke int dulu)
  materials.forEach(m => {
    m.read_count     = Number(m.read_count     || 0);
    m.total_students = Number(m.total_students || 0);
    m.read_percentage = m.total_students > 0 ? Math.round((m.read_count / m.total_students) * 100) : 0;
  });
  
  const totalPages = Math.ceil(total / limit);

  res.render('admin/materials', {
    title: 'Kelola Materi',
    materials,
    subjects,
    teachers,
    classes,
    pagination: {
      page,
      limit,
      total,
      totalPages
    },
    filters: {
      search,
      subject: subjectFilter,
      teacher: teacherFilter,
      class: classFilter,
      status: statusFilter
    }
  });
});

// Get material detail JSON for modal
router.get('/materials/:id/json', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT 
        m.id, m.title, m.description, m.content_html, m.embed_type, m.embed_url,
        m.subject_id, m.teacher_id, m.class_id, m.is_published,
        m.auto_complete_minutes, m.created_at,
        s.name AS subject_name,
        u.full_name AS teacher_name,
        c.name AS class_name,
        (SELECT COUNT(*) FROM material_reads WHERE material_id = m.id) AS read_count,
        (SELECT COUNT(*) FROM material_reads WHERE material_id = m.id AND completed_at IS NOT NULL) AS completed_count
       FROM materials m
       LEFT JOIN subjects s ON s.id = m.subject_id
       LEFT JOIN users u ON u.id = m.teacher_id
       LEFT JOIN classes c ON c.id = m.class_id
       WHERE m.id = $1
       LIMIT 1`,
      [req.params.id]
    );
    const material = result[0] && result[0][0];
    if (!material) return res.status(404).json({ ok: false, message: 'Materi tidak ditemukan.' });
    return res.json({ ok: true, material });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ ok: false, message: 'Gagal memuat data materi.' });
  }
});

// Toggle publish status
router.post('/materials/:id/toggle-publish', async (req, res) => {
  try {
    await pool.query(
      `UPDATE materials SET is_published = NOT is_published WHERE id=$1`,
      [req.params.id]
    );
    req.flash('success', 'Status publikasi materi diperbarui.');
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal memperbarui status publikasi.');
  }
  res.redirect('/admin/materials');
});

// Delete material
router.delete('/materials/:id', async (req, res) => {
  try {
    await pool.query(`DELETE FROM materials WHERE id=$1`, [req.params.id]);
    req.flash('success', 'Materi berhasil dihapus.');
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal menghapus materi.');
  }
  res.redirect('/admin/materials');
});

// Bulk delete materials
router.post('/materials/bulk-delete', async (req, res) => {
  let material_ids = req.body.material_ids;
  
  if (typeof material_ids === 'string') {
    try {
      material_ids = JSON.parse(material_ids);
    } catch (e) {
      req.flash('error', 'Format data tidak valid.');
      return res.redirect('/admin/materials');
    }
  }
  
  if (!material_ids || !Array.isArray(material_ids) || material_ids.length === 0) {
    req.flash('error', 'Tidak ada materi yang dipilih untuk dihapus.');
    return res.redirect('/admin/materials');
  }

  const validIds = material_ids.map(id => parseInt(id)).filter(id => !isNaN(id) && id > 0);
  
  if (validIds.length === 0) {
    req.flash('error', 'Tidak ada ID materi yang valid.');
    return res.redirect('/admin/materials');
  }

  const client = await pool.getConnection();
  let deleted = 0;
  
  try {
    // begin (no-transaction);
    
    const placeholders = validIds.map((_, i) => `$${i + 1}`).join(',');
    
    // Delete related data
    await pool.query(`DELETE FROM material_reads WHERE material_id IN (${placeholders})`, validIds);
    
    // Try to delete from material_classes if table exists
    try {
      await pool.query(`DELETE FROM material_classes WHERE material_id IN (${placeholders})`, validIds);
    } catch (err) {
      console.log('material_classes table not found, skipping...');
    }
    
    // Delete materials
    const result = await pool.query(`DELETE FROM materials WHERE id IN (${placeholders})`, validIds);
    deleted = result.affectedRows || 0;
    
    // commit done (no-transaction);
    req.flash('success', `Berhasil menghapus ${deleted} materi dan data terkait.`);
  } catch (e) {
    // rollback done (no-transaction);
    console.error(e);
    req.flash('error', 'Gagal menghapus materi. Terjadi kesalahan pada database.');
  } finally {
    // release (no-transaction);
  }
  
  res.redirect('/admin/materials');
});

// ===== VIOLATIONS - SISWA TERKUNCI =====
router.get('/violations/locked', async (req, res) => {
  try {
    const [locked] = await pq(
      `SELECT a.id AS attempt_id, a.unlock_token, a.locked_at, a.unlock_count,
              u.full_name AS student_name, u.username,
              c.name AS class_name,
              e.title AS exam_title, e.id AS exam_id,
              COUNT(av.id) AS violation_count
       FROM attempts a
       JOIN users u ON u.id = a.student_id
       JOIN exams e ON e.id = a.exam_id
       LEFT JOIN classes c ON c.id = u.class_id
       LEFT JOIN attempt_violations av ON av.attempt_id = a.id
       WHERE a.is_locked = true AND a.status = 'IN_PROGRESS'
       GROUP BY a.id, u.full_name, u.username, c.name, e.title, e.id
       ORDER BY
         CASE
           WHEN c.name ~* '^XII' THEN 3
           WHEN c.name ~* '^XI'  THEN 2
           WHEN c.name ~* '^X'   THEN 1
           ELSE 4
         END,
         regexp_replace(upper(COALESCE(c.name,'')), '^(XII|XI|X)\\s+', '') ASC,
         (regexp_match(c.name, '(\\d+)\\s*$'))[1]::int NULLS LAST,
         u.full_name ASC;`
    );
    res.render('teacher/violations_locked', { title: 'Siswa Terkunci', locked, user: req.session.user });
  } catch(e) {
    console.error(e);
    req.flash('error', 'Gagal memuat data.');
    res.redirect('/admin');
  }
});

router.post('/violations/unlock/:attemptId', async (req, res) => {
  const { attemptId } = req.params;
  try {
    const result = await pool.query(
      `SELECT id FROM attempts WHERE id=$1 AND is_locked=true LIMIT 1`,
      [attemptId]
    );
    if (!result[0][0]) return res.json({ ok: false, message: 'Attempt tidak ditemukan.' });
    await pool.query(
      `UPDATE attempts SET is_locked=false, unlock_token=null, unlock_count=unlock_count+1 WHERE id=$1`,
      [attemptId]
    );
    return res.json({ ok: true });
  } catch(e) {
    return res.json({ ok: false, message: e.message });
  }
});

// Setujui massal - buka kunci banyak siswa sekaligus (admin)
router.post('/violations/unlock-bulk', async (req, res) => {
  let ids = req.body.attempt_ids || [];
  if (!Array.isArray(ids)) ids = [ids];
  ids = ids.map(Number).filter(Boolean);
  if (!ids.length) return res.json({ ok: false, message: 'Tidak ada siswa dipilih.' });
  try {
    const placeholders = ids.map((_, i) => `:id${i}`).join(',');
    const paramObj = {};
    ids.forEach((id, i) => { paramObj[`id${i}`] = id; });
    await pool.query(
      `UPDATE attempts SET is_locked=false, unlock_token=null, unlock_count=unlock_count+1
       WHERE id IN (${placeholders}) AND is_locked=true;`,
      paramObj
    );
    return res.json({ ok: true, count: ids.length });
  } catch(e) {
    return res.json({ ok: false, message: e.message });
  }
});

// ===== GRADES (NILAI) =====
// ── Download siswa belum mengerjakan ─────────────────────────────────────────
router.get('/grades/download-not-yet', async (req, res) => {
  const exam_id  = (req.query.exam_id  || '').trim();
  const class_id = (req.query.class_id || '').trim();
  if (!exam_id) return res.redirect('/admin/grades');

  try {
    // Ambil judul ujian
    const examRes = await pool.query(`SELECT title FROM exams WHERE id=$1 LIMIT 1`, [exam_id]);
    const examTitle = examRes[0][0]?.title || 'ujian';

    const notYetRes = await pool.query(`
      SELECT
        ROW_NUMBER() OVER (
          ORDER BY
            CASE WHEN c.name ~* '^XII' THEN 3 WHEN c.name ~* '^XI' THEN 2 WHEN c.name ~* '^X' THEN 1 ELSE 4 END,
            regexp_replace(upper(COALESCE(c.name,'')), '^(XII|XI|X)\\s+', '') ASC,
            (regexp_match(c.name, '(\\d+)\\s*$'))[1]::int NULLS LAST,
            u.full_name ASC
        ) AS no,
        c.name AS kelas,
        u.full_name AS nama_siswa,
        u.username
      FROM exams e
      JOIN exam_classes ec ON ec.exam_id = e.id
      JOIN users u ON u.class_id = ec.class_id AND u.role = 'STUDENT' AND u.is_active = true
      LEFT JOIN classes c ON c.id = u.class_id
      WHERE e.id = $1
        AND NOT EXISTS (SELECT 1 FROM attempts a WHERE a.exam_id = e.id AND a.student_id = u.id)
        ${class_id ? 'AND u.class_id = $2' : ''}
      ORDER BY
        CASE WHEN c.name ~* '^XII' THEN 3 WHEN c.name ~* '^XI' THEN 2 WHEN c.name ~* '^X' THEN 1 ELSE 4 END ASC,
        regexp_replace(upper(COALESCE(c.name,'')), '^(XII|XI|X)\\s+', '') ASC,
        (regexp_match(c.name, '(\\d+)\\s*$'))[1]::int NULLS LAST,
        u.full_name ASC
    `, class_id ? [exam_id, class_id] : [exam_id]);

    const rows = notYetRes[0] || [];
    if (!rows.length) {
      req.flash('success', 'Semua siswa sudah mengerjakan ujian ini.');
      return res.redirect(`/admin/grades?exam_id=${exam_id}`);
    }

    const data = rows.map(r => ({
      'No':         r.no,
      'Kelas':      r.kelas || '-',
      'Nama Siswa': r.nama_siswa,
      'Username':   r.username,
      'Status':     'Belum Mengerjakan',
    }));

    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet(data);
    ws['!cols'] = [{wch:5},{wch:14},{wch:35},{wch:25},{wch:20}];
    XLSX.utils.book_append_sheet(wb, ws, 'Belum Mengerjakan');

    const now    = new Date().toISOString().slice(0,10);
    // Ambil nama mapel dan kelas dari exam_classes untuk nama file yang informatif
    let fileLabel = examTitle.replace(/[^a-zA-Z0-9 ]/g, '').replace(/\s+/g, '_').slice(0, 40);
    try {
      const [[examInfo]] = await pool.query(
        `SELECT e.title, s.name AS subject_name
         FROM exams e
         LEFT JOIN subjects s ON s.id = e.subject_id
         WHERE e.id = $1 LIMIT 1`,
        [exam_id]
      );
      let kelasName = '';
      if (class_id) {
        const [[ci]] = await pool.query(`SELECT name FROM classes WHERE id=$1 LIMIT 1`, [class_id]);
        kelasName = ci ? ci.name : '';
      } else {
        const [ecRows] = await pool.query(
          `SELECT c.name FROM exam_classes ec JOIN classes c ON c.id = ec.class_id WHERE ec.exam_id = $1 ORDER BY c.name`,
          [exam_id]
        );
        if (ecRows && ecRows.length === 1) {
          kelasName = ecRows[0].name;
        } else if (ecRows && ecRows.length > 1) {
          const levels = { 'XII': 0, 'XI': 0, 'X': 0 };
          for (const r of ecRows) {
            if (/^XII/i.test(r.name)) levels['XII']++;
            else if (/^XI/i.test(r.name)) levels['XI']++;
            else if (/^X/i.test(r.name)) levels['X']++;
          }
          const dominated = Object.entries(levels).filter(([,v]) => v > 0);
          kelasName = dominated.length === 1
            ? `Kelas_${dominated[0][0]}`
            : dominated.map(([k]) => k).join('_');
        }
      }
      if (examInfo) {
        const mapel = (examInfo.subject_name || examInfo.title || '').replace(/[^a-zA-Z0-9 ]/g, '').trim();
        const kelas = kelasName.replace(/[^a-zA-Z0-9 \-]/g, '').trim();
        fileLabel   = [mapel, kelas].filter(Boolean).join('_').replace(/\s+/g, '_').slice(0, 60) || fileLabel;
      }
    } catch(_) {}
    const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Disposition', `attachment; filename="BelumMengerjakan_${fileLabel}_${now}.xlsx"`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buffer);
  } catch(e) {
    console.error('Download not-yet error:', e.message);
    req.flash('error', 'Gagal mengunduh: ' + e.message);
    res.redirect(`/admin/grades?exam_id=${exam_id}`);
  }
});

// ── Download Nilai Excel ──────────────────────────────────────────────────────
router.get('/grades/download', async (req, res) => {
  const exam_id    = (req.query.exam_id    || '').trim();
  const class_id   = (req.query.class_id   || '').trim();
  const teacher_id = (req.query.teacher_id || '').trim();
  const status     = (req.query.status     || '').trim();
  const result     = (req.query.result     || '').trim();
  const q          = (req.query.q          || '').trim();

  const where  = ['1=1'];
  const params = [];

  if (exam_id)    { params.push(exam_id);    where.push(`e.id=$${params.length}`); }
  if (class_id)   { params.push(class_id);   where.push(`u.class_id=$${params.length}`); }
  if (teacher_id) { params.push(teacher_id); where.push(`e.teacher_id=$${params.length}`); }
  if (status)     { params.push(status);     where.push(`a.status=$${params.length}`); }
  if (result === 'LULUS')       where.push("a.status='SUBMITTED' AND a.score >= e.pass_score");
  if (result === 'TIDAK_LULUS') where.push("a.status='SUBMITTED' AND a.score < e.pass_score");
  if (q) {
    params.push('%' + q + '%');
    where.push(`(u.full_name ILIKE $${params.length} OR u.username ILIKE $${params.length} OR e.title ILIKE $${params.length})`);
  }

  try {
    const dlResult = await pool.query(
      `SELECT
        ROW_NUMBER() OVER (
          ORDER BY
            CASE WHEN c.name ~* '^XII' THEN 3 WHEN c.name ~* '^XI' THEN 2 WHEN c.name ~* '^X' THEN 1 ELSE 4 END,
            regexp_replace(upper(COALESCE(c.name,'')), '^(XII|XI|X)\\s+', '') ASC,
            (regexp_match(c.name, '(\\d+)\\s*$'))[1]::int NULLS LAST,
            u.full_name ASC
        ) AS no,
        c.name AS kelas,
        u.full_name AS nama_siswa,
        u.username,
        e.title AS ujian,
        t.full_name AS guru,
        a.status,
        a.score AS nilai,
        e.pass_score AS nilai_lulus,
        a.correct_count,
        a.wrong_count,
        a.total_points,
        (SELECT COUNT(*) FROM questions WHERE exam_id = e.id) AS total_soal,
        CASE
          WHEN a.status='SUBMITTED' AND a.score >= e.pass_score THEN 'LULUS'
          WHEN a.status='SUBMITTED' AND a.score < e.pass_score  THEN 'TIDAK LULUS'
          ELSE '-'
        END AS keterangan,
        a.started_at,
        a.finished_at
       FROM attempts a
       JOIN exams e ON e.id=a.exam_id
       JOIN users u ON u.id=a.student_id
       LEFT JOIN classes c ON c.id=u.class_id
       LEFT JOIN users t ON t.id=e.teacher_id
       WHERE ${where.join(' AND ')}
       ORDER BY
         CASE WHEN c.name ~* '^XII' THEN 3 WHEN c.name ~* '^XI' THEN 2 WHEN c.name ~* '^X' THEN 1 ELSE 4 END ASC,
         regexp_replace(upper(COALESCE(c.name,'')), '^(XII|XI|X)\\s+', '') ASC,
         (regexp_match(c.name, '(\\d+)\\s*$'))[1]::int NULLS LAST,
         u.full_name ASC,
         e.title ASC`,
      params
    );
    const rows = dlResult[0];

    if (!rows.length) {
      req.flash('error', 'Tidak ada data nilai untuk diunduh.');
      return res.redirect('/admin/grades');
    }

    const data = rows.map(r => {
      const isSubmitted = r.status === 'SUBMITTED';
      const totalQ      = Number(r.total_soal    || 0);
      const correct     = Number(r.correct_count || 0);
      const wrong       = Number(r.wrong_count   || 0);
      const pctBenar    = totalQ > 0 && isSubmitted ? ((correct / totalQ) * 100).toFixed(1) + '%' : '-';
      const submitted   = Number(r.nilai_lulus   || 0);
      return {
        'No':              r.no,
        'Kelas':           r.kelas || '-',
        'Nama Siswa':      r.nama_siswa,
        'Username':        r.username,
        'Ujian':           r.ujian,
        'Guru':            r.guru || '-',
        'Nilai':           isSubmitted ? Number(r.nilai) || 0 : '-',
        'Passing Score':   submitted,
        'Keterangan':      r.keterangan,
        'Total Soal':      totalQ || '-',
        'Jawaban Benar':   isSubmitted ? correct : '-',
        'Jawaban Salah':   isSubmitted ? wrong   : '-',
        '% Benar':         pctBenar,
        'Status':          r.status,
        'Waktu Mulai':     r.started_at   ? new Date(r.started_at).toLocaleString('id-ID')   : '-',
        'Waktu Selesai':   r.finished_at  ? new Date(r.finished_at).toLocaleString('id-ID')  : '-',
      };
    });

    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet(data);
    ws['!cols'] = [
      {wch:5},{wch:14},{wch:30},{wch:20},{wch:30},{wch:25},
      {wch:8},{wch:13},{wch:13},{wch:10},{wch:14},{wch:14},{wch:10},{wch:12},{wch:20},{wch:20}
    ];
    XLSX.utils.book_append_sheet(wb, ws, 'Nilai');

    // Sheet Rekap Per Kelas (jika filter ujian tertentu)
    if (exam_id) {
      const [classRows] = await pool.query(
        `SELECT
           c.name AS kelas,
           COUNT(DISTINCT a.student_id) AS total_siswa,
           COUNT(CASE WHEN a.status='SUBMITTED' THEN 1 END) AS sudah_submit,
           COUNT(CASE WHEN a.status='SUBMITTED' AND a.score >= e.pass_score THEN 1 END) AS lulus,
           ROUND(AVG(CASE WHEN a.status='SUBMITTED' THEN a.score END),1) AS rata_nilai,
           MAX(CASE WHEN a.status='SUBMITTED' THEN a.score END) AS nilai_max,
           MIN(CASE WHEN a.status='SUBMITTED' THEN a.score END) AS nilai_min,
           ROUND(AVG(CASE WHEN a.status='SUBMITTED' THEN a.correct_count END),1) AS rata_benar,
           ROUND(AVG(CASE WHEN a.status='SUBMITTED' THEN a.wrong_count END),1) AS rata_salah,
           (SELECT COUNT(*) FROM questions WHERE exam_id=$1) AS total_soal
         FROM attempts a
         JOIN exams e ON e.id=a.exam_id
         JOIN users u ON u.id=a.student_id
         LEFT JOIN classes c ON c.id=u.class_id
         WHERE e.id=$1 AND a.status='SUBMITTED'
         GROUP BY c.name
         ORDER BY
           CASE WHEN c.name ~* '^XII' THEN 3 WHEN c.name ~* '^XI' THEN 2 WHEN c.name ~* '^X' THEN 1 ELSE 4 END,
           regexp_replace(upper(COALESCE(c.name,'')), '^(XII|XI|X)\\s+', '') ASC,
           (regexp_match(c.name, '(\\d+)\\s*$'))[1]::int NULLS LAST`,
        [exam_id]
      );
      if (classRows.length > 0) {
        const classData = classRows.map((r, i) => ({
          'No':              i + 1,
          'Kelas':           r.kelas || '-',
          'Total Siswa':     r.total_siswa,
          'Sudah Submit':    r.sudah_submit,
          'Lulus':           r.lulus,
          'Tidak Lulus':     Number(r.sudah_submit) - Number(r.lulus),
          '% Kelulusan':     r.sudah_submit > 0 ? ((r.lulus / r.sudah_submit) * 100).toFixed(1) + '%' : '-',
          'Rata-rata Nilai': r.rata_nilai != null ? Number(r.rata_nilai).toFixed(1) : '-',
          'Nilai Tertinggi': r.nilai_max || '-',
          'Nilai Terendah':  r.nilai_min || '-',
          'Rata-rata Benar': r.rata_benar != null ? Number(r.rata_benar).toFixed(1) : '-',
          'Rata-rata Salah': r.rata_salah != null ? Number(r.rata_salah).toFixed(1) : '-',
          'Total Soal':      r.total_soal || '-',
        }));
        const wsKelas = XLSX.utils.json_to_sheet(classData);
        wsKelas['!cols'] = [{wch:5},{wch:15},{wch:12},{wch:13},{wch:8},{wch:12},{wch:12},{wch:15},{wch:15},{wch:15},{wch:15},{wch:15},{wch:10}];
        XLSX.utils.book_append_sheet(wb, wsKelas, 'Rekap Per Kelas');
      }

      // Sheet Analisis Soal (jika filter ujian tertentu)
      const [soalRows] = await pool.query(
        `SELECT
           q.id AS soal_id,
           ROW_NUMBER() OVER (ORDER BY q.id ASC) AS no_soal,
           LEFT(REGEXP_REPLACE(q.question_text, '<[^>]+>', '', 'g'), 120) AS teks_soal,
           q.points,
           COUNT(DISTINCT aa.attempt_id) FILTER (WHERE a.status='SUBMITTED') AS total_jawab,
           COUNT(DISTINCT aa.attempt_id) FILTER (WHERE aa.is_correct=true AND a.status='SUBMITTED') AS benar,
           COUNT(DISTINCT aa.attempt_id) FILTER (WHERE aa.is_correct=false AND a.status='SUBMITTED' AND aa.option_id IS NOT NULL) AS salah,
           COUNT(DISTINCT aa.attempt_id) FILTER (WHERE aa.option_id IS NULL AND a.status='SUBMITTED') AS tidak_jawab,
           ROUND(
             100.0 * COUNT(DISTINCT aa.attempt_id) FILTER (WHERE aa.is_correct=true AND a.status='SUBMITTED')
             / NULLIF(COUNT(DISTINCT aa.attempt_id) FILTER (WHERE a.status='SUBMITTED'), 0)
           , 1) AS pct_benar,
           COUNT(DISTINCT aa.attempt_id) FILTER (WHERE o.option_label='A' AND a.status='SUBMITTED' AND aa.option_id IS NOT NULL) AS pilih_a,
           COUNT(DISTINCT aa.attempt_id) FILTER (WHERE o.option_label='B' AND a.status='SUBMITTED' AND aa.option_id IS NOT NULL) AS pilih_b,
           COUNT(DISTINCT aa.attempt_id) FILTER (WHERE o.option_label='C' AND a.status='SUBMITTED' AND aa.option_id IS NOT NULL) AS pilih_c,
           COUNT(DISTINCT aa.attempt_id) FILTER (WHERE o.option_label='D' AND a.status='SUBMITTED' AND aa.option_id IS NOT NULL) AS pilih_d,
           COUNT(DISTINCT aa.attempt_id) FILTER (WHERE o.option_label='E' AND a.status='SUBMITTED' AND aa.option_id IS NOT NULL) AS pilih_e,
           STRING_AGG(DISTINCT o2.option_label, ',' ORDER BY o2.option_label) FILTER (WHERE o2.is_correct=true) AS kunci
         FROM questions q
         JOIN attempts a ON a.exam_id=q.exam_id AND a.status='SUBMITTED'
         LEFT JOIN attempt_answers aa ON aa.question_id=q.id AND aa.attempt_id=a.id
         LEFT JOIN options o ON o.id=aa.option_id
         LEFT JOIN options o2 ON o2.question_id=q.id
         WHERE q.exam_id=$1 AND a.exam_id=$1
         GROUP BY q.id, q.question_text, q.points
         ORDER BY q.id ASC;`,
        [exam_id]
      );
      if (soalRows.length > 0) {
        const soalData = soalRows.map(r => {
          const pct = r.pct_benar != null ? Number(r.pct_benar).toFixed(1) + '%' : '-';
          const tingkat = r.pct_benar == null ? '-'
            : r.pct_benar >= 70 ? 'Mudah'
            : r.pct_benar >= 30 ? 'Sedang'
            : 'Sulit';
          return {
            'No':          r.no_soal,
            'Teks Soal':   r.teks_soal || '-',
            'Poin':        r.points,
            'Kunci':       r.kunci || '-',
            'Total Jawab': r.total_jawab,
            'Benar':       r.benar,
            'Salah':       r.salah,
            'Tdk Jawab':   r.tidak_jawab,
            '% Benar':     pct,
            'Tingkat':     tingkat,
            'Pilih A':     r.pilih_a || 0,
            'Pilih B':     r.pilih_b || 0,
            'Pilih C':     r.pilih_c || 0,
            'Pilih D':     r.pilih_d || 0,
            'Pilih E':     r.pilih_e || 0,
          };
        });
        const wsSoal = XLSX.utils.json_to_sheet(soalData);
        wsSoal['!cols'] = [
          {wch:5},{wch:60},{wch:6},{wch:8},{wch:12},{wch:8},{wch:8},{wch:10},
          {wch:10},{wch:8},{wch:9},{wch:9},{wch:9},{wch:9},{wch:9}
        ];
        XLSX.utils.book_append_sheet(wb, wsSoal, 'Analisis Soal');
      }
    }

    const now    = new Date().toISOString().slice(0,10);
    // Ambil nama mapel, ujian, dan kelas untuk nama file yang informatif
    let fileLabel = 'semua';
    try {
      if (exam_id) {
        // Ambil nama mapel dari exam
        const [[examInfo]] = await pool.query(
          `SELECT e.title, s.name AS subject_name
           FROM exams e
           LEFT JOIN subjects s ON s.id = e.subject_id
           WHERE e.id = $1 LIMIT 1`,
          [exam_id]
        );
        // Ambil kelas: prioritas filter class_id, lalu dari exam_classes
        let kelasName = '';
        if (class_id) {
          const [[ci]] = await pool.query(`SELECT name FROM classes WHERE id=$1 LIMIT 1`, [class_id]);
          kelasName = ci ? ci.name : '';
        } else {
          // Ambil semua kelas yang terdaftar di ujian ini
          const [ecRows] = await pool.query(
            `SELECT c.name FROM exam_classes ec JOIN classes c ON c.id = ec.class_id WHERE ec.exam_id = $1 ORDER BY c.name`,
            [exam_id]
          );
          if (ecRows && ecRows.length === 1) {
            // Hanya 1 kelas — tampilkan nama lengkap
            kelasName = ecRows[0].name;
          } else if (ecRows && ecRows.length > 1) {
            // Banyak kelas — deteksi tingkat dominan (X, XI, XII)
            const levels = { 'XII': 0, 'XI': 0, 'X': 0 };
            for (const r of ecRows) {
              if (/^XII/i.test(r.name)) levels['XII']++;
              else if (/^XI/i.test(r.name)) levels['XI']++;
              else if (/^X/i.test(r.name)) levels['X']++;
            }
            const dominated = Object.entries(levels).filter(([,v]) => v > 0);
            if (dominated.length === 1) {
              // Semua kelas satu tingkat
              kelasName = `Kelas_${dominated[0][0]}`;
            } else if (dominated.length > 1) {
              // Campuran tingkat
              kelasName = dominated.map(([k]) => k).join('_');
            }
          }
        }
        if (examInfo) {
          const mapel = (examInfo.subject_name || examInfo.title || 'Mapel').replace(/[^a-zA-Z0-9 ]/g, '').trim();
          const kelas = kelasName.replace(/[^a-zA-Z0-9 \-]/g, '').trim();
          fileLabel   = [mapel, kelas].filter(Boolean).join('_').replace(/\s+/g, '_').slice(0, 60);
        }
      } else if (class_id) {
        const [[classInfo]] = await pool.query(`SELECT name FROM classes WHERE id=$1 LIMIT 1`, [class_id]);
        fileLabel = classInfo ? classInfo.name.replace(/[^a-zA-Z0-9 ]/g, '').replace(/\s+/g,'_') : `kelas_${class_id}`;
      }
    } catch(_) {}

    const filename = `Nilai_${fileLabel}_${now}.xlsx`;
    const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buffer);
  } catch (e) {
    console.error('Download grades error:', e.message);
    req.flash('error', 'Gagal mengunduh nilai: ' + e.message);
    res.redirect('/admin/grades');
  }
});

router.get('/grades', async (req, res) => {
  const exam_id = (req.query.exam_id || '').trim();
  const class_id = (req.query.class_id || '').trim();
  const teacher_id = (req.query.teacher_id || '').trim();
  const subject_id = (req.query.subject_id || '').trim();
  const status = (req.query.status || '').trim();
  const result = (req.query.result || '').trim();
  const q = (req.query.q || '').trim();
  const page = parseInt(req.query.page) || 1;
  // Jika filter kelas dipilih, tampilkan semua sekaligus
  const defaultLimit = class_id ? 999 : 10;
  const limit = parseInt(req.query.limit) || defaultLimit;
  const offset = (page - 1) * limit;

  // Get filter options
  const [exams] = await pq(`SELECT id, title FROM exams ORDER BY title ASC;`);
  const [classes] = await pq(`SELECT id, name FROM classes ORDER BY ${CLASS_ORDER_SQL};`);
  const [teachers] = await pq(`SELECT id, full_name FROM users WHERE role='TEACHER' ORDER BY full_name ASC;`);
  const [subjects] = await pq(`SELECT id, name FROM subjects ORDER BY name ASC;`);

  const where = ['1=1'];
  const params = [];

  if (exam_id) {
    params.push(exam_id);
    where.push(`e.id=$${params.length}`);
  }
  if (subject_id) {
    params.push(subject_id);
    where.push(`e.subject_id=$${params.length}`);
  }
  if (class_id) {
    params.push(class_id);
    where.push(`u.class_id=$${params.length}`);
  }
  if (teacher_id) {
    params.push(teacher_id);
    where.push(`e.teacher_id=$${params.length}`);
  }
  if (status) {
    params.push(status);
    where.push(`a.status=$${params.length}`);
  }
  if (result && result === 'LULUS') {
    where.push("a.status='SUBMITTED' AND a.score >= e.pass_score");
  }
  if (result && result === 'TIDAK_LULUS') {
    where.push("a.status='SUBMITTED' AND a.score < e.pass_score");
  }
  if (q) {
    params.push('%' + q + '%');
    where.push(`(u.full_name ILIKE $${params.length} OR u.username ILIKE $${params.length} OR e.title ILIKE $${params.length})`);
  }

  // Count total
  const countResult = await pool.query(
    `SELECT COUNT(*) AS total
     FROM attempts a
     JOIN exams e ON e.id=a.exam_id
     JOIN users u ON u.id=a.student_id
     LEFT JOIN classes c ON c.id=u.class_id
     LEFT JOIN users t ON t.id=e.teacher_id
     WHERE ${where.join(' AND ')}`,
    params
  );
  const total = countResult[0][0].total;

  // Get paginated data
  const rowsResult = await pool.query(
    `SELECT a.id, a.score, a.status, a.started_at, a.finished_at,
            e.id AS exam_id, e.title AS exam_title, e.pass_score,
            u.full_name AS student_name, u.username,
            c.name AS class_name,
            t.full_name AS teacher_name
     FROM attempts a
     JOIN exams e ON e.id=a.exam_id
     JOIN users u ON u.id=a.student_id
     LEFT JOIN classes c ON c.id=u.class_id
     LEFT JOIN users t ON t.id=e.teacher_id
     WHERE ${where.join(' AND ')}
     ORDER BY
       CASE
         WHEN c.name ~* '^XII' THEN 3
         WHEN c.name ~* '^XI'  THEN 2
         WHEN c.name ~* '^X'   THEN 1
         ELSE 4
       END ASC,
       regexp_replace(upper(COALESCE(c.name,'')), '^(XII|XI|X)\\s+', '') ASC,
       (regexp_match(c.name, '(\\d+)\\s*$'))[1]::int NULLS LAST,
       u.full_name ASC,
       a.id DESC
     LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, limit, offset]
  );
  const rows = rowsResult[0];

  const rows2 = rows.map((r) => ({
    ...r,
    is_pass: r.status === 'SUBMITTED' ? Number(r.score) >= Number(r.pass_score) : 0
  }));

  // ── Statistik & siswa belum mengerjakan (hanya jika filter exam_id dipilih) ──
  let examStats = null;
  let notYetRows = [];

  if (exam_id) {
    try {
      // Statistik ringkas per ujian yang dipilih
      const statsRes = await pool.query(`
        SELECT
          COUNT(DISTINCT u.id) AS total_siswa,
          COUNT(DISTINCT a.student_id) FILTER (WHERE a.status = 'SUBMITTED') AS sudah_submit,
          COUNT(DISTINCT a.student_id) FILTER (WHERE a.status = 'IN_PROGRESS') AS sedang_kerjakan,
          COUNT(DISTINCT a.student_id) AS sudah_mulai,
          ROUND(AVG(a.score) FILTER (WHERE a.status = 'SUBMITTED'), 1) AS avg_nilai,
          COUNT(DISTINCT a.student_id) FILTER (WHERE a.status = 'SUBMITTED' AND a.score >= e.pass_score) AS lulus,
          COUNT(DISTINCT a.student_id) FILTER (WHERE a.status = 'SUBMITTED' AND a.score < e.pass_score) AS tidak_lulus
        FROM exams e
        JOIN exam_classes ec ON ec.exam_id = e.id
        JOIN users u ON u.class_id = ec.class_id AND u.role = 'STUDENT' AND u.is_active = true
        LEFT JOIN attempts a ON a.exam_id = e.id AND a.student_id = u.id
        WHERE e.id = $1
      `, [exam_id]);

      const st = statsRes[0][0];
      const totalSiswa = Number(st.total_siswa) || 0;
      const sudahMulai = Number(st.sudah_mulai) || 0;
      examStats = {
        total_siswa:       totalSiswa,
        sudah_submit:      Number(st.sudah_submit) || 0,
        sedang_kerjakan:   Number(st.sedang_kerjakan) || 0,
        belum_mengerjakan: totalSiswa - sudahMulai,
        avg_nilai:         st.avg_nilai ? parseFloat(st.avg_nilai) : 0,
        lulus:             Number(st.lulus) || 0,
        tidak_lulus:       Number(st.tidak_lulus) || 0,
      };

      // Daftar siswa yang BELUM mengerjakan (belum ada attempt sama sekali)
      const notYetRes = await pool.query(`
        SELECT
          u.id, u.full_name, u.username,
          c.name AS class_name
        FROM exams e
        JOIN exam_classes ec ON ec.exam_id = e.id
        JOIN users u ON u.class_id = ec.class_id AND u.role = 'STUDENT' AND u.is_active = true
        LEFT JOIN classes c ON c.id = u.class_id
        WHERE e.id = $1
          AND NOT EXISTS (
            SELECT 1 FROM attempts a WHERE a.exam_id = e.id AND a.student_id = u.id
          )
          ${class_id ? `AND u.class_id = $2` : ''}
        ORDER BY
          CASE WHEN c.name ~* '^XII' THEN 3 WHEN c.name ~* '^XI' THEN 2 WHEN c.name ~* '^X' THEN 1 ELSE 4 END ASC,
          regexp_replace(upper(COALESCE(c.name,'')), '^(XII|XI|X)\\s+', '') ASC,
          (regexp_match(c.name, '(\\d+)\\s*$'))[1]::int NULLS LAST,
          u.full_name ASC
      `, class_id ? [exam_id, class_id] : [exam_id]);
      notYetRows = notYetRes[0] || [];
    } catch(e) {
      console.error('Grades stats error:', e.message);
    }
  }

  res.render('admin/grades', {
    title: 'Kelola Nilai',
    rows: rows2,
    exams,
    classes,
    teachers,
    subjects,
    filters: { exam_id, class_id, teacher_id, subject_id, status, result, q },
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit)
    },
    examStats,
    notYetRows
  });
});

// Detail attempt untuk admin
router.get('/attempts/:id/detail', async (req, res) => {
  const attemptId = req.params.id;
  try {
    const attemptResult = await pool.query(
      `SELECT a.*, e.title AS exam_title, e.pass_score, e.id AS exam_id,
              u.full_name AS student_name, u.username,
              s.name AS subject_name, t.full_name AS teacher_name,
              c.name AS class_name
       FROM attempts a
       JOIN exams e ON e.id=a.exam_id
       JOIN users u ON u.id=a.student_id
       JOIN subjects s ON s.id=e.subject_id
       JOIN users t ON t.id=e.teacher_id
       LEFT JOIN classes c ON c.id=u.class_id
       WHERE a.id=$1 LIMIT 1`,
      [attemptId]
    );
    const attempt = attemptResult[0] && attemptResult[0][0];
    if (!attempt) { req.flash('error','Attempt tidak ditemukan.'); return res.redirect('/admin/grades'); }

    // Ambil jawaban + opsi
    const ansResult = await pool.query(
      `SELECT aa.question_id, aa.option_id AS chosen_option_id, aa.is_correct,
              aa.selected_option_ids, aa.partial_points,
              q.question_text, q.question_image, q.points, q.question_type
       FROM attempt_answers aa
       JOIN questions q ON q.id=aa.question_id
       WHERE aa.attempt_id=$1 ORDER BY aa.id ASC`,
      [attemptId]
    );
    const ans = ansResult[0];

    const qids = ans.map(a => a.question_id);
    let optionsMap = {};
    if (qids.length) {
      const ph = qids.map((_,i) => `$${i+1}`).join(',');
      const optsResult = await pool.query(
        `SELECT id, question_id, option_label, option_text, is_correct FROM options WHERE question_id IN (${ph}) ORDER BY question_id ASC, option_label ASC`,
        qids
      );
      for (const o of optsResult[0]) {
        if (!optionsMap[o.question_id]) optionsMap[o.question_id] = [];
        optionsMap[o.question_id].push(o);
      }
    }

    const answers = ans.map(a => {
      const opts = optionsMap[a.question_id] || [];
      const correct = opts.find(o => o.is_correct === true || o.is_correct === 1) || null;
      return { ...a, options: opts, correct_option_id: correct ? correct.id : null };
    });

    // Log pelanggaran anti-cheat
    let violations = [];
    try {
      const vResult = await pool.query(
        `SELECT violation_type, details, created_at FROM attempt_violations WHERE attempt_id=$1 ORDER BY id ASC LIMIT 300`,
        [attemptId]
      );
      violations = vResult[0] || [];
    } catch(_) {}

    res.render('admin/attempt_detail', {
      title: 'Detail Nilai',
      attempt,
      exam: { id: attempt.exam_id, title: attempt.exam_title, pass_score: attempt.pass_score },
      student: { full_name: attempt.student_name, username: attempt.username, class_name: attempt.class_name },
      answers,
      violations
    });
  } catch(e) {
    console.error(e);
    req.flash('error','Gagal memuat detail: ' + e.message);
    res.redirect('/admin/grades');
  }
});

// Bulk reset nilai untuk admin
router.post('/attempts/bulk-reset', async (req, res) => {
  // Debug logging
  console.log('=== ADMIN BULK RESET DEBUG ===');
  console.log('req.body:', req.body);
  console.log('req.body keys:', Object.keys(req.body));
  
  let attempt_ids = req.body['attempt_ids[]'] || req.body.attempt_ids || [];
  
  console.log('attempt_ids raw:', attempt_ids);
  console.log('attempt_ids type:', typeof attempt_ids);
  console.log('attempt_ids isArray:', Array.isArray(attempt_ids));
  
  // Ensure it's an array
  if (!Array.isArray(attempt_ids)) {
    attempt_ids = [attempt_ids];
  }
  
  // Filter out empty values
  attempt_ids = attempt_ids.filter(id => id && id.toString().trim() !== '');
  
  console.log('attempt_ids filtered:', attempt_ids);
  
  if (attempt_ids.length === 0) {
    console.log('No attempt_ids found, redirecting with error');
    req.flash('error', 'Tidak ada nilai yang dipilih untuk direset.');
    return res.redirect('/admin/grades');
  }

  // Convert to integers and filter valid IDs
  const validIds = attempt_ids.map(id => parseInt(id)).filter(id => !isNaN(id) && id > 0);
  
  console.log('validIds:', validIds);
  
  if (validIds.length === 0) {
    console.log('No valid IDs found');
    req.flash('error', 'Tidak ada ID attempt yang valid.');
    return res.redirect('/admin/grades');
  }

  const client = await pool.getConnection();
  let deleted = 0;
  
  try {
    // begin (no-transaction);
    
    // Get attempt details for logging
    const placeholders = validIds.map((_, i) => `$${i + 1}`).join(',');
    const attemptsResult = await pool.query(
      `SELECT a.id, e.title AS exam_title, u.full_name AS student_name
       FROM attempts a
       JOIN exams e ON e.id=a.exam_id
       JOIN users u ON u.id=a.student_id
       WHERE a.id IN (${placeholders})`,
      validIds
    );
    const attempts = attemptsResult[0];
    
    console.log('Found attempts:', attempts.length, 'Expected:', validIds.length);
    
    if (attempts.length === 0) {
      // rollback done (no-transaction);
      req.flash('error', 'Tidak ada attempt yang ditemukan.');
      return res.redirect('/admin/grades');
    }
    
    // Delete attempts (attempt_answers will be deleted automatically via CASCADE)
    const result = await pool.query(
      `DELETE FROM attempts WHERE id IN (${placeholders})`,
      validIds
    );
    
    deleted = result.affectedRows || 0;
    console.log('Deleted attempts:', deleted);
    
    // commit done (no-transaction);
    req.flash('success', `Berhasil reset ${deleted} nilai siswa. Siswa dapat mengulang ujian.`);
  } catch (e) {
    // rollback done (no-transaction);
    console.error('Admin bulk reset error:', e);
    req.flash('error', `Gagal reset nilai. Error: ${e.message}`);
  } finally {
    // release (no-transaction);
  }
  
  res.redirect('/admin/grades');
});

// Reset individual attempt untuk admin
router.post('/attempts/:id/reset', async (req, res) => {
  const attemptId = req.params.id;

  // Get attempt details
  const attemptResult = await pool.query(
    `SELECT a.id, a.exam_id, e.title AS exam_title, u.full_name AS student_name
     FROM attempts a
     JOIN exams e ON e.id=a.exam_id
     JOIN users u ON u.id=a.student_id
     WHERE a.id=$1 LIMIT 1`,
    [attemptId]
  );
  const attempt = attemptResult[0] && attemptResult[0][0];

  if (!attempt) {
    req.flash('error', 'Hasil ujian tidak ditemukan.');
    return res.redirect('/admin/grades');
  }

  try {
    // Delete attempt (attempt_answers will be deleted automatically via CASCADE)
    await pool.query(`DELETE FROM attempts WHERE id=$1`, [attemptId]);
    req.flash(
      'success',
      `Berhasil reset nilai ${attempt.student_name} untuk ujian: ${attempt.exam_title}. Siswa dapat mengulang ujian.`
    );
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal reset nilai.');
  }

  return res.redirect('/admin/grades');
});


// ===== ASSIGNMENTS MANAGEMENT =====

// ===== PEMANTAUAN TUGAS ADMIN =====
router.get('/assignments/monitoring', async (req, res) => {
  const assignment_id = req.query.assignment_id || '';
  const class_id = req.query.class_id || '';
  const teacher_id = req.query.teacher_id || '';

  const [allAssignments] = await pq(
    `SELECT a.id, a.title, u.full_name AS teacher_name
     FROM assignments a JOIN users u ON u.id=a.teacher_id
     ORDER BY a.created_at DESC;`
  );
  const [classes] = await pq(`SELECT id, name FROM classes ORDER BY ${CLASS_ORDER_SQL};`);
  const [teachers] = await pq(`SELECT id, full_name FROM users WHERE role='TEACHER' ORDER BY full_name ASC;`);

  let submissions = [];
  if (assignment_id) {
    let submParams = [assignment_id];
    let submQuery = `SELECT u.id AS student_id, u.full_name AS student_name, u.username,
              c.name AS class_name, t.full_name AS teacher_name,
              sub.id AS submission_id, sub.file_path, sub.file_name,
              sub.link_url, sub.notes, sub.submitted_at, sub.score, sub.feedback
       FROM users u
       INNER JOIN assignment_classes ac ON ac.class_id=u.class_id AND ac.assignment_id=$1
       LEFT JOIN classes c ON c.id=u.class_id
       LEFT JOIN assignments a ON a.id=$1
       LEFT JOIN users t ON t.id=a.teacher_id
       LEFT JOIN assignment_submissions sub ON sub.assignment_id=$1 AND sub.student_id=u.id
       WHERE u.role='STUDENT' AND u.is_active=true`;
    if (class_id) {
      submParams.push(class_id);
      submQuery += ` AND u.class_id=$${submParams.length}`;
    }
    submQuery += ` ORDER BY c.name ASC, u.full_name ASC`;
    const submResult = await pool.query(submQuery, submParams);
    submissions = submResult[0];
  }

  const total = submissions.length;
  const submitted = submissions.filter(s => s.submission_id).length;
  const graded = submissions.filter(s => s.score !== null).length;

  res.render('admin/assignment_monitoring', {
    title: 'Pemantauan Tugas',
    allAssignments, classes, teachers, submissions,
    filters: { assignment_id, class_id, teacher_id },
    stats: { total, submitted, notSubmitted: total - submitted, graded }
  });
});

// GET Admin Assignments List
router.get('/assignments', async (req, res) => {
  try {
    const search = (req.query.search || '').trim();
    const subject_id = req.query.subject_id || '';
    const status = req.query.status || '';

    // Get subjects for filter
    const [subjects] = await pq(`SELECT id, name FROM subjects ORDER BY name ASC;`);

    // Build WHERE clause - PostgreSQL style
    let whereConditions = ['1=1'];
    let queryParams = [];

    if (search) {
      queryParams.push(`%${search}%`);
      whereConditions.push(`(a.title ILIKE $${queryParams.length} OR u.full_name ILIKE $${queryParams.length})`);
    }

    if (subject_id) {
      queryParams.push(subject_id);
      whereConditions.push(`a.subject_id = $${queryParams.length}`);
    }

    if (status === 'published') {
      whereConditions.push(`a.is_published = true`);
    } else if (status === 'draft') {
      whereConditions.push(`a.is_published = false`);
    }

    const whereClause = whereConditions.join(' AND ');

    // Get assignments
    const assignmentsResult = await pool.query(
      `SELECT 
        a.*,
        u.full_name as teacher_name,
        s.name as subject_name,
        (SELECT STRING_AGG(c2.name, ', ' ORDER BY c2.name) FROM assignment_classes ac2 JOIN classes c2 ON c2.id = ac2.class_id WHERE ac2.assignment_id = a.id) as class_name,
        (SELECT COUNT(*) FROM assignment_submissions WHERE assignment_id = a.id) as submission_count,
        (SELECT COUNT(DISTINCT u2.id) FROM users u2 JOIN assignment_classes ac3 ON ac3.class_id = u2.class_id WHERE ac3.assignment_id = a.id AND u2.role='STUDENT' AND u2.is_active=true) AS total_students
      FROM assignments a
      JOIN users u ON a.teacher_id = u.id
      JOIN subjects s ON a.subject_id = s.id
      WHERE ${whereClause}
      ORDER BY a.created_at DESC`,
      queryParams
    );
    const assignments = assignmentsResult[0];
    
    // Calculate submission percentage for each assignment
    assignments.forEach(assignment => {
      assignment.submission_percentage = assignment.total_students > 0 ? Math.round((assignment.submission_count / assignment.total_students) * 100) : 0;
    });

    // Get stats
    const statsResult = await pool.query(`
      SELECT 
        COUNT(*) as total,
        SUM(CASE WHEN is_published = true THEN 1 ELSE 0 END) as published,
        SUM(CASE WHEN is_published = false THEN 1 ELSE 0 END) as draft,
        (SELECT COUNT(*) FROM assignment_submissions) as submissions
      FROM assignments
    `);
    const statsRow = statsResult[0][0];

    const stats = {
      total: statsRow.total || 0,
      published: statsRow.published || 0,
      draft: statsRow.draft || 0,
      submissions: statsRow.submissions || 0
    };

    res.render('admin/assignments', {
      title: 'Manajemen Tugas',
      assignments,
      subjects,
      stats,
      search,
      subject_id,
      status
    });
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal memuat data tugas.');
    res.redirect('/admin');
  }
});

// GET Admin Assignment Detail
router.get('/assignments/:id', async (req, res) => {
  try {
    const assignmentId = req.params.id;
    
    // Get assignment detail
    const assignResult = await pool.query(
      `SELECT 
        a.*,
        u.full_name as teacher_name,
        s.name as subject_name,
        s.code as subject_code,
        (SELECT STRING_AGG(c2.name, ', ' ORDER BY c2.name) FROM assignment_classes ac2 JOIN classes c2 ON c2.id = ac2.class_id WHERE ac2.assignment_id = a.id) as class_name
      FROM assignments a
      JOIN users u ON a.teacher_id = u.id
      JOIN subjects s ON a.subject_id = s.id
      WHERE a.id = $1 LIMIT 1`,
      [assignmentId]
    );
    const assignment = assignResult[0] && assignResult[0][0];
    
    if (!assignment) {
      req.flash('error', 'Tugas tidak ditemukan.');
      return res.redirect('/admin/assignments');
    }
    
    // Get submissions
    const submResult = await pool.query(
      `SELECT 
        asub.*,
        u.full_name as student_name,
        u.username as student_username,
        c.name as class_name
      FROM assignment_submissions asub
      JOIN users u ON asub.student_id = u.id
      LEFT JOIN classes c ON u.class_id = c.id
      WHERE asub.assignment_id = $1
      ORDER BY u.full_name ASC`,
      [assignmentId]
    );
    const submissions = submResult[0];
    
    // Calculate stats
    const stats = {
      total_submissions: submissions.length,
      graded: submissions.filter(s => s.score !== null).length,
      pending: submissions.filter(s => s.score === null).length,
      avg_score: submissions.length > 0 
        ? submissions.filter(s => s.score !== null).reduce((sum, s) => sum + (s.score || 0), 0) / submissions.filter(s => s.score !== null).length 
        : 0
    };
    
    res.render('admin/assignment_detail', {
      title: 'Detail Tugas',
      assignment,
      submissions,
      stats
    });
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal memuat detail tugas.');
    res.redirect('/admin/assignments');
  }
});

// POST Delete Assignment
router.post('/assignments/:id/delete', async (req, res) => {
  const assignmentId = req.params.id;
  try {
    await pool.query(`DELETE FROM assignments WHERE id = $1`, [assignmentId]);
    req.flash('success', 'Tugas berhasil dihapus.');
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal menghapus tugas.');
  }
  res.redirect('/admin/assignments');
});

// POST Toggle Publish Assignment (admin)
router.post('/assignments/:id/toggle-publish', async (req, res) => {
  const assignmentId = req.params.id;
  try {
    const [[current]] = await pool.query(
      `SELECT id, is_published FROM assignments WHERE id = $1 LIMIT 1`, [assignmentId]
    );
    if (!current) {
      req.flash('error', 'Tugas tidak ditemukan.');
      return res.redirect('/admin/assignments');
    }
    const newStatus = !current.is_published;
    await pool.query(
      `UPDATE assignments SET is_published = $1 WHERE id = $2`, [newStatus, assignmentId]
    );
    req.flash('success', newStatus ? 'Tugas berhasil dipublikasikan.' : 'Tugas berhasil dijadikan Draft.');
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal mengubah status tugas: ' + e.message);
  }
  // Redirect back to referrer (detail atau list)
  const ref = req.get('Referer') || '/admin/assignments';
  res.redirect(ref);
});

// POST Bulk Delete Assignments
router.post('/assignments/bulk-delete', async (req, res) => {
  // Handle both 'ids[]' and 'ids' parameter names
  let ids = req.body['ids[]'] || req.body.ids || [];
  
  // Ensure it's always an array
  const idsArray = Array.isArray(ids) ? ids : (ids ? [ids] : []);
  
  // Filter out empty values and convert to numbers
  const validIds = idsArray.filter(id => id && id.trim() !== '').map(id => parseInt(id)).filter(id => !isNaN(id));
  
  if (validIds.length === 0) {
    req.flash('error', 'Tidak ada tugas yang dipilih.');
    return res.redirect('/admin/assignments');
  }
  
  const client = await pool.getConnection();
  let deleted = 0;
  
  try {
    // begin (no-transaction);
    
    const placeholders = validIds.map((_, i) => `$${i + 1}`).join(',');
    
    // Delete related data first
    await pool.query(`DELETE FROM assignment_submissions WHERE assignment_id IN (${placeholders})`, validIds);
    
    // Delete assignments
    const result = await pool.query(`DELETE FROM assignments WHERE id IN (${placeholders})`, validIds);
    deleted = result.affectedRows || 0;
    
    // commit done (no-transaction);
    req.flash('success', `Berhasil menghapus ${deleted} tugas dan data terkait.`);
  } catch (e) {
    // rollback done (no-transaction);
    console.error(e);
    req.flash('error', 'Gagal menghapus tugas. Terjadi kesalahan pada database.');
  } finally {
    // release (no-transaction);
  }
  
  res.redirect('/admin/assignments');
});

// ===== QUESTION BANK MANAGEMENT =====

// GET Admin Question Bank Export
router.get('/question-bank/export', async (req, res) => {
  const XLSX = require('xlsx');
  const path = require('path');
  try {
    const [questions] = await pq(`
      SELECT qb.id, qb.question_text, qb.question_image, qb.points, qb.question_type, qb.difficulty, qb.tags, qb.chapter,
             s.name AS subject_name, s.code AS subject_code,
             u.full_name AS teacher_name
      FROM question_bank qb
      JOIN subjects s ON s.id = qb.subject_id
      JOIN users u ON u.id = qb.teacher_id
      ORDER BY u.full_name ASC, s.name ASC, qb.id ASC;`
    );
    if (!questions.length) {
      req.flash('error', 'Tidak ada soal untuk diekspor.');
      return res.redirect('/admin/question-bank');
    }
    const ids = questions.map(q => q.id);
    const ph = ids.map((_, i) => `:id${i}`).join(',');
    const pObj = {}; ids.forEach((id, i) => { pObj[`id${i}`] = id; });
    const [options] = await pq(
      `SELECT question_bank_id, option_label, option_text, option_image, is_correct
       FROM question_bank_options WHERE question_bank_id IN (${ph})
       ORDER BY question_bank_id ASC, option_label ASC;`, pObj
    );
    const optMap = {};
    for (const o of options) {
      if (!optMap[o.question_bank_id]) optMap[o.question_bank_id] = {};
      optMap[o.question_bank_id][o.option_label] = { text: o.option_text || '', image: o.option_image || '', correct: o.is_correct };
    }
    const getImageRef = (p) => {
      if (!p) return '';
      const v = String(p).trim();
      if (/^https?:\/\//i.test(v)) return v;
      return path.basename(v).replace(/^\d{10,13}_/, '') || '';
    };
    const stripHtml = (html) => {
      if (!html) return '';
      return String(html)
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/p>/gi, '\n')
        .replace(/<\/li>/gi, '\n')
        .replace(/<[^>]+>/g, '')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    };
    const rows = questions.map((q) => {
      const opts = optMap[q.id] || {};
      const correctEntries = Object.entries(opts).filter(([, v]) => v.correct).map(([lbl]) => lbl);
      const correctStr = correctEntries.join(',');
      const qtype = q.question_type || 'MCQ';
      const qText = stripHtml(q.question_text);
      return {
        'question_text': qText,
        'image': getImageRef(q.question_image),
        'points': q.points || 1,
        'correct': correctStr,
        'question_type': qtype,
        'A': stripHtml(opts['A']?.text), 'B': stripHtml(opts['B']?.text),
        'C': stripHtml(opts['C']?.text), 'D': stripHtml(opts['D']?.text), 'E': stripHtml(opts['E']?.text),
        'image_a': getImageRef(opts['A']?.image), 'image_b': getImageRef(opts['B']?.image),
        'image_c': getImageRef(opts['C']?.image), 'image_d': getImageRef(opts['D']?.image),
        'image_e': getImageRef(opts['E']?.image),
        'difficulty': q.difficulty || 'MEDIUM',
        'subject': q.subject_code || q.subject_name || '',
        'chapter': q.chapter || '',
        'tags': q.tags || '',
        'guru': q.teacher_name || ''
      };
    });
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet(rows, {
      header: ['question_text','image','points','correct','question_type','A','B','C','D','E','image_a','image_b','image_c','image_d','image_e','difficulty','subject','chapter','tags','guru']
    });
    ws['!cols'] = [{wch:60},{wch:20},{wch:8},{wch:12},{wch:12},{wch:35},{wch:35},{wch:35},{wch:35},{wch:35},{wch:20},{wch:20},{wch:20},{wch:20},{wch:20},{wch:10},{wch:15},{wch:20},{wch:25},{wch:30}];
    XLSX.utils.book_append_sheet(wb, ws, 'Soal');
    const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Disposition', `attachment; filename="bank_soal_semua_${Date.now()}.xlsx"`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buffer);
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal export: ' + e.message);
    res.redirect('/admin/question-bank');
  }
});

// GET Admin Question Bank List
router.get('/question-bank/:id', async (req, res) => {
  if (!/^\d+$/.test(req.params.id)) return res.redirect('/admin/question-bank');
  try {
    const question = (await pool.query(
      `SELECT qb.*, s.name AS subject_name,
              u.full_name AS teacher_name,
              c.name AS teacher_class,
              (SELECT COUNT(*) FROM question_bank_usage qbu WHERE qbu.question_bank_id = qb.id) AS usage_count
       FROM question_bank qb
       JOIN subjects s ON s.id = qb.subject_id
       JOIN users u ON u.id = qb.teacher_id
       LEFT JOIN classes c ON c.id = u.class_id
       WHERE qb.id = $1 LIMIT 1`,
      [req.params.id]
    ))[0][0];
    if (!question) { req.flash('error', 'Soal tidak ditemukan.'); return res.redirect('/admin/question-bank'); }
    const [options] = await pq('SELECT * FROM question_bank_options WHERE question_bank_id = $1 ORDER BY option_label ASC', [req.params.id]);
    let usage = [];
    try {
      const [u] = await pq('SELECT qbu.*, e.title AS exam_title, e.id AS exam_id FROM question_bank_usage qbu JOIN exams e ON e.id = qbu.exam_id WHERE qbu.question_bank_id = $1 ORDER BY qbu.id DESC', [req.params.id]);
      usage = u || [];
    } catch(_) {}
    res.render('teacher/question_bank_detail', { title: 'Detail Bank Soal', question, options, usage, backUrl: '/admin/question-bank' });
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal memuat detail soal: ' + e.message);
    res.redirect('/admin/question-bank');
  }
});

// GET Admin Edit Bank Soal
router.get('/question-bank/:id/edit', async (req, res) => {
  if (!/^\d+$/.test(req.params.id)) return res.redirect('/admin/question-bank');
  try {
    const question = (await pool.query(
      `SELECT qb.*, s.name AS subject_name, u.full_name AS teacher_name
       FROM question_bank qb
       JOIN subjects s ON s.id = qb.subject_id
       JOIN users u ON u.id = qb.teacher_id
       WHERE qb.id = $1 LIMIT 1`,
      [req.params.id]
    ))[0][0];
    if (!question) { req.flash('error', 'Soal tidak ditemukan.'); return res.redirect('/admin/question-bank'); }
    const [options] = await pq('SELECT * FROM question_bank_options WHERE question_bank_id = $1 ORDER BY option_label ASC', [req.params.id]);
    const [subjects] = await pq('SELECT id, code, name FROM subjects ORDER BY name ASC');
    const byLabel = {};
    let correct_label = 'A';
    const correct_labels = [];
    const correct_map = {};
    for (const o of options) {
      byLabel[o.option_label] = o.option_text;
      byLabel[o.option_label + '_image'] = o.option_image || null;
      correct_map[o.option_label] = !!o.is_correct;
      if (o.is_correct) { correct_label = o.option_label; correct_labels.push(o.option_label); }
    }
    res.render('teacher/question_bank_edit', {
      title: 'Edit Bank Soal',
      question, options: byLabel, correct_label, correct_labels, correct_map, subjects,
      backUrl: '/admin/question-bank'
    });
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal memuat form edit: ' + e.message);
    res.redirect('/admin/question-bank');
  }
});

// PUT Admin Update Bank Soal
const uploadBankAdmin = require('multer')({ storage: require('multer').diskStorage({
  destination: (req, file, cb) => { const p = require('path').join(__dirname, '../public/uploads/questions'); require('fs').mkdirSync(p, { recursive: true }); cb(null, p); },
  filename: (req, file, cb) => { cb(null, Date.now() + '_' + file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_')); }
}), limits: { fileSize: 10 * 1024 * 1024 } });
router.post('/question-bank/:id/update', uploadBankAdmin.fields([
  { name: 'image', maxCount: 1 }, { name: 'pdf', maxCount: 1 },
  { name: 'option_image_a', maxCount: 1 }, { name: 'option_image_b', maxCount: 1 },
  { name: 'option_image_c', maxCount: 1 }, { name: 'option_image_d', maxCount: 1 },
  { name: 'option_image_e', maxCount: 1 }
]), async (req, res) => {
  if (!/^\d+$/.test(req.params.id)) return res.redirect('/admin/question-bank');
  const id = req.params.id;
  const { subject_id, chapter, question_text, points, difficulty, tags, a, b, c, d, e, correct, question_type } = req.body;
  const qtype = question_type || 'MCQ';
  const class_level = req.body.class_level || null;

  if (!subject_id || !question_text) {
    req.flash('error', 'Mata pelajaran dan pertanyaan wajib diisi');
    return res.redirect(`/admin/question-bank/${id}/edit`);
  }

  let correctLabels = [];
  if (qtype === 'COMPLEX' || qtype === 'CHECKBOX') {
    const rawCorrect = req.body.correct;
    if (Array.isArray(rawCorrect)) correctLabels = [...new Set(rawCorrect.map(s => s.toUpperCase()))];
    else if (rawCorrect) correctLabels = [...new Set(String(rawCorrect).split(',').map(s => s.trim().toUpperCase()).filter(Boolean))];
  } else if (qtype === 'TRUE_FALSE') {
    const raw = Array.isArray(correct) ? correct[0] : String(correct || 'A');
    correctLabels = [raw.trim().toUpperCase()];
  } else {
    const raw = Array.isArray(correct) ? correct[0] : String(correct || 'A');
    correctLabels = [raw.split(',')[0].trim().toUpperCase()];
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    await conn.query(
      `UPDATE question_bank SET subject_id=$1, chapter=$2, question_text=$3, points=$4,
       difficulty=$5, tags=$6, question_type=$7, class_level=$8 WHERE id=$9`,
      [subject_id, chapter || null, question_text, Number(points || 1), difficulty || 'MEDIUM', tags || null, qtype, class_level, id]
    );
    const optsToUpsert = qtype === 'TRUE_FALSE'
      ? [['A', a || 'Benar'], ['B', b || 'Salah']]
      : [['A',a],['B',b],['C',c],['D',d],['E',e||'']];

    // Ambil gambar opsi yang sudah ada
    const [existingAdminOpts] = await conn.query(
      'SELECT option_label, option_image FROM question_bank_options WHERE question_bank_id = $1', [id]
    );
    const existingAdminOptImages = {};
    for (const o of existingAdminOpts) existingAdminOptImages[o.option_label] = o.option_image || null;

    for (const [lbl, txt] of optsToUpsert) {
      if (!txt) continue;
      const removeOptImg = req.body['remove_option_image_' + lbl.toLowerCase()];
      const optImgFile   = req.files?.['option_image_' + lbl.toLowerCase()]?.[0];
      let optImgPath = existingAdminOptImages[lbl] || null;
      if (removeOptImg) optImgPath = null;
      if (optImgFile)   optImgPath = '/public/uploads/questions/' + require('path').basename(optImgFile.filename);
      await conn.query(
        `INSERT INTO question_bank_options (question_bank_id, option_label, option_text, option_image, is_correct)
         VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (question_bank_id, option_label) DO UPDATE SET option_text=EXCLUDED.option_text, option_image=EXCLUDED.option_image, is_correct=EXCLUDED.is_correct`,
        [id, lbl, txt, optImgPath, correctLabels.includes(lbl)]
      );
    }
    await conn.commit();
    req.flash('success', 'Bank soal berhasil diperbarui.');
  } catch (e) {
    await conn.rollback();
    console.error(e);
    req.flash('error', 'Gagal update soal: ' + e.message);
  } finally {
    conn.release();
  }
  res.redirect(`/admin/question-bank/${id}`);
});

router.get('/question-bank', async (req, res) => {
  try {
    const search = (req.query.search || '').trim();
    const subject_id = req.query.subject_id || '';
    const difficulty = req.query.difficulty || '';

    // Get subjects for filter
    const [subjects] = await pq(`SELECT id, name FROM subjects ORDER BY name ASC;`);

    // Build WHERE clause - PostgreSQL style
    let whereConditions = ['1=1'];
    let queryParams = [];

    if (search) {
      queryParams.push(`%${search}%`);
      whereConditions.push(`(qb.question_text ILIKE $${queryParams.length} OR u.full_name ILIKE $${queryParams.length})`);
    }

    if (subject_id) {
      queryParams.push(subject_id);
      whereConditions.push(`qb.subject_id = $${queryParams.length}`);
    }

    if (difficulty) {
      queryParams.push(difficulty);
      whereConditions.push(`qb.difficulty = $${queryParams.length}`);
    }

    const whereClause = whereConditions.join(' AND ');

    // Get questions
    const qbResult = await pool.query(
      `SELECT 
        qb.*,
        u.full_name as teacher_name,
        s.name as subject_name
      FROM question_bank qb
      JOIN users u ON qb.teacher_id = u.id
      JOIN subjects s ON qb.subject_id = s.id
      WHERE ${whereClause}
      ORDER BY qb.created_at DESC`,
      queryParams
    );
    const questions = qbResult[0];

    // Get stats
    const qbStatsResult = await pool.query(`
      SELECT 
        COUNT(*) as total,
        SUM(CASE WHEN difficulty = 'EASY' THEN 1 ELSE 0 END) as easy,
        SUM(CASE WHEN difficulty = 'MEDIUM' THEN 1 ELSE 0 END) as medium,
        SUM(CASE WHEN difficulty = 'HARD' THEN 1 ELSE 0 END) as hard
      FROM question_bank
    `);
    const statsRow = qbStatsResult[0][0];

    const stats = {
      total: statsRow.total || 0,
      easy: statsRow.easy || 0,
      medium: statsRow.medium || 0,
      hard: statsRow.hard || 0
    };

    res.render('admin/question_bank', {
      title: 'Manajemen Bank Soal',
      questions,
      subjects,
      stats,
      search,
      subject_id,
      difficulty
    });
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal memuat data bank soal.');
    res.redirect('/admin');
  }
});

// POST Delete Question Bank
router.post('/question-bank/:id/delete', async (req, res) => {
  const questionId = req.params.id;
  
  try {
    await pool.query(`DELETE FROM question_bank WHERE id = $1`, [questionId]);
    req.flash('success', 'Soal berhasil dihapus.');
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal menghapus soal.');
  }
  
  res.redirect('/admin/question-bank');
});

// POST Bulk Delete Question Bank
router.post('/question-bank/bulk-delete', async (req, res) => {
  // Handle both 'ids[]' and 'ids' parameter names
  let ids = req.body['ids[]'] || req.body.ids || [];
  
  // Ensure it's always an array
  const idsArray = Array.isArray(ids) ? ids : (ids ? [ids] : []);
  
  // Filter out empty values and convert to numbers
  const validIds = idsArray.filter(id => id && id.trim() !== '').map(id => parseInt(id)).filter(id => !isNaN(id));
  
  if (validIds.length === 0) {
    req.flash('error', 'Tidak ada soal yang dipilih.');
    return res.redirect('/admin/question-bank');
  }
  
  const client = await pool.getConnection();
  let deleted = 0;
  
  try {
    // begin (no-transaction);
    
    const placeholders = validIds.map((_, i) => `$${i + 1}`).join(',');
    
    // Delete question bank items
    const result = await pool.query(`DELETE FROM question_bank WHERE id IN (${placeholders})`, validIds);
    deleted = result.affectedRows || 0;
    
    // commit done (no-transaction);
    req.flash('success', `Berhasil menghapus ${deleted} soal dari bank soal.`);
  } catch (e) {
    // rollback done (no-transaction);
    console.error(e);
    req.flash('error', 'Gagal menghapus soal. Terjadi kesalahan pada database.');
  } finally {
    // release (no-transaction);
  }
  
  res.redirect('/admin/question-bank');
});
// Failed Submissions Management
router.get('/failed-submissions', async (req, res) => {
  try {
    // Cek kolom submission_status dengan cara PostgreSQL
    const [cols] = await pq(`
      SELECT 1 FROM information_schema.columns
      WHERE table_name='attempts' AND column_name='submission_status' LIMIT 1
    `);
    if (!cols.length) {
      req.flash('error', 'Sistem recovery belum diaktifkan. Jalankan database migration terlebih dahulu.');
      return res.redirect('/admin');
    }

    // 1. Attempt dengan submission_status = FAILED
    const [failedAttempts] = await pq(`
      SELECT a.id, a.exam_id, a.student_id, a.status, a.submission_status,
             a.started_at, a.finished_at,
             u.full_name as student_name, u.username as student_username,
             c.name as class_name,
             e.title as exam_title, e.duration_minutes,
             s.name as subject_name,
             sb.id as backup_id, sb.created_at as backup_created
      FROM attempts a
      JOIN users u ON u.id = a.student_id
      JOIN exams e ON e.id = a.exam_id
      JOIN subjects s ON s.id = e.subject_id
      LEFT JOIN classes c ON c.id = u.class_id
      LEFT JOIN submission_backups sb ON sb.attempt_id = a.id AND sb.status = 'ACTIVE'
      WHERE a.submission_status = 'FAILED'
      ORDER BY
        CASE
          WHEN c.name ~* '^XII' THEN 3
          WHEN c.name ~* '^XI'  THEN 2
          WHEN c.name ~* '^X'   THEN 1
          ELSE 4
        END,
        regexp_replace(upper(COALESCE(c.name,'')), '^(XII|XI|X)\\s+', '') ASC,
        (regexp_match(c.name, '(\\d+)\\s*$'))[1]::int NULLS LAST,
        u.full_name ASC
    `);

    // 2. Attempt IN_PROGRESS yang sudah melebihi waktu + 3 menit grace period
    const [expiredAttempts] = await pq(`
      SELECT a.id, a.exam_id, a.student_id, a.status,
             a.started_at, a.finished_at,
             u.full_name as student_name, u.username as student_username,
             c.name as class_name,
             e.title as exam_title, e.duration_minutes, e.end_at as exam_end_at,
             s.name as subject_name,
             FLOOR(EXTRACT(EPOCH FROM (NOW() - a.started_at))/60) AS minutes_elapsed
      FROM attempts a
      JOIN users u ON u.id = a.student_id
      JOIN exams e ON e.id = a.exam_id
      JOIN subjects s ON s.id = e.subject_id
      LEFT JOIN classes c ON c.id = u.class_id
      WHERE a.status = 'IN_PROGRESS'
        AND (
          FLOOR(EXTRACT(EPOCH FROM (NOW() - a.started_at))/60) > (e.duration_minutes + 3)
          OR (e.end_at IS NOT NULL AND NOW() > (e.end_at + INTERVAL '3 minutes'))
        )
      ORDER BY
        CASE
          WHEN c.name ~* '^XII' THEN 3
          WHEN c.name ~* '^XI'  THEN 2
          WHEN c.name ~* '^X'   THEN 1
          ELSE 4
        END,
        regexp_replace(upper(COALESCE(c.name,'')), '^(XII|XI|X)\\s+', '') ASC,
        (regexp_match(c.name, '(\\d+)\\s*$'))[1]::int NULLS LAST,
        u.full_name ASC
    `);

    res.render('admin/failed_submissions', {
      title: 'Recovery Submission',
      user: req.session.user,
      failedAttempts: failedAttempts || [],
      expiredAttempts: expiredAttempts || []
    });
  } catch (error) {
    console.error('Error in failed-submissions route:', error);
    req.flash('error', 'Gagal memuat data: ' + error.message);
    res.redirect('/admin');
  }
});

// Force submit attempt IN_PROGRESS yang sudah expired (admin)
router.post('/failed-submissions/:id/force-submit', async (req, res) => {
  const attemptId = req.params.id;
  try {
    const forceResult = await pool.query(
      `SELECT a.id, a.student_id, a.exam_id, a.status,
              e.duration_minutes,
              FLOOR(EXTRACT(EPOCH FROM (NOW() - a.started_at))/60) AS minutes_elapsed
       FROM attempts a JOIN exams e ON e.id = a.exam_id
       WHERE a.id = $1 AND a.status = 'IN_PROGRESS' LIMIT 1`,
      [attemptId]
    );
    const attempt = forceResult[0] && forceResult[0][0];
    if (!attempt) {
      return res.json({ ok: false, message: 'Attempt tidak ditemukan atau sudah disubmit.' });
    }
    const { finalizeAttemptWithBackup } = require('../utils/submission-utils');
    await finalizeAttemptWithBackup(attempt.id, attempt.student_id, attempt.exam_id);
    return res.json({ ok: true, message: `Attempt #${attemptId} berhasil disubmit paksa.` });
  } catch (error) {
    console.error('Force submit failed:', error);
    return res.status(500).json({ ok: false, message: 'Gagal force submit: ' + error.message });
  }
});

// Force submit MASSAL semua expired IN_PROGRESS
router.post('/failed-submissions/force-submit-all', async (req, res) => {
  try {
    // Ambil semua attempt IN_PROGRESS yang sudah expired langsung di sini
    // tanpa bergantung pada autoSubmitAllExpired yang mungkin punya batas/filter berbeda
    const [expiredAttempts] = await pool.query(
      `SELECT a.id, a.student_id, a.exam_id
       FROM attempts a
       JOIN exams e ON e.id = a.exam_id
       WHERE a.status = 'IN_PROGRESS'
         AND a.submission_status NOT IN ('SUBMITTING','SUBMITTED')
         AND e.duration_minutes > 0
         AND EXTRACT(EPOCH FROM (NOW() - a.started_at))/60 > e.duration_minutes + 2`
    );

    if (!expiredAttempts || expiredAttempts.length === 0) {
      return res.json({ ok: true, processed: 0, total: 0, message: 'Tidak ada attempt expired.' });
    }

    const { finalizeAttemptWithBackup } = require('../utils/submission-utils');
    let processed = 0;
    const errors = [];

    for (const attempt of expiredAttempts) {
      try {
        await finalizeAttemptWithBackup(attempt.id, attempt.student_id, attempt.exam_id);
        processed++;
      } catch (err) {
        console.error(`Force submit attempt ${attempt.id} failed:`, err.message);
        errors.push({ id: attempt.id, error: err.message });
      }
    }

    return res.json({
      ok: true,
      processed,
      total: expiredAttempts.length,
      errors: errors.length,
      message: `Berhasil submit ${processed} dari ${expiredAttempts.length} attempt.`
    });
  } catch (error) {
    console.error('Force submit all failed:', error);
    return res.status(500).json({ ok: false, message: 'Gagal: ' + error.message });
  }
});

// Recover Failed Submission
router.post('/failed-submissions/:id/recover', async (req, res) => {
  const attemptId = req.params.id;
  
  try {
    const recoverResult = await pool.query(`
      SELECT a.*, sb.backup_data, sb.id as backup_id
      FROM attempts a
      LEFT JOIN submission_backups sb ON sb.attempt_id = a.id AND sb.status = 'ACTIVE'
      WHERE a.id = $1 AND a.submission_status = 'FAILED'
    `, [attemptId]);
    const attempt = recoverResult[0] && recoverResult[0][0];

    if (!attempt) {
      req.flash('error', 'Attempt tidak ditemukan atau bukan status FAILED.');
      return res.redirect('/admin/failed-submissions');
    }

    if (!attempt.backup_data) {
      req.flash('error', 'Backup data tidak ditemukan untuk attempt ini.');
      return res.redirect('/admin/failed-submissions');
    }

    // Parse backup data
    const backupData = JSON.parse(attempt.backup_data);
    
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();

      // Restore answers from backup
      for (const answer of backupData.answers) {
        await connection.query(`
          UPDATE attempt_answers 
          SET option_id = $1, is_correct = $2, answered_at = $3
          WHERE attempt_id = $4 AND question_id = $5
        `, [answer.option_id, answer.is_correct, answer.answered_at, attemptId, answer.question_id]);
      }

      // Recalculate and finalize
      const sumResult = await connection.query(`
        SELECT
            SUM(q.points) AS total_points,
            SUM(CASE WHEN aa.is_correct=true THEN q.points ELSE 0 END) AS score_points,
            SUM(CASE WHEN aa.is_correct=true THEN 1 ELSE 0 END) AS correct_count,
            SUM(CASE WHEN aa.option_id IS NOT NULL AND aa.is_correct=false THEN 1 ELSE 0 END) AS wrong_count
         FROM attempt_answers aa
         JOIN questions q ON q.id=aa.question_id
         WHERE aa.attempt_id=$1
      `, [attemptId]);
      const sum = sumResult[0][0];

      const total_points = Number(sum.total_points || 0);
      const score_points = Number(sum.score_points || 0);
      const correct_count = Number(sum.correct_count || 0);
      const wrong_count = Number(sum.wrong_count || 0);
      const score = total_points > 0 ? Math.round((score_points / total_points) * 100) : 0;

      // Update attempt status
      await connection.query(`
        UPDATE attempts
        SET finished_at = NOW(), status = 'SUBMITTED', submission_status = 'SUBMITTED',
            score = $1, total_points = $2, 
            correct_count = $3, wrong_count = $4
        WHERE id = $5
      `, [score, total_points, correct_count, wrong_count, attemptId]);

      // Mark backup as restored
      await connection.query(`
        UPDATE submission_backups 
        SET status = 'RESTORED', restored_at = NOW()
        WHERE id = $1
      `, [attempt.backup_id]);

      await connection.commit();
      
      req.flash('success', `Submission berhasil dipulihkan. Nilai: ${score}`);
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }

  } catch (error) {
    console.error('Recovery failed:', error);
    req.flash('error', 'Gagal memulihkan submission.');
  }
  
  res.redirect('/admin/failed-submissions');
});

// Retry Failed Submission
router.post('/failed-submissions/:id/retry', async (req, res) => {
  const attemptId = req.params.id;
  
  try {
    const attemptResult = await pool.query(`
      SELECT a.student_id, a.exam_id
      FROM attempts a
      WHERE a.id = $1 AND a.submission_status = 'FAILED'
    `, [attemptId]);
    const attempt = attemptResult[0] && attemptResult[0][0];

    if (!attempt) {
      req.flash('error', 'Attempt tidak ditemukan atau bukan status FAILED.');
      return res.redirect('/admin/failed-submissions');
    }

    // Reset status and retry finalization
    await pool.query(`
      UPDATE attempts 
      SET submission_status = 'PENDING'
      WHERE id = $1
    `, [attemptId]);

    // Try to finalize again
    await finalizeAttemptWithBackup(attemptId, attempt.student_id, attempt.exam_id);
    
    req.flash('success', 'Submission berhasil diproses ulang.');
  } catch (error) {
    console.error('Retry failed:', error);
    req.flash('error', 'Gagal memproses ulang submission.');
  }
  
  res.redirect('/admin/failed-submissions');
});

// ===== RANKING UPDATE =====
router.post('/update-ranking', async (req, res) => {
  try {
    // Clear the banner cache to force refresh of ranking data
    if (router.bannerCache) {
      delete router.bannerCache;
    }
    
    // Also clear auth router cache if it exists
    const authRouter = require('./auth');
    if (authRouter.bannerCache) {
      delete authRouter.bannerCache;
    }
    
    // Force a fresh calculation by calling the banner data endpoint
    const oneWeekAgo = new Date();
    oneWeekAgo.setDate(oneWeekAgo.getDate() - 7);
    const oneWeekAgoStr = oneWeekAgo.toISOString().split('T')[0];

    // Pre-calculate and cache new ranking data
    const activeClassesRankResult = await pool.query(`
      SELECT 
        c.name as class_name,
        COUNT(DISTINCT at.id) + COUNT(DISTINCT mr.id) as activity_score
      FROM classes c
      LEFT JOIN users u ON u.class_id = c.id AND u.role = 'STUDENT'
      LEFT JOIN attempts at ON at.student_id = u.id AND at.created_at >= $1
      LEFT JOIN material_reads mr ON mr.student_id = u.id AND mr.created_at >= $1
      GROUP BY c.id, c.name
      HAVING COUNT(DISTINCT at.id) + COUNT(DISTINCT mr.id) > 0
      ORDER BY activity_score DESC
      LIMIT 3
    `, [oneWeekAgoStr]);
    const activeClasses = activeClassesRankResult[0];

    const activeStudentsRankResult = await pool.query(`
      SELECT 
        u.full_name,
        c.name as class_name,
        COUNT(DISTINCT at.id) + COUNT(DISTINCT mr.id) + COUNT(DISTINCT asub.id) as activity_score
      FROM users u
      LEFT JOIN classes c ON c.id = u.class_id
      LEFT JOIN attempts at ON at.student_id = u.id AND at.created_at >= $1
      LEFT JOIN material_reads mr ON mr.student_id = u.id AND mr.created_at >= $1
      LEFT JOIN assignment_submissions asub ON asub.student_id = u.id AND asub.created_at >= $1
      WHERE u.role = 'STUDENT' AND u.is_active = true
      GROUP BY u.id, u.full_name, c.name
      HAVING COUNT(DISTINCT at.id) + COUNT(DISTINCT mr.id) + COUNT(DISTINCT asub.id) > 0
      ORDER BY activity_score DESC
      LIMIT 3
    `, [oneWeekAgoStr]);
    const activeStudents = activeStudentsRankResult[0];

    const activeTeachersRankResult = await pool.query(`
      SELECT 
        u.full_name,
        COUNT(DISTINCT e.id) + COUNT(DISTINCT m.id) + COUNT(DISTINCT a.id) as activity_score
      FROM users u
      LEFT JOIN exams e ON e.teacher_id = u.id AND e.created_at >= $1
      LEFT JOIN materials m ON m.teacher_id = u.id AND m.created_at >= $1
      LEFT JOIN assignments a ON a.teacher_id = u.id AND a.created_at >= $1
      WHERE u.role = 'TEACHER' AND u.is_active = true
      GROUP BY u.id, u.full_name
      HAVING COUNT(DISTINCT e.id) + COUNT(DISTINCT m.id) + COUNT(DISTINCT a.id) > 0
      ORDER BY activity_score DESC
      LIMIT 3
    `, [oneWeekAgoStr]);
    const activeTeachers = activeTeachersRankResult[0];

    // Update cache in auth router
    const responseData = {
      success: true,
      data: {
        activeClasses: activeClasses.map(c => c.class_name),
        activeStudents: activeStudents.map(s => ({ name: s.full_name, class: s.class_name })),
        activeTeachers: activeTeachers.map(t => t.full_name),
        weekPeriod: `${oneWeekAgoStr} - ${new Date().toISOString().split('T')[0]}`
      }
    };

    // Set new cache
    authRouter.bannerCache = {
      data: responseData,
      timestamp: Date.now()
    };

    res.json({
      success: true,
      message: 'Data peringkat berhasil diperbarui',
      stats: {
        activeClasses: activeClasses.length,
        activeStudents: activeStudents.length,
        activeTeachers: activeTeachers.length,
        lastUpdated: new Date().toLocaleString('id-ID')
      }
    });

  } catch (error) {
    console.error('Error updating ranking data:', error);
    res.status(500).json({
      success: false,
      message: 'Gagal memperbarui data peringkat: ' + error.message
    });
  }
});

// ===== MONITORING =====
router.get('/monitoring', async (req, res) => {
  res.render('admin/monitoring', { title: 'Monitoring Sistem' });
});

router.get('/monitoring/data', async (req, res) => {
  try {
    const os = require('os');
    const { execSync } = require('child_process');

    // CPU usage (snapshot 500ms)
    const cpuStart = os.cpus();
    await new Promise(r => setTimeout(r, 500));
    const cpuEnd = os.cpus();

    let totalIdle = 0, totalTick = 0;
    cpuEnd.forEach((cpu, i) => {
      const startCpu = cpuStart[i];
      for (const type in cpu.times) {
        totalTick += cpu.times[type] - (startCpu.times[type] || 0);
      }
      totalIdle += cpu.times.idle - (startCpu.times.idle || 0);
    });
    const cpuUsage = totalTick > 0 ? Math.round((1 - totalIdle / totalTick) * 100) : 0;

    // RAM sistem
    const totalMem = os.totalmem();
    const freeMem  = os.freemem();
    const usedMem  = totalMem - freeMem;
    const mem = process.memoryUsage();
    const nodeRss  = Math.round(mem.rss / 1024 / 1024);
    const nodeHeap = Math.round(mem.heapUsed / 1024 / 1024);

    // Uptime
    const uptimeSec = os.uptime();
    const uptimeApp = process.uptime();

// Cache du -sm result selama 60 detik agar tidak scan folder setiap request
let _duCache = { uploadSize: '-', ts: 0 };

    // Storage (disk usage) - pakai df di Linux
    let storage = { total: 0, used: 0, free: 0, percent: 0, uploadSize: '-' };
    try {
      if (process.platform !== 'win32') {
        const dfOut = execSync("df -BM / | tail -1").toString().trim();
        const parts = dfOut.split(/\s+/);
        const total = parseInt(parts[1]) || 0;
        const used  = parseInt(parts[2]) || 0;
        const free  = parseInt(parts[3]) || 0;
        const pct   = parseInt(parts[4]) || 0;
        storage = { total, used, free, percent: pct };

        // Ukuran folder uploads — cache 60 detik agar tidak scan tiap request
        if (Date.now() - _duCache.ts > 60000) {
          try {
            const UPLOAD_ROOT = process.env.UPLOAD_ROOT || require('path').join(__dirname, '..', 'public', 'uploads');
            const duOut = execSync(`du -sm "${UPLOAD_ROOT}" 2>/dev/null || echo "0"`).toString().trim();
            const sizeMb = parseInt(duOut.split('\t')[0]) || 0;
            _duCache.uploadSize = sizeMb >= 1024
              ? (sizeMb / 1024).toFixed(1) + ' GB'
              : sizeMb + ' MB';
            _duCache.ts = Date.now();
          } catch(_) { _duCache.uploadSize = '-'; }
        }
        storage.uploadSize = _duCache.uploadSize;
      }
    } catch(_) {}

    // DB stats
    let dbStats = { active: 0, total: 0, uptime: '-' };
    try {
      const [r] = await pq(`
        SELECT count(*) AS total,
               sum(CASE WHEN state='active' THEN 1 ELSE 0 END) AS active
        FROM pg_stat_activity
        WHERE datname = current_database()
      `);
      const [u] = await pq(`
        SELECT
          EXTRACT(DAY FROM (now() - pg_postmaster_start_time()))::int AS days,
          EXTRACT(HOUR FROM (now() - pg_postmaster_start_time()))::int % 24 AS hours,
          EXTRACT(MINUTE FROM (now() - pg_postmaster_start_time()))::int % 60 AS minutes
      `);
      const uu = u[0];
      const uptimeStr = uu
        ? (uu.days > 0 ? `${uu.days}h ` : '') + `${uu.hours}j ${uu.minutes}m`
        : '-';
      dbStats = {
        active: Number(r[0]?.active || 0),
        total:  Number(r[0]?.total  || 0),
        uptime: uptimeStr
      };
    } catch(_) {}

    // DB size
    let dbSize = '-';
    try {
      const [s] = await pq(`SELECT pg_size_pretty(pg_database_size(current_database())) AS size`);
      dbSize = s[0]?.size || '-';
    } catch(_) {}

    // Statistik data + siswa yang sedang ujian
    let stats = { users: 0, exams: 0, attempts: 0, activeAttempts: 0 };
    let activeExams = [];
    
    // Stats dasar
    try {
      const [r1] = await pq(`SELECT COUNT(*) AS c FROM users`);
      const [r2] = await pq(`SELECT COUNT(*) AS c FROM exams`);
      const [r3] = await pq(`SELECT COUNT(*) AS c FROM attempts`);
      const [r4] = await pq(`SELECT COUNT(*) AS c FROM attempts WHERE status = 'IN_PROGRESS'`);
      stats = {
        users:         Number(r1[0]?.c || 0),
        exams:         Number(r2[0]?.c || 0),
        attempts:      Number(r3[0]?.c || 0),
        activeAttempts: Number(r4[0]?.c || 0)
      };
    } catch(e1) {
      console.error('Monitoring stats error:', e1.message);
    }

    // Detail siswa yang sedang ujian - ringkasan per ujian (lebih ringan)
    let expiredAttempts = [];
    try {
      const [expRows] = await pq(`
        SELECT
          a.id, a.started_at,
          u.full_name AS student_name, u.username,
          c.name AS class_name,
          e.title AS exam_title, e.duration_minutes,
          FLOOR(EXTRACT(EPOCH FROM (NOW() - a.started_at))/60)::int AS elapsed_min
        FROM attempts a
        JOIN users u ON u.id = a.student_id
        JOIN exams e ON e.id = a.exam_id
        LEFT JOIN classes c ON c.id = u.class_id
        WHERE a.status = 'IN_PROGRESS'
          AND FLOOR(EXTRACT(EPOCH FROM (NOW() - a.started_at))/60) > e.duration_minutes
        ORDER BY elapsed_min DESC
        LIMIT 50
      `);
      expiredAttempts = (expRows || []).map(r => ({
        id:             r.id,
        student_name:   r.student_name,
        username:       r.username,
        class_name:     r.class_name || '-',
        exam_title:     r.exam_title,
        elapsed_min:    Number(r.elapsed_min) || 0,
        duration:       Number(r.duration_minutes) || 0,
        over_by:        Math.max(0, Number(r.elapsed_min) - Number(r.duration_minutes))
      }));
    } catch(e3) {
      console.error('Monitoring expiredAttempts error:', e3.message);
    }

    try {
      const [activeRows] = await pq(`
        SELECT
          e.id AS exam_id,
          e.title AS exam_title,
          e.duration_minutes,
          COUNT(a.id) AS student_count,
          MIN(FLOOR(EXTRACT(EPOCH FROM (NOW() - a.started_at))/60))::int AS min_elapsed,
          MAX(FLOOR(EXTRACT(EPOCH FROM (NOW() - a.started_at))/60))::int AS max_elapsed
        FROM attempts a
        JOIN exams e ON e.id = a.exam_id
        WHERE a.status = 'IN_PROGRESS'
        GROUP BY e.id, e.title, e.duration_minutes
        ORDER BY student_count DESC
        LIMIT 20
      `);
      activeExams = (activeRows || []).map(r => ({
        exam_id:          r.exam_id,
        exam_title:       r.exam_title,
        student_count:    Number(r.student_count) || 0,
        duration_minutes: Number(r.duration_minutes) || 0,
        min_elapsed:      Number(r.min_elapsed) || 0,
        max_elapsed:      Number(r.max_elapsed) || 0,
        remaining_minutes: Math.max(0, Number(r.duration_minutes) - (Number(r.max_elapsed) || 0))
      }));
    } catch(e2) {
      console.error('Monitoring activeExams error:', e2.message);
    }

    res.json({
      ok: true,
      timestamp: new Date().toISOString(),
      redisConnected: req.app.locals.isRedisConnected === true,
      serviceHosts: {
        db:    process.env.DB_HOST    || 'localhost',
        redis: process.env.REDIS_HOST || 'localhost',
      },
      server: {
        hostname: os.hostname(),
        platform: os.platform(),
        arch: os.arch(),
        nodeVersion: process.version,
        cpuModel: os.cpus()[0]?.model || '-',
        cpuCores: os.cpus().length,
        cpuUsage,
        totalMem: Math.round(totalMem / 1024 / 1024),
        usedMem:  Math.round(usedMem  / 1024 / 1024),
        freeMem:  Math.round(freeMem  / 1024 / 1024),
        memPercent: Math.round((usedMem / totalMem) * 100),
        nodeRss,
        nodeHeap,
        uptimeOs:  uptimeSec,
        uptimeApp: uptimeApp,
        pid: process.pid,
        rss:       nodeRss,
        heapUsed:  nodeHeap,
        heapTotal: Math.round(mem.heapTotal / 1024 / 1024),
      },
      storage,
      db: { ...dbStats },
      dbSize,
      stats,
      activeExams,
      expiredAttempts
    });
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
});

// ── Clear Exam Cache (aman saat ujian berlangsung) ───────────────────────────
router.post('/monitoring/clear-exam-cache', async (req, res) => {
  try {
    const redisClient = req.app.locals.redisClient;
    if (!redisClient || !redisClient.isReady) {
      return res.json({ ok: false, message: 'Redis tidak terhubung.' });
    }

    let deleted = 0;

    // 1. Cache metadata ujian per kelas
    const metaKeys = await redisClient.keys('student:exams:meta:*');
    if (metaKeys.length > 0) {
      await redisClient.del(metaKeys);
      deleted += metaKeys.length;
    }

    // 2. Cache soal ujian
    const examKeys = await redisClient.keys('exam:q:*');
    if (examKeys.length > 0) {
      await redisClient.del(examKeys);
      deleted += examKeys.length;
    }

    // 3. Cache lms:exam*
    const lmsExamKeys = await redisClient.keys('lms:exam*');
    if (lmsExamKeys.length > 0) {
      await redisClient.del(lmsExamKeys);
      deleted += lmsExamKeys.length;
    }

    // Hitung session yang tersisa (tidak dihapus)
    const sessionKeys = await redisClient.keys('lms:sess:*');

    console.log(`[CLEAR EXAM CACHE] Admin ${req.session.user?.username} cleared ${deleted} cache keys. ${sessionKeys.length} sessions intact.`);
    res.json({
      ok: true,
      message: `✅ Cache exam bersih. ${deleted} key dihapus. ${sessionKeys.length} session siswa TIDAK terganggu.`,
      deleted,
      sessionsIntact: sessionKeys.length
    });
  } catch (e) {
    console.error('Clear exam cache error:', e.message);
    res.json({ ok: false, message: 'Gagal clear cache: ' + e.message });
  }
});

// ── Restart Services ─────────────────────────────────────────────────────────
router.post('/monitoring/restart', async (req, res) => {
  const { service } = req.body;
  const { exec } = require('child_process');
  const IS_WIN = process.platform === 'win32';

  // Deteksi apakah service ada di server terpisah (bukan localhost)
  const dbHost    = process.env.DB_HOST    || 'localhost';
  const redisHost = process.env.REDIS_HOST || 'localhost';
  const isLocalhost = (h) => !h || h === 'localhost' || h === '127.0.0.1';

  const dbIsRemote    = !isLocalhost(dbHost);
  const redisIsRemote = !isLocalhost(redisHost);

  // SSH key path (opsional, set di .env)
  const sshKey     = process.env.SSH_KEY_PATH || '/root/.ssh/id_rsa';
  const sshUser    = process.env.SSH_USER     || 'root';
  const sshOptions = `-o StrictHostKeyChecking=no -o ConnectTimeout=10 -i ${sshKey}`;

  let cmd = null;
  let info = null;

  if (service === 'app') {
    if (IS_WIN) return res.json({ ok: false, message: 'Reload app tidak tersedia di Windows.' });
    cmd = 'pm2 reload all';
  } else if (service === 'postgresql') {
    if (IS_WIN) return res.json({ ok: false, message: 'Restart PostgreSQL tidak tersedia di Windows.' });
    if (dbIsRemote) {
      // Coba SSH ke server database
      cmd = `ssh ${sshOptions} ${sshUser}@${dbHost} "systemctl restart postgresql"`;
      info = `via SSH ke ${dbHost}`;
    } else {
      cmd = 'systemctl restart postgresql';
    }
  } else if (service === 'redis') {
    if (IS_WIN) return res.json({ ok: false, message: 'Restart Redis tidak tersedia di Windows.' });
    if (redisIsRemote) {
      // Coba SSH ke server Redis
      cmd = `ssh ${sshOptions} ${sshUser}@${redisHost} "systemctl restart redis-server || systemctl restart redis"`;
      info = `via SSH ke ${redisHost}`;
    } else {
      cmd = 'systemctl restart redis-server || systemctl restart redis';
    }
  } else {
    return res.json({ ok: false, message: `Service "${service}" tidak dikenal.` });
  }

  // Untuk restart app, lakukan setelah response dikirim
  if (service === 'app') {
    res.json({ ok: true, message: 'Aplikasi akan di-reload dalam 2 detik...' });
    setTimeout(() => {
      exec(cmd, (err) => {
        if (err) console.error('Restart app error:', err.message);
      });
    }, 2000);
    return;
  }

  exec(cmd, { timeout: 20000 }, (err, stdout, stderr) => {
    if (err) {
      // Jika SSH gagal, berikan pesan informatif
      const isSSHError = err.message.includes('ssh') || err.message.includes('Connection') || err.message.includes('Permission');
      if (isSSHError && info) {
        return res.json({
          ok: false,
          message: `Gagal SSH ${info}. Pastikan SSH key sudah dikonfigurasi di .env (SSH_KEY_PATH, SSH_USER). Error: ${err.message}`
        });
      }
      return res.json({ ok: false, message: `Gagal restart ${service}: ${err.message}` });
    }
    const msg = info ? `${service} berhasil di-restart ${info}.` : `${service} berhasil di-restart.`;
    res.json({ ok: true, message: msg });
  });
});

// ── Backup Database ───────────────────────────────────────────────────────────
router.get('/monitoring/backup-db', async (req, res) => {
  const { exec } = require('child_process');
  const path = require('path');

  if (process.platform === 'win32') {
    return res.status(400).json({ ok: false, message: 'Backup hanya tersedia di Linux/VPS.' });
  }

  const dbHost     = process.env.DB_HOST     || 'localhost';
  const dbPort     = process.env.DB_PORT     || '5432';
  const dbUser     = process.env.DB_USER     || 'lmsuser';
  const dbPassword = process.env.DB_PASSWORD || '';
  const dbName     = process.env.DB_NAME     || 'cbt_smk';

  const timestamp  = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const filename   = `backup_${dbName}_${timestamp}.sql`;
  const backupPath = `/tmp/${filename}`;

  // Pakai execFile (bukan exec) agar password tidak di-parse shell
  // Password dipass lewat environment variable PGPASSWORD secara langsung
  const { execFile } = require('child_process');
  execFile('pg_dump', [
    '-h', dbHost,
    '-p', dbPort,
    '-U', dbUser,
    '-d', dbName,
    '--no-owner',
    '--no-acl',
    '-f', backupPath
  ], {
    timeout: 120000,
    env: { ...process.env, PGPASSWORD: dbPassword }
  }, (err) => {
    if (err) {
      console.error('Backup DB error:', err.message);
      return res.status(500).json({ ok: false, message: 'Gagal backup database: ' + err.message });
    }

    // Stream file ke browser lalu hapus
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Type', 'application/octet-stream');

    const fs = require('fs');
    const stream = fs.createReadStream(backupPath);
    stream.pipe(res);
    stream.on('end', () => {
      try { fs.unlinkSync(backupPath); } catch (_) {}
    });
    stream.on('error', (e) => {
      console.error('Stream error:', e.message);
      try { fs.unlinkSync(backupPath); } catch (_) {}
    });
  });
});

function formatUptime(sec) {
  sec = Math.floor(sec);
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (d > 0) return `${d}h ${h}j ${m}m`;
  if (h > 0) return `${h}j ${m}m`;
  return `${m}m ${s}d`;
}

// ===== AGENDA (ADMIN - lihat semua guru) =====
router.get('/agenda', async (req, res) => {
  const bulan = parseInt(req.query.bulan) || new Date().getMonth() + 1;
  const tahun = parseInt(req.query.tahun) || new Date().getFullYear();
  const teacher_id = req.query.teacher_id || '';

  const agendaParams = [bulan, tahun];
  let q = `SELECT a.*, u.full_name AS teacher_name
           FROM agendas a JOIN users u ON u.id=a.teacher_id
           WHERE EXTRACT(MONTH FROM a.agenda_date)=$1 AND EXTRACT(YEAR FROM a.agenda_date)=$2`;
  if (teacher_id) { agendaParams.push(teacher_id); q += ` AND a.teacher_id=$${agendaParams.length}`; }
  q += ' ORDER BY a.agenda_date ASC, a.start_time ASC';

  const agendaResult = await pool.query(q, agendaParams);
  const agendas = agendaResult[0];
  const teachersResult = await pool.query(`SELECT id, full_name FROM users WHERE role='TEACHER' ORDER BY full_name ASC`);
  const teachers = teachersResult[0];

  res.render('admin/agenda', { title: 'Agenda Guru', agendas, teachers, bulan, tahun, teacher_id });
});

// ===== NOTIFIKASI GURU - REKAP PER GURU =====
router.get('/notifications', async (req, res) => {
  const q = (req.query.q || '').trim();
  const type = (req.query.type || '').trim();
  const page = parseInt(req.query.page) || 1;
  const limit = 20;
  const offset = (page - 1) * limit;

  try {
    // Rekap unik: GROUP BY title + sender + type + DATE(created_at)
    // Karena sistem insert 1 baris per siswa, kita deduplikasi
    let whereConditions = [];
    const notifParams = [];

    if (q) {
      notifParams.push(`%${q}%`);
      whereConditions.push(`(u.full_name ILIKE $${notifParams.length} OR u.username ILIKE $${notifParams.length} OR n.title ILIKE $${notifParams.length})`);
    }
    if (type) {
      notifParams.push(type);
      whereConditions.push(`n.type = $${notifParams.length}`);
    }

    const whereClause = whereConditions.length > 0 ? 'WHERE ' + whereConditions.join(' AND ') : '';

    const notifResult = await pool.query(
      `SELECT
         MIN(n.id) AS id,
         n.title,
         n.message,
         n.type AS notif_type,
         n.target_type,
         n.target_id,
         n.is_active,
         n.expires_at,
         n.sender_id,
         u.full_name AS sender_name,
         u.username AS sender_username,
         u.role AS sender_role,
         c.name AS target_class_name,
         COUNT(n.id) AS total_sent,
         SUM(CASE WHEN nr.id IS NOT NULL THEN 1 ELSE 0 END) AS read_count,
         MIN(n.created_at) AS created_at
       FROM notifications n
       LEFT JOIN users u ON u.id = n.sender_id
       LEFT JOIN classes c ON c.id = n.target_id AND n.target_type = 'class'
       LEFT JOIN notification_reads nr ON nr.notification_id = n.id
       ${whereClause}
       GROUP BY n.title, n.message, n.type, n.sender_id, n.target_type, n.target_id, DATE(n.created_at),
                u.full_name, u.username, u.role, c.name, n.is_active, n.expires_at
       ORDER BY MIN(n.created_at) DESC
       LIMIT $${notifParams.length + 1} OFFSET $${notifParams.length + 2}`,
      [...notifParams, limit, offset]
    );
    const notifications = notifResult[0];

    const notifCountResult = await pool.query(
      `SELECT COUNT(*) AS total FROM (
         SELECT n.title, n.sender_id, n.type, n.target_type, n.target_id, DATE(n.created_at),
                u.full_name, u.username
         FROM notifications n
         LEFT JOIN users u ON u.id = n.sender_id
         ${whereClause}
         GROUP BY n.title, n.message, n.type, n.sender_id, n.target_type, n.target_id, DATE(n.created_at),
                  u.full_name, u.username
       ) sub`,
      notifParams
    );
    const total = notifCountResult[0][0].total;
    const totalPages = Math.ceil(total / limit);

    res.render('admin/notifications', {
      title: 'Pantau Notifikasi Guru',
      notifications,
      q, type,
      page, totalPages, total
    });
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal memuat data notifikasi.');
    res.redirect('/admin');
  }
});

// Push ulang notifikasi (admin)
router.post('/notifications/:id/push', async (req, res) => {
  const isAjax = req.headers['x-requested-with'] === 'XMLHttpRequest';
  try {
    const [[notif]] = await pq(
      `SELECT id, title, message, sender_id, type FROM notifications WHERE id = $1 LIMIT 1`,
      [req.params.id]
    );
    if (!notif) {
      if (isAjax) return res.status(404).json({ ok: false, message: 'Notifikasi tidak ditemukan' });
      req.flash('error', 'Notifikasi tidak ditemukan');
      return res.redirect('/admin/notifications');
    }
    await pq(`ALTER TABLE notifications ADD COLUMN IF NOT EXISTS push_count INT NOT NULL DEFAULT 0`).catch(()=>{});

    // Update SEMUA baris dengan title+message+sender+type yang sama (bukan hanya MIN id)
    // Ini penting karena admin query GROUP BY dan MIN(id) mungkin bukan ID yang dilihat siswa
    await pq(
      `UPDATE notifications SET is_active = true, pushed_at = NOW(),
       push_count = COALESCE(push_count, 0) + 1
       WHERE title = $1 AND message = $2 AND COALESCE(sender_id,0) = COALESCE($3,0) AND type = $4`,
      [notif.title, notif.message, notif.sender_id, notif.type]
    );
    // Hapus SEMUA read records untuk semua baris yang ter-update
    await pq(
      `DELETE FROM notification_reads WHERE notification_id IN (
         SELECT id FROM notifications WHERE title = $1 AND message = $2
         AND COALESCE(sender_id,0) = COALESCE($3,0) AND type = $4
       )`,
      [notif.title, notif.message, notif.sender_id, notif.type]
    );
    if (isAjax) return res.json({ ok: true, message: `Notifikasi dikirim ulang ke semua siswa.` });
    req.flash('success', `✅ Notifikasi "${notif.title}" berhasil di-push ulang ke semua siswa.`);
  } catch (e) {
    console.error(e);
    if (isAjax) return res.status(500).json({ ok: false, message: 'Gagal push: ' + e.message });
    req.flash('error', 'Gagal push: ' + e.message);
  }
  res.redirect('/admin/notifications');
});

// Toggle aktif/nonaktif notifikasi (admin)
router.post('/notifications/:id/toggle', async (req, res) => {
  try {
    await pq(`UPDATE notifications SET is_active = NOT is_active WHERE id = $1`, [req.params.id]);
    req.flash('success', 'Status notifikasi diubah.');
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal mengubah status.');
  }
  res.redirect('/admin/notifications');
});

// Hapus semua notifikasi dengan title+sender+tanggal yang sama (hapus duplikat sekaligus)
router.post('/notifications/:id/delete', async (req, res) => {
  try {
    // Ambil data notif dulu untuk hapus semua yang sama
    const notifDetailResult = await pool.query(
      `SELECT title, message, sender_id, type, target_type, target_id, DATE(created_at) AS tgl
       FROM notifications WHERE id = $1 LIMIT 1`,
      [req.params.id]
    );
    const notif = notifDetailResult[0] && notifDetailResult[0][0];
    if (notif) {
      await pool.query(
        `DELETE FROM notifications
         WHERE title = $1 AND message = $2
           AND COALESCE(sender_id, 0) = COALESCE($3, 0)
           AND type = $4 AND target_type = $5
           AND COALESCE(target_id, 0) = COALESCE($6, 0)
           AND DATE(created_at) = $7`,
        [notif.title, notif.message, notif.sender_id, notif.type, notif.target_type, notif.target_id, notif.tgl]
      );
    }
    req.flash('success', 'Notifikasi dihapus.');
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal menghapus notifikasi.');
  }
  res.redirect('/admin/notifications');
});

// ===== PANITIA UJIAN =====

// Auto-create tabel saat module dimuat
(async () => {
  try {
    await pq(`
      CREATE TABLE IF NOT EXISTS panitia_ujian (
        id SERIAL PRIMARY KEY,
        user_id INT NOT NULL,
        jabatan VARCHAR(100) NOT NULL DEFAULT 'Panitia',
        nomor_ruang VARCHAR(20) NULL,
        keterangan TEXT NULL,
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (user_id),
        CONSTRAINT fk_panitia_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      )
    `);
  } catch(_) {}
})();

// GET — halaman kelola panitia
router.get('/panitia', async (req, res) => {
  try {
    // Daftar panitia yang sudah ditunjuk
    const [panitia] = await pq(`
      SELECT p.id, p.user_id, p.jabatan, p.nomor_ruang, p.keterangan, p.is_active,
             u.full_name, u.username
      FROM panitia_ujian p
      JOIN users u ON u.id = p.user_id
      ORDER BY u.full_name ASC
    `);

    // Daftar guru yang belum jadi panitia (untuk dropdown tambah)
    const [guruBelum] = await pq(`
      SELECT u.id, u.full_name, u.username, u.role
      FROM users u
      WHERE u.role IN ('TEACHER', 'TATA_USAHA', 'PRINCIPAL') AND u.is_active = true
        AND u.id NOT IN (SELECT user_id FROM panitia_ujian)
      ORDER BY u.role ASC, u.full_name ASC
    `);

    res.render('admin/panitia', {
      title: 'Panitia Ujian',
      panitia,
      guruBelum
    });
  } catch(e) {
    console.error(e);
    req.flash('error', 'Gagal memuat data panitia.');
    res.redirect('/admin');
  }
});

// POST — tambah panitia
router.post('/panitia', async (req, res) => {
  const { user_id, jabatan, nomor_ruang, keterangan } = req.body;
  try {
    await pq(
      `INSERT INTO panitia_ujian (user_id, jabatan, nomor_ruang, keterangan)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id) DO UPDATE SET
         jabatan = EXCLUDED.jabatan,
         nomor_ruang = EXCLUDED.nomor_ruang,
         keterangan = EXCLUDED.keterangan,
         is_active = true`,
      [user_id, jabatan || 'Panitia', nomor_ruang || null, keterangan || null]
    );
    req.flash('success', 'Panitia berhasil ditambahkan.');
  } catch(e) {
    console.error(e);
    req.flash('error', 'Gagal menambahkan panitia: ' + e.message);
  }
  res.redirect('/admin/panitia');
});

// POST — update panitia
router.post('/panitia/:id/update', async (req, res) => {
  const { jabatan, nomor_ruang, keterangan, is_active } = req.body;
  try {
    await pq(
      `UPDATE panitia_ujian SET jabatan=$1, nomor_ruang=$2, keterangan=$3, is_active=$4 WHERE id=$5`,
      [jabatan || 'Panitia', nomor_ruang || null, keterangan || null,
       is_active === '1' || is_active === 'true', req.params.id]
    );
    req.flash('success', 'Data panitia diperbarui.');
  } catch(e) {
    req.flash('error', 'Gagal update: ' + e.message);
  }
  res.redirect('/admin/panitia');
});

// POST — hapus dari daftar panitia
router.post('/panitia/:id/delete', async (req, res) => {
  try {
    await pq(`DELETE FROM panitia_ujian WHERE id=$1`, [req.params.id]);
    req.flash('success', 'Panitia dihapus dari daftar.');
  } catch(e) {
    req.flash('error', 'Gagal menghapus panitia.');
  }
  res.redirect('/admin/panitia');
});

// POST — hapus massal panitia
router.post('/panitia/bulk-delete', async (req, res) => {
  let { panitia_ids } = req.body;
  try {
    if (typeof panitia_ids === 'string') panitia_ids = JSON.parse(panitia_ids);
    const ids = (Array.isArray(panitia_ids) ? panitia_ids : [panitia_ids])
      .map(id => parseInt(id)).filter(id => !isNaN(id) && id > 0);
    if (!ids.length) {
      req.flash('error', 'Tidak ada panitia yang dipilih.');
      return res.redirect('/admin/panitia');
    }
    const ph = ids.map((_, i) => `$${i+1}`).join(',');
    await pq(`DELETE FROM panitia_ujian WHERE id IN (${ph})`, ids);
    req.flash('success', `${ids.length} panitia berhasil dihapus.`);
  } catch(e) {
    console.error(e);
    req.flash('error', 'Gagal hapus massal: ' + e.message);
  }
  res.redirect('/admin/panitia');
});

// GET — export Excel panitia
router.get('/panitia/export', async (req, res) => {
  try {
    const [panitia] = await pq(`
      SELECT u.username, u.full_name, p.jabatan, p.nomor_ruang, p.keterangan,
             CASE WHEN p.is_active THEN 'Aktif' ELSE 'Nonaktif' END AS status
      FROM panitia_ujian p
      JOIN users u ON u.id = p.user_id
      ORDER BY u.full_name ASC
    `);

    const data = panitia.map(p => ({
      'NIP/Username':        p.username,
      'Nama Lengkap':        p.full_name,
      'Tipe':                p.jabatan || 'Panitia',
      'Kegiatan':            p.nomor_ruang || '',
      'Jabatan Kepanitiaan': p.keterangan || '',
      'Status':              p.status
    }));

    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet(data);
    ws['!cols'] = [
      { wch: 25 }, // NIP
      { wch: 35 }, // Nama
      { wch: 12 }, // Tipe
      { wch: 25 }, // Kegiatan
      { wch: 30 }, // Jabatan Kepanitiaan
      { wch: 12 }, // Status
    ];
    XLSX.utils.book_append_sheet(wb, ws, 'Panitia');
    const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

    res.setHeader('Content-Disposition', `attachment; filename="panitia_ujian_${Date.now()}.xlsx"`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buffer);
  } catch(e) {
    console.error(e);
    req.flash('error', 'Gagal export data panitia.');
    res.redirect('/admin/panitia');
  }
});

// POST — import Excel panitia
router.post('/panitia/import', uploadImport.single('file'), async (req, res) => {
  const file = req.file;
  if (!file) {
    req.flash('error', 'File belum dipilih.');
    return res.redirect('/admin/panitia');
  }
  try {
    const wb = XLSX.readFile(file.path, { cellDates: true });
    const ws = wb.Sheets[wb.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(ws, { defval: '' });
    try { fs.unlinkSync(file.path); } catch(_) {}

    if (!rows.length) {
      req.flash('error', 'File kosong.');
      return res.redirect('/admin/panitia');
    }

    let inserted = 0, updated = 0, errors = 0;
    for (const row of rows) {
      const username = String(pickRowValue(row, ['nip/username','nip','username','user']) || '').trim();
      // Tipe: Panitia atau Pengawas
      const jabatan  = String(pickRowValue(row, ['tipe','type']) || pickRowValue(row, ['ubah kegiatan','jabatan']) || 'Panitia').trim();
      // Kegiatan: nama ujian/kegiatan
      const nomor_ruang = String(pickRowValue(row, ['kegiatan']) || pickRowValue(row, ['jabatan kepanitiaan','nomor_ruang','ruang']) || '').trim();
      // Jabatan Kepanitiaan: posisi jabatan
      const keterangan = String(pickRowValue(row, ['jabatan kepanitiaan','jabatan_kepanitiaan']) || pickRowValue(row, ['unit kerja','keterangan']) || '').trim();

      if (!username) { errors++; continue; }

      // Cari user berdasarkan username — guru, TU, atau kepsek
      const [users] = await pq(`SELECT id FROM users WHERE username=$1 AND role IN ('TEACHER','TATA_USAHA','PRINCIPAL') LIMIT 1`, [username]);
      if (!users.length) { errors++; continue; }

      const userId = users[0].id;
      // Upsert ke panitia_ujian
      const [exist] = await pq(`SELECT id FROM panitia_ujian WHERE user_id=$1 LIMIT 1`, [userId]);
      if (exist.length) {
        await pq(
          `UPDATE panitia_ujian SET jabatan=$1, nomor_ruang=$2, keterangan=$3, is_active=true WHERE user_id=$4`,
          [jabatan, nomor_ruang||null, keterangan||null, userId]
        );
        updated++;
      } else {
        await pq(
          `INSERT INTO panitia_ujian (user_id, jabatan, nomor_ruang, keterangan, is_active) VALUES ($1,$2,$3,$4,true)`,
          [userId, jabatan, nomor_ruang||null, keterangan||null]
        );
        inserted++;
      }
    }

    req.flash('success', `Import berhasil: ${inserted} ditambahkan, ${updated} diperbarui${errors ? `, ${errors} baris dilewati (username tidak ditemukan)` : ''}.`);
  } catch(e) {
    console.error(e);
    try { fs.unlinkSync(file.path); } catch(_) {}
    req.flash('error', 'Gagal import: ' + e.message);
  }
  res.redirect('/admin/panitia');
});

// GET — cetak kartu pengawas
router.get('/panitia/print-cards-pengawas', async (req, res) => {
  try {
    const [panitia] = await pq(`
      SELECT p.id, p.jabatan, p.nomor_ruang, p.keterangan,
             u.id AS user_id, u.full_name, u.username, u.plain_password, u.profile_photo
      FROM panitia_ujian p
      JOIN users u ON u.id = p.user_id
      WHERE p.is_active = true
        AND p.jabatan ILIKE '%pengawas%'
      ORDER BY u.full_name ASC
    `);

    if (!panitia.length) {
      req.flash('error', 'Tidak ada pengawas aktif. Tambahkan anggota dengan Jabatan Kepanitiaan mengandung kata "Pengawas".');
      return res.redirect('/admin/panitia');
    }

    const schoolInfo = {
      name: process.env.SCHOOL_NAME || 'SMK Negeri 1 Kras',
      address: process.env.SCHOOL_ADDRESS || 'Kediri, Jawa Timur',
    };

    res.render('admin/print_pengawas_cards', {
      title: 'Cetak Kartu Pengawas',
      panitia,
      schoolInfo,
      layout: false
    });
  } catch(e) {
    console.error(e);
    req.flash('error', 'Gagal memuat data cetak.');
    res.redirect('/admin/panitia');
  }
});

// GET — cetak kartu panitia
router.get('/panitia/print-cards', async (req, res) => {
  try {
    const [panitia] = await pq(`
      SELECT p.id, p.jabatan, p.nomor_ruang, p.keterangan,
             u.id AS user_id, u.full_name, u.username, u.plain_password, u.profile_photo
      FROM panitia_ujian p
      JOIN users u ON u.id = p.user_id
      WHERE p.is_active = true
        AND p.jabatan NOT ILIKE '%pengawas%'
      ORDER BY u.full_name ASC
    `);

    if (!panitia.length) {
      req.flash('error', 'Tidak ada panitia aktif untuk dicetak.');
      return res.redirect('/admin/panitia');
    }

    const schoolInfo = {
      name: process.env.SCHOOL_NAME || 'SMK Negeri 1 Kras',
      address: process.env.SCHOOL_ADDRESS || 'Kediri, Jawa Timur',
    };

    res.render('admin/print_panitia_cards', {
      title: 'Cetak Kartu Panitia',
      panitia,
      schoolInfo,
      layout: false
    });
  } catch(e) {
    console.error(e);
    req.flash('error', 'Gagal memuat data cetak.');
    res.redirect('/admin/panitia');
  }
});

// ===== Laporan Hasil Belajar Murid =====

// POST /admin/raport/upload-logo - upload logo sekolah
router.post('/raport/upload-logo', async (req, res) => {
  const multer  = require('multer');
  const path    = require('path');
  const fs      = require('fs');

  const logoDir = path.join(__dirname, '..', 'public', 'images');
  fs.mkdirSync(logoDir, { recursive: true });

  const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, logoDir),
    filename:    (req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase() || '.png';
      cb(null, 'school-logo' + ext);
    }
  });
  const upload = multer({
    storage,
    limits: { fileSize: 2 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
      if (!file.mimetype.startsWith('image/')) return cb(new Error('Hanya file gambar'));
      cb(null, true);
    }
  }).single('logo');

  upload(req, res, async (err) => {
    if (err) {
      req.flash('error', 'Upload gagal: ' + err.message);
      return res.redirect('/admin/raport');
    }
    if (!req.file) {
      req.flash('error', 'Pilih file logo terlebih dahulu.');
      return res.redirect('/admin/raport');
    }
    // Simpan path ke .env (hanya untuk session ini — perlu restart untuk permanen)
    // Cara terbaik: simpan ke DB atau update .env file
    const logoWebPath = '/public/images/' + req.file.filename;

    // Update .env file
    try {
      const envPath = path.join(__dirname, '..', '..', '.env');
      let envContent = fs.readFileSync(envPath, 'utf8');
      if (envContent.includes('SCHOOL_LOGO=')) {
        envContent = envContent.replace(/SCHOOL_LOGO=.*/g, `SCHOOL_LOGO=${logoWebPath}`);
      } else {
        envContent += `\nSCHOOL_LOGO=${logoWebPath}`;
      }
      fs.writeFileSync(envPath, envContent);
      process.env.SCHOOL_LOGO = logoWebPath;
    } catch (e) {
      console.error('Failed to update .env:', e.message);
    }

    req.flash('success', 'Logo berhasil diupload. Raport akan menggunakan logo baru.');
    res.redirect('/admin/raport');
  });
});

// POST /admin/raport/upload-watermark - upload watermark raport
router.post('/raport/upload-watermark', async (req, res) => {
  const multer  = require('multer');
  const path    = require('path');
  const fs      = require('fs');

  const logoDir = path.join(__dirname, '..', 'public', 'images');
  fs.mkdirSync(logoDir, { recursive: true });

  const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, logoDir),
    filename:    (req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase() || '.png';
      cb(null, 'school-watermark' + ext);
    }
  });
  const upload = multer({
    storage,
    limits: { fileSize: 2 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
      if (!file.mimetype.startsWith('image/')) return cb(new Error('Hanya file gambar'));
      cb(null, true);
    }
  }).single('logo');

  upload(req, res, async (err) => {
    if (err) {
      req.flash('error', 'Upload gagal: ' + err.message);
      return res.redirect('/admin/raport');
    }
    if (!req.file) {
      req.flash('error', 'Pilih file watermark terlebih dahulu.');
      return res.redirect('/admin/raport');
    }
    const wmWebPath = '/public/images/' + req.file.filename;

    // Update .env file
    try {
      const envPath = path.join(__dirname, '..', '..', '.env');
      let envContent = fs.readFileSync(envPath, 'utf8');
      if (envContent.includes('SCHOOL_WATERMARK=')) {
        envContent = envContent.replace(/SCHOOL_WATERMARK=.*/g, `SCHOOL_WATERMARK=${wmWebPath}`);
      } else {
        envContent += `\nSCHOOL_WATERMARK=${wmWebPath}`;
      }
      fs.writeFileSync(envPath, envContent);
      process.env.SCHOOL_WATERMARK = wmWebPath;
    } catch (e) {
      console.error('Failed to update .env:', e.message);
    }

    req.flash('success', 'Watermark berhasil diupload.');
    res.redirect('/admin/raport');
  });
});

// POST /admin/raport/upload-ttd-kepsek - upload tanda tangan kepala sekolah
router.post('/raport/upload-ttd-kepsek', async (req, res) => {
  const multer  = require('multer');
  const pathMod = require('path');
  const fs      = require('fs');

  const imgDir = pathMod.join(__dirname, '..', 'public', 'images');
  try { fs.mkdirSync(imgDir, { recursive: true }); } catch(_) {}

  const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, imgDir),
    filename:    (req, file, cb) => {
      const ext = pathMod.extname(file.originalname).toLowerCase() || '.png';
      cb(null, 'principal-sign' + ext);
    }
  });
  const upload = multer({
    storage,
    limits: { fileSize: 2 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
      if (!file.mimetype.startsWith('image/')) return cb(new Error('Hanya file gambar yang diizinkan'));
      cb(null, true);
    }
  }).single('ttd');

  upload(req, res, async (err) => {
    if (err) {
      req.flash('error', 'Upload gagal: ' + err.message);
      return res.redirect('/admin/raport');
    }
    if (!req.file) {
      req.flash('error', 'Pilih file gambar TTD terlebih dahulu.');
      return res.redirect('/admin/raport');
    }

    const signWebPath = '/public/images/' + req.file.filename;
    console.log('[TTD Upload] Saved to:', req.file.path, '| web path:', signWebPath);

    // Set langsung ke process.env agar aktif tanpa restart
    process.env.PRINCIPAL_SIGN = signWebPath;

    // Simpan ke DB (persistent, tidak hilang saat restart)
    await setSetting('principal_sign', signWebPath);

    // Update .env — coba berbagai kemungkinan lokasi
    const possibleEnvPaths = [
      pathMod.join(process.cwd(), '.env'),
      pathMod.join(__dirname, '..', '..', '.env'),
      '/cbt/.env',
    ];
    for (const envPath of possibleEnvPaths) {
      try {
        if (!fs.existsSync(envPath)) continue;
        let envContent = fs.readFileSync(envPath, 'utf8');
        if (envContent.includes('PRINCIPAL_SIGN=')) {
          envContent = envContent.replace(/PRINCIPAL_SIGN=.*/g, `PRINCIPAL_SIGN=${signWebPath}`);
        } else {
          envContent = envContent.trimEnd() + `\nPRINCIPAL_SIGN=${signWebPath}\n`;
        }
        fs.writeFileSync(envPath, envContent);
        console.log('[TTD Upload] .env updated at:', envPath);
        break;
      } catch (e) {
        console.warn('[TTD Upload] Cannot update', envPath, ':', e.message);
      }
    }

    req.flash('success', 'TTD kepala sekolah berhasil diupload dan langsung aktif.');
    res.redirect('/admin/raport');
  });
});

// GET /admin/raport/:period_id/tp-labels - edit nama kolom TP per periode
router.get('/raport/:period_id/tp-labels', async (req, res) => {
  const { period_id } = req.params;
  try {
    const [[period]] = await pq(`SELECT * FROM raport_periods WHERE id = $1`, [period_id]);
    if (!period) {
      req.flash('error', 'Periode tidak ditemukan.');
      return res.redirect('/admin/raport');
    }
    const [labelRows] = await pq(
      `SELECT tp_index, label FROM raport_tp_labels WHERE period_id = $1 ORDER BY tp_index ASC`,
      [period_id]
    );
    const labels = {};
    for (const r of labelRows) labels[r.tp_index] = r.label;
    const [[maxRow]] = await pq(`
      SELECT COALESCE(MAX(c), 0) AS max_tp FROM (
        SELECT COUNT(*)::int AS c
        FROM raport_subject_kd rsk
        JOIN raport_subjects rs ON rs.id = rsk.raport_subject_id
        WHERE rs.period_id = $1
        GROUP BY rsk.raport_subject_id, COALESCE(rsk.class_id, 0)
      ) sub
    `, [period_id]);
    const maxTp = maxRow ? maxRow.max_tp : 0;
    res.render('admin/raport_tp_labels', {
      title: 'Edit Nama Kolom TP',
      user: req.session.user,
      period,
      labels,
      maxTp
    });
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal memuat halaman edit nama kolom TP.');
    res.redirect('/admin/raport');
  }
});

// POST /admin/raport/:period_id/tp-labels - simpan nama kolom TP per periode
router.post('/raport/:period_id/tp-labels', async (req, res) => {
  const { period_id } = req.params;
  const labels = req.body.labels || {};
  try {
    const [[maxRow]] = await pq(`
      SELECT COALESCE(MAX(c), 0) AS max_tp FROM (
        SELECT COUNT(*)::int AS c
        FROM raport_subject_kd rsk
        JOIN raport_subjects rs ON rs.id = rsk.raport_subject_id
        WHERE rs.period_id = $1
        GROUP BY rsk.raport_subject_id, COALESCE(rsk.class_id, 0)
      ) sub
    `, [period_id]);
    const maxTp = maxRow ? maxRow.max_tp : 0;
    for (let i = 1; i <= maxTp; i++) {
      const label = (labels[String(i)] || '').trim();
      if (label) {
        await pq(
          `INSERT INTO raport_tp_labels (period_id, tp_index, label)
           VALUES ($1, $2, $3)
           ON CONFLICT (period_id, tp_index) DO UPDATE SET label = EXCLUDED.label`,
          [period_id, i, label]
        );
      } else {
        await pq(
          `DELETE FROM raport_tp_labels WHERE period_id = $1 AND tp_index = $2`,
          [period_id, i]
        );
      }
    }
    req.flash('success', 'Nama kolom TP berhasil disimpan.');
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal menyimpan nama kolom TP.');
  }
  res.redirect(`/admin/raport/${period_id}/tp-labels`);
});

// GET /admin/raport - daftar semua periode
router.get('/raport', async (req, res) => {
  try {
    const [periods] = await pq(`
      SELECT p.*,
             COUNT(DISTINCT rsg.id) AS group_count,
             COUNT(DISTINCT rs.id)  AS subject_count
      FROM raport_periods p
      LEFT JOIN raport_subject_groups rsg ON rsg.period_id = p.id
      LEFT JOIN raport_subjects rs ON rs.period_id = p.id
      GROUP BY p.id
      ORDER BY p.created_at DESC
    `);
    const principalSign = (await getSetting('principal_sign')) || process.env.PRINCIPAL_SIGN || null;
    res.render('admin/raport', { title: 'Laporan Hasil Belajar Murid', user: req.session.user, periods, principalSign });
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal memuat data raport.');
    res.redirect('/admin');
  }
});

// POST /admin/raport - buat periode baru
router.post('/raport', async (req, res) => {
  const { name, semester, school_year } = req.body;
  try {
    await pq(
      `INSERT INTO raport_periods (name, semester, school_year) VALUES ($1, $2, $3)`,
      [name, semester, school_year]
    );
    req.flash('success', 'Periode raport berhasil dibuat.');
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal membuat periode raport.');
  }
  res.redirect('/admin/raport');
});

// POST /admin/raport/:id/activate - aktifkan periode
router.post('/raport/:id/activate', async (req, res) => {
  const { id } = req.params;
  try {
    await pq(`UPDATE raport_periods SET is_active = false`);
    await pq(`UPDATE raport_periods SET is_active = true WHERE id = $1`, [id]);
    req.flash('success', 'Periode raport diaktifkan.');
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal mengaktifkan periode.');
  }
  res.redirect('/admin/raport');
});

// POST /admin/raport/:id/groups - tambah grup
router.post('/raport/:id/groups', async (req, res) => {
  const { id } = req.params;
  const { name, sort_order } = req.body;
  try {
    await pq(
      `INSERT INTO raport_subject_groups (period_id, name, sort_order) VALUES ($1, $2, $3)`,
      [id, name, sort_order || 0]
    );
    req.flash('success', 'Grup mata pelajaran ditambahkan.');
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal menambahkan grup.');
  }
  res.redirect('/admin/raport/' + id);
});

// POST /admin/raport/groups/:gid/subjects - tambah mapel
router.post('/raport/groups/:gid/subjects', async (req, res) => {
  const { gid } = req.params;
  const { subject_name, sort_order, teacher_id, class_id } = req.body;
  try {
    const [[grp]] = await pq(`SELECT period_id FROM raport_subject_groups WHERE id = $1`, [gid]);
    if (!grp) {
      req.flash('error', 'Grup tidak ditemukan.');
      return res.redirect('/admin/raport');
    }
    const periodId = grp.period_id;
    await pq(
      `INSERT INTO raport_subjects (group_id, period_id, subject_name, sort_order, teacher_id, class_id)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [gid, periodId, subject_name, sort_order || 0, teacher_id || null, class_id || null]
    );
    req.flash('success', 'Mata pelajaran ditambahkan.');
    res.redirect('/admin/raport/' + periodId);
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal menambahkan mata pelajaran.');
    res.redirect('/admin/raport');
  }
});

// DELETE /admin/raport/subjects/:sid - hapus mapel (AJAX)
router.delete('/raport/subjects/:sid', async (req, res) => {
  try {
    await pq(`DELETE FROM raport_subjects WHERE id = $1`, [req.params.sid]);
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, message: e.message });
  }
});

// POST /admin/raport/subjects/:sid/classes - tambah kelas ke mapel
router.post('/raport/subjects/:sid/classes', async (req, res) => {
  const { sid } = req.params;
  const { class_id, teacher_id } = req.body;
  const isAjax = req.headers['x-requested-with'] === 'XMLHttpRequest';
  try {
    const [[subj]] = await pq(
      `SELECT rs.id, rsg.period_id FROM raport_subjects rs
       JOIN raport_subject_groups rsg ON rsg.id = rs.group_id
       WHERE rs.id = $1`, [sid]
    );
    if (!subj) {
      if (isAjax) return res.json({ ok: false, message: 'Mata pelajaran tidak ditemukan.' });
      req.flash('error', 'Mata pelajaran tidak ditemukan.');
      return res.redirect('/admin/raport');
    }
    const [inserted] = await pq(
      `INSERT INTO raport_subject_classes (raport_subject_id, class_id, teacher_id)
       VALUES ($1, $2, $3)
       ON CONFLICT (raport_subject_id, class_id) DO UPDATE SET teacher_id = EXCLUDED.teacher_id
       RETURNING id`,
      [sid, class_id, teacher_id || null]
    );
    // Ambil nama kelas dan guru untuk response AJAX
    const [[cls]] = await pq(`SELECT name FROM classes WHERE id=$1`, [class_id]);
    let teacherName = null;
    if (teacher_id) {
      const [[tch]] = await pq(`SELECT full_name FROM users WHERE id=$1`, [teacher_id]);
      if (tch) teacherName = tch.full_name;
    }
    if (isAjax) return res.json({
      ok: true,
      scId: inserted[0].id,
      className: cls ? cls.name : class_id,
      teacherName
    });
    req.flash('success', 'Kelas berhasil ditambahkan ke mata pelajaran.');
    res.redirect('/admin/raport/' + subj.period_id);
  } catch (e) {
    console.error(e);
    if (isAjax) return res.json({ ok: false, message: e.message });
    req.flash('error', 'Gagal menambahkan kelas: ' + e.message);
    res.redirect('back');
  }
});

// DELETE /admin/raport/subject-classes/:scid - hapus relasi kelas dari mapel (AJAX)
router.delete('/raport/subject-classes/:scid', async (req, res) => {
  try {
    await pq(`DELETE FROM raport_subject_classes WHERE id = $1`, [req.params.scid]);
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, message: e.message });
  }
});

// POST /admin/raport/:id/edit - edit periode
router.post('/raport/:id/edit', async (req, res) => {
  const { id } = req.params;
  const { name, semester, school_year } = req.body;
  try {
    await pq(`UPDATE raport_periods SET name=$1, semester=$2, school_year=$3 WHERE id=$4`,
      [name, semester, school_year, id]);
    req.flash('success', 'Periode berhasil diperbarui.');
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal memperbarui periode: ' + e.message);
  }
  res.redirect('/admin/raport');
});

// POST /admin/raport/:id/delete - hapus periode
router.post('/raport/:id/delete', async (req, res) => {
  const { id } = req.params;
  try {
    await pq(`DELETE FROM raport_periods WHERE id=$1`, [id]);
    req.flash('success', 'Periode berhasil dihapus.');
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal menghapus periode: ' + e.message);
  }
  res.redirect('/admin/raport');
});

// POST /admin/raport/:id/report-date - isi tanggal cetak raport (admin only)
router.post('/raport/:id/report-date', async (req, res) => {
  const { id } = req.params;
  try {
    let raw = req.body.report_date;
    if (typeof raw === 'string') raw = raw.trim();

    let valueToStore = null;
    if (raw) {
      // Validasi format YYYY-MM-DD dan tanggal valid
      if (!/^\d{4}-\d{2}-\d{2}$/.test(raw) || isNaN(new Date(raw).getTime())) {
        req.flash('error', 'Format tanggal tidak valid.');
        return res.redirect('/admin/raport/' + id);
      }
      valueToStore = raw;
    }

    await pq(`UPDATE raport_periods SET report_date=$1 WHERE id=$2`, [valueToStore, id]);
    req.flash('success', 'Tanggal raport berhasil disimpan.');
    res.redirect('/admin/raport/' + id);
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal menyimpan tanggal raport: ' + e.message);
    res.redirect('/admin/raport/' + id);
  }
});

// POST /admin/raport/:id/report-settings - isi tanggal + kota cetak raport (admin only)
router.post('/raport/:id/report-settings', async (req, res) => {
  const { id } = req.params;
  try {
    let rawDate = req.body.report_date;
    if (typeof rawDate === 'string') rawDate = rawDate.trim();

    let dateToStore = null;
    if (rawDate) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(rawDate) || isNaN(new Date(rawDate).getTime())) {
        req.flash('error', 'Format tanggal tidak valid.');
        return res.redirect('/admin/raport/' + id);
      }
      dateToStore = rawDate;
    }

    let cityToStore = req.body.report_city;
    if (typeof cityToStore === 'string') cityToStore = cityToStore.trim() || null;

    await pq(`UPDATE raport_periods SET report_date=$1, report_city=$2 WHERE id=$3`, [dateToStore, cityToStore, id]);
    req.flash('success', 'Pengaturan raport berhasil disimpan.');
    res.redirect('/admin/raport/' + id);
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal menyimpan pengaturan raport: ' + e.message);
    res.redirect('/admin/raport/' + id);
  }
});

// POST /admin/raport/subjects/:sid/edit - edit mapel
router.post('/raport/subjects/:sid/edit', async (req, res) => {
  const { sid } = req.params;
  const { subject_name, sort_order, teacher_id, class_id } = req.body;
  try {
    // Ambil period_id dulu untuk redirect
    const [[subj]] = await pq(`SELECT rs.id, rsg.period_id FROM raport_subjects rs JOIN raport_subject_groups rsg ON rsg.id=rs.group_id WHERE rs.id=$1`, [sid]);
    await pq(`UPDATE raport_subjects SET subject_name=$1, sort_order=$2, teacher_id=$3, class_id=$4 WHERE id=$5`,
      [subject_name, Number(sort_order || 0), teacher_id || null, class_id || null, sid]);
    req.flash('success', 'Mata pelajaran berhasil diperbarui.');
    res.redirect('/admin/raport/' + subj.period_id);
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal memperbarui mapel: ' + e.message);
    res.redirect('back');
  }
});

// POST /admin/raport/groups/:gid/edit - edit grup
router.post('/raport/groups/:gid/edit', async (req, res) => {
  const { gid } = req.params;
  const { name, sort_order } = req.body;
  try {
    const [[grp]] = await pq(`SELECT period_id FROM raport_subject_groups WHERE id=$1`, [gid]);
    await pq(`UPDATE raport_subject_groups SET name=$1, sort_order=$2 WHERE id=$3`,
      [name, Number(sort_order || 0), gid]);
    req.flash('success', 'Grup berhasil diperbarui.');
    res.redirect('/admin/raport/' + grp.period_id);
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal memperbarui grup: ' + e.message);
    res.redirect('back');
  }
});

// POST /admin/raport/groups/:gid/delete - hapus grup
router.post('/raport/groups/:gid/delete', async (req, res) => {
  const { gid } = req.params;
  try {
    const [[grp]] = await pq(`SELECT period_id FROM raport_subject_groups WHERE id=$1`, [gid]);
    await pq(`DELETE FROM raport_subject_groups WHERE id=$1`, [gid]);
    req.flash('success', 'Grup berhasil dihapus.');
    res.redirect('/admin/raport/' + grp.period_id);
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal menghapus grup: ' + e.message);
    res.redirect('back');
  }
});

// GET /admin/raport/:period_id/students - JSON list siswa untuk autocomplete
router.get('/raport/:period_id/students', async (req, res) => {
  const { period_id } = req.params;
  const q = req.query.q || '';
  try {
    const [rows] = await pq(`
      SELECT DISTINCT u.id, u.full_name, u.username, c.name AS class_name
      FROM users u
      JOIN classes c ON c.id = u.class_id
      JOIN raport_subject_classes rsc ON rsc.class_id = u.class_id
      JOIN raport_subjects rs ON rs.id = rsc.raport_subject_id AND rs.period_id = $1
      WHERE u.role = 'STUDENT' AND u.is_active = true
        AND u.username NOT LIKE '%@%'
        AND (LOWER(u.full_name) LIKE LOWER($2) OR LOWER(u.username) LIKE LOWER($2))
      ORDER BY c.name ASC, u.full_name ASC
      LIMIT 30
    `, [period_id, `%${q}%`]);
    res.json(rows);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Gagal mengambil data siswa.' });
  }
});

// GET /admin/raport/:id - detail periode
router.get('/raport/:id', async (req, res) => {
  const { id } = req.params;
  try {
    const [[period]] = await pq(`SELECT * FROM raport_periods WHERE id = $1`, [id]);
    if (!period) {
      req.flash('error', 'Periode tidak ditemukan.');
      return res.redirect('/admin/raport');
    }

    // Query 1: ambil subjects beserta guru default
    const [subjectRows] = await pq(`
      SELECT
        rsg.id   AS group_id,   rsg.name AS group_name, rsg.sort_order AS group_sort,
        rs.id    AS subject_id, rs.subject_name,        rs.sort_order  AS subject_sort,
        rs.teacher_id           AS default_teacher_id,
        u.full_name             AS default_teacher_name
      FROM raport_subject_groups rsg
      LEFT JOIN raport_subjects rs ON rs.group_id = rsg.id
      LEFT JOIN users u ON u.id = rs.teacher_id
      WHERE rsg.period_id = $1
      ORDER BY rsg.sort_order ASC, rsg.id ASC, rs.sort_order ASC, rs.id ASC
    `, [id]);

    // Query 2: ambil semua kelas yang terdaftar per subject
    const [classRows] = await pq(`
      SELECT
        rsc.id            AS sc_id,
        rsc.raport_subject_id,
        rsc.class_id,
        rsc.teacher_id,
        c.name            AS class_name,
        u.full_name       AS teacher_name
      FROM raport_subject_classes rsc
      JOIN classes c ON c.id = rsc.class_id
      LEFT JOIN users u ON u.id = rsc.teacher_id
      WHERE rsc.raport_subject_id IN (
        SELECT rs.id FROM raport_subjects rs
        JOIN raport_subject_groups rsg ON rsg.id = rs.group_id
        WHERE rsg.period_id = $1
      )
      ORDER BY c.name ASC
    `, [id]);

    const [teachers] = await pq(
      `SELECT id, full_name FROM users WHERE role = 'TEACHER' AND is_active = true ORDER BY full_name ASC`
    );

    const [classes] = await pq(
      `SELECT id, name FROM classes ORDER BY name ASC`
    );

    // Kelas yang sudah ada di raport_subject_classes untuk periode ini
    const [printClasses] = await pq(`
      SELECT DISTINCT c.id, c.name
      FROM raport_subject_classes rsc
      JOIN raport_subjects rs ON rs.id = rsc.raport_subject_id AND rs.period_id = $1
      JOIN classes c ON c.id = rsc.class_id
      ORDER BY c.name ASC
    `, [id]);

    // Query 3: hitung siswa yang sudah diisi nilainya per (subject_id, class_id)
    const subjectIdsForScore = [...new Set(classRows.map(cr => cr.raport_subject_id))];
    const classIdsForScore   = [...new Set(classRows.map(cr => cr.class_id))];
    const scoreStatusMap = {}; // key: `${subject_id}_${class_id}` => { scored, total }
    let tpMap = {};             // key: `${subject_id}_${class_id}` => tp_count

    if (subjectIdsForScore.length > 0 && classIdsForScore.length > 0) {
      // Query jumlah TP per (subject_id, class_id) untuk indikator kuning
      const phStp = subjectIdsForScore.map((_, i) => `$${i + 1}`).join(',');
      const phCtp = classIdsForScore.map((_, i) => `$${subjectIdsForScore.length + i + 1}`).join(',');
      const [tpRows] = await pq(
        `SELECT raport_subject_id AS subject_id, class_id, COUNT(*) AS tp_count
         FROM raport_subject_kd
         WHERE raport_subject_id IN (${phStp})
           AND (class_id IN (${phCtp}) OR class_id IS NULL)
         GROUP BY raport_subject_id, class_id`,
        [...subjectIdsForScore, ...classIdsForScore]
      );
      const tpRows2 = tpRows;
      for (const t of tpRows2) {
        if (t.class_id === null) {
          for (const cid of classIdsForScore) {
            tpMap[`${t.subject_id}_${cid}`] = (tpMap[`${t.subject_id}_${cid}`] || 0) + Number(t.tp_count);
          }
        } else {
          const k = `${t.subject_id}_${t.class_id}`;
          tpMap[k] = (tpMap[k] || 0) + Number(t.tp_count);
        }
      }

      // Total siswa per kelas — hanya NISN plain (sistem baru)
      const phC = classIdsForScore.map((_, i) => `$${i + 1}`).join(',');
      const [totalRows] = await pq(
        `SELECT class_id, COUNT(*) AS total FROM users
         WHERE role = 'STUDENT' AND is_active = true
           AND class_id IN (${phC})
           AND username NOT LIKE '%@%'
         GROUP BY class_id`,
        classIdsForScore
      );
      const effectiveTotalMap = {};
      for (const r of totalRows) effectiveTotalMap[r.class_id] = Number(r.total);

      // Hitung scored: siswa NISN plain yang sudah ada nilai
      const phS   = subjectIdsForScore.map((_, i) => `$${i + 1}`).join(',');
      const phC2  = classIdsForScore.map((_, i) => `$${subjectIdsForScore.length + i + 1}`).join(',');
      const pidIdx = subjectIdsForScore.length + classIdsForScore.length + 1;
      const [scoredRows] = await pq(
        `SELECT rs.raport_subject_id AS subject_id, u.class_id, COUNT(*) AS scored
         FROM raport_scores rs
         JOIN users u ON u.id = rs.student_id
         WHERE rs.period_id = $${pidIdx}
           AND rs.raport_subject_id IN (${phS})
           AND u.class_id IN (${phC2})
           AND u.username NOT LIKE '%@%'
           AND rs.score IS NOT NULL
         GROUP BY rs.raport_subject_id, u.class_id`,
        [...subjectIdsForScore, ...classIdsForScore, id]
      );
      for (const r of scoredRows) {
        scoreStatusMap[`${r.subject_id}_${r.class_id}`] = {
          scored: Number(r.scored),
          total:  effectiveTotalMap[r.class_id] || 0
        };
      }
      // Pastikan semua kombinasi ada di map meski scored=0
      for (const cr of classRows) {
        const key = `${cr.raport_subject_id}_${cr.class_id}`;
        if (!scoreStatusMap[key]) {
          scoreStatusMap[key] = { scored: 0, total: effectiveTotalMap[cr.class_id] || 0 };
        }
      }
    }

    // Index classRows per subject_id — sertakan status pengisian
    const classMap = new Map();
    for (const cr of classRows) {
      if (!classMap.has(cr.raport_subject_id)) classMap.set(cr.raport_subject_id, []);
      const ss = scoreStatusMap[`${cr.raport_subject_id}_${cr.class_id}`] || { scored: 0, total: 0 };
      const hasTp = (tpMap ? (tpMap[`${cr.raport_subject_id}_${cr.class_id}`] || 0) : 0) > 0;
      const filled = ss.total > 0 && ss.scored >= ss.total;
      classMap.get(cr.raport_subject_id).push({
        sc_id:        cr.sc_id,
        class_id:     cr.class_id,
        class_name:   cr.class_name,
        teacher_id:   cr.teacher_id,
        teacher_name: cr.teacher_name,
        scored:       ss.scored,
        total_siswa:  ss.total,
        has_tp:       hasTp,
        filled:       filled,
        // status: 'green' semua nilai, 'yellow' ada TP belum nilai, 'red' belum ada TP
        status: filled ? 'green' : (hasTp ? 'yellow' : 'red')
      });
    }

    // Bangun nested groups
    const groupMap = new Map();
    for (const row of subjectRows) {
      if (!groupMap.has(row.group_id)) {
        groupMap.set(row.group_id, {
          id:         row.group_id,
          name:       row.group_name,
          sort_order: row.group_sort,
          subjects:   []
        });
      }
      if (row.subject_id) {
        groupMap.get(row.group_id).subjects.push({
          id:           row.subject_id,
          name:         row.subject_name,
          sort_order:   row.subject_sort,
          teacher_id:   row.default_teacher_id,
          teacher_name: row.default_teacher_name,
          classes:      classMap.get(row.subject_id) || []
        });
      }
    }
    const groups = [...groupMap.values()];

    res.render('admin/raport_detail', {
      title: 'Detail Periode Raport',
      user: req.session.user,
      period,
      groups,
      teachers,
      classes,
      printClasses,
      reportDateValue: toISODate(period.report_date),
      reportDateFormatted: formatTanggalIndonesia(period.report_date),
      reportCity: period.report_city || ''
    });
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal memuat detail raport.');
    res.redirect('/admin/raport');
  }
});

// GET /admin/raport/:period_id/print/:student_id - cetak raport per siswa
router.get('/raport/:period_id/print/:student_id', async (req, res) => {
  const { period_id, student_id } = req.params;
  try {
    // Ambil data siswa — prioritaskan user NISN plain (tanpa @domain)
    // Jika student_id milik user @domain, fallback ke user NISN plain dari SDMS sync
    const [[studentById]] = await pq(`
      SELECT u.id, u.full_name, u.username, u.tanggal_lahir, u.tempat_lahir, u.nama_ayah, c.name AS class_name, u.class_id, c.homeroom_teacher_name, c.homeroom_teacher_nip
      FROM users u
      LEFT JOIN classes c ON c.id = u.class_id
      WHERE u.id = $1
    `, [student_id]);

    let student = studentById || null;

    // Jika user ditemukan tapi username mengandung @domain,
    // cari versi NISN plain-nya yang punya data lengkap dari sync SDMS
    if (student && student.username && student.username.includes('@')) {
      const nisnPlain = student.username.split('@')[0];
      const [[plainUser]] = await pq(`
        SELECT u.id, u.full_name, u.username, u.tanggal_lahir, u.tempat_lahir, u.nama_ayah, c.name AS class_name, u.class_id, c.homeroom_teacher_name, c.homeroom_teacher_nip
        FROM users u
        LEFT JOIN classes c ON c.id = u.class_id
        WHERE u.username = $1 AND u.role = 'STUDENT'
        LIMIT 1
      `, [nisnPlain]);
      if (plainUser) student = plainUser;
    }

    const [[period]] = await pq(`SELECT * FROM raport_periods WHERE id = $1`, [period_id]);

    if (!student || !period) {
      return res.status(404).send('Data tidak ditemukan.');
    }

    // Ambil mapel yang relevan untuk kelas siswa ini
    // Mapel yang punya raport_subject_classes untuk class_id siswa, ATAU mapel tanpa kelas (global)
    const [rows] = await pq(`
      SELECT
        rsg.id AS group_id, rsg.name AS group_name, rsg.sort_order AS group_sort,
        rs.id AS subject_id, rs.subject_name, rs.sort_order AS subject_sort,
        sc.score, sc.notes
      FROM raport_subject_groups rsg
      JOIN raport_subjects rs ON rs.group_id = rsg.id AND rs.period_id = $1
      -- Hanya tampilkan mapel yang ada untuk kelas siswa ini
      JOIN raport_subject_classes rsc ON rsc.raport_subject_id = rs.id AND rsc.class_id = $3
      LEFT JOIN raport_scores sc ON sc.raport_subject_id = rs.id
        AND sc.student_id = $2 AND sc.period_id = $1
      WHERE rsg.period_id = $1
      ORDER BY rsg.sort_order ASC, rsg.id ASC, rs.sort_order ASC, rs.id ASC
    `, [period_id, student_id, student.class_id]);

    // Bangun nested groups dengan scores
    const groupMap = new Map();
    for (const row of rows) {
      if (!groupMap.has(row.group_id)) {
        groupMap.set(row.group_id, {
          id: row.group_id,
          name: row.group_name,
          subjects: []
        });
      }
      groupMap.get(row.group_id).subjects.push({
        id: row.subject_id,
        name: row.subject_name,
        score: row.score,
        notes: row.notes
      });
    }
    const groups = [...groupMap.values()];

    // Ambil KD per mapel beserta nilainya untuk siswa ini
    const subjectIds = rows.map(r => r.subject_id).filter(Boolean);
    let kdMap = {}; // { subject_id: [{kd_id, kd_name, score}] }
    let maxKdPerSubject = {}; // jumlah KD terbanyak per subject
    if (subjectIds.length > 0) {
      const ph = subjectIds.map((_, i) => `$${i + 3}`).join(',');
      const phClassSingle = `$${subjectIds.length + 3}`;
      const [kdRows] = await pq(`
        SELECT rsk.id AS kd_id, rsk.kd_name, rsk.raport_subject_id AS subject_id,
               rsk.sort_order,
               ksc.score AS kd_score
        FROM raport_subject_kd rsk
        LEFT JOIN raport_kd_scores ksc ON ksc.kd_id = rsk.id
          AND ksc.student_id = $1 AND ksc.period_id = $2
        WHERE rsk.raport_subject_id IN (${ph})
          AND (rsk.class_id = ${phClassSingle} OR rsk.class_id IS NULL)
        ORDER BY rsk.raport_subject_id ASC, rsk.sort_order ASC, rsk.id ASC
      `, [student_id, period_id, ...subjectIds, student.class_id]);

      for (const kd of kdRows) {
        if (!kdMap[kd.subject_id]) kdMap[kd.subject_id] = [];
        kdMap[kd.subject_id].push({ kd_id: kd.kd_id, kd_name: kd.kd_name, score: kd.kd_score });
        maxKdPerSubject[kd.subject_id] = (maxKdPerSubject[kd.subject_id] || 0) + 1;
      }
    }
    // Cari jumlah TP maksimal di seluruh mapel (untuk header kolom konsisten)
    const globalMaxKd = Object.values(maxKdPerSubject).length > 0
      ? Math.max(...Object.values(maxKdPerSubject)) : 0;

    // Bangun kdNames dari label custom admin (raport_tp_labels), fallback "TP N"
    const [tpLabelRows] = await pq(`SELECT tp_index, label FROM raport_tp_labels WHERE period_id = $1 ORDER BY tp_index ASC`, [period_id]);
    const tpLabelsMap = {};
    for (const r of tpLabelRows) tpLabelsMap[r.tp_index] = r.label;
    const kdNamesSingle = [];
    for (let ki = 0; ki < globalMaxKd; ki++) {
      kdNamesSingle.push(tpLabelsMap[ki + 1] || `TP ${ki + 1}`);
    }

    // Inject kdScores ke subjects
    for (const grp of groups) {
      for (const subj of grp.subjects) {
        subj.kdScores = kdMap[subj.id] || [];
      }
    }

    const schoolInfo = {
      name: process.env.SCHOOL_NAME || 'SMK NEGERI 1 KRAS',
      address: process.env.SCHOOL_ADDRESS || 'Demangan Setonorejo Kras Kediri Kode Pos 64172',
      headerLine1: process.env.SCHOOL_HEADER1 || 'PEMERINTAH PROVINSI JAWA TIMUR',
      headerLine2: process.env.SCHOOL_HEADER2 || 'DINAS PENDIDIKAN',
      headerLine3: process.env.SCHOOL_HEADER3 || 'SEKOLAH MENENGAH KEJURUAN NEGERI 1 KRAS',
      schoolShortName: process.env.SCHOOL_SHORT_NAME || 'KRAS',
      city: process.env.SCHOOL_CITY || 'KEDIRI',
      email: process.env.SCHOOL_EMAIL || 'smkn1kras@gmail.com',
      website: process.env.SCHOOL_WEB || process.env.SCHOOL_WEBSITE || 'http://www.smkn1kras.sch.id',
      principalName: process.env.PRINCIPAL_NAME || '',
      principalNip: process.env.PRINCIPAL_NIP || '',
      logoPath: process.env.SCHOOL_LOGO || null,
      watermarkPath: process.env.SCHOOL_WATERMARK || process.env.SCHOOL_LOGO || null,
      principalSignPath: (await getSetting('principal_sign')) || process.env.PRINCIPAL_SIGN || null
    };

    // Ambil kepala sekolah dari DB (role PRINCIPAL) jika ada
    try {
      const [[principal]] = await pq(
        `SELECT full_name, username FROM users WHERE role='PRINCIPAL' AND is_active=true ORDER BY id ASC LIMIT 1`
      );
      if (principal) {
        schoolInfo.principalName = principal.full_name;
        schoolInfo.principalNip  = (principal.username || '').split('@')[0];
      }
    } catch(_) {}

    const reportDateFormatted = formatTanggalIndonesia(period.report_date);
    const schoolCity = period.report_city || getSchoolCity();

    res.render('admin/raport_print', {
      title: 'Laporan Hasil Belajar Murid',
      layout: false,
      student,
      period,
      groups,
      schoolInfo,
      multiStudent: false,
      allStudents: [],
      globalMaxKd: globalMaxKd || 0,
      kdNames: kdNamesSingle || [],
      reportDateFormatted,
      schoolCity
    });
  } catch (e) {
    console.error(e);
    res.status(500).send('Gagal memuat data cetak raport.');
  }
});

// GET /admin/raport/:period_id/legger - download legger nilai raport per kelas (Excel)
// Query: ?class_id= (opsional; kosong = semua kelas di periode ini)
router.get('/raport/:period_id/legger', async (req, res) => {
  const { period_id } = req.params;
  const { class_id } = req.query;
  try {
    const [[period]] = await pq(`SELECT * FROM raport_periods WHERE id = $1`, [period_id]);
    if (!period) return res.status(404).send('Periode tidak ditemukan.');

    // Ambil siswa (filter kelas jika ada) — hanya NISN plain, urut kelas → alfabet nama
    // Gunakan subquery agar ORDER BY ekspresi bebas (tidak terikat SELECT DISTINCT)
    const sparams = [period_id];
    let classFilter = '';
    if (class_id) { sparams.push(class_id); classFilter = ` AND u.class_id = $2`; }

    const studentQ = `
      SELECT id, full_name, username, class_id, class_name,
             homeroom_teacher_name, homeroom_teacher_nip
      FROM (
        SELECT DISTINCT u.id, u.full_name, u.username,
               c.id AS class_id, c.name AS class_name,
               c.homeroom_teacher_name, c.homeroom_teacher_nip
        FROM users u
        JOIN classes c ON c.id = u.class_id
        JOIN raport_subject_classes rsc ON rsc.class_id = u.class_id
        JOIN raport_subjects rs ON rs.id = rsc.raport_subject_id AND rs.period_id = $1
        WHERE u.role = 'STUDENT' AND u.is_active = true AND u.username NOT LIKE '%@%'
        ${classFilter}
      ) sub
      ORDER BY
        CASE WHEN class_name ~* '^XII' THEN 3 WHEN class_name ~* '^XI' THEN 2 WHEN class_name ~* '^X' THEN 1 ELSE 4 END,
        regexp_replace(upper(class_name), '^(XII|XI|X)\\s+', '') ASC,
        (regexp_match(class_name, '(\\d+)\\s*$'))[1]::int NULLS LAST,
        full_name ASC`;
    const [students] = await pq(studentQ, sparams);

    if (!students.length) {
      req.flash('error', 'Belum ada siswa aktif di kelas yang terdaftar pada periode ini.');
      return res.redirect('/admin/raport/' + period_id);
    }

    // Ambil semua mapel per kelas yang terdaftar di periode ini (terurut)
    const classIds = [...new Set(students.map(s => s.class_id))];
    const phCls = classIds.map((_, i) => `$${i + 2}`).join(',');
    const [subjectRows] = await pq(`
      SELECT DISTINCT
        rs.id AS subject_id, rs.subject_name, rs.sort_order AS subject_sort,
        rsg.sort_order AS group_sort, rsg.name AS group_name,
        rsc.class_id
      FROM raport_subject_groups rsg
      JOIN raport_subjects rs ON rs.group_id = rsg.id AND rs.period_id = $1
      JOIN raport_subject_classes rsc ON rsc.raport_subject_id = rs.id AND rsc.class_id IN (${phCls})
      ORDER BY rsg.sort_order ASC, rs.sort_order ASC, rs.id ASC
    `, [period_id, ...classIds]);

    // Peta subject per kelas: classId → [{subject_id, subject_name}]
    const subjectsByClass = {};
    for (const r of subjectRows) {
      if (!subjectsByClass[r.class_id]) subjectsByClass[r.class_id] = [];
      if (!subjectsByClass[r.class_id].find(s => s.subject_id === r.subject_id)) {
        subjectsByClass[r.class_id].push({ subject_id: r.subject_id, subject_name: r.subject_name });
      }
    }

    // Ambil semua nilai raport sekaligus
    const studentIds = students.map(s => s.id);
    const phStu = studentIds.map((_, i) => `$${i + 2}`).join(',');
    const [scoreRows] = await pq(`
      SELECT sc.student_id, sc.raport_subject_id, sc.score
      FROM raport_scores sc
      WHERE sc.period_id = $1 AND sc.student_id IN (${phStu})
    `, [period_id, ...studentIds]);

    // Buat lookup nilai: studentId_subjectId → score
    const scoreLookup = {};
    for (const r of scoreRows) {
      scoreLookup[`${r.student_id}_${r.raport_subject_id}`] = r.score;
    }

    // ── Buat workbook Excel ──────────────────────────────────────────────────
    const wb = XLSX.utils.book_new();

    // Jika satu kelas → satu sheet legger
    // Jika semua kelas → satu sheet per kelas + sheet ringkasan semua
    const allClassIds = class_id ? [parseInt(class_id)] : classIds;

    // Kumpulkan semua baris untuk sheet ringkasan semua kelas (jika multi-kelas)
    const summaryAllRows = [];

    for (const cid of allClassIds) {
      const classStudents = students.filter(s => s.class_id === cid);
      if (!classStudents.length) continue;
      const subjects = subjectsByClass[cid] || [];
      const className = classStudents[0].class_name;

      // Header baris
      const headerRow = ['No', 'NISN', 'Nama Siswa', ...subjects.map(s => s.subject_name), 'Jumlah Nilai', 'Rata-rata'];
      const sheetData = [headerRow];

      classStudents.forEach((stu, idx) => {
        const scores = subjects.map(subj => {
          const v = scoreLookup[`${stu.id}_${subj.subject_id}`];
          return v != null ? Number(v) : '';
        });
        const filled = scores.filter(v => v !== '');
        const jumlah = filled.length > 0 ? Math.round(filled.reduce((a, b) => a + b, 0)) : '';
        const avg = filled.length > 0
          ? Math.round(filled.reduce((a, b) => a + b, 0) / filled.length * 10) / 10
          : '';
        const row = [idx + 1, stu.username, stu.full_name, ...scores, jumlah, avg];
        sheetData.push(row);
        summaryAllRows.push([className, idx + 1, stu.username, stu.full_name, ...scores, jumlah, avg]);
      });

      // Baris rata-rata kelas
      const avgRow = ['', '', 'RATA-RATA KELAS'];
      for (const subj of subjects) {
        const vals = classStudents
          .map(stu => scoreLookup[`${stu.id}_${subj.subject_id}`])
          .filter(v => v != null)
          .map(Number);
        avgRow.push(vals.length > 0
          ? Math.round(vals.reduce((a, b) => a + b, 0) / vals.length * 10) / 10
          : '');
      }
      avgRow.push(''); // Jumlah Nilai — kosongkan untuk baris rata-rata kelas
      avgRow.push(''); // Rata-rata — kosongkan untuk baris rata-rata kelas
      sheetData.push(avgRow);

      const ws = XLSX.utils.aoa_to_sheet(sheetData);

      // Style lebar kolom
      ws['!cols'] = [
        { wch: 4 },   // No
        { wch: 18 },  // NISN
        { wch: 32 },  // Nama
        ...subjects.map(() => ({ wch: 14 })),  // Nilai mapel
        { wch: 14 },  // Jumlah Nilai
        { wch: 10 },  // Rata-rata
      ];

      // Beku baris header (freeze panes)
      ws['!freeze'] = { xSplit: 3, ySplit: 1 };

      // Nama sheet: nama kelas (max 31 karakter, batasan Excel)
      const sheetName = className.slice(0, 31);
      XLSX.utils.book_append_sheet(wb, ws, sheetName);
    }

    // Sheet ringkasan semua kelas (hanya jika multi-kelas)
    if (!class_id && allClassIds.length > 1 && summaryAllRows.length > 0) {
      // Kolom mapel di ringkasan: gabungan semua mapel unik (bisa berbeda per kelas)
      // Untuk ringkasan: cukup Kelas | No | NISN | Nama | Nilai-mapel...
      // Karena tiap kelas bisa punya mapel berbeda, buat header dari subject unik
      const allSubjectsUniq = [];
      for (const cid of allClassIds) {
        for (const s of (subjectsByClass[cid] || [])) {
          if (!allSubjectsUniq.find(x => x.subject_id === s.subject_id)) {
            allSubjectsUniq.push(s);
          }
        }
      }
      const summaryHeader = ['Kelas', 'No', 'NISN', 'Nama Siswa',
        ...allSubjectsUniq.map(s => s.subject_name), 'Jumlah Nilai', 'Rata-rata'];

      const summaryData = [summaryHeader];
      for (const cid of allClassIds) {
        const classStudents = students.filter(s => s.class_id === cid);
        if (!classStudents.length) continue;
        const className = classStudents[0].class_name;
        classStudents.forEach((stu, idx) => {
          const scores = allSubjectsUniq.map(subj => {
            const v = scoreLookup[`${stu.id}_${subj.subject_id}`];
            return v != null ? Number(v) : '';
          });
          const filled = scores.filter(v => v !== '');
          const jumlah = filled.length > 0 ? Math.round(filled.reduce((a, b) => a + b, 0)) : '';
          const avg = filled.length > 0
            ? Math.round(filled.reduce((a, b) => a + b, 0) / filled.length * 10) / 10
            : '';
          summaryData.push([className, idx + 1, stu.username, stu.full_name, ...scores, jumlah, avg]);
        });
      }

      const wsSummary = XLSX.utils.aoa_to_sheet(summaryData);
      wsSummary['!cols'] = [
        { wch: 16 }, { wch: 4 }, { wch: 18 }, { wch: 32 },
        ...allSubjectsUniq.map(() => ({ wch: 14 })),
        { wch: 14 }, // Jumlah Nilai
        { wch: 10 }, // Rata-rata
      ];
      XLSX.utils.book_append_sheet(wb, wsSummary, 'Semua Kelas');
    }

    // ── Kirim file ───────────────────────────────────────────────────────────
    const label = class_id
      ? (students[0]?.class_name || `kelas_${class_id}`).replace(/\s+/g, '_')
      : 'semua_kelas';
    const periodeLabel = period.name.replace(/\s+/g, '_').replace(/[^a-zA-Z0-9_]/g, '');
    const filename = `Legger_${periodeLabel}_${label}_${new Date().toISOString().slice(0, 10)}.xlsx`;

    const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    return res.send(buffer);
  } catch (e) {
    console.error('[Legger Admin] Error:', e.message);
    req.flash('error', 'Gagal mengunduh legger: ' + e.message);
    return res.redirect('/admin/raport/' + period_id);
  }
});

// GET /admin/raport/:period_id/print-all - cetak semua siswa
router.get('/raport/:period_id/print-all', async (req, res) => {
  const { period_id } = req.params;
  const { class_id } = req.query;
  try {
    const [[period]] = await pq(`SELECT * FROM raport_periods WHERE id = $1`, [period_id]);
    if (!period) return res.status(404).send('Periode tidak ditemukan.');

    let studentQuery = `
      SELECT DISTINCT u.id, u.full_name, u.username, u.tanggal_lahir, u.tempat_lahir, u.nama_ayah,
             c.name AS class_name, u.class_id,
             c.homeroom_teacher_name, c.homeroom_teacher_nip
      FROM users u
      JOIN classes c ON c.id = u.class_id
      JOIN raport_subject_classes rsc ON rsc.class_id = u.class_id
      JOIN raport_subjects rs ON rs.id = rsc.raport_subject_id AND rs.period_id = $1
      WHERE u.role = 'STUDENT' AND u.is_active = true
        AND u.username NOT LIKE '%@%'
    `;
    const params = [period_id];
    if (class_id) {
      params.push(class_id);
      studentQuery += ` AND u.class_id = $2`;
    }
    studentQuery += ` ORDER BY c.name ASC, u.full_name ASC`;

    const [students] = await pq(studentQuery, params);

    if (!students.length) {
      req.flash('error', 'Belum ada siswa aktif di kelas yang terdaftar pada periode ini.');
      return res.redirect('/admin/raport/' + period_id);
    }

    // Ambil semua nilai sekaligus — mapel difilter per kelas siswa masing-masing
    const studentIds = students.map(s => s.id);
    const placeholders = studentIds.map((_, i) => `$${i + 2}`).join(',');

    const [allRows] = await pq(`
      SELECT
        sc.student_id,
        u.class_id AS student_class_id,
        rsg.id AS group_id, rsg.name AS group_name, rsg.sort_order AS group_sort,
        rs.id AS subject_id, rs.subject_name, rs.sort_order AS subject_sort,
        sc.score, sc.notes
      FROM raport_subject_groups rsg
      JOIN raport_subjects rs ON rs.group_id = rsg.id AND rs.period_id = $1
      -- Join ke raport_subject_classes untuk tahu mapel ini untuk kelas mana
      JOIN raport_subject_classes rsc ON rsc.raport_subject_id = rs.id
      -- Join siswa yang kelasnya cocok dengan kelas mapel
      JOIN users u ON u.id IN (${placeholders}) AND u.class_id = rsc.class_id
      LEFT JOIN raport_scores sc ON sc.raport_subject_id = rs.id
        AND sc.student_id = u.id AND sc.period_id = $1
      WHERE rsg.period_id = $1
      ORDER BY u.id, rsg.sort_order ASC, rsg.id ASC, rs.sort_order ASC, rs.id ASC
    `, [period_id, ...studentIds]);

    // Group data per siswa
    const scoresByStudent = {};
    for (const row of allRows) {
      if (!row.student_id) continue;
      const sid = row.student_id;
      if (!scoresByStudent[sid]) scoresByStudent[sid] = new Map();
      const gmap = scoresByStudent[sid];
      if (!gmap.has(row.group_id)) {
        gmap.set(row.group_id, { id: row.group_id, name: row.group_name, subjects: [] });
      }
      gmap.get(row.group_id).subjects.push({
        id: row.subject_id,
        name: row.subject_name,
        score: row.score,
        notes: row.notes
      });
    }

    const allStudents = students.map(s => ({
      ...s,
      groups: [...(scoresByStudent[s.id] || new Map()).values()]
    }));

    // --- KD / TP injection untuk print-all ---
    const allSubjectIds = [...new Set(allRows.map(r => r.subject_id).filter(Boolean))];
    let kdMapAll = {};   // { subject_id: { student_id: [{kd_id, kd_name, score}] } }
    let maxKdPerSubjectAll = {};
    let globalKdNamesMap = {}; // { subject_id: [kd_name, ...] }

    if (allSubjectIds.length > 0) {
      const allStudentIds = students.map(s => s.id);
      const phSub = allSubjectIds.map((_, i) => `$${i + 1}`).join(',');
      const phStu = allStudentIds.map((_, i) => `$${allSubjectIds.length + i + 1}`).join(',');
      const phPeriod = `$${allSubjectIds.length + allStudentIds.length + 1}`;
      const phClassArr = `$${allSubjectIds.length + allStudentIds.length + 2}`;
      const uniqueClassIds = [...new Set(students.map(s => s.class_id).filter(Boolean))];

      const [kdRowsAll] = await pq(`
        SELECT rsk.id AS kd_id, rsk.kd_name, rsk.raport_subject_id AS subject_id,
               rsk.sort_order,
               ksc.student_id,
               ksc.score AS kd_score
        FROM raport_subject_kd rsk
        LEFT JOIN raport_kd_scores ksc
          ON ksc.kd_id = rsk.id
          AND ksc.period_id = ${phPeriod}
          AND ksc.student_id IN (${phStu})
        WHERE rsk.raport_subject_id IN (${phSub})
          AND (rsk.class_id = ANY(${phClassArr}::int[]) OR rsk.class_id IS NULL)
        ORDER BY rsk.raport_subject_id ASC, rsk.sort_order ASC, rsk.id ASC
      `, [...allSubjectIds, ...allStudentIds, period_id, uniqueClassIds]);

      // Hitung maxKd per subject dari jumlah distinct KD
      const kdCountPerSubject = {};
      for (const kd of kdRowsAll) {
        if (!kdCountPerSubject[kd.subject_id]) kdCountPerSubject[kd.subject_id] = new Set();
        kdCountPerSubject[kd.subject_id].add(kd.kd_id);
        // Kumpulkan nama KD per subject (unik)
        if (!globalKdNamesMap[kd.subject_id]) globalKdNamesMap[kd.subject_id] = [];
        if (!globalKdNamesMap[kd.subject_id].includes(kd.kd_name)) {
          globalKdNamesMap[kd.subject_id].push(kd.kd_name);
        }
      }
      for (const [sid, kdSet] of Object.entries(kdCountPerSubject)) {
        maxKdPerSubjectAll[sid] = kdSet.size;
      }

      for (const kd of kdRowsAll) {
        if (kd.student_id == null) continue;
        if (!kdMapAll[kd.subject_id]) kdMapAll[kd.subject_id] = {};
        if (!kdMapAll[kd.subject_id][kd.student_id]) kdMapAll[kd.subject_id][kd.student_id] = [];
        kdMapAll[kd.subject_id][kd.student_id].push({
          kd_id: kd.kd_id,
          kd_name: kd.kd_name,
          score: kd.kd_score
        });
      }
    }

    const globalMaxKd = Object.values(maxKdPerSubjectAll).length > 0
      ? Math.max(...Object.values(maxKdPerSubjectAll)) : 0;

    // Bangun kdNames dari label custom admin (raport_tp_labels), fallback "TP N"
    const [tpLabelRowsAll] = await pq(`SELECT tp_index, label FROM raport_tp_labels WHERE period_id = $1 ORDER BY tp_index ASC`, [period_id]);
    const tpLabelsMapAll = {};
    for (const r of tpLabelRowsAll) tpLabelsMapAll[r.tp_index] = r.label;
    const kdNames = [];
    for (let ki = 0; ki < globalMaxKd; ki++) {
      kdNames.push(tpLabelsMapAll[ki + 1] || `TP ${ki + 1}`);
    }

    // Inject kdScores ke setiap subject setiap siswa
    for (const stu of allStudents) {
      for (const grp of stu.groups) {
        for (const subj of grp.subjects) {
          subj.kdScores = (kdMapAll[subj.id] && kdMapAll[subj.id][stu.id]) || [];
        }
      }
    }
    // --- end KD injection ---

    const schoolInfo = {
      name: process.env.SCHOOL_NAME || 'SMK NEGERI 1 KRAS',
      address: process.env.SCHOOL_ADDRESS || 'Desa Kras, Kec. Kras, Kab. Kediri, Jawa Timur',
      headerLine1: process.env.SCHOOL_HEADER1 || 'PEMERINTAH PROVINSI JAWA TIMUR',
      headerLine2: process.env.SCHOOL_HEADER2 || 'DINAS PENDIDIKAN',
      headerLine3: process.env.SCHOOL_HEADER3 || 'SEKOLAH MENENGAH KEJURUAN NEGERI 1 KRAS',
      city: process.env.SCHOOL_CITY || 'KEDIRI',
      email: process.env.SCHOOL_EMAIL || 'smkn1kras@gmail.com',
      website: process.env.SCHOOL_WEB || process.env.SCHOOL_WEBSITE || 'http://www.smkn1kras.sch.id',
      principalName: process.env.PRINCIPAL_NAME || '',
      principalNip: process.env.PRINCIPAL_NIP || '',
      logoPath: process.env.SCHOOL_LOGO || null,
      watermarkPath: process.env.SCHOOL_WATERMARK || process.env.SCHOOL_LOGO || null,
      principalSignPath: (await getSetting('principal_sign')) || process.env.PRINCIPAL_SIGN || null
    };

    // Ambil kepala sekolah dari DB
    try {
      const [[principal]] = await pq(
        `SELECT full_name, username FROM users WHERE role='PRINCIPAL' AND is_active=true ORDER BY id ASC LIMIT 1`
      );
      if (principal) {
        schoolInfo.principalName = principal.full_name;
        schoolInfo.principalNip  = (principal.username || '').split('@')[0];
      }
    } catch(_) {}

    const reportDateFormatted = formatTanggalIndonesia(period.report_date);
    const schoolCity = period.report_city || getSchoolCity();

    res.render('admin/raport_print', {
      title: 'Laporan Hasil Belajar Murid - Semua Siswa',
      layout: false,
      student: allStudents[0],
      period,
      groups: allStudents[0] ? allStudents[0].groups : [],
      schoolInfo,
      multiStudent: true,
      allStudents,
      globalMaxKd: globalMaxKd || 0,
      kdNames: kdNames || [],
      reportDateFormatted,
      schoolCity
    });
  } catch (e) {
    console.error(e);
    res.status(500).send('Gagal memuat data cetak raport.');
  }
});

// ===== EXAM SCHEDULES =====
router.get('/exam-schedules', async (req, res) => {
  try {
    const [rows] = await pq(`SELECT * FROM exam_schedules ORDER BY level ASC, tanggal ASC NULLS LAST, jam_mulai ASC`);
    // Group by level
    const byLevel = { X: [], XI: [], XII: [] };
    for (const r of rows) {
      if (byLevel[r.level]) byLevel[r.level].push(r);
      else byLevel[r.level] = [r];
    }
    res.render('admin/exam_schedules', { title: 'Jadwal Ujian', byLevel, messages: req.flash() });
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal memuat jadwal ujian.');
    res.redirect('/admin');
  }
});

router.post('/exam-schedules', async (req, res) => {
  const { level, sesi, hari, tanggal, jam_mulai, jam_selesai, mata_pelajaran, keterangan } = req.body;
  try {
    if (!level || !sesi || !jam_mulai || !jam_selesai || !mata_pelajaran) {
      req.flash('error', 'Semua field wajib kecuali keterangan harus diisi.');
      return res.redirect('/admin/exam-schedules');
    }
    await pool.query(
      `INSERT INTO exam_schedules (level, sesi, hari, tanggal, jam_mulai, jam_selesai, mata_pelajaran, keterangan) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [level, parseInt(sesi, 10), hari || null, tanggal || null, jam_mulai, jam_selesai, mata_pelajaran, keterangan || null]
    );
    req.flash('success', 'Jadwal berhasil ditambahkan.');
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal menambahkan jadwal: ' + e.message);
  }
  res.redirect('/admin/exam-schedules');
});

router.delete('/exam-schedules/:id', async (req, res) => {
  try {
    await pool.query(`DELETE FROM exam_schedules WHERE id=$1`, [req.params.id]);
    req.flash('success', 'Jadwal dihapus.');
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal menghapus jadwal.');
  }
  res.redirect('/admin/exam-schedules');
});
router.post('/exam-schedules/:id/delete', async (req, res) => {
  try {
    await pool.query(`DELETE FROM exam_schedules WHERE id=$1`, [req.params.id]);
    req.flash('success', 'Jadwal dihapus.');
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal menghapus jadwal.');
  }
  res.redirect('/admin/exam-schedules');
});

router.post('/exam-schedules/:id/update', async (req, res) => {
  const { level, sesi, hari, tanggal, jam_mulai, jam_selesai, mata_pelajaran, keterangan } = req.body;
  try {
    if (!level || !sesi || !jam_mulai || !jam_selesai || !mata_pelajaran) {
      req.flash('error', 'Field wajib tidak boleh kosong.');
      return res.redirect('/admin/exam-schedules');
    }
    await pool.query(
      `UPDATE exam_schedules SET level=$1, sesi=$2, hari=$3, tanggal=$4, jam_mulai=$5, jam_selesai=$6, mata_pelajaran=$7, keterangan=$8 WHERE id=$9`,
      [level, parseInt(sesi,10), hari||null, tanggal||null, jam_mulai, jam_selesai, mata_pelajaran, keterangan||null, req.params.id]
    );
    req.flash('success', 'Jadwal berhasil diperbarui.');
  } catch (e) {
    console.error(e);
    req.flash('error', 'Gagal memperbarui jadwal: ' + e.message);
  }
  res.redirect('/admin/exam-schedules');
});

module.exports = router;

