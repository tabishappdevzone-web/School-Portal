// Loads demonstration data (development only).
//   Bright Future School (code: bfschool) — full sample school
//   Green Valley School  (code: gvschool) — small second school, used to prove tenant isolation
//   Sunrise Grammar School (code: sunrise) and City Model School (code: citymodel, suspended) — Super Admin panel demo
//   Platform             (code: platform) — Super Admin
// All demo accounts use the password in DEMO_PASSWORD below.
import pg from 'pg';
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import { env, encrypt, searchHash } from './lib.mjs';
import zlib from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import PDFDocument from 'pdfkit';

// Placeholder event photos for the gallery demo: simple drawn scenes (sky, ground, bunting, figures) as PNG.
const CRC = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = buf => { let c = 0xffffffff; for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function pngChunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function scenePng(seedNo, theme) {
  const W = 720, H = 480;
  let st = seedNo * 9301 + 49297;
  const rnd = () => ((st = (st * 1103515245 + 12345) % 2147483648) / 2147483648);
  const sky = [theme.sky, theme.sky2], ground = theme.ground;
  const people = Array.from({ length: 4 + Math.floor(rnd() * 5) }, () => ({
    x: 60 + rnd() * (W - 120), y: H * 0.62 + rnd() * H * 0.22, s: 0.7 + rnd() * 0.6,
    c: theme.shirts[Math.floor(rnd() * theme.shirts.length)],
  })).sort((p, q) => p.y - q.y);
  const sun = { x: 80 + rnd() * (W - 160), y: 60 + rnd() * 50, r: 34 };
  const flags = ['#e63946', '#f4a261', '#2a9d8f', '#e9c46a', '#457b9d'];
  const hex = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));
  const raw = Buffer.alloc((W * 3 + 1) * H);
  for (let y = 0; y < H; y++) {
    raw[y * (W * 3 + 1)] = 0;
    for (let x = 0; x < W; x++) {
      const t = y / H;
      let col;
      if (y < H * 0.58) { const a = hex(sky[0]), b = hex(sky[1]); col = a.map((v, i) => Math.round(v + (b[i] - v) * (t / 0.58))); }
      else { const g = hex(ground); const shade = 1 - (t - 0.58) * 0.5; col = g.map(v => Math.round(v * shade)); }
      if ((x - sun.x) ** 2 + (y - sun.y) ** 2 < sun.r ** 2) col = [255, 214, 102];
      // bunting: a rope with triangles
      const rope = 40 + Math.sin(x / W * Math.PI) * 30;
      const k = Math.floor(x / 36), dx = x - k * 36 - 18;
      if (y > rope && y < rope + 28 - Math.abs(dx) * 1.5 && Math.abs(dx) < 16) col = hex(flags[k % flags.length]);
      if (Math.abs(y - rope) < 1.2) col = [80, 80, 80];
      for (const p of people) {
        const hr = 16 * p.s, bw = 22 * p.s, bh = 52 * p.s;
        if ((x - p.x) ** 2 + (y - (p.y - bh - hr)) ** 2 < hr * hr) col = [233, 196, 160];
        else if (Math.abs(x - p.x) < bw && y > p.y - bh && y < p.y) col = hex(p.c);
      }
      const o = y * (W * 3 + 1) + 1 + x * 3;
      raw[o] = col[0]; raw[o + 1] = col[1]; raw[o + 2] = col[2];
    }
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4); ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk('IHDR', ihdr), pngChunk('IDAT', zlib.deflateSync(raw, { level: 6 })), pngChunk('IEND', Buffer.alloc(0))]);
}
const STORAGE = join(dirname(fileURLToPath(import.meta.url)), '..', env.STORAGE_DIR || './storage');

// Staging runs with NODE_ENV=production; demo data is allowed there only when ALLOW_DEMO_SEED=staging
// is set for this one command (deploy/docker-compose.staging.yml → `seed`). Never set it for a school.
if (env.NODE_ENV === 'production' && env.ALLOW_DEMO_SEED !== 'staging') { console.error('Refusing to seed demo data in production.'); process.exit(1); }

export const DEMO_PASSWORD = 'Portal@2026';
const client = new pg.Client({ connectionString: env.DATABASE_ADMIN_URL });
await client.connect();
await client.query('SET search_path = portal, public');

const q = async (sql, params) => (await client.query(sql, params)).rows;
const one = async (sql, params) => (await q(sql, params))[0];

if (await one(`SELECT 1 FROM tenant WHERE code = 'bfschool'`)) {
  console.log('Demo data already present (tenant bfschool exists). Run "npm run db:reset" to start again.');
  await client.end();
  process.exit(0);
}

let seed = 20261202;
const rnd = () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296;
const pick = a => a[Math.floor(rnd() * a.length)];
const int = (a, b) => a + Math.floor(rnd() * (b - a + 1));

const FIRST_M = ['Ali', 'Ahmed', 'Hassan', 'Usman', 'Zain', 'Hamza', 'Bilal', 'Saad', 'Abdullah', 'Ibrahim', 'Omar', 'Danish', 'Faizan', 'Rayan', 'Arham', 'Hadi', 'Moiz', 'Taha', 'Areeb', 'Shayan'];
const FIRST_F = ['Ayesha', 'Fatima', 'Maham', 'Zoya', 'Hania', 'Sara', 'Hira', 'Iqra', 'Aleena', 'Mahnoor', 'Eman', 'Anaya', 'Zainab', 'Khadija', 'Inaya', 'Hareem', 'Laiba', 'Minahil', 'Rida', 'Noor'];
const LAST = ['Khan', 'Ahmed', 'Raza', 'Malik', 'Hussain', 'Iqbal', 'Sheikh', 'Butt', 'Qureshi', 'Chaudhry', 'Siddiqui', 'Mirza', 'Javed', 'Akhtar', 'Aslam', 'Farooq', 'Nawaz', 'Rashid', 'Tariq', 'Saleem'];
const FATHER = ['Imran', 'Khalid', 'Tariq', 'Asif', 'Naveed', 'Kamran', 'Shahid', 'Faisal', 'Zahid', 'Sajid', 'Waqas', 'Adnan', 'Rizwan', 'Nadeem', 'Arshad'];

const pw = await bcrypt.hash(DEMO_PASSWORD, 10);
const roleId = async code => (await one(`SELECT id FROM role WHERE code = $1 AND tenant_id IS NULL`, [code])).id;
const ROLE = {};
for (const c of ['super_admin', 'school_admin', 'principal', 'teacher', 'accountant', 'student', 'parent', 'receptionist', 'librarian', 'transport_manager', 'store_keeper']) ROLE[c] = await roleId(c);

async function user(tenantId, fullName, { email = null, mobile = null, roles = [], status = 'active', password = true } = {}) {
  const u = await one(
    `INSERT INTO app_user (tenant_id, full_name, email, mobile, password_hash, status) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [tenantId, fullName, email, mobile, password ? pw : null, status]);
  for (const r of roles) await q(`INSERT INTO user_role (tenant_id, user_id, role_id, valid_from) VALUES ($1,$2,$3,'2026-01-01')`, [tenantId, u.id, ROLE[r]]);
  return u.id;
}
async function counter(tenantId, name, value) {
  await q(`INSERT INTO tenant_counter (tenant_id, name, value) VALUES ($1,$2,$3) ON CONFLICT (tenant_id, name) DO UPDATE SET value = $3`, [tenantId, name, value]);
}
const settings = (prefix, extra = {}) => JSON.stringify({
  profile: { address: '12-B Model Town', city: 'Lahore', phone: '+92 42 3500 0000', email: 'info@school.example.pk', website: '' },
  branding: { logoFileId: null, letterheadText: '' },
  numbering: { applicationPrefix: prefix, grPrefix: 'GR', employeePrefix: 'EMP' },
  calendar: { workingDays: [1, 2, 3, 4, 5, 6], schoolStart: '08:00', schoolEnd: '14:00' },
  admissions: { open: true, requireBform: false },
  accounts: { phone: '+92 42 3500 0001', whatsapp: '+92 300 1110003', hours: 'Mon–Sat 08:00–14:00' },
  ...extra,
});

await client.query('BEGIN');
try {
  // ---------------------------------------------------------------- platform
  const platform = await one(`INSERT INTO tenant (code, name, settings) VALUES ('platform', 'School Portal Platform', '{}') RETURNING id`);
  await user(platform.id, 'Platform Operator', { email: 'superadmin@schoolportal.pk', mobile: '+923000000001', roles: ['super_admin'] });

  // ------------------------------------------------------- Bright Future School
  const t = (await one(`INSERT INTO tenant (code, name, settings) VALUES ('bfschool', 'Bright Future School', $1) RETURNING id`, [settings('BFS')])).id;
  const main = (await one(`INSERT INTO campus (tenant_id, name, address, latitude, longitude, geofence_m) VALUES ($1,'Main Campus','12-B Model Town, Lahore',31.4805,74.3239,200) RETURNING id`, [t])).id;
  const north = (await one(`INSERT INTO campus (tenant_id, name, address) VALUES ($1,'North Campus','45 Johar Town, Lahore') RETURNING id`, [t])).id;
  const s2627 = (await one(`INSERT INTO academic_session (tenant_id, name, starts_on, ends_on, is_active) VALUES ($1,'2026-27','2026-04-01','2027-03-31',true) RETURNING id`, [t])).id;
  const s2728 = (await one(`INSERT INTO academic_session (tenant_id, name, starts_on, ends_on) VALUES ($1,'2027-28','2027-04-01','2028-03-31') RETURNING id`, [t])).id;

  // Staff with logins
  const adminU = await user(t, 'Ayesha Khan', { email: 'admin@brightfuture.edu.pk', mobile: '+923001110001', roles: ['school_admin'] });
  const principalU = await user(t, 'Ahmed Raza', { email: 'principal@brightfuture.edu.pk', mobile: '+923001110002', roles: ['principal'] });
  const accountantU = await user(t, 'Bilal Qureshi', { email: 'accounts@brightfuture.edu.pk', mobile: '+923001110003', roles: ['accountant'] });
  const receptionU = await user(t, 'Hira Malik', { email: 'admissions@brightfuture.edu.pk', mobile: '+923001110004', roles: ['receptionist'] });
  let emp = 0;
  const staffRow = async (userId, name, designation, department, campus, gender, cnic = null) => (await one(
    `INSERT INTO staff (tenant_id, user_id, campus_id, employee_no, full_name, designation, department, gender, joining_date, cnic_no, cnic_hash, qualification)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
    [t, userId, campus, `EMP-${String(++emp).padStart(4, '0')}`, name, designation, department, gender,
      `20${int(15, 25)}-0${int(1, 9)}-1${int(0, 9)}`, encrypt(cnic), searchHash(cnic), pick(['M.A. Education', 'M.Sc.', 'B.Ed.', 'M.Phil.', 'B.A.'])])).id;
  await staffRow(adminU, 'Ayesha Khan', 'School Coordinator', 'Administration', main, 'female', '35202-1234567-2');
  await staffRow(principalU, 'Ahmed Raza', 'Principal', 'Administration', main, 'male', '35202-7654321-1');
  await staffRow(accountantU, 'Bilal Qureshi', 'Accountant', 'Accounts', main, 'male');
  await staffRow(receptionU, 'Hira Malik', 'Admissions Officer', 'Administration', main, 'female');

  const teachers = [];
  const TEACHER_NAMES = [['Sana Malik', 'f'], ['Usman Tariq', 'm'], ['Rabia Iqbal', 'f'], ['Kamran Akhtar', 'm'], ['Nadia Siddiqui', 'f'],
    ['Faisal Mirza', 'm'], ['Amna Javed', 'f'], ['Zahid Hussain', 'm'], ['Mehwish Butt', 'f'], ['Saima Nawaz', 'f'], ['Adnan Farooq', 'm'], ['Uzma Rashid', 'f']];
  for (const [i, [name, g]] of TEACHER_NAMES.entries()) {
    const campus = i < 8 ? main : north;
    const uid = await user(t, name, { email: `${name.split(' ')[0].toLowerCase()}@brightfuture.edu.pk`, mobile: `+92300222${String(i + 1).padStart(4, '0')}`, roles: ['teacher'] });
    teachers.push({ id: await staffRow(uid, name, i % 3 === 0 ? 'Senior Teacher' : 'Subject Teacher', 'Teaching', campus, g === 'f' ? 'female' : 'male'), campus, name });
  }
  // A teacher who is also a parent (multi-role, FR-IDENT-04) — Sana Malik gets the parent role below.
  const sanaUser = (await one(`SELECT id FROM app_user WHERE email = 'sana@brightfuture.edu.pk'`)).id;
  // Staff without logins
  for (const [name, d, g] of [['Rashid Mehmood', 'Office Assistant', 'm'], ['Kiran Shah', 'Librarian', 'f'], ['Javed Iqbal', 'Transport Manager', 'm']]) {
    await staffRow(null, name, d, d === 'Office Assistant' ? 'Administration' : d.split(' ')[0], main, g === 'f' ? 'female' : 'male');
  }
  await q(`UPDATE staff SET status = 'on_leave' WHERE full_name = 'Faisal Mirza' AND tenant_id = $1`, [t]);
  await counter(t, 'employee_no', emp);

  // Subjects
  const SUBJECTS = [['ENG', 'English'], ['URD', 'Urdu'], ['MATH', 'Mathematics'], ['SCI', 'Science'], ['ISL', 'Islamiat'], ['SST', 'Social Studies'], ['COMP', 'Computer'], ['ART', 'Art', 'activity']];
  const subj = {};
  for (const [code, name, kind = 'theory'] of SUBJECTS) subj[code] = (await one(`INSERT INTO subject (tenant_id, code, name, kind) VALUES ($1,$2,$3,$4) RETURNING id`, [t, code, name, kind])).id;

  // Classes and sections
  const CLASSES = [['Playgroup', main, 3, 4], ['Nursery', main, 4, 5], ['KG', main, 5, 6], ['Class 1', main, 5, 7], ['Class 2', main, 6, 8],
    ['Class 3', main, 7, 9], ['Class 4', north, 8, 10], ['Class 5', north, 9, 11], ['Class 6', north, 10, 12]];
  const sections = [];
  for (const [i, [name, campus, minAge, maxAge]] of CLASSES.entries()) {
    const cls = (await one(`INSERT INTO school_class (tenant_id, campus_id, name, sort_order, min_age, max_age) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [t, campus, name, i + 1, minAge, maxAge])).id;
    const nSec = i >= 3 && i <= 5 ? 2 : 1;
    for (let s = 0; s < nSec; s++) {
      const campusTeachers = teachers.filter(x => x.campus === campus);
      const ct = campusTeachers[(i + s) % campusTeachers.length];
      const sec = (await one(`INSERT INTO section (tenant_id, class_id, session_id, name, class_teacher_id) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
        [t, cls, s2627, 'AB'[s], ct.id])).id;
      sections.push({ id: sec, classId: cls, className: name, name: 'AB'[s], campus, minAge });
      // Subject teachers
      for (const [k, code] of ['ENG', 'URD', 'MATH', 'SCI'].entries()) {
        const tt = campusTeachers[(i + s + k) % campusTeachers.length];
        await q(`INSERT INTO teacher_assignment (tenant_id, section_id, subject_id, staff_id, valid_from) VALUES ($1,$2,$3,$4,'2026-04-01')`, [t, sec, subj[code], tt.id]);
      }
    }
    // Next session: one section per class, so promotion can be demonstrated
    await q(`INSERT INTO section (tenant_id, class_id, session_id, name) VALUES ($1,$2,$3,'A')`, [t, cls, s2728]);
  }

  // Students + guardians
  let gr = 0;
  const guardians = [];
  const mkGuardian = async (last) => {
    const name = `${pick(FATHER)} ${last}`;
    const mobile = `+92301${String(1000000 + guardians.length * 37 + int(0, 30)).padStart(7, '0')}`;
    if (guardians.some(g => g.mobile === mobile)) return mkGuardian(last);
    const uid = await user(t, name, { mobile, roles: ['parent'], status: guardians.length % 4 === 0 ? 'active' : 'invited', password: guardians.length % 4 === 0 });
    const g = (await one(`INSERT INTO guardian (tenant_id, user_id, full_name, mobile, whatsapp_no) VALUES ($1,$2,$3,$4,$4) RETURNING id`, [t, uid, name, mobile])).id;
    for (const ch of ['whatsapp', 'sms']) {
      await q(`INSERT INTO messaging_consent (tenant_id, guardian_id, channel, status, source, consent_text_version) VALUES ($1,$2,$3,'opted_in','import','consent-v1-2026-12')`, [t, g, ch]);
    }
    const rec = { id: g, userId: uid, mobile, last, name };
    guardians.push(rec);
    return rec;
  };
  // A demo parent with two children and a password, easy to sign in as
  const demoParentUser = await user(t, 'Imran Sheikh', { email: 'parent@example.pk', mobile: '+923331234567', roles: ['parent'] });
  const demoParent = (await one(`INSERT INTO guardian (tenant_id, user_id, full_name, mobile, whatsapp_no) VALUES ($1,$2,'Imran Sheikh','+923331234567','+923331234567') RETURNING id`, [t, demoParentUser])).id;
  // Sana Malik (teacher) is also a guardian
  await q(`INSERT INTO user_role (tenant_id, user_id, role_id, valid_from) VALUES ($1,$2,$3,'2026-01-01')`, [t, sanaUser, ROLE.parent]);
  const sanaGuardian = (await one(`INSERT INTO guardian (tenant_id, user_id, full_name, mobile, whatsapp_no) VALUES ($1,$2,'Sana Malik','+923002220001','+923002220001') RETURNING id`, [t, sanaUser])).id;

  const addStudent = async (sec, { name, gender, last, guardianId, relationship = 'father', bform = null, medical = null }) => {
    gr++;
    const age = sec.minAge + int(0, 1);
    const dob = `${2026 - age}-${String(int(1, 12)).padStart(2, '0')}-${String(int(1, 28)).padStart(2, '0')}`;
    const st = (await one(
      `INSERT INTO student (tenant_id, gr_no, full_name, date_of_birth, gender, bform_no, bform_hash, medical_notes, address)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [t, `GR-${String(gr).padStart(5, '0')}`, name, dob, gender, encrypt(bform), searchHash(bform), encrypt(medical), `${int(1, 300)}-${pick(['A', 'B', 'C', 'D'])} ${pick(['Model Town', 'Johar Town', 'Gulberg', 'DHA', 'Faisal Town'])}, Lahore`])).id;
    const roll = (await one(`SELECT COALESCE(max(roll_no::int),0)+1 AS n FROM enrolment WHERE section_id = $1`, [sec.id])).n;
    await q(`INSERT INTO enrolment (tenant_id, student_id, session_id, section_id, roll_no, valid_from, change_reason) VALUES ($1,$2,$3,$4,$5,'2026-04-01','admission')`,
      [t, st, s2627, sec.id, String(roll)]);
    await q(`INSERT INTO student_guardian (tenant_id, student_id, guardian_id, relationship) VALUES ($1,$2,$3,$4)`, [t, st, guardianId, relationship]);
    return st;
  };

  const hamza = await addStudent(sections.find(s => s.className === 'Class 3'), { name: 'Hamza Sheikh', gender: 'male', last: 'Sheikh', guardianId: demoParent, bform: '35202-1112223-5', medical: 'Mild asthma — inhaler in school bag.' });
  await addStudent(sections.find(s => s.className === 'Class 1'), { name: 'Zoya Sheikh', gender: 'female', last: 'Sheikh', guardianId: demoParent });
  await addStudent(sections.find(s => s.className === 'KG'), { name: 'Rayan Malik', gender: 'male', last: 'Malik', guardianId: sanaGuardian, relationship: 'mother' });

  for (const sec of sections) {
    const n = int(10, 14);
    for (let k = 0; k < n; k++) {
      const female = rnd() < 0.5;
      const last = pick(LAST);
      // ~15% of children share a guardian with an earlier child (siblings)
      const g = guardians.length > 5 && rnd() < 0.15 ? pick(guardians) : await mkGuardian(last);
      await addStudent(sec, { name: `${female ? pick(FIRST_F) : pick(FIRST_M)} ${g.last}`, gender: female ? 'female' : 'male', last: g.last, guardianId: g.id,
        bform: rnd() < 0.3 ? `35202-${int(1000000, 9999999)}-${int(1, 9)}` : null });
    }
  }
  await counter(t, 'gr_no', gr);

  // Admission applications in several states
  const APPS = [
    ['submitted', 'Class 1', 'Maryam Aslam', 'female', '2020-06-14', 'Tariq Aslam', '+923451112201', 0],
    ['submitted', 'KG', 'Hadi Farooq', 'male', '2021-02-03', 'Nadeem Farooq', '+923451112202', 1],
    ['under_review', 'Class 3', 'Eman Rashid', 'female', '2018-09-21', 'Waqas Rashid', '+923451112203', 2],
    ['test_scheduled', 'Class 5', 'Taha Siddiqui', 'male', '2016-11-02', 'Asif Siddiqui', '+923451112204', 3],
    ['waitlisted', 'Class 2', 'Anaya Mirza', 'female', '2019-01-30', 'Kamran Mirza', '+923451112205', 5],
    ['rejected', 'Class 6', 'Moiz Javed', 'male', '2013-03-11', 'Sajid Javed', '+923451112206', 8],
    ['submitted', 'Class 1', 'Maryam Aslam', 'female', '2020-06-14', 'Tariq Aslam', '+923451112201', 0], // duplicate of the first
  ];
  let appNo = 0;
  for (const [status, className, child, gender, dob, gName, mobile, daysAgo] of APPS) {
    const cls = sections.find(s => s.className === className);
    appNo++;
    const fd = { student: { fullName: child, dateOfBirth: dob, gender, previousSchool: rnd() < 0.5 ? 'Little Stars Montessori' : null, bformEnc: null, bformHash: null, bformMasked: null },
      guardian: { fullName: gName, relationship: 'father', mobile, email: null },
      consent: { messagingConsent: true, textVersion: 'consent-v1-2026-12', at: new Date().toISOString(), ip: null, mobileVerified: true }, source: 'web' };
    const a = (await one(
      `INSERT INTO admission_application (tenant_id, application_no, session_id, class_id, form_data, status, idempotency_key, guardian_mobile, submitted_at, test_at, possible_duplicate, decided_at, decided_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8, now() - ($9 || ' days')::interval, $10, $11, $12, $13) RETURNING id`,
      [t, `BFS-2028-${String(appNo).padStart(4, '0')}`, s2728, cls.classId, JSON.stringify(fd), status, crypto.randomUUID(), mobile, String(daysAgo),
        status === 'test_scheduled' ? new Date(Date.now() + 3 * 86400_000).toISOString() : null, child === 'Maryam Aslam',
        ['rejected', 'waitlisted'].includes(status) ? new Date().toISOString() : null, ['rejected', 'waitlisted'].includes(status) ? principalU : null])).id;
    await q(`INSERT INTO application_status_history (tenant_id, application_id, from_status, to_status, reason, changed_at) VALUES ($1,$2,NULL,'submitted','Submitted online', now() - ($3 || ' days')::interval)`, [t, a, String(daysAgo)]);
    if (status !== 'submitted') {
      await q(`INSERT INTO application_status_history (tenant_id, application_id, from_status, to_status, reason, actor_id) VALUES ($1,$2,'submitted',$3,$4,$5)`,
        [t, a, status, status === 'rejected' ? 'Class is full for the 2027-28 session' : null, status === 'under_review' || status === 'test_scheduled' ? receptionU : principalU]);
    }
  }
  await counter(t, 'application_no:2028', appNo);
  await q(`INSERT INTO admission_inquiry (tenant_id, source, guardian_name, mobile, class_wanted, notes) VALUES
           ($1,'walk_in','Shahid Butt','+923211234567','Class 2','Asked about transport'),
           ($1,'phone','Farah Naz','+923221234567','Nursery',NULL)`, [t]);

  // Holidays
  await q(`INSERT INTO holiday (tenant_id, starts_on, ends_on, title) VALUES
           ($1,'2026-12-25','2026-12-25','Quaid-e-Azam Day'),
           ($1,'2026-12-26','2027-01-01','Winter break'),
           ($1,'2027-02-05','2027-02-05','Kashmir Solidarity Day')`, [t]);

  // ============================ Phase 2 demo data ============================
  const TZ_OFFSET_MIN = 5 * 60; // Asia/Karachi, UTC+5, no DST
  const localNow = new Date(Date.now() + TZ_OFFSET_MIN * 60000);
  const today = localNow.toISOString().slice(0, 10);
  const addD = (d, n) => { const x = new Date(d + 'T12:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
  const dowOf = d => ((new Date(d + 'T12:00:00Z').getUTCDay() + 6) % 7) + 1;
  const utc = (date, hm) => new Date(Date.parse(`${date}T${hm}:00Z`) - TZ_OFFSET_MIN * 60000).toISOString();
  const holidaysOn = d => ['2026-12-25', '2026-12-26', '2026-12-27', '2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01', '2027-02-05'].includes(d);

  // Class teachers also teach Islamiat and Computer in their own section
  for (const sec of sections) {
    const ct = (await one(`SELECT class_teacher_id FROM section WHERE id = $1`, [sec.id])).class_teacher_id;
    for (const code of ['ISL', 'COMP']) {
      await q(`INSERT INTO teacher_assignment (tenant_id, section_id, subject_id, staff_id, valid_from) VALUES ($1,$2,$3,$4,'2026-04-01')`, [t, sec.id, subj[code], ct]);
    }
  }

  // Bell schedule: 7 periods, break 10:00–10:20, Monday–Saturday
  const PERIODS = [['08:00', '08:40'], ['08:40', '09:20'], ['09:20', '10:00'], ['10:20', '11:00'], ['11:00', '11:40'], ['11:40', '12:20'], ['12:20', '13:00']];
  const periodId = {};
  for (const campus of [main, north]) {
    for (let dow = 1; dow <= 6; dow++) {
      for (const [i, [s, e]] of PERIODS.entries()) {
        periodId[`${campus}|${dow}|${i + 1}`] = (await one(
          `INSERT INTO period (tenant_id, campus_id, day_of_week, period_no, starts_at, ends_at) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`, [t, campus, dow, i + 1, s, e])).id;
      }
    }
    // Published timetable, built greedily without teacher clashes
    const v = (await one(`INSERT INTO timetable_version (tenant_id, campus_id, session_id, status, effective_from, published_by, published_at)
                          VALUES ($1,$2,$3,'published','2026-04-01',$4, now() - interval '200 days') RETURNING id`, [t, campus, s2627, adminU])).id;
    const busy = new Set();
    const campusSecs = sections.filter(s => s.campus === campus);
    // Period by period, sections take turns (rotating start) so no section is starved of teachers.
    // Assignments are ordered by subject name (not random ids) so every seed builds the same timetable.
    const asgOf = [];
    for (const sec of campusSecs) asgOf.push(await q(`SELECT ta.subject_id, ta.staff_id FROM teacher_assignment ta JOIN subject sj ON sj.id = ta.subject_id
                                                      WHERE ta.section_id = $1 ORDER BY sj.name, ta.staff_id`, [sec.id]));
    for (let dow = 1; dow <= 6; dow++) {
      for (let p = 1; p <= 7; p++) {
        const pid = periodId[`${campus}|${dow}|${p}`];
        for (let n = 0; n < campusSecs.length; n++) {
          const si = (n + dow * 7 + p) % campusSecs.length, sec = campusSecs[si], asg = asgOf[si];
          for (let k = 0; k < asg.length; k++) {
            const a = asg[(dow * 7 + p + si + k) % asg.length];
            if (busy.has(`${pid}|${a.staff_id}`)) continue;
            busy.add(`${pid}|${a.staff_id}`);
            await q(`INSERT INTO timetable_entry (tenant_id, version_id, period_id, section_id, subject_id, staff_id, room) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
              [t, v, pid, sec.id, a.subject_id, a.staff_id, `R-${sec.className.replace(/\D/g, '') || sec.className.slice(0, 2)}${sec.name}`]);
            break;
          }
        }
      }
    }
  }

  // Break duty roster (break 10:00–10:20, after P3): some days, some teachers watch the playground, gate or canteen
  const TID = name => teachers.find(x => x.name === name);
  for (const [dow, name, area] of [
    [1, 'Amna Javed', 'Playground'], [1, 'Usman Tariq', 'Main gate'], [2, 'Rabia Iqbal', 'Playground'], [2, 'Zahid Hussain', 'Canteen'],
    [3, 'Nadia Siddiqui', 'Playground'], [3, 'Usman Tariq', 'Canteen'], [4, 'Amna Javed', 'Main gate'], [4, 'Sana Malik', 'Playground'],
    [5, 'Kamran Akhtar', 'Playground'], [5, 'Zahid Hussain', 'Main gate'], [6, 'Rabia Iqbal', 'Canteen'],
    [1, 'Mehwish Butt', 'Playground'], [3, 'Saima Nawaz', 'Main gate'], [5, 'Adnan Farooq', 'Playground'],
  ]) {
    const tr = TID(name);
    await q(`INSERT INTO break_duty (tenant_id, campus_id, day_of_week, after_period, staff_id, area, created_by) VALUES ($1,$2,$3,3,$4,$5,$6)`,
      [t, tr.campus, dow, tr.id, area, adminU]);
  }

  // Attendance for the last three weeks of working days (today stays unmarked for the demo)
  const days = [];
  for (let d = addD(today, -1); days.length < 15; d = addD(d, -1)) if (dowOf(d) <= 6 && !holidaysOn(d)) days.push(d);
  const enrols = await q(`SELECT e.id, e.student_id FROM enrolment e WHERE e.tenant_id = $1 AND e.status = 'active'`, [t]);
  for (const d of days) {
    const rows = enrols.map(e => {
      const r = rnd();
      return [e.id, r < 0.9 ? 'present' : r < 0.95 ? 'absent' : r < 0.985 ? 'late' : 'leave'];
    });
    await client.query(
      `INSERT INTO attendance_record (tenant_id, enrolment_id, on_date, status, marked_by, marked_at, source)
       SELECT $1, x.e::uuid, $2, x.s, $3, ($2::date + time '08:30') AT TIME ZONE 'Asia/Karachi', 'web'
         FROM unnest($4::text[], $5::text[]) AS x(e, s)`, [t, d, adminU, rows.map(r => r[0]), rows.map(r => r[1])]);
  }
  // Staff attendance history: everyone present, and Kamran Akhtar absent today (substitution demo)
  const allStaff = await q(`SELECT id FROM staff WHERE tenant_id = $1 AND status = 'active'`, [t]);
  for (const d of days.slice(0, 5)) {
    for (const s of allStaff) await q(`INSERT INTO staff_attendance (tenant_id, staff_id, on_date, status, source, marked_by, check_in_at) VALUES ($1,$2,$3,'present','admin',$4, $5)`,
      [t, s.id, d, adminU, utc(d, '07:50')]);
  }
  const kamran = teachers.find(x => x.name === 'Kamran Akhtar');
  if (dowOf(today) <= 6) await q(`INSERT INTO staff_attendance (tenant_id, staff_id, on_date, status, source, marked_by) VALUES ($1,$2,$3,'absent','admin',$4)`, [t, kamran.id, today, adminU]);

  // Leave: one pending (future) and one approved (past) for Hamza
  await q(`INSERT INTO leave_application (tenant_id, applicant_type, student_id, submitted_by, from_date, to_date, leave_type, reason, status)
           VALUES ($1,'student',$2,$3,$4,$5,'family','Family wedding in Faisalabad','pending')`, [t, hamza, demoParentUser, addD(today, 3), addD(today, 4)]);
  const pastLeave = (await one(`INSERT INTO leave_application (tenant_id, applicant_type, student_id, submitted_by, from_date, to_date, leave_type, reason, status)
           VALUES ($1,'student',$2,$3,$4,$4,'sick','Fever','approved') RETURNING id`, [t, hamza, demoParentUser, days[6]])).id;
  const class3a = sections.find(s => s.className === 'Class 3' && s.name === 'A');
  const ct3a = (await one(`SELECT st.id, st.user_id FROM section s JOIN staff st ON st.id = s.class_teacher_id WHERE s.id = $1`, [class3a.id]));
  await q(`INSERT INTO leave_decision (tenant_id, leave_id, decision, remark, decided_by) VALUES ($1,$2,'approved','Get well soon',$3)`, [t, pastLeave, ct3a.user_id]);
  await q(`UPDATE attendance_record SET status = 'leave', source = 'leave_auto' WHERE on_date = $1 AND enrolment_id IN (SELECT id FROM enrolment WHERE student_id = $2)`, [days[6], hamza]);

  // Daily diary for today in Class 3-A (by its subject teachers) incl. homework with online submission
  if (dowOf(today) <= 6 && !holidaysOn(today)) {
    const asg3a = await q(`SELECT ta.subject_id, ta.staff_id, sb.code FROM teacher_assignment ta JOIN subject sb ON sb.id = ta.subject_id WHERE ta.section_id = $1`, [class3a.id]);
    for (const a of asg3a.filter(x => ['ENG', 'MATH', 'SCI'].includes(x.code))) {
      const isHw = a.code !== 'SCI';
      let hw = null;
      if (isHw) hw = (await one(`INSERT INTO homework (tenant_id, section_id, subject_id, created_by, title, details, due_on, allow_submission, status, publish_at)
                                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'published', now()) RETURNING id`,
        [t, class3a.id, a.subject_id, a.staff_id, a.code === 'ENG' ? 'Write 5 sentences about your favourite animal' : 'Exercise 4.2, questions 1–10',
          a.code === 'ENG' ? 'Use capital letters and full stops.' : 'Show your working.', addD(today, 2), a.code === 'ENG'])).id;
      await q(`INSERT INTO diary_entry (tenant_id, section_id, subject_id, entry_date, entry_type, title, details, homework_id, status, publish_at, created_by)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'published', now(), $9)`,
        [t, class3a.id, a.subject_id, today, isHw ? 'homework' : 'classwork',
          isHw ? (a.code === 'ENG' ? 'Write 5 sentences about your favourite animal' : 'Exercise 4.2, questions 1–10') : 'Parts of a plant — diagram and labelling',
          isHw ? null : 'We labelled root, stem, leaf and flower. Bring a leaf tomorrow.', hw, a.staff_id]);
    }
  }

  // Weekly planner (submitted) by Usman Tariq for one of his subjects
  const usman = teachers.find(x => x.name === 'Usman Tariq');
  const uAsg = await one(`SELECT section_id, subject_id FROM teacher_assignment WHERE staff_id = $1 LIMIT 1`, [usman.id]);
  const monday = addD(today, 1 - dowOf(today));
  const pl = (await one(`INSERT INTO planner (tenant_id, staff_id, section_id, subject_id, period_type, start_date, end_date, status, submitted_at)
                         VALUES ($1,$2,$3,$4,'weekly',$5,$6,'submitted', now()) RETURNING id`, [t, usman.id, uAsg.section_id, uAsg.subject_id, monday, addD(monday, 5)])).id;
  for (const [i, topic] of ['Revision of last unit', 'New chapter: introduction', 'Practice exercises', 'Group activity', 'Short quiz'].entries()) {
    await q(`INSERT INTO planner_item (tenant_id, planner_id, planned_date, topic, objectives, activities, coverage, sort_order) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [t, pl, addD(monday, i), topic, 'Students can explain the main idea', 'Discussion and worksheet', addD(monday, i) < today ? 'done' : 'planned', i]);
  }

  // Notices, an urgent popup for parents and an important one for teachers
  await q(`INSERT INTO notice (tenant_id, title, body, audience, publish_at, status, created_by, category) VALUES
           ($1,'Winter uniform from Monday','Students should wear the winter uniform (navy sweater) from Monday.', '{"roles":["parent","student"]}', now() - interval '2 days','published',$2,'general'),
           ($1,'Parent-teacher meeting','PTM for all classes will be held next Saturday, 9:00–12:00.', '{"roles":["parent","teacher"]}', now() - interval '1 day','published',$2,'event')`, [t, principalU]);
  const ann = (await one(`INSERT INTO announcement (tenant_id, title, message, priority, audience, starts_at, ends_at, status, created_by)
           VALUES ($1,'School closes early on Friday','Due to the city marathon, school will close at 11:30 on Friday. Please arrange pick-up.','urgent','{"roles":["parent"]}', now() - interval '1 hour', now() + interval '5 days','active',$2) RETURNING id`, [t, principalU])).id;
  const parentUsers = await q(`SELECT DISTINCT g.user_id FROM guardian g WHERE g.tenant_id = $1 AND g.user_id IS NOT NULL`, [t]);
  for (const u of parentUsers) await q(`INSERT INTO announcement_recipient (announcement_id, user_id, tenant_id) VALUES ($1,$2,$3)`, [ann, u.user_id, t]);
  await q(`UPDATE announcement SET recipient_count = $2 WHERE id = $1`, [ann, parentUsers.length]);
  await q(`INSERT INTO calendar_event (tenant_id, title, kind, starts_on, ends_on, details, created_by) VALUES ($1,'Parent-teacher meeting','ptm',$2,$2,'All classes, 9:00–12:00',$3),
           ($1,'Mid-term examinations','exam',$4,$5,'Date sheet on the notice board',$3)`, [t, addD(monday, 12), principalU, addD(today, 20), addD(today, 26)]);

  // Principal's appointment availability: Mon–Fri 11:00–13:00, 15-minute slots, next 30 days
  for (let dow = 1; dow <= 5; dow++) {
    await q(`INSERT INTO appointment_availability (tenant_id, host_user_id, day_of_week, start_time, end_time, slot_minutes, max_per_day, valid_from) VALUES ($1,$2,$3,'11:00','13:00',15,6,$4)`,
      [t, principalU, dow, today]);
  }
  for (let i = 1; i <= 30; i++) {
    const d = addD(today, i);
    if (dowOf(d) > 5 || holidaysOn(d)) continue;
    for (let m = 0; m < 120; m += 15) {
      const start = utc(d, `${String(11 + Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`);
      await q(`INSERT INTO appointment_slot (tenant_id, host_user_id, during) VALUES ($1,$2,tstzrange($3::timestamptz, $3::timestamptz + interval '15 minutes'))`, [t, principalU, start]);
    }
  }

  // A meeting from Class 3-A's class teacher with Hamza's guardian, a conversation and a complaint
  const meet = (await one(`INSERT INTO meeting_invitation (tenant_id, organiser_id, title, purpose, starts_at, ends_at, mode, venue, related_student_id, section_id)
           VALUES ($1,$2,'Progress discussion','Discuss Hamza''s reading progress',$3,$4,'in_person','Class 3-A room',$5,$6) RETURNING id`,
    [t, ct3a.user_id, utc(addD(today, 5), '12:30'), utc(addD(today, 5), '13:00'), hamza, class3a.id])).id;
  await q(`INSERT INTO meeting_invitee (meeting_id, guardian_id, tenant_id) VALUES ($1,$2,$3)`, [meet, demoParent, t]);
  const conv = (await one(`INSERT INTO conversation (tenant_id, student_id, kind, subject, last_message_at) VALUES ($1,$2,'guardian_teacher','Reading books', now()) RETURNING id`, [t, hamza])).id;
  await q(`INSERT INTO conversation_participant (conversation_id, user_id, last_read_at) VALUES ($1,$2, now()), ($1,$3, NULL)`, [conv, demoParentUser, ct3a.user_id]);
  await q(`INSERT INTO message (tenant_id, conversation_id, sender_id, body, sent_at) VALUES ($1,$2,$3,'Assalam-o-Alaikum, which reading book should Hamza bring this week?', now() - interval '3 hours')`,
    [t, conv, demoParentUser]);
  const cmp = (await one(`INSERT INTO complaint_ticket (tenant_id, ticket_no, raised_by, category, priority, description, student_id, subject, due_by)
           VALUES ($1,'CMP-00001',$2,'transport','normal','The school van arrived 25 minutes late on Monday and Tuesday.',$3,'Van late two days', now() + interval '2 days') RETURNING id`,
    [t, demoParentUser, hamza])).id;
  await q(`INSERT INTO complaint_event (tenant_id, ticket_id, action, note, actor_id) VALUES ($1,$2,'opened','Van late two days',$3)`, [t, cmp, demoParentUser]);
  await counter(t, 'complaint_no', 1);

  // ============================ Phase 3 demo data ============================
  // Fee heads and structure (tuition per class, quarterly exam fee, annual charges)
  const head = async (code, name, hold = true) => (await one(`INSERT INTO fee_head (tenant_id, code, name, counts_for_hold) VALUES ($1,$2,$3,$4) RETURNING id`, [t, code, name, hold])).id;
  const H = { TUITION: await head('TUITION', 'Tuition fee'), EXAM: await head('EXAM', 'Examination fee'), ANNUAL: await head('ANNUAL', 'Annual charges'),
    COMPUTER: await head('COMPUTER', 'Computer lab fee'), LATE: await head('LATE', 'Late payment fine') };
  const TUITION = { Playgroup: 6500, Nursery: 6500, KG: 7000, 'Class 1': 8000, 'Class 2': 8000, 'Class 3': 8500, 'Class 4': 9000, 'Class 5': 9000, 'Class 6': 9500 };
  const classIds = [...new Set(sections.map(s => s.classId))];
  for (const cid of classIds) {
    const cname = sections.find(s => s.classId === cid).className;
    await q(`INSERT INTO fee_structure_item (tenant_id, session_id, class_id, fee_head_id, amount, frequency) VALUES ($1,$2,$3,$4,$5,'monthly'), ($1,$2,$3,$6,1000,'quarterly'), ($1,$2,$3,$7,5000,'annual')`,
      [t, s2627, cid, H.TUITION, TUITION[cname], H.EXAM, H.ANNUAL]);
    if (/Class [3-6]/.test(cname)) await q(`INSERT INTO fee_structure_item (tenant_id, session_id, class_id, fee_head_id, amount, frequency) VALUES ($1,$2,$3,$4,800,'monthly')`, [t, s2627, cid, H.COMPUTER]);
  }
  await q(`UPDATE tenant SET settings = settings || '{"fees":{"fine":{"graceDays":0,"fixed":300,"perDay":0,"max":300}},"resultHold":{"enabled":true,"graceDays":7,"minAmount":0}}'::jsonb WHERE id = $1`, [t]);
  // Sibling concession: 10% on tuition for Zoya Sheikh
  const zoya = (await one(`SELECT id FROM student WHERE tenant_id = $1 AND full_name = 'Zoya Sheikh'`, [t])).id;
  await q(`INSERT INTO fee_concession (tenant_id, student_id, fee_head_id, kind, value, valid_from, reason, status, requested_by, approved_by, approved_at)
           VALUES ($1,$2,$3,'percent',10,'2026-04-01','Sibling discount','approved',$4,$5, now())`, [t, zoya, H.TUITION, accountantU, principalU]);

  // ------------------------------------------------------- Transport (SRS 5.15, Release 2)
  // Javed Iqbal (Transport Manager) gets a login; three vans/buses with drivers, routes with stops and fares;
  // students on routes from the start of the session (Hamza and Zoya on Route R1). Live location stays off.
  const transportU = await user(t, 'Javed Iqbal', { email: 'transport@brightfuture.edu.pk', mobile: '+923001110006', roles: ['transport_manager'] });
  await q(`UPDATE staff SET user_id = $2 WHERE tenant_id = $1 AND full_name = 'Javed Iqbal'`, [t, transportU]);
  const veh = async (reg, model, cap, fitness, insurance) => (await one(
    `INSERT INTO transport_vehicle (tenant_id, reg_no, make_model, capacity, fitness_expiry, insurance_expiry) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`, [t, reg, model, cap, fitness, insurance])).id;
  const vHiace = await veh('LEB-1234', 'Toyota Hiace (2019)', 14, addD(today, 20), addD(today, 200));     // fitness due soon
  const vCoaster = await veh('LES-5678', 'Toyota Coaster (2017)', 26, addD(today, 150), addD(today, 90));
  const vBolan = await veh('LEC-9012', 'Suzuki Bolan (2021)', 8, addD(today, 300), addD(today, -3));       // insurance lapsed
  const drv = async (name, mobile, lic, exp) => (await one(
    `INSERT INTO transport_driver (tenant_id, full_name, mobile, licence_no, licence_expiry) VALUES ($1,$2,$3,$4,$5) RETURNING id`, [t, name, mobile, lic, exp])).id;
  const dAslam = await drv('Muhammad Aslam', '+923214455661', 'LHR-DL-448812', addD(today, 400));
  const dRasool = await drv('Ghulam Rasool', '+923214455662', 'LHR-DL-302144', addD(today, 12));        // licence due soon
  const dShahid = await drv('Shahid Butt', '+923214455663', 'LHR-DL-519930', addD(today, 600));
  const rte = async (code, name, vehicle, driver, attendant, attMobile, fee) => (await one(
    `INSERT INTO transport_route (tenant_id, code, name, vehicle_id, driver_id, attendant_name, attendant_mobile, monthly_fee) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [t, code, name, vehicle, driver, attendant, attMobile, fee])).id;
  const routes = {
    R1: { id: await rte('R1', 'Model Town – Faisal Town', vHiace, dAslam, 'Nasreen Bibi', '+923214455671', 4500), fee: 4500,
      stops: [['Model Town Link Road', '06:55', '13:50', null, 'Near Kalma Chowk flyover'], ['Faisal Town Block C', '07:05', '13:40', null, 'Opposite Akbar Chowk mosque'],
        ['Township Sector A2', '07:15', '13:30', 5000, 'Near Township market'], ['Green Town', '07:25', '13:20', 5000, null]] },
    R2: { id: await rte('R2', 'Johar Town – Wapda Town', vCoaster, dRasool, 'Shazia Parveen', '+923214455672', 5000), fee: 5000,
      stops: [['Johar Town Block G', '06:50', '13:55', null, 'Near Emporium Mall'], ['Expo Centre', '07:00', '13:45', null, null],
        ['Wapda Town Roundabout', '07:10', '13:35', 5500, null]] },
    R3: { id: await rte('R3', 'DHA Phase 5 – Cantt', vBolan, dShahid, null, null, 6000), fee: 6000,
      stops: [['DHA Phase 5 Y Block', '06:45', '14:00', null, null], ['Cavalry Ground', '07:00', '13:45', null, 'Near Cavalry Ground gate']] },
  };
  for (const r of Object.values(routes)) {
    r.stopIds = [];
    for (const [i, [name, pick, drop, fee, landmark]] of r.stops.entries()) {
      r.stopIds.push({ id: (await one(`INSERT INTO transport_stop (tenant_id, route_id, seq, name, landmark, pickup_time, drop_time, fee) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
        [t, r.id, i + 1, name, landmark, pick, drop, fee])).id, fee: fee ?? r.fee });
    }
  }
  const trnFee = {};   // student id → monthly fare, used on the seeded vouchers below
  const ride = async (studentId, r, stopIdx, from, to = null, reason = null) => {
    const st = r.stopIds[stopIdx];
    await q(`INSERT INTO transport_assignment (tenant_id, student_id, session_id, route_id, stop_id, from_date, to_date, end_reason, created_by, ended_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [t, studentId, s2627, r.id, st.id, from, to, reason, transportU, to ? transportU : null]);
    if (!to) trnFee[studentId] = st.fee;
  };
  await ride(hamza, routes.R1, 1, '2026-04-01');
  await ride(zoya, routes.R1, 1, '2026-04-01');
  const riders = (await q(`SELECT s.id FROM enrolment e JOIN student s ON s.id = e.student_id WHERE e.tenant_id = $1 AND e.status = 'active' AND s.id <> ALL($2)
                           ORDER BY s.gr_no`, [t, [hamza, zoya]])).map(r => r.id);
  for (let i = 0; i < 11; i++) await ride(riders[i], routes.R1, i % 4, '2026-04-01');             // R1: 13 of 14 seats
  for (let i = 11; i < 29; i++) await ride(riders[i], routes.R2, i % 3, '2026-04-01');            // R2: 18 of 26 seats
  for (let i = 29; i < 37; i++) await ride(riders[i], routes.R3, i % 2, '2026-04-01');            // R3: full (8 of 8)
  // A student who moved house: Route R2 until late October, Route R1 since
  await ride(riders[37], routes.R2, 0, '2026-04-01', '2026-10-25', 'Changed route or stop');
  await ride(riders[37], routes.R1, 3, '2026-10-26');                                              // R1 now 14 of 14
  const H_TRANSPORT = await head('TRANSPORT', 'Transport fee');

  // Vouchers for November (due 10 Nov) and December (due 10 Dec); quarterly exam fee in October/January cycle → not in Nov/Dec
  const activeEnrols = await q(`SELECT e.id, e.student_id, sec.class_id, c.name AS class_name FROM enrolment e JOIN section sec ON sec.id = e.section_id
                                 JOIN school_class c ON c.id = sec.class_id WHERE e.tenant_id = $1 AND e.status = 'active'`, [t]);
  let vseq = { '2026-11': 0, '2026-12': 0 }, rseq = 0, ref = 0;
  const unpaidNov = new Set([hamza]);
  activeEnrols.forEach((e, i) => { if (i % 9 === 4) unpaidNov.add(e.student_id); });
  for (const period of ['2026-11', '2026-12']) {
    const due = `${period}-10`, issue = `${period}-01`;
    for (const e of activeEnrols) {
      const lines = [[H.TUITION, TUITION[e.class_name]]];
      if (/Class [3-6]/.test(e.class_name)) lines.push([H.COMPUTER, 800]);
      if (trnFee[e.student_id]) lines.push([H_TRANSPORT, trnFee[e.student_id]]);
      vseq[period]++;
      const inv = (await one(`INSERT INTO invoice (tenant_id, voucher_no, enrolment_id, period_label, issue_date, due_date, offline_ref, status, created_at)
                              VALUES ($1,$2,$3,$4,$5,$6,$7,'issued',$5::date + time '09:00') RETURNING id`,
        [t, `V-${period}-${String(vseq[period]).padStart(4, '0')}`, e.id, period, issue, due, `9${'4721'}${String(++ref).padStart(10, '0')}`])).id;
      const items = [];
      for (const [hid, amt] of lines) {
        const disc = e.student_id === zoya && hid === H.TUITION ? Math.round(amt * 0.1) : 0;
        items.push({ id: (await one(`INSERT INTO invoice_item (tenant_id, invoice_id, fee_head_id, amount, discount) VALUES ($1,$2,$3,$4,$5) RETURNING id`, [t, inv, hid, amt, disc])).id, net: amt - disc });
      }
      const earlyDec = period === '2026-12' && !unpaidNov.has(e.student_id) && vseq[period] % 3 === 0;
      if (period === '2026-11' || earlyDec) {
        if (period === '2026-11' && unpaidNov.has(e.student_id)) {
          await q(`INSERT INTO invoice_item (tenant_id, invoice_id, fee_head_id, amount) VALUES ($1,$2,$3,300)`, [t, inv, H.LATE]);
          await q(`UPDATE invoice SET status = 'overdue', fine_amount = 300 WHERE id = $1`, [inv]);
        } else {
          // Paid: half online (sandbox card), half at the bank
          const total = items.reduce((n, x) => n + x.net, 0);
          const online = rseq % 2 === 0;
          let paidAt = period === '2026-11' ? `2026-11-${String(3 + (rseq % 7)).padStart(2, '0')}` : `2026-12-0${1 + (rseq % 3)}`;
          if (paidAt > today) paidAt = today;
          const tx = (await one(`INSERT INTO payment_transaction (tenant_id, provider, provider_ref, amount, method, status, idempotency_key, intent, paid_on, confirmed_at, recorded_by, created_at)
                                 VALUES ($1,$2,$3,$4,$5,'succeeded',gen_random_uuid(),$6,$7,$7::date + time '11:00',$8,$7::date + time '10:55') RETURNING id`,
            [t, online ? 'sandbox' : 'offline', online ? `sbx_seed_${rseq}` : `BANK-${100000 + rseq}`, total, online ? 'card' : 'bank_challan',
              JSON.stringify([{ invoiceId: inv, amount: total.toFixed(2) }]), paidAt, online ? null : accountantU])).id;
          for (const it of items) await q(`INSERT INTO payment_allocation (tenant_id, transaction_id, invoice_item_id, amount) VALUES ($1,$2,$3,$4)`, [t, tx, it.id, it.net]);
          await q(`INSERT INTO receipt (tenant_id, receipt_no, transaction_id, enrolment_id, amount, issued_at) VALUES ($1,$2,$3,$4,$5,$6::date + time '11:00')`,
            [t, `R-2026-${String(++rseq).padStart(5, '0')}`, tx, e.id, total, paidAt]);
          await q(`UPDATE invoice SET status = 'paid' WHERE id = $1`, [inv]);
        }
      }
    }
  }
  for (const [k, v] of Object.entries(vseq)) await counter(t, `voucher:${k}`, v);
  await counter(t, 'receipt:2026', rseq);
  await counter(t, 'onebill', ref);
  await q(`INSERT INTO payment_gateway_config (tenant_id, provider) VALUES ($1,'sandbox')`, [t]);

  // Grading bands
  for (const [g, lo, hi, pass] of [['A+', 90, 100, true], ['A', 80, 89.99, true], ['B', 70, 79.99, true], ['C', 60, 69.99, true], ['D', 50, 59.99, true], ['E', 40, 49.99, true], ['F', 0, 39.99, false]]) {
    await q(`INSERT INTO grading_band (tenant_id, grade, min_percent, max_percent, is_pass) VALUES ($1,$2,$3,$4,$5)`, [t, g, lo, hi, pass]);
  }
  const bands = [['A+', 90], ['A', 80], ['B', 70], ['C', 60], ['D', 50], ['E', 40], ['F', 0]];

  // Published "First Term 2026" with results; holds for students with overdue November fees
  const term = (await one(`INSERT INTO exam (tenant_id, session_id, name, exam_type, status, starts_on, ends_on, published_at, published_by)
                           VALUES ($1,$2,'First Term 2026','mid_term','published','2026-10-12','2026-10-20','2026-11-25 10:00+05',$3) RETURNING id`, [t, s2627, principalU])).id;
  for (const sec of sections) {
    const asg = await q(`SELECT ta.subject_id, ta.staff_id FROM teacher_assignment ta WHERE ta.section_id = $1`, [sec.id]);
    const subs = [];
    for (const [k, a] of asg.entries()) {
      subs.push({ id: (await one(`INSERT INTO exam_subject (tenant_id, exam_id, section_id, subject_id, max_marks, pass_marks, exam_date) VALUES ($1,$2,$3,$4,100,40,$5) RETURNING id`,
        [t, term, sec.id, a.subject_id, `2026-10-${12 + k}`])).id, subject: a.subject_id, staffUser: (await one(`SELECT user_id FROM staff WHERE id = $1`, [a.staff_id])).user_id ?? adminU });
    }
    const students = await q(`SELECT e.id, e.student_id FROM enrolment e WHERE e.section_id = $1 AND e.status = 'active'`, [sec.id]);
    const results = [];
    for (const st of students) {
      let total = 0, max = 0, passed = true; const lines = [];
      for (const sb of subs) {
        const absent = rnd() < 0.02;
        const got = absent ? null : Math.min(100, Math.round(45 + rnd() * 50 + (st.student_id === hamza ? 8 : 0)));
        await q(`INSERT INTO marks_entry (tenant_id, exam_subject_id, enrolment_id, obtained, attendance, state, entered_by, submitted_at) VALUES ($1,$2,$3,$4,$5,'locked',$6,'2026-10-24')`,
          [t, sb.id, st.id, got, absent ? 'absent' : 'present', sb.staffUser]);
        total += got ?? 0; max += 100; if (absent || got < 40) passed = false;
        lines.push({ examSubjectId: sb.id, subject: (await one(`SELECT name FROM subject WHERE id = $1`, [sb.subject])).name, maxMarks: 100, passMarks: 40, obtained: got, grace: 0, attendance: absent ? 'absent' : 'present', passed: !absent && got >= 40, remark: null });
      }
      const pct = max ? Math.round((total / max) * 10000) / 100 : 0;
      let grade = bands.find(b => pct >= b[1])[0];
      if (!passed) grade = 'F';
      results.push({ st, total, max, pct, grade, passed, lines });
    }
    results.sort((x, y) => y.pct - x.pct);
    for (const [i, r] of results.entries()) {
      const pos = i > 0 && results[i - 1].pct === r.pct ? results[i - 1].pos : i + 1;
      r.pos = pos;
      const att = await one(`SELECT count(*) FILTER (WHERE status IN ('present','late'))::int AS p, count(*) FILTER (WHERE status <> 'leave')::int AS d FROM attendance_record WHERE enrolment_id = $1`, [r.st.id]);
      const res = (await one(`INSERT INTO result (tenant_id, exam_id, enrolment_id, total, max_total, percentage, grade, position, status, published_at, details, passed, published_by)
                               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'published','2026-11-25 10:00+05',$9,$10,$11) RETURNING id`,
        [t, term, r.st.id, r.total, r.max, r.pct, r.grade, pos, JSON.stringify({ subjects: r.lines, attendance: { present: att.p, days: att.d, percentage: att.d ? Math.round(att.p / att.d * 10000) / 100 : null } }), r.passed, principalU])).id;
      if (unpaidNov.has(r.st.student_id)) {
        const inv = await one(`SELECT i.id, (SELECT sum(amount - discount) FROM invoice_item WHERE invoice_id = i.id) AS amt FROM invoice i WHERE i.enrolment_id = $1 AND i.period_label = '2026-11'`, [r.st.id]);
        await q(`INSERT INTO result_hold (tenant_id, result_id, reason_invoice_id, amount_due, held_at) VALUES ($1,$2,$3,$4,'2026-11-25 10:00+05')`, [t, res, inv.id, inv.amt]);
      }
    }
  }
  // December monthly test open for marks entry in Class 3-A (Faisal's section)
  const dec = (await one(`INSERT INTO exam (tenant_id, session_id, name, exam_type, status, starts_on, ends_on) VALUES ($1,$2,'December Monthly Test','monthly','marks_entry',$3,$3) RETURNING id`,
    [t, s2627, addD(today, -1)])).id;
  for (const a of await q(`SELECT subject_id FROM teacher_assignment WHERE section_id = $1`, [class3a.id])) {
    await q(`INSERT INTO exam_subject (tenant_id, exam_id, section_id, subject_id, max_marks, pass_marks, exam_date) VALUES ($1,$2,$3,$4,25,10,$5)`, [t, dec, class3a.id, a.subject_id, addD(today, -1)]);
  }

  // ============================ Phase 4 demo data ============================
  // Student logins for Class 3-A (online lectures and progress reports)
  const c3students = await q(`SELECT e.id AS enrolment_id, s.id, s.full_name, s.gr_no FROM enrolment e JOIN student s ON s.id = e.student_id
                                WHERE e.section_id = $1 AND e.status = 'active' ORDER BY s.gr_no`, [class3a.id]);
  for (const s of c3students) {
    const email = s.id === hamza ? 'hamza@students.brightfuture.edu.pk' : `${s.gr_no.toLowerCase().replace('-', '')}@students.brightfuture.edu.pk`;
    const u = await user(t, s.full_name, { email, roles: ['student'] });
    await q(`UPDATE student SET user_id = $2 WHERE id = $1`, [s.id, u]);
    s.user_id = u;
  }
  await q(`UPDATE tenant SET settings = settings || '{"messaging":{"monthlyBudget":15000},"lectures":{"recordingRetentionDays":90,"presentPercent":75}}'::jsonb WHERE id = $1`, [t]);
  await q(`INSERT INTO push_device (tenant_id, user_id, token, platform, app_version, device_label) VALUES ($1,$2,'ExponentPushToken[demo-parent-phone]','android','1.0.0','Imran''s phone')`, [t, demoParentUser]);

  // Online lectures hosted by the Class 3-A class teacher
  const ctSubjects = (await q(`SELECT ta.subject_id, sb.name FROM teacher_assignment ta JOIN subject sb ON sb.id = ta.subject_id WHERE ta.section_id = $1 AND ta.staff_id = $2 ORDER BY sb.name`, [class3a.id, ct3a.id]));
  const subjOf = i => ctSubjects[i % ctSubjects.length].subject_id;
  const lecture = async (subjectIdx, title, startSql, minutes, status, extra = {}) => (await one(
    `INSERT INTO online_lecture (tenant_id, section_id, subject_id, host_staff_id, title, starts_at, ends_at, provider, record, status, actual_start_at, actual_end_at, series_id, recurrence_rule, provider_room_id, created_by)
     VALUES ($1,$2,$3,$4,$5, ${startSql}, ${startSql} + ($6 || ' minutes')::interval, 'dev', $7, $8, $9, $10, $11, $12, $13, $14) RETURNING id, starts_at, ends_at`,
    [t, class3a.id, subjOf(subjectIdx), ct3a.id, title, String(minutes), !!extra.record, status, extra.actualStart ?? null, extra.actualEnd ?? null, extra.series ?? null, extra.rrule ?? null, extra.room ?? null, ct3a.user_id]));
  const done = await lecture(0, 'Reading comprehension — revision', `date_trunc('day', now() - interval '1 day') + interval '5 hours'`, 40, 'completed', { record: true, room: 'dev-past' });
  await q(`UPDATE online_lecture SET actual_start_at = starts_at + interval '2 minutes', actual_end_at = ends_at WHERE id = $1`, [done.id]);
  const lstart = new Date(done.starts_at).getTime() + 120_000, lend = new Date(done.ends_at).getTime(), dur = (lend - lstart) / 1000;
  await q(`INSERT INTO lecture_participant (tenant_id, lecture_id, user_id, role, joined_at, seconds_present, attendance) VALUES ($1,$2,$3,'host',$4,$5,'present')`, [t, done.id, ct3a.user_id, new Date(lstart), Math.round(dur)]);
  for (const [i, s] of c3students.entries()) {
    const kind = i % 7 === 3 ? 'absent' : i % 7 === 5 ? 'partial' : 'present';
    if (kind === 'absent') { await q(`INSERT INTO lecture_participant (tenant_id, lecture_id, user_id, role, seconds_present, attendance) VALUES ($1,$2,$3,'student',0,'absent')`, [t, done.id, s.user_id]); continue; }
    const join = lstart + (kind === 'partial' ? 20 * 60_000 : (i % 3) * 60_000), leave = lend - (i % 2) * 30_000;
    await q(`INSERT INTO lecture_event (tenant_id, lecture_id, user_id, event, at) VALUES ($1,$2,$3,'join',$4), ($1,$2,$3,'leave',$5)`, [t, done.id, s.user_id, new Date(join), new Date(leave)]);
    await q(`INSERT INTO lecture_participant (tenant_id, lecture_id, user_id, role, joined_at, left_at, seconds_present, attendance) VALUES ($1,$2,$3,'student',$4,$5,$6,$7)`,
      [t, done.id, s.user_id, new Date(join), new Date(leave), Math.round((leave - join) / 1000), kind]);
  }
  await q(`INSERT INTO lecture_recording (tenant_id, lecture_id, provider_recording_id, playback_url, duration_sec, available_from, expires_at) VALUES ($1,$2,$3,$4,$5, now() - interval '20 hours', now() + interval '89 days')`,
    [t, done.id, `dev-${done.id}`, `http://localhost:5173/live/${done.id}/recording`, 38 * 60]);
  await lecture(1, 'Typing practice and file saving', `date_trunc('minute', now()) + interval '5 minutes'`, 40, 'scheduled');
  await lecture(2, 'Seerat — stories of kindness', `date_trunc('day', now() - interval '3 days') + interval '6 hours'`, 30, 'not_held');
  const series = (await one(`SELECT gen_random_uuid() AS id`)).id;
  for (let w = 0; w < 3; w++) {
    await lecture(2, 'Weekly Islamiat recap', `date_trunc('day', now() + interval '${1 + w * 7} days') + interval '9 hours'`, 30, 'scheduled', { series, rrule: 'FREQ=WEEKLY;COUNT=3' });
  }

  // Progress reports: templates, a term period (class teachers) and a monthly teacher work period
  const STUDENT_TPL = { scale: ['Excellent', 'Good', 'Satisfactory', 'Needs improvement'],
    skills: [{ code: 'reading', label: 'Reading' }, { code: 'writing', label: 'Writing' }, { code: 'numeracy', label: 'Numeracy' }, { code: 'speaking', label: 'Speaking and listening' }, { code: 'homework', label: 'Homework completion' }],
    behaviour: [{ code: 'discipline', label: 'Discipline' }, { code: 'punctuality', label: 'Punctuality' }, { code: 'teamwork', label: 'Works well with others' }], subjectRemarks: true };
  const TEACHER_TPL = { fields: [{ code: 'syllabus', label: 'Syllabus coverage notes' }, { code: 'assessments', label: 'Assessments and results' }, { code: 'highlights', label: 'Highlights' }, { code: 'issues', label: 'Issues and support needed' }] };
  await q(`INSERT INTO progress_template (tenant_id, code, report_type, name, config) VALUES ($1,'STUDENT_TERM','student','Student progress report (term)',$2), ($1,'TEACHER_MONTH','teacher_work','Teacher work progress (monthly)',$3)`,
    [t, JSON.stringify(STUDENT_TPL), JSON.stringify(TEACHER_TPL)]);
  const octP = (await one(`INSERT INTO progress_period (tenant_id, session_id, report_type, label, template_code, starts_on, ends_on, deadline, created_by) VALUES ($1,$2,'student','October 2026 (monthly)','STUDENT_TERM','2026-10-01','2026-10-31','2026-11-07',$3) RETURNING id`, [t, s2627, principalU])).id;
  const termP = (await one(`INSERT INTO progress_period (tenant_id, session_id, report_type, label, template_code, starts_on, ends_on, deadline, created_by) VALUES ($1,$2,'student','2026-27 Term 1','STUDENT_TERM','2026-08-01',$3,$4,$5) RETURNING id`, [t, s2627, addD(today, 10), addD(today, 5), principalU])).id;
  const novP = (await one(`INSERT INTO progress_period (tenant_id, session_id, report_type, label, template_code, starts_on, ends_on, deadline, created_by) VALUES ($1,$2,'teacher_work','November 2026','TEACHER_MONTH','2026-11-01','2026-11-30',$3,$4) RETURNING id`, [t, s2627, addD(today, 1), principalU])).id;
  const RATE = ['Excellent', 'Good', 'Satisfactory', 'Needs improvement'];
  const subjNames = (await q(`SELECT DISTINCT sb.id, sb.name FROM teacher_assignment ta JOIN subject sb ON sb.id = ta.subject_id WHERE ta.section_id = $1 ORDER BY sb.name`, [class3a.id]));
  const studentContent = (s, seedN) => ({
    skills: Object.fromEntries(STUDENT_TPL.skills.map((k, j) => [k.code, RATE[(seedN + j) % 3]])),
    behaviour: Object.fromEntries(STUDENT_TPL.behaviour.map((k, j) => [k.code, RATE[(seedN + j + 1) % 3]])),
    subjects: subjNames.map((sb, j) => ({ subjectId: sb.id, subject: sb.name, remark: ['Works carefully and asks good questions.', 'Needs more practice at home.', 'Very good progress this term.'][(seedN + j) % 3] })),
    strengths: `${s.full_name.split(' ')[0]} is curious and participates well in class discussions.`, improve: 'Neat handwriting and completing homework on time.',
    comment: 'A pleasant and hardworking student. Keep it up!' });
  const att = async (enrolmentId, from, to) => {
    const r = await one(`SELECT count(*) FILTER (WHERE status IN ('present','late'))::int AS present, count(*) FILTER (WHERE status = 'late')::int AS late, count(*) FILTER (WHERE status = 'absent')::int AS absent,
                                count(*) FILTER (WHERE status = 'leave')::int AS leave, count(*) FILTER (WHERE status <> 'leave')::int AS days FROM attendance_record WHERE enrolment_id = $1 AND on_date BETWEEN $2 AND $3`, [enrolmentId, from, to]);
    return { ...r, percentage: r.days ? Math.round((r.present / r.days) * 1000) / 10 : null };
  };
  const report = async (periodId, label, s, status, n) => {
    const r = (await one(`INSERT INTO progress_report (tenant_id, report_type, enrolment_id, author_staff_id, period_label, template_code, period_id, status, submitted_at, approved_at, approved_by)
                          VALUES ($1,'student',$2,$3,$4,'STUDENT_TERM',$5,$6,$7,$8,$9) RETURNING id`,
      [t, s.enrolment_id, ct3a.id, label, periodId, status, status !== 'draft' ? new Date(Date.now() - 86400_000) : null, status === 'approved' ? new Date() : null, status === 'approved' ? principalU : null])).id;
    const content = { ...studentContent(s, n), ...(status !== 'draft' ? { auto: { attendance: await att(s.enrolment_id, periodId === octP ? '2026-10-01' : '2026-08-01', addD(today, 0)) } } : {}) };
    await q(`INSERT INTO progress_report_version (tenant_id, report_id, version, content, review_action, reviewed_by, reviewed_at, created_by) VALUES ($1,$2,1,$3,$4,$5,$6,$7)`,
      [t, r, JSON.stringify(content), status === 'approved' ? 'approved' : null, status === 'approved' ? principalU : null, status === 'approved' ? new Date() : null, ct3a.user_id]);
  };
  for (const [i, s] of c3students.entries()) {
    await report(octP, 'October 2026 (monthly)', s, 'approved', i + 1);
    if (s.id === hamza) await report(termP, '2026-27 Term 1', s, 'approved', i);
    else if (i < 5) await report(termP, '2026-27 Term 1', s, 'submitted', i);
    else if (i < 8) await report(termP, '2026-27 Term 1', s, 'draft', i);
  }
  const wr = (await one(`INSERT INTO progress_report (tenant_id, report_type, staff_id, author_staff_id, period_label, template_code, period_id, status, submitted_at)
                         VALUES ($1,'teacher_work',$2,$2,'November 2026','TEACHER_MONTH',$3,'submitted', now() - interval '3 hours') RETURNING id`, [t, ct3a.id, novP])).id;
  await q(`INSERT INTO progress_report_version (tenant_id, report_id, version, content, created_by) VALUES ($1,$2,1,$3,$4)`, [t, wr, JSON.stringify({
    fields: { syllabus: 'English units 4–6 and Computer chapter 3 completed; Islamiat on track.', assessments: 'Weekly spelling tests; First Term marks submitted on time.',
      highlights: 'Class 3-A reading week; two online revision lectures.', issues: 'Projector in room 12 needs repair.' },
    auto: { planner: { planners: 4, submitted: 4, items: 22, done: 18, partly: 3, coveragePercent: 88.6 }, classes: { scheduled: 96, taken: 92, substitutionsTaken: 3 },
      assessments: { homework: 14, examPapers: 0 }, onlineLectures: { held: 1, scheduled: 2 } } }), ct3a.user_id]);

  // ------------------------------------------------------- Online quizzes (Release 2)
  // Faisal (class teacher of Class 3-A) has a closed English quiz with results, an open Science quiz with one
  // long answer waiting to be marked (Hamza has not started it, so the student demo can take it), a scheduled
  // Maths quiz and a draft.
  {
    const hrs = h => new Date(Date.now() + h * 3600_000);
    const quiz = async (subjectCode, title, opens, closes, extra = {}) => {
      const z = (await one(`INSERT INTO quiz (tenant_id, session_id, subject_id, title, instructions, opens_at, closes_at, time_limit_min, max_attempts,
                              shuffle_questions, shuffle_options, release_results, show_answers, status, published_at, created_by, owner_staff_id, results_sent_at)
                            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,true,$13,$14,$15,$16,NULL) RETURNING id`,
        [t, s2627, subj[subjectCode], title, extra.instructions ?? null, opens, closes, extra.limit ?? null, extra.attempts ?? 1,
          !!extra.shuffle, !!extra.shuffle, extra.release ?? 'after_submit', extra.status ?? 'published', extra.status === 'draft' ? null : opens, ct3a.user_id, ct3a.id])).id;
      await q(`INSERT INTO quiz_section (tenant_id, quiz_id, section_id) VALUES ($1,$2,$3)`, [t, z, class3a.id]);
      return z;
    };
    const OPT = 'abcdefgh';
    const question = async (z, seq, kind, prompt, marks, spec = {}) => {
      let options = [], key = null;
      if (kind === 'single' || kind === 'multiple') { options = spec.options.map((text, i) => ({ id: OPT[i], text })); key = spec.correct.map(i => OPT[i]); }
      if (kind === 'true_false') { options = [{ id: 'true', text: 'True' }, { id: 'false', text: 'False' }]; key = [String(spec.answer)]; }
      if (kind === 'short') key = spec.accepted;
      const id = (await one(`INSERT INTO quiz_question (tenant_id, quiz_id, seq, kind, prompt, options, answer_key, marks, explanation) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
        [t, z, seq, kind, prompt, JSON.stringify(options), JSON.stringify(key), marks, spec.explanation ?? null])).id;
      return { id, kind, marks, options, key };
    };
    const norm = s => s.trim().toLowerCase().replace(/\s+/g, ' ');
    // responses: one per question (array of option ids, text, or null); longMarks: marks for long answers (undefined = not marked yet)
    const attempt = async (z, qs, student, started, minutes, responses, longMarks) => {
      const max = qs.reduce((s, x) => s + x.marks, 0);
      const submitted = new Date(started.getTime() + minutes * 60000);
      const at = (await one(`INSERT INTO quiz_attempt (tenant_id, quiz_id, student_id, section_id, attempt_no, layout, started_at, deadline_at, submitted_at, status, score, max_score, result_notified)
                             VALUES ($1,$2,$3,$4,1,$5,$6,$7,$8,'submitted',0,$9,true) RETURNING id`,
        [t, z, student.id, class3a.id, JSON.stringify(qs.map(x => ({ q: x.id, o: x.options.map(o => o.id) }))), started, new Date(started.getTime() + 20 * 60000), submitted, max])).id;
      let score = 0, pending = false;
      for (const [i, x] of qs.entries()) {
        const r = responses[i] ?? null;
        let ok = false, m = 0;
        if (r !== null) {
          if (x.kind === 'short') ok = x.key.some(k => norm(k) === norm(r));
          else if (x.kind === 'long') { ok = null; m = longMarks; if (m === undefined) { m = null; pending = true; } else ok = m >= x.marks; }
          else ok = [...r].sort().join('|') === [...x.key].sort().join('|');
          if (ok === true && x.kind !== 'long') m = x.marks;
        }
        score += m ?? 0;
        await q(`INSERT INTO quiz_answer (tenant_id, attempt_id, question_id, response, is_correct, marks_awarded, marked_by, marked_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [t, at, x.id, r === null ? null : JSON.stringify(r), ok, m, x.kind === 'long' && m !== null ? ct3a.user_id : null, x.kind === 'long' && m !== null ? submitted : null]);
      }
      await q(`UPDATE quiz_attempt SET status = $2, score = $3 WHERE id = $1`, [at, pending ? 'submitted' : 'graded', score]);
    };
    const kids = c3students;
    const hamzaRow = kids.find(s => s.id === hamza);
    const classmates = kids.filter(s => s.id !== hamza);

    // 1. Closed English quiz with results for most of the class
    const eng = await quiz('ENG', 'Nouns and verbs', hrs(-24 * 9), hrs(-24 * 2), { limit: 15, instructions: 'Read each question carefully. You have 15 minutes.' });
    const engQ = [
      await question(eng, 1, 'single', 'Which word is a noun?', 2, { options: ['run', 'happy', 'school', 'quickly'], correct: [2], explanation: 'A noun names a person, place or thing. A school is a place.' }),
      await question(eng, 2, 'multiple', 'Choose all the verbs.', 2, { options: ['jump', 'table', 'write', 'green'], correct: [0, 2], explanation: 'Jump and write are actions.' }),
      await question(eng, 3, 'true_false', '"Lahore" is a proper noun.', 2, { answer: true, explanation: 'Names of places start with a capital letter and are proper nouns.' }),
      await question(eng, 4, 'short', 'Write the plural of "child".', 2, { accepted: ['children'] }),
      await question(eng, 5, 'single', 'Find the verb: "The bird sings sweetly."', 2, { options: ['bird', 'sings', 'sweetly', 'The'], correct: [1] }),
    ];
    const engAnswers = [
      [['c'], ['a', 'c'], ['true'], 'children', ['b']], [['c'], ['a'], ['true'], 'childs', ['b']], [['a'], ['a', 'c'], ['false'], 'Children', ['b']],
      [['c'], ['a', 'c'], ['true'], 'children', ['c']], [['c'], ['a', 'c', 'd'], ['true'], 'children', ['b']], [['b'], ['c'], ['true'], null, ['b']],
    ];
    await attempt(eng, engQ, hamzaRow, hrs(-24 * 5), 9, [['c'], ['a', 'c'], ['true'], 'childs', ['b']]);
    for (const [i, s] of classmates.slice(0, Math.min(classmates.length - 2, 12)).entries()) {
      await attempt(eng, engQ, s, hrs(-24 * 8 + i * 5), 6 + (i % 8), engAnswers[i % engAnswers.length]);
    }

    // 2. Open Science quiz (closes in 3 days) with a long answer; two classmates done, one waiting for marking
    const sci = await quiz('SCI', 'Parts of a plant', hrs(-20), hrs(24 * 3), { limit: 20, attempts: 1, shuffle: true,
      instructions: 'Answer all questions. The last question is marked by your teacher.' });
    const sciQ = [
      await question(sci, 1, 'single', 'Which part of the plant takes in water from the soil?', 2, { options: ['Leaf', 'Root', 'Flower', 'Stem'], correct: [1], explanation: 'Roots take in water and minerals from the soil.' }),
      await question(sci, 2, 'single', 'Where does a plant make its food?', 2, { options: ['Leaves', 'Roots', 'Seeds', 'Fruit'], correct: [0], explanation: 'Leaves use sunlight to make food.' }),
      await question(sci, 3, 'true_false', 'The stem carries water from the roots to the leaves.', 1, { answer: true }),
      await question(sci, 4, 'multiple', 'Which of these do plants need to grow?', 2, { options: ['Sunlight', 'Water', 'Plastic', 'Air'], correct: [0, 1, 3] }),
      await question(sci, 5, 'short', 'What do we call the part of the plant that becomes a fruit?', 1, { accepted: ['flower', 'the flower', 'phool'] }),
      await question(sci, 6, 'long', 'Explain in two or three sentences why leaves are green and why they are important.', 4, {}),
    ];
    await attempt(sci, sciQ, classmates[0], hrs(-6), 14, [['b'], ['a'], ['true'], ['a', 'b', 'd'], 'Flower', 'Leaves are green because of chlorophyll. They make food for the plant using sunlight.'], 4);
    await attempt(sci, sciQ, classmates[1], hrs(-3), 17, [['b'], ['b'], ['true'], ['a', 'b'], 'seed', 'Leaves are green. They help the plant to breathe and make food.']);

    // 3. Maths quiz opening tomorrow; 4. a draft
    const mth = await quiz('MATH', 'Fractions (revision)', hrs(24), hrs(24 * 4), { limit: 10, release: 'after_close', attempts: 2 });
    await question(mth, 1, 'single', 'Which fraction is equal to one half?', 2, { options: ['2/4', '1/3', '3/4', '2/3'], correct: [0] });
    await question(mth, 2, 'short', 'What is 1/4 + 1/4? Write your answer as a fraction.', 2, { accepted: ['1/2', '2/4'] });
    await question(mth, 3, 'true_false', '3/4 is greater than 1/2.', 1, { answer: true });
    const drf = await quiz('URD', 'Urdu haroof aur alfaaz', hrs(24 * 7), hrs(24 * 9), { status: 'draft' });
    await question(drf, 1, 'single', 'Which of these is a vowel sound (harf-e-illat)?', 2, { options: ['alif', 'bay', 'jeem', 'daal'], correct: [0] });
  }

  // ------------------------------------------------------- Event photo gallery (FR-NOT-08, Release 2)
  // Photo consent recorded for most students (office, from the admission form); Hamza's father said yes in the portal;
  // one Class 3-A student's guardian said no (photos with that child are withheld); one was never asked.
  // A published whole-school Sports Day album, a Class 3-A Science Fair album waiting for the Principal, a draft picnic album,
  // and one reported photo waiting for review.
  {
    const kidsAll = await q(`SELECT s.id FROM student s WHERE s.tenant_id = $1 AND s.status = 'active'`, [t]);
    const c3 = c3students.filter(s => s.id !== hamza);
    const saidNo = c3[2], notAsked = c3[3];
    for (const k of kidsAll) {
      if (k.id === notAsked.id || k.id === saidNo.id || k.id === hamza) continue;
      await q(`INSERT INTO gallery_consent (tenant_id, student_id, decision, text_version, source, evidence, decided_by, decided_at)
               VALUES ($1,$2,'yes','GAL-1','office','Photo consent ticked on the admission form',$3, now() - interval '60 days')`, [t, k.id, adminU]);
    }
    const hamzaGuardian = (await one(`SELECT g.id FROM guardian g WHERE g.user_id = $1`, [demoParentUser])).id;
    await q(`INSERT INTO gallery_consent (tenant_id, student_id, decision, text_version, source, guardian_id, decided_by, decided_at)
             VALUES ($1,$2,'yes','GAL-1','portal',$3,$4, now() - interval '20 days')`, [t, hamza, hamzaGuardian, demoParentUser]);
    await q(`INSERT INTO gallery_consent (tenant_id, student_id, decision, text_version, source, evidence, decided_by, decided_at)
             VALUES ($1,$2,'yes','GAL-1','office','Admission form',$3, now() - interval '60 days')`, [t, saidNo.id, adminU]);
    const saidNoGuardian = await one(`SELECT sg.guardian_id, g.user_id FROM student_guardian sg JOIN guardian g ON g.id = sg.guardian_id WHERE sg.student_id = $1 AND g.user_id IS NOT NULL LIMIT 1`, [saidNo.id]);
    await q(`INSERT INTO gallery_consent (tenant_id, student_id, decision, text_version, source, guardian_id, evidence, decided_by, decided_at)
             VALUES ($1,$2,'no','GAL-1',$3,$4,$5,$6, now() - interval '5 days')`,
      [t, saidNo.id, saidNoGuardian ? 'portal' : 'office', saidNoGuardian?.guardian_id ?? null, saidNoGuardian ? null : 'Mother phoned the office', saidNoGuardian?.user_id ?? adminU]);

    mkdirSync(join(STORAGE, t), { recursive: true });
    let pic = 0;
    const THEMES = {
      sports: { sky: '#7ec8f2', sky2: '#d9f0fb', ground: '#5fa85a', shirts: ['#d62828', '#1d3557', '#f77f00', '#ffffff'] },
      fair: { sky: '#f1e3c8', sky2: '#fbf6ec', ground: '#b08968', shirts: ['#2a9d8f', '#264653', '#e76f51', '#8ab17d'] },
      picnic: { sky: '#90cdf4', sky2: '#e6f6ff', ground: '#6a994e', shirts: ['#bc4749', '#f2e8cf', '#386641', '#577590'] },
    };
    const photoFile = async (theme, name, by) => {
      const buf = scenePng(++pic * 7 + name.length, THEMES[theme]);
      const id = crypto.randomUUID();
      writeFileSync(join(STORAGE, t, id), buf);
      await q(`INSERT INTO stored_file (id, tenant_id, storage_key, file_name, mime_type, size_bytes, sha256, uploaded_by, classification, scan_status)
               VALUES ($1,$2,$3,$4,'image/png',$5,$6,$7,'confidential','clean')`,
        [id, t, `${t}/${id}`, name, buf.length, crypto.createHash('sha256').update(buf).digest('hex'), by]);
      return id;
    };
    const album = async (o) => {
      const id = (await one(`INSERT INTO gallery_album (tenant_id, title, description, event_date, school_wide, status, submitted_by, submitted_at, reviewed_by, reviewed_at, published_at, created_by, owner_staff_id)
                             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
        [t, o.title, o.description, o.date, !!o.schoolWide, o.status, o.submittedBy ?? null, o.submittedBy ? new Date(Date.now() - 3 * 86400_000) : null,
          o.reviewedBy ?? null, o.reviewedBy ? new Date(Date.now() - 2 * 86400_000) : null, o.status === 'published' ? new Date(Date.now() - 2 * 86400_000) : null, o.by, o.staff ?? null])).id;
      for (const s of o.sections ?? []) await q(`INSERT INTO gallery_album_section (tenant_id, album_id, section_id) VALUES ($1,$2,$3)`, [t, id, s]);
      for (const [i, ph] of o.photos.entries()) {
        const fid = await photoFile(o.theme, `${o.title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${i + 1}.png`, o.by);
        const pid = (await one(`INSERT INTO gallery_photo (tenant_id, album_id, file_id, caption, seq, uploaded_by, status) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
          [t, id, fid, ph.caption, i + 1, o.by, ph.status ?? 'active'])).id;
        for (const sid of ph.tags ?? []) await q(`INSERT INTO gallery_photo_student (tenant_id, photo_id, student_id) VALUES ($1,$2,$3)`, [t, pid, sid]);
        ph.id = pid;
      }
      return id;
    };
    const sports = { title: 'Annual Sports Day 2026', description: 'Races, tug of war and the prize ceremony on the main ground.', date: addD(today, -16),
      schoolWide: true, status: 'published', submittedBy: adminU, reviewedBy: principalU, by: adminU, theme: 'sports', photos: [
        { caption: 'March past by all houses' },
        { caption: 'Class 3 sack race', tags: [hamza, c3[0].id] },
        { caption: 'Tug of war: Red house vs Blue house', tags: [c3[1].id, saidNo.id] },
        { caption: 'Prize ceremony with the Principal', tags: [c3[4].id] },
        { caption: 'Parents cheering from the stands' },
        { caption: 'Relay race finish', tags: [notAsked.id] },
        { caption: 'Teachers\u2019 race' },
        { caption: 'Behind the stage', status: 'hidden' },
      ] };
    const sportsId = await album(sports);
    await q(`INSERT INTO gallery_report (tenant_id, photo_id, reason, reported_by) VALUES ($1,$2,$3,$4)`,
      [t, sports.photos[7].id, 'My son can be seen clearly in the background of this photo and we did not want his picture online.', demoParentUser]);
    await q(`UPDATE gallery_album SET cover_photo_id = $2 WHERE id = $1`, [sportsId, sports.photos[0].id]);
    await album({ title: 'Class 3-A Science Fair', description: 'Our volcano, plant and water-cycle models.', date: addD(today, -4), sections: [class3a.id],
      status: 'submitted', submittedBy: ct3a.user_id, by: ct3a.user_id, staff: ct3a.id, theme: 'fair', photos: [
        { caption: 'The volcano model', tags: [c3[5].id, c3[6].id] },
        { caption: 'Explaining the water cycle', tags: [hamza] },
        { caption: 'Plant growth chart', tags: [saidNo.id] },
        { caption: 'All the models on display' },
        { caption: 'Judges visiting the stalls' },
      ] });
    await album({ title: 'Class 3-A Picnic at Jallo Park', description: null, date: addD(today, -1), sections: [class3a.id],
      status: 'draft', by: ct3a.user_id, staff: ct3a.id, theme: 'picnic', photos: [
        { caption: 'Lunch under the trees', tags: [c3[7].id, c3[8].id] },
        { caption: 'On the swings' },
      ] });
  }

  // ------------------------------------------------------- Parent-teacher meeting days (Release 2, "advanced PTM")
  // An upcoming Term 1 PTM day for Class 1 and Class 3 with booking open (Hamza booked with two teachers, Zoya not yet);
  // a completed mid-term PTM for Class 3-A with notes shared and ratings; and a draft final-term PTM day.
  {
    const TEACHES = `(sec.class_teacher_id = st.id OR EXISTS (SELECT 1 FROM teacher_assignment ta WHERE ta.section_id = sec.id AND ta.staff_id = st.id
                       AND ta.valid_from <= current_date AND (ta.valid_to IS NULL OR ta.valid_to >= current_date)))`;
    const ptmDay = async ({ title, date, sectionIds, status, opens, closes, instructions }) => {
      const ev = (await one(
        `INSERT INTO ptm_event (tenant_id, title, instructions, event_date, start_time, end_time, slot_minutes, break_start, break_end, mode,
                                booking_opens_at, booking_closes_at, status, published_at, created_by)
         VALUES ($1,$2,$3,$4,'09:00','12:00',10,'10:30','10:50','in_person',$5,$6,$7,CASE WHEN $7 <> 'draft' THEN $5::timestamptz END,$8) RETURNING id`,
        [t, title, instructions ?? null, date, opens, closes, status, adminU])).id;
      for (const s of sectionIds) await q(`INSERT INTO ptm_event_section (tenant_id, event_id, section_id) VALUES ($1,$2,$3)`, [t, ev, s]);
      const teachersOut = {};
      if (status === 'draft') return { id: ev, teachers: teachersOut };
      const staffRows = await q(`SELECT DISTINCT st.id, st.full_name FROM staff st JOIN section sec ON sec.id = ANY($1) WHERE st.status <> 'left' AND ${TEACHES}`, [sectionIds]);
      for (const [i, st] of staffRows.entries()) {
        const pt = (await one(`INSERT INTO ptm_teacher (tenant_id, event_id, staff_id, venue) VALUES ($1,$2,$3,$4) RETURNING id`, [t, ev, st.id, `Room ${101 + i}`])).id;
        const slots = [];
        for (const m of [0, 10, 20, 30, 40, 50, 60, 70, 80, 110, 120, 130, 140, 150, 160, 170]) {
          const hm = `${String(9 + Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
          const s = utc(date, hm);
          slots.push((await one(`INSERT INTO ptm_slot (tenant_id, event_id, ptm_teacher_id, starts_at, ends_at) VALUES ($1,$2,$3,$4::timestamptz,$4::timestamptz + interval '10 minutes') RETURNING id`,
            [t, ev, pt, s])).id);
        }
        teachersOut[st.id] = { id: pt, name: st.full_name, slots };
      }
      return { id: ev, teachers: teachersOut };
    };
    const guardianOf = async sid => (await one(`SELECT guardian_id FROM student_guardian WHERE student_id = $1 AND access_status = 'active' ORDER BY contact_priority LIMIT 1`, [sid])).guardian_id;
    const guardianUser = async gid => (await one(`SELECT user_id FROM guardian WHERE id = $1`, [gid]))?.user_id ?? adminU;
    const bookPtm = async (ev, teacher, slotIdx, sid, extra = {}) => {
      const g = extra.guardian ?? await guardianOf(sid);
      return (await one(
        `INSERT INTO ptm_booking (tenant_id, event_id, slot_id, ptm_teacher_id, student_id, guardian_id, status, source, booked_by, marked_by, marked_at,
                                  notes_staff, notes_shared, action_points, notes_shared_at, booked_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15, now() - interval '3 days') RETURNING id`,
        [t, ev.id, teacher.slots[slotIdx], teacher.id, sid, g, extra.status ?? 'booked', extra.source ?? 'portal',
          extra.source === 'office' ? receptionU : await guardianUser(g), extra.status && extra.status !== 'booked' ? ct3a.user_id : null,
          extra.status && extra.status !== 'booked' ? extra.markedAt : null, extra.notesStaff ?? null, extra.notesShared ?? null, extra.actionPoints ?? null,
          extra.notesShared ? extra.markedAt : null])).id;
    };

    const class1 = sections.filter(s => s.className === 'Class 1').map(s => s.id);
    const class3 = sections.filter(s => s.className === 'Class 3').map(s => s.id);
    let day = addD(today, 6);
    while (dowOf(day) > 5 || holidaysOn(day)) day = addD(day, 1);
    const upcoming = await ptmDay({
      title: 'Term 1 parent-teacher meeting', date: day, sectionIds: [...class1, ...class3], status: 'published',
      opens: utc(addD(today, -2), '09:00'), closes: utc(addD(day, -1), '20:00'),
      instructions: 'Please book a 10-minute time with each teacher and arrive five minutes early. Bring your child\'s diary.',
    });
    const faisalPt = upcoming.teachers[ct3a.id];
    const subj3a = await q(`SELECT DISTINCT ta.staff_id FROM teacher_assignment ta WHERE ta.section_id = $1 AND ta.staff_id <> $2 AND (ta.valid_to IS NULL OR ta.valid_to >= current_date) ORDER BY ta.staff_id`, [class3a.id, ct3a.id]);
    const otherPt = upcoming.teachers[subj3a[0].staff_id];
    await bookPtm(upcoming, faisalPt, 0, hamza, { guardian: demoParent });
    await bookPtm(upcoming, otherPt, 2, hamza, { guardian: demoParent });
    const mates = c3students.filter(s => s.id !== hamza);
    for (const [i, s] of mates.slice(0, 7).entries()) await bookPtm(upcoming, faisalPt, [1, 2, 3, 4, 6, 9, 10][i], s.id, i === 3 ? { source: 'office' } : {});
    for (const [i, s] of mates.slice(0, 4).entries()) await bookPtm(upcoming, otherPt, [4, 5, 7, 8][i], s.id);
    await q(`UPDATE ptm_slot SET blocked = true WHERE id = $1`, [faisalPt.slots[12]]);

    // Completed mid-term PTM (Class 3-A only)
    let past = addD(today, -40);
    while (dowOf(past) > 5 || holidaysOn(past)) past = addD(past, 1);
    const mid = await ptmDay({ title: 'Mid-term parent-teacher meeting', date: past, sectionIds: [class3a.id], status: 'completed',
      opens: utc(addD(past, -7), '09:00'), closes: utc(addD(past, -1), '20:00') });
    const fMid = mid.teachers[ct3a.id], oMid = mid.teachers[subj3a[0].staff_id];
    const doneAt = utc(past, '11:00');
    await bookPtm(mid, fMid, 0, hamza, { guardian: demoParent, status: 'attended', markedAt: doneAt,
      notesStaff: 'Father concerned about screen time at home; agreed to watch reading closely.',
      notesShared: 'Hamza is confident in maths and takes part well in class. His reading speed is below the class average and he sometimes rushes written work.',
      actionPoints: '1. Read aloud for 15 minutes every evening and sign the reading log.\n2. Check the diary daily for spellings.\n3. Review again at the Term 1 PTM.' });
    const hamzaOther = await bookPtm(mid, oMid, 3, hamza, { guardian: demoParent, status: 'attended', markedAt: doneAt,
      notesShared: 'Good effort in class; homework is sometimes incomplete.', actionPoints: 'Finish homework on the day it is set.' });
    await q(`INSERT INTO ptm_feedback (booking_id, tenant_id, guardian_id, rating, comment) VALUES ($1,$2,$3,4,'Helpful, but the teacher was running a little late.')`, [hamzaOther, t, demoParent]);
    for (const [i, s] of mates.slice(0, 9).entries()) {
      const status = i === 2 || i === 6 ? 'no_show' : 'attended';
      const b = await bookPtm(mid, fMid, i + 1, s.id, { status, markedAt: doneAt, notesShared: status === 'attended' ? 'Discussed progress this term and targets for next term.' : null });
      if (status === 'attended' && i % 2 === 0) {
        await q(`INSERT INTO ptm_feedback (booking_id, tenant_id, guardian_id, rating, comment) VALUES ($1,$2,$3,$4,$5)`,
          [b, t, await guardianOf(s.id), [5, 4, 5, 3, 5][i / 2 % 5 | 0], i === 4 ? 'Please send the meeting times a bit earlier next time.' : null]);
      }
    }

    // Draft final-term PTM for Classes 4 and 5
    await ptmDay({ title: 'Final term parent-teacher meeting', date: addD(today, 45), status: 'draft',
      sectionIds: sections.filter(s => ['Class 4', 'Class 5'].includes(s.className)).map(s => s.id),
      opens: utc(addD(today, 35), '09:00'), closes: utc(addD(today, 44), '20:00') });
  }

  // ------------------------------------------------------- Library (SRS 5.14, Release 2)
  // Kiran Shah (Librarian) gets a login; a small catalogue with copies; current, overdue and past loans.
  const librarianU = await user(t, 'Kiran Shah', { email: 'librarian@brightfuture.edu.pk', mobile: '+923001110005', roles: ['librarian'] });
  await q(`UPDATE staff SET user_id = $2 WHERE tenant_id = $1 AND full_name = 'Kiran Shah'`, [t, librarianU]);
  const isbn13 = body => { const d = '978969' + body; const sum = [...d].reduce((n, ch, i) => n + Number(ch) * (i % 2 ? 3 : 1), 0); return d + ((10 - (sum % 10)) % 10); };
  const BOOKS = [
    ['Treasure Island', 'Robert Louis Stevenson', 'Fiction', 'English', 'A-1', 450, 3],
    ["Alice's Adventures in Wonderland", 'Lewis Carroll', 'Fiction', 'English', 'A-1', 400, 2],
    ['The Jungle Book', 'Rudyard Kipling', 'Fiction', 'English', 'A-1', 420, 2],
    ['Black Beauty', 'Anna Sewell', 'Fiction', 'English', 'A-2', 380, 2],
    ['Heidi', 'Johanna Spyri', 'Fiction', 'English', 'A-2', 380, 1],
    ["Gulliver's Travels", 'Jonathan Swift', 'Fiction', 'English', 'A-2', 450, 1],
    ['The Secret Garden', 'Frances Hodgson Burnett', 'Fiction', 'English', 'A-3', 420, 2],
    ['Around the World in Eighty Days', 'Jules Verne', 'Fiction', 'English', 'A-3', 400, 1],
    ["Aesop's Fables", 'Aesop', 'Stories', 'English', 'B-1', 300, 3],
    ['Umro Ayyar ki Kahaniyan', 'Traditional', 'Stories', 'Urdu', 'U-1', 250, 2],
    ['Bang-e-Dra', 'Allama Muhammad Iqbal', 'Poetry', 'Urdu', 'U-2', 600, 1],
    ['Bachon ki Nazmein', 'Sufi Tabassum', 'Poetry', 'Urdu', 'U-2', 280, 2],
    ['Stories of the Prophets', 'Ibn Kathir', 'Islamic Studies', 'English', 'I-1', 900, 2],
    ['Seerat-un-Nabi for Children', 'School Library Edition', 'Islamic Studies', 'Urdu', 'I-1', 500, 2],
    ['Children’s Encyclopedia of Science', 'School Library Edition', 'Reference', 'English', 'R-1', 2500, 1],
    ['Junior English Dictionary', 'School Library Edition', 'Reference', 'English', 'R-1', 1200, 2],
    ['Atlas of Pakistan', 'Survey of Pakistan', 'Reference', 'English', 'R-2', 1500, 1],
    ['My First Book of Plants', 'School Library Edition', 'Science', 'English', 'S-1', 350, 2],
    ['Fun with Numbers', 'School Library Edition', 'Mathematics', 'English', 'M-1', 320, 2],
    ['Computer Basics for Kids', 'School Library Edition', 'Computer', 'English', 'C-1', 550, 1],
    ['Tales from Pakistan', 'School Library Edition', 'Stories', 'English', 'B-2', 350, 2],
    ['Urdu Qaida Aur Kahaniyan', 'School Library Edition', 'Stories', 'Urdu', 'U-1', 200, 2],
  ];
  let acc = 0;
  const copiesByTitle = {};
  for (const [i, [title, author, category, language, rack, price, copies]] of BOOKS.entries()) {
    const bid = (await one(`INSERT INTO library_book (tenant_id, isbn, title, author, category, language, rack, price, published_year, created_by)
                            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
      [t, i === 9 || i === 13 ? null : isbn13(String(100000 + i * 731).slice(0, 6)), title, author, category, language, rack, price, 2010 + (i % 14), librarianU])).id;
    copiesByTitle[title] = [];
    for (let c = 0; c < copies; c++) {
      const cid = (await one(`INSERT INTO library_copy (tenant_id, book_id, accession_no, acquired_on) VALUES ($1,$2,$3,'2025-04-01') RETURNING id`,
        [t, bid, `ACC-${String(++acc).padStart(5, '0')}`])).id;
      copiesByTitle[title].push({ id: cid, book: bid });
    }
  }
  await counter(t, 'library:accession', acc);
  const loan = async (title, copyIdx, who, issued, due, ret = null, fine = null) => {
    const c = copiesByTitle[title][copyIdx];
    const [kind, id] = who;
    const lid = (await one(
      `INSERT INTO library_loan (tenant_id, copy_id, book_id, borrower_kind, student_id, staff_id, issued_on, due_on, returned_on, status, return_condition, issued_by, returned_by,
                                 fine_amount, fine_status, fine_receipt_no, fine_settled_on, fine_settled_by, fine_waive_reason)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) RETURNING id`,
      [t, c.id, c.book, kind, kind === 'student' ? id : null, kind === 'staff' ? id : null, issued, due, ret, ret ? 'returned' : 'issued', ret ? 'ok' : null,
        librarianU, ret ? librarianU : null, fine?.amount ?? 0, fine?.status ?? 'none', fine?.receipt ?? null, fine?.settled ?? null,
        fine && fine.status !== 'due' ? librarianU : null, fine?.reason ?? null])).id;
    if (!ret) await q(`UPDATE library_copy SET status = 'issued' WHERE id = $1`, [c.id]);
    return lid;
  };
  const S = id => ['student', id];
  // Hamza: one book on time, one overdue (blocks a new issue until returned)
  await loan('Treasure Island', 0, S(hamza), addD(today, -10), addD(today, 4));
  await loan('The Jungle Book', 0, S(hamza), addD(today, -20), addD(today, -6));
  // Zoya: a late return with the fine paid, and one returned on time
  await loan('Black Beauty', 0, S(zoya), addD(today, -45), addD(today, -31), addD(today, -27), { amount: 20, status: 'paid', receipt: 'LIB-2026-0001', settled: addD(today, -27) });
  await loan("Aesop's Fables", 0, S(zoya), addD(today, -25), addD(today, -11), addD(today, -12));
  await counter(t, `library:receipt:${today.slice(0, 4)}`, 1);
  // Class 3-A: current loans, an unpaid fine, a waived fine, and returned history for the reports
  const others = c3students.filter(x => x.id !== hamza);
  await loan('Treasure Island', 1, S(others[0].id), addD(today, -3), addD(today, 11));
  await loan('Umro Ayyar ki Kahaniyan', 0, S(others[1].id), addD(today, -16), addD(today, -2));
  await loan("Alice's Adventures in Wonderland", 0, S(others[2].id), addD(today, -30), addD(today, -16), addD(today, -8), { amount: 40, status: 'due' });
  await loan('The Secret Garden', 0, S(others[3].id), addD(today, -40), addD(today, -26), addD(today, -20), { amount: 30, status: 'waived', settled: addD(today, -20), reason: 'Student was ill (leave on record)' });
  const histTitles = ["Aesop's Fables", 'Tales from Pakistan', 'Bachon ki Nazmein', 'My First Book of Plants', 'Fun with Numbers', 'Heidi', 'Treasure Island', 'Urdu Qaida Aur Kahaniyan'];
  for (let i = 0; i < 16; i++) {
    const issued = addD(today, -60 + i * 3);
    await loan(histTitles[i % histTitles.length], histTitles[i % histTitles.length] === 'Treasure Island' ? 2 : 1 % copiesByTitle[histTitles[i % histTitles.length]].length,
      S(others[(i + 4) % others.length].id), issued, addD(issued, 14), addD(issued, 9 + (i % 4)));
  }
  // A teacher's loan (staff borrow for 30 days)
  await loan('Stories of the Prophets', 0, ['staff', teachers[0].id], addD(today, -5), addD(today, 25));

  // ------------------------------------------------------- Inventory (Release 2, separately approved) — store keeper and the school store
  const storeU = await user(t, 'Imran Ali', { email: 'store@brightfuture.edu.pk', mobile: '+923001110007', roles: ['store_keeper'] });
  const storeStaff = (await one(
    `INSERT INTO staff (tenant_id, user_id, campus_id, employee_no, full_name, designation, department, gender, joining_date, qualification)
     VALUES ($1,$2,$3,$4,'Imran Ali','Store Keeper','Administration','male','2024-08-01','B.Com.') RETURNING id`, [t, storeU, main, `EMP-${String(++emp).padStart(4, '0')}`])).id;
  await counter(t, 'employee_no', emp);
  {
    const L = {
      main: (await one(`INSERT INTO inv_location (tenant_id, name, campus_id) VALUES ($1,'Main store',$2) RETURNING id`, [t, main])).id,
      north: (await one(`INSERT INTO inv_location (tenant_id, name, campus_id) VALUES ($1,'North Campus store',$2) RETURNING id`, [t, north])).id,
    };
    const SUP = {};
    for (const [k, name, person, phone, address, ntn] of [
      ['noor', 'Al-Noor Stationers', 'Shahid Mehmood', '+92 42 3723 1100', 'Urdu Bazaar, Lahore', '3520112-4'],
      ['clean', 'CleanPro Supplies', 'Asma Tariq', '+92 300 8456712', 'Township, Lahore', null],
      ['sci', 'Scientific Traders', 'Naveed Akram', '+92 42 3631 4422', 'Nisbat Road, Lahore', '1234567-8'],
      ['sport', 'Sports Point', 'Waqas Butt', '+92 321 4567890', 'Liberty Market, Lahore', null]]) {
      SUP[k] = (await one(`INSERT INTO inv_supplier (tenant_id, name, contact_person, phone, address, ntn) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`, [t, name, person, phone, address, ntn])).id;
    }
    const I = {};
    for (const [code, name, category, unit, reorder] of [
      ['STA-001', 'Whiteboard marker (box of 10)', 'Stationery', 'box', 10], ['STA-002', 'A4 paper (500 sheets)', 'Stationery', 'ream', 20],
      ['STA-003', 'Dustless chalk (box of 100)', 'Stationery', 'box', 5], ['STA-004', 'Attendance register', 'Stationery', 'pcs', 5],
      ['STA-005', 'Ball pens (box of 50)', 'Stationery', 'box', 4], ['STA-006', 'Stapler pins (box)', 'Stationery', 'box', 10],
      ['STA-007', 'Glue stick', 'Stationery', 'pcs', 20], ['PRN-001', 'Printer toner HP 85A', 'Printing', 'pcs', 2],
      ['CLN-001', 'Floor cleaner', 'Cleaning', 'litre', 10], ['CLN-002', 'Liquid hand wash', 'Cleaning', 'litre', 5],
      ['CLN-003', 'Tissue rolls (pack of 12)', 'Cleaning', 'packet', 6], ['LAB-001', 'Test tubes (pack of 12)', 'Science lab', 'pack', 3],
      ['LAB-002', 'Litmus paper (pack)', 'Science lab', 'pack', 5], ['SPT-001', 'Football (size 5)', 'Sports', 'pcs', 2],
      ['SPT-002', 'Cricket tape ball', 'Sports', 'pcs', 12], ['ART-001', 'Chart paper', 'Art & craft', 'sheet', 50],
      ['FAD-001', 'Bandage roll', 'First aid', 'pcs', 10], ['FAD-002', 'Antiseptic liquid (500 ml)', 'First aid', 'bottle', 3]]) {
      I[code] = (await one(`INSERT INTO inv_item (tenant_id, code, name, category, unit, reorder_level) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`, [t, code, name, category, unit, reorder])).id;
    }
    const stock = {};   // `${item}|${loc}` → { qty, avg }
    const r4 = n => Math.round(n * 10000) / 10000;
    const mv = async (code, loc, qty, kind, at, o = {}) => {
      const k = `${I[code]}|${loc}`, s = (stock[k] ??= { qty: 0, avg: 0 });
      let unit = s.avg;
      const after = Math.round((s.qty + qty) * 100) / 100;
      if (after < 0) throw new Error(`seed inventory below zero: ${code}`);
      if (qty > 0 && o.cost != null) { unit = o.cost; s.avg = r4((s.qty * s.avg + qty * unit) / after); }
      s.qty = after;
      await q(`INSERT INTO inv_movement (tenant_id, item_id, location_id, kind, qty, unit_cost, value, balance_after, receipt_id, requisition_id, issued_to_staff_id, department, transfer_id, reason, created_by, created_at)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
        [t, I[code], loc, kind, qty, unit, Math.round(qty * unit * 100) / 100, after, o.receipt ?? null, o.req ?? null, o.staff ?? null, o.dept ?? null, o.transfer ?? null, o.reason ?? null, o.by ?? storeU, at]);
      return unit;
    };
    let grn = 0;
    const receive = async (sup, loc, on, invoice, lines) => {
      const total = lines.reduce((n, [, qn, c]) => n + qn * c, 0);
      const r = (await one(`INSERT INTO inv_receipt (tenant_id, receipt_no, supplier_id, location_id, received_on, invoice_no, total, created_by, created_at)
                            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`, [t, `GRN-2026-${String(++grn).padStart(4, '0')}`, SUP[sup], loc, on, invoice, total, storeU, utc(on, '11:00')])).id;
      for (const [code, qn, c] of lines) await mv(code, loc, qn, 'receive', utc(on, '11:00'), { cost: c, receipt: r });
    };
    await receive('noor', L.main, '2026-09-02', 'AN-7781', [['STA-001', 40, 850], ['STA-002', 60, 1650], ['STA-003', 20, 420], ['STA-004', 30, 380], ['STA-005', 10, 1250],
      ['STA-006', 25, 90], ['STA-007', 60, 75], ['ART-001', 300, 18]]);
    await receive('clean', L.main, '2026-09-05', 'CP-2210', [['CLN-001', 40, 320], ['CLN-002', 20, 450], ['CLN-003', 15, 980]]);
    await receive('sci', L.main, '2026-09-10', 'ST-0915', [['LAB-001', 8, 450], ['LAB-002', 12, 160], ['FAD-001', 30, 60], ['FAD-002', 8, 390], ['PRN-001', 4, 6800]]);
    await receive('sport', L.main, '2026-09-12', null, [['SPT-001', 6, 2400], ['SPT-002', 36, 120]]);
    await receive('noor', L.main, '2026-11-03', 'AN-8120', [['STA-001', 20, 900], ['STA-002', 40, 1700]]);   // prices up: average moves
    // Transfer to the North Campus store
    const tid = crypto.randomUUID();
    for (const [code, qn] of [['STA-001', 12], ['STA-002', 20], ['STA-003', 6], ['CLN-001', 10]]) {
      const c = await mv(code, L.main, -qn, 'transfer', utc('2026-09-15', '09:30'), { transfer: tid, reason: 'Start of term stock for North Campus' });
      await mv(code, L.north, qn, 'transfer', utc('2026-09-15', '09:30'), { transfer: tid, cost: c, reason: 'Start of term stock for North Campus' });
    }
    // Requisitions and issues over the term
    let reqN = 0;
    const T = name => teachers.find(x => x.name === name).id;
    const userOf = async staffId => (await one(`SELECT user_id FROM staff WHERE id = $1`, [staffId])).user_id;
    const deptOf = async staffId => (await one(`SELECT department FROM staff WHERE id = $1`, [staffId])).department;
    const requisition = async (staffId, purpose, on, status, lines, o = {}) => {
      const u = await userOf(staffId);
      const est = lines.reduce((n, [code, qn]) => n + qn * (stock[`${I[code]}|${L.main}`]?.avg ?? 0), 0);
      const r = (await one(
        `INSERT INTO inv_requisition (tenant_id, req_no, requested_by, staff_id, location_id, purpose, needed_by, status, needs_approval, est_value, decided_by, decided_at, decision_note, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$14) RETURNING id`,
        [t, `REQ-2026-${String(++reqN).padStart(4, '0')}`, u, staffId, L.main, purpose, o.neededBy ?? null, status, est > 5000, Math.round(est * 100) / 100,
          o.decidedBy ?? null, o.decidedBy ? utc(on, '12:00') : null, o.note ?? null, utc(on, '09:00')])).id;
      for (const [code, qn, issued = 0] of lines) {
        await q(`INSERT INTO inv_requisition_line (tenant_id, requisition_id, item_id, qty_requested, qty_approved, qty_issued) VALUES ($1,$2,$3,$4,$5,$6)`,
          [t, r, I[code], qn, ['pending', 'rejected'].includes(status) ? null : qn, issued]);
        if (issued) await mv(code, L.main, -issued, 'issue', utc(on, '13:00'), { req: r, staff: staffId, dept: await deptOf(staffId) });
      }
      return r;
    };
    // History: issued requests and counter issues through the term
    const months = ['2026-09-08', '2026-09-22', '2026-10-06', '2026-10-20', '2026-11-04', '2026-11-18'];
    for (const [i, d] of months.entries()) {
      const who = teachers[(i * 3) % teachers.length].id;
      await requisition(who, 'Markers and registers for my classes', d, 'issued', [['STA-001', 2, 2], ['STA-004', 1, 1], ['STA-007', 4, 4]]);
      await mv('STA-002', L.main, -6, 'issue', utc(addD(d, 1), '10:00'), { dept: 'Administration', reason: 'Office printing' });
      if (i % 3 === 2) await mv('PRN-001', L.main, -1, 'issue', utc(addD(d, 1), '10:05'), { dept: 'Administration', reason: 'Office printer' });
      await mv('CLN-001', L.main, -4, 'issue', utc(addD(d, 2), '08:30'), { dept: 'Maintenance', reason: 'Cleaning staff' });
      await mv('CLN-002', L.main, -3, 'issue', utc(addD(d, 2), '08:35'), { dept: 'Maintenance', reason: 'Washrooms' });
      await mv('CLN-003', L.main, -2, 'issue', utc(addD(d, 2), '08:40'), { dept: 'Maintenance', reason: 'Washrooms' });
    }
    await requisition(T('Amna Javed'), 'Science practicals for Class 7', '2026-10-01', 'issued', [['LAB-001', 4, 4], ['LAB-002', 6, 6]]);
    await requisition(T('Zahid Hussain'), 'Inter-house football match', '2026-10-12', 'issued', [['SPT-001', 2, 2], ['SPT-002', 12, 12]]);
    await mv('STA-001', L.main, -2, 'issue', utc('2026-11-25', '10:00'), { staff: T('Usman Tariq'), dept: 'Teaching', reason: 'Exam invigilation' });
    await mv('ART-001', L.main, -120, 'issue', utc('2026-11-10', '10:00'), { dept: 'Teaching', reason: 'Science fair charts' });
    await mv('FAD-001', L.main, -22, 'issue', utc('2026-11-12', '10:00'), { dept: 'Administration', reason: 'First aid boxes refilled' });
    await mv('FAD-002', L.main, -3, 'issue', utc('2026-11-12', '10:05'), { dept: 'Administration', reason: 'First aid boxes refilled' });
    // A return and an adjustment after the count
    await mv('SPT-002', L.main, 3, 'return', utc('2026-10-15', '12:00'), { staff: T('Zahid Hussain'), dept: 'Teaching', reason: 'Not used in the match' });
    await mv('LAB-001', L.main, -1, 'adjust', utc('2026-11-28', '15:00'), { reason: 'Broken in the lab (stock count 28 Nov)' });
    // Open requests: one waiting for the Principal (above Rs 5,000), one approved waiting for the store, one rejected
    await requisition(T('Amna Javed'), 'Class 8 chemistry practical exam', addD(today, -1), 'pending', [['LAB-001', 8], ['LAB-002', 10]], { neededBy: addD(today, 6) });
    await requisition(T('Sana Malik'), 'Chart paper and markers for the class display board', addD(today, -2), 'approved', [['ART-001', 30], ['STA-001', 2], ['STA-007', 6]]);
    await requisition(T('Rabia Iqbal'), 'New footballs for the PE period', addD(today, -12), 'rejected', [['SPT-001', 4]], { decidedBy: principalU, note: 'Two footballs were issued last month; use those first.' });
    for (const [k, s] of Object.entries(stock)) {
      const [item, loc] = k.split('|');
      await q(`INSERT INTO inv_stock (tenant_id, item_id, location_id, qty, avg_cost) VALUES ($1,$2,$3,$4,$5)`, [t, item, loc, s.qty, s.avg]);
    }
    await counter(t, 'inv_grn_2026', grn);
    await counter(t, 'inv_req_2026', reqN);
  }

  // ------------------------------------------------------- Payroll (Release 2, separately approved)
  {
    const HEADS = [['BASIC', 'Basic pay', 'earning', true, 1], ['HOUSE_RENT', 'House rent allowance', 'earning', false, 10],
      ['CONVEYANCE', 'Conveyance allowance', 'earning', false, 11], ['MEDICAL', 'Medical allowance', 'earning', false, 12], ['BONUS', 'Bonus / arrears', 'earning', false, 30],
      ['ABSENCE', 'Unpaid absence', 'deduction', true, 60], ['EOBI', 'EOBI contribution', 'deduction', false, 61], ['PROVIDENT', 'Provident fund', 'deduction', false, 62],
      ['INCOME_TAX', 'Income tax', 'deduction', false, 63], ['ADVANCE', 'Advance recovery', 'deduction', true, 70], ['OTHER_DED', 'Other deduction', 'deduction', false, 80]];
    const HD = {};
    for (const [code, name, kind, system, sort] of HEADS) {
      HD[code] = { id: (await one(`INSERT INTO pay_head (tenant_id, code, name, kind, system, sort_order) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`, [t, code, name, kind, system, sort])).id, kind };
    }
    const BASIC = { 'Principal': 180000, 'School Coordinator': 120000, 'Accountant': 85000, 'Admissions Officer': 60000, 'Senior Teacher': 75000,
      'Subject Teacher': 55000, 'Office Assistant': 35000, 'Librarian': 45000, 'Transport Manager': 50000, 'Store Keeper': 42000 };
    const TAX = { 'Principal': 14500, 'School Coordinator': 6200, 'Accountant': 1800, 'Senior Teacher': 950 };
    const BANKS = ['Meezan Bank', 'HBL', 'Allied Bank', 'Bank Alfalah'];
    const r2 = n => Math.round(n * 100) / 100;
    const staffAll = await q(`SELECT id, employee_no, full_name, designation, user_id FROM staff WHERE tenant_id = $1 AND status <> 'left' ORDER BY employee_no`, [t]);
    const structures = {};   // staff id → [{ id, from, basic, lines, method, last4 }]
    const addStructure = async (st, from, basic, note = null) => {
      const lines = [[HD.HOUSE_RENT, null, 40], [HD.CONVEYANCE, basic >= 100000 ? 10000 : 5000, null], [HD.MEDICAL, 3000, null], [HD.EOBI, 370, null]];
      if (basic >= 55000) lines.push([HD.PROVIDENT, null, 5]);
      if (TAX[st.designation]) lines.push([HD.INCOME_TAX, TAX[st.designation], null]);
      const cash = st.designation === 'Office Assistant';
      const n = Number(st.employee_no.slice(4));
      const acct = `PK${String(10 + n).padStart(2, '0')}MEZN00${String(1000_0000_0000 + n * 7919).padStart(14, '0')}`;
      const s = (await one(
        `INSERT INTO salary_structure (tenant_id, staff_id, effective_from, basic, payment_method, bank_name, account_title, account_no, account_last4, note, created_by, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
        [t, st.id, from, basic, cash ? 'cash' : 'bank', cash ? null : BANKS[n % BANKS.length], cash ? null : st.full_name, cash ? null : encrypt(acct), cash ? null : acct.slice(-4),
          note, accountantU, utc(addD(from, -5), '11:00')])).id;
      for (const [h, amount, percent] of lines) await q(`INSERT INTO salary_structure_line (tenant_id, structure_id, head_id, amount, percent) VALUES ($1,$2,$3,$4,$5)`, [t, s, h.id, amount, percent]);
      (structures[st.id] ??= []).push({ id: s, from, basic, lines, method: cash ? 'cash' : 'bank', last4: cash ? null : acct.slice(-4) });
    };
    for (const st of staffAll) await addStructure(st, '2026-04-01', BASIC[st.designation] ?? 50000, 'Salary for session 2026-27');
    // Usman Tariq got a raise from October (salary history)
    const usman = staffAll.find(s => s.full_name === 'Usman Tariq');
    await addStructure(usman, '2026-10-01', 62000, 'Annual increment');
    // Advances: one being recovered (Usman), one fully recovered (Hira)
    const hira = staffAll.find(s => s.full_name === 'Hira Malik');
    const advU = (await one(`INSERT INTO salary_advance (tenant_id, staff_id, amount, instalment, given_on, start_month, reason, created_by, created_at)
      VALUES ($1,$2,30000,10000,'2026-10-20','2026-10-01','Medical treatment for his mother',$3,$4) RETURNING id`, [t, usman.id, accountantU, utc('2026-10-20', '10:00')])).id;
    const advH = (await one(`INSERT INTO salary_advance (tenant_id, staff_id, amount, instalment, given_on, start_month, reason, created_by, created_at)
      VALUES ($1,$2,12000,6000,'2026-09-15','2026-10-01','House shifting',$3,$4) RETURNING id`, [t, hira.id, accountantU, utc('2026-09-15', '10:00')])).id;
    const advances = [{ id: advU, staff: usman.id, amount: 30000, instalment: 10000, recovered: 0 }, { id: advH, staff: hira.id, amount: 12000, instalment: 6000, recovered: 0 }];
    // October and November are paid (prepared by the accountant, approved and paid by the principal); December is not prepared yet.
    const faisalSt = staffAll.find(s => s.full_name === 'Faisal Mirza');
    for (const [ym, dim, paidOn] of [['2026-10', 31, '2026-10-31'], ['2026-11', 30, '2026-11-30']]) {
      const end = `${ym}-${dim}`;
      const run = (await one(`INSERT INTO payroll_run (tenant_id, month, status, prepared_by, prepared_at, approved_by, approved_at, paid_by, paid_at, payment_date, payment_ref)
        VALUES ($1,$2,'paid',$3,$4,$5,$6,$5,$7,$8,$9) RETURNING id`,
        [t, `${ym}-01`, accountantU, utc(addD(paidOn, -3), '10:00'), principalU, utc(addD(paidOn, -2), '12:00'), utc(paidOn, '11:00'), paidOn, `MEZN-BULK-${ym.replace('-', '')}`])).id;
      let seq = 0;
      for (const st of staffAll) {
        const ss = structures[st.id].filter(s => s.from <= end).at(-1);
        const slip = (await one(`INSERT INTO payslip (tenant_id, run_id, staff_id, structure_id, slip_no, days_in_month, days_payable, payment_method, account_last4)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`, [t, run, st.id, ss.id, `PAY-${ym.replace('-', '')}-${String(++seq).padStart(4, '0')}`, dim, dim, ss.method, ss.last4])).id;
        const add = (h, amount, source, note = null, adv = null, by = null) =>
          q(`INSERT INTO payslip_line (tenant_id, payslip_id, head_id, kind, amount, source, note, advance_id, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
            [t, slip, h.id, h.kind, r2(amount), source, note, adv, by]);
        await add(HD.BASIC, ss.basic, 'structure');
        for (const [h, amount, percent] of ss.lines) await add(h, amount ?? ss.basic * percent / 100, 'structure', percent ? `${percent}% of basic` : null);
        for (const ad of advances.filter(x => x.staff === st.id && x.recovered < x.amount)) {
          const left = ad.amount - ad.recovered, take = Math.min(ad.instalment, left);
          await add(HD.ADVANCE, take, 'advance', `Balance before this month Rs ${left.toLocaleString('en-PK')}`, ad.id);
          ad.recovered += take;
        }
        if (ym === '2026-11' && st.id === faisalSt.id) await add(HD.BONUS, 5000, 'adjustment', 'Annual sports day duty', null, accountantU);
        await q(`UPDATE payslip p SET gross = x.e, deductions = x.d, net = x.e - x.d FROM (SELECT coalesce(sum(amount) FILTER (WHERE kind = 'earning'), 0) AS e,
                   coalesce(sum(amount) FILTER (WHERE kind = 'deduction'), 0) AS d FROM payslip_line WHERE payslip_id = $1) x WHERE p.id = $1`, [slip]);
      }
    }
    for (const ad of advances) await q(`UPDATE salary_advance SET recovered = $2::numeric, status = CASE WHEN $2::numeric >= amount THEN 'recovered' ELSE 'active' END WHERE id = $1`, [ad.id, ad.recovered]);
  }

  // ------------------------------------------------------- Books & notes (digital library teachers share)
  {
    const makePdf = (title, by, kind, lines) => new Promise((res, rej) => {
      const d = new PDFDocument({ size: 'A4', margin: 56, info: { Title: title, Author: by } });
      const chunks = [];
      d.on('data', c => chunks.push(c)); d.on('end', () => res(Buffer.concat(chunks))); d.on('error', rej);
      d.fontSize(9).fillColor('#146F6F').text(`BRIGHT FUTURE SCHOOL  ·  ${kind.toUpperCase()}`);
      d.moveDown(0.6).fontSize(20).fillColor('#14202E').text(title);
      d.moveDown(0.3).fontSize(10).fillColor('#5B6B7D').text(`Shared by ${by}`);
      d.moveDown(1.2).fontSize(12).fillColor('#14202E');
      for (const l of lines) l.startsWith('# ') ? d.moveDown(0.4).fontSize(14).text(l.slice(2)).fontSize(12).moveDown(0.2) : d.text(l, { paragraphGap: 6 });
      d.end();
    });
    const uid = async name => (await one(`SELECT user_id FROM staff WHERE tenant_id = $1 AND full_name = $2`, [t, name])).user_id;
    const RES = [
      { by: 'Usman Tariq', kind: 'notes', title: 'Fractions — Chapter 3 notes', subject: 'MATH', cls: 'Class 3', days: 2, dl: 14,
        description: 'Short notes with solved examples: proper and improper fractions, equivalent fractions and adding like fractions.',
        lines: ['# What is a fraction?', 'A fraction shows a part of a whole. In 3/4 the top number (numerator) tells how many parts we take; the bottom number (denominator) tells how many equal parts the whole has.',
          '# Equivalent fractions', 'Multiply or divide the top and bottom by the same number: 1/2 = 2/4 = 3/6.',
          '# Adding like fractions', 'Add the numerators and keep the denominator: 2/7 + 3/7 = 5/7.', '# Practice', '1) 1/5 + 2/5   2) 3/8 + 4/8   3) Write two fractions equal to 2/3.'] },
      { by: 'Amna Javed', kind: 'worksheet', title: 'Plants and their parts — worksheet', subject: 'SCI', cls: 'Class 1', days: 4, dl: 9,
        description: 'Label the parts of a plant and match each part with its job. One page, can be printed.',
        lines: ['# Label the plant', 'Roots · Stem · Leaves · Flower · Fruit', '# Match the part with its job', 'Roots — take in water from the soil', 'Leaves — make food for the plant', 'Stem — holds the plant up',
          '# Draw', 'Draw your favourite flower and colour it.'] },
      { by: 'Rabia Iqbal', kind: 'book', title: 'Easy English Grammar — Tenses', author: 'English Department, Bright Future School', subject: 'ENG', cls: null, days: 9, dl: 31,
        description: 'A small handbook on the present, past and future tenses with simple examples for every class.',
        lines: ['# Present simple', 'I play. She plays. We use it for habits and facts.', '# Past simple', 'I played. They went. We use it for finished actions.',
          '# Future simple', 'I will play. It will rain. We use it for plans and predictions.', '# Exercise', 'Put the verb in the right tense: Yesterday we (go) to the park.'] },
      { by: 'Nadia Siddiqui', kind: 'past_paper', title: 'Urdu — first term paper 2025', subject: 'URD', cls: 'Class 5', days: 12, dl: 22,
        description: 'Last year\'s first term Urdu paper with the marking scheme on the last page.',
        lines: ['# Section A — Reading (20 marks)', 'Read the passage and answer the questions.', '# Section B — Grammar (15 marks)', 'Nouns, pronouns and the use of tenses.',
          '# Section C — Writing (15 marks)', 'Write a letter or an essay (about 120 words).', '# Marking scheme', 'Reading 20 · Grammar 15 · Writing 15 · Total 50'] },
      { by: 'Sana Malik', kind: 'notes', title: 'Kalimas and short duas', subject: 'ISL', cls: 'Class 2', days: 15, dl: 18,
        description: 'Notes for learning the first four Kalimas and daily duas, with meanings in simple English.',
        lines: ['# The first Kalima', 'Meaning: There is no god but Allah, Muhammad is the Messenger of Allah.', '# Daily duas', 'Before eating · After eating · Before sleeping · When leaving home',
          '# Tip for parents', 'Practise one dua a day at home and ask your child its meaning.'] },
      { by: 'Kamran Akhtar', kind: 'worksheet', title: 'Map work — provinces of Pakistan', subject: 'SST', cls: 'Class 4', days: 20, dl: 7,
        description: 'Blank map practice: mark the provinces, their capitals and two major rivers.',
        lines: ['# Mark on the map', 'Punjab — Lahore · Sindh — Karachi · Khyber Pakhtunkhwa — Peshawar · Balochistan — Quetta', '# Rivers', 'Show the Indus and the Jhelum.',
          '# Questions', 'Which province is the largest by area? Which city is the federal capital?'] },
    ];
    for (const [i, r] of RES.entries()) {
      const by = await uid(r.by);
      const buf = await makePdf(r.title, r.by, r.kind.replace('_', ' '), r.lines);
      const fid = crypto.randomUUID();
      writeFileSync(join(STORAGE, t, fid), buf);
      const fileName = `${r.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}.pdf`;
      await q(`INSERT INTO stored_file (id, tenant_id, storage_key, file_name, mime_type, size_bytes, sha256, uploaded_by, classification, scan_status)
               VALUES ($1,$2,$3,$4,'application/pdf',$5,$6,$7,'confidential','clean')`,
        [fid, t, `${t}/${fid}`, fileName, buf.length, crypto.createHash('sha256').update(buf).digest('hex'), by]);
      await q(`INSERT INTO teaching_resource (tenant_id, kind, title, author, description, subject_id, class_name, file_id, uploaded_by, download_count, created_at, updated_at)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, now() - make_interval(days => $11::int, hours => $12::int), now() - make_interval(days => $11::int, hours => $12::int))`,
        [t, r.kind, r.title, r.author ?? null, r.description, subj[r.subject], r.cls, fid, by, r.dl, r.days, i]);
    }
  }

  // ------------------------------------------------------- Green Valley School
  const g = (await one(`INSERT INTO tenant (code, name, settings) VALUES ('gvschool', 'Green Valley School', $1) RETURNING id`, [settings('GV')])).id;
  const gc = (await one(`INSERT INTO campus (tenant_id, name) VALUES ($1,'Main Campus') RETURNING id`, [g])).id;
  const gs = (await one(`INSERT INTO academic_session (tenant_id, name, starts_on, ends_on, is_active) VALUES ($1,'2026-27','2026-04-01','2027-03-31',true) RETURNING id`, [g])).id;
  await user(g, 'Farah Naz', { email: 'admin@greenvalley.edu.pk', mobile: '+923009990001', roles: ['school_admin'] });
  const gcls = (await one(`INSERT INTO school_class (tenant_id, campus_id, name, sort_order) VALUES ($1,$2,'Class 1',1) RETURNING id`, [g, gc])).id;
  const gsec = (await one(`INSERT INTO section (tenant_id, class_id, session_id, name) VALUES ($1,$2,$3,'A') RETURNING id`, [g, gcls, gs])).id;
  for (const [i, name] of ['Areeb Khan', 'Laiba Ahmed', 'Saad Malik'].entries()) {
    const st = (await one(`INSERT INTO student (tenant_id, gr_no, full_name, date_of_birth, gender) VALUES ($1,$2,$3,'2019-05-0${i + 1}',$4) RETURNING id`,
      [g, `GV-${i + 1}`, name, i === 1 ? 'female' : 'male'])).id;
    await q(`INSERT INTO enrolment (tenant_id, student_id, session_id, section_id, roll_no, valid_from) VALUES ($1,$2,$3,$4,$5,'2026-04-01')`, [g, st, gs, gsec, String(i + 1)]);
  }

  // Green Valley's teachers and city (for the Super Admin panel's numbers)
  await q(`UPDATE tenant SET settings = jsonb_set(settings, '{profile}', $2::jsonb) WHERE id = $1`,
    [g, JSON.stringify({ address: 'Street 7, F-10/2', city: 'Islamabad', phone: '+92 51 2290 0000', email: 'office@greenvalley.edu.pk', website: '' })]);
  for (const [i, [name, gender]] of [['Mariam Aslam', 'female'], ['Hassan Raza', 'male']].entries()) {
    const uid = await user(g, name, { email: `${name.split(' ')[0].toLowerCase()}@greenvalley.edu.pk`, mobile: `+92300999${String(i + 11).padStart(4, '0')}`, roles: ['teacher'] });
    await q(`INSERT INTO staff (tenant_id, user_id, campus_id, employee_no, full_name, designation, department, gender, joining_date) VALUES ($1,$2,$3,$4,$5,'Class Teacher','Teaching',$6,'2024-04-01')`,
      [g, uid, gc, `GV-EMP-${i + 1}`, name, gender]);
  }

  // ------------------------------------------------------- two more schools on the platform (Super Admin panel demo)
  const smallSchool = async o => {
    const id = (await one(`INSERT INTO tenant (code, name, status, settings, created_at) VALUES ($1,$2,$3,$4, now() - make_interval(days => $5::int)) RETURNING id`,
      [o.code, o.name, o.status ?? 'active', JSON.stringify({ ...JSON.parse(settings(o.prefix)), profile: o.profile, ...(o.statusReason ? { platform: { statusReason: o.statusReason, statusChangedAt: new Date().toISOString() } } : {}) }), o.age])).id;
    const ses = (await one(`INSERT INTO academic_session (tenant_id, name, starts_on, ends_on, is_active) VALUES ($1,'2026-27','2026-04-01','2027-03-31',true) RETURNING id`, [id])).id;
    let empNo = 0, gr = 0;
    for (const [ci, camp] of o.campuses.entries()) {
      const cid = (await one(`INSERT INTO campus (tenant_id, name, address) VALUES ($1,$2,$3) RETURNING id`, [id, camp.name, camp.address])).id;
      for (const [ti, [name, gender]] of camp.teachers.entries()) {
        const uid = await user(id, name, { email: `${name.split(' ')[0].toLowerCase()}.${o.code}@example.pk`, mobile: `+9230088${String(o.n * 100 + ci * 10 + ti).padStart(5, '0')}`, roles: ['teacher'] });
        await q(`INSERT INTO staff (tenant_id, user_id, campus_id, employee_no, full_name, designation, department, gender, joining_date) VALUES ($1,$2,$3,$4,$5,'Subject Teacher','Teaching',$6,'2023-08-01')`,
          [id, uid, cid, `${o.prefix}-EMP-${++empNo}`, name, gender]);
      }
      for (const [k, [cls, kids]] of camp.classes.entries()) {
        const clsId = (await one(`INSERT INTO school_class (tenant_id, campus_id, name, sort_order) VALUES ($1,$2,$3,$4) RETURNING id`, [id, cid, cls, k + 1])).id;
        const sec = (await one(`INSERT INTO section (tenant_id, class_id, session_id, name) VALUES ($1,$2,$3,'A') RETURNING id`, [id, clsId, ses])).id;
        for (const [r, [kid, gender]] of kids.entries()) {
          const st = (await one(`INSERT INTO student (tenant_id, gr_no, full_name, date_of_birth, gender) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
            [id, `${o.prefix}-${++gr}`, kid, `201${7 - k}-0${(r % 9) + 1}-1${r % 9}`, gender])).id;
          await q(`INSERT INTO enrolment (tenant_id, student_id, session_id, section_id, roll_no, valid_from) VALUES ($1,$2,$3,$4,$5,'2026-04-01')`, [id, st, ses, sec, String(r + 1)]);
        }
      }
    }
    await user(id, o.admin[0], { email: o.admin[1], mobile: o.admin[2], roles: ['school_admin'] });
    return id;
  };
  const kid = (names, gender) => names.map(n => [n, gender]);
  await smallSchool({ n: 1, code: 'sunrise', name: 'Sunrise Grammar School', prefix: 'SG', age: 45,
    profile: { address: 'Plot 22, Block 13-D, Gulshan-e-Iqbal', city: 'Karachi', phone: '+92 21 3480 0000', email: 'office@sunrise.example.pk', website: '' },
    admin: ['Tahira Qureshi', 'admin@sunrise.example.pk', '+923008800001'],
    campuses: [
      { name: 'Gulshan Campus', address: 'Block 13-D, Gulshan-e-Iqbal', teachers: [['Fozia Khan', 'female'], ['Imran Siddiqui', 'male'], ['Rubina Ali', 'female']],
        classes: [['Class 1', [...kid(['Ali Raza', 'Hamid Khan', 'Bilal Ahmed'], 'male'), ...kid(['Sara Ali', 'Zoya Khan'], 'female')]],
                  ['Class 2', [...kid(['Umar Farooq', 'Talha Aziz'], 'male'), ...kid(['Hira Noor', 'Iqra Shah', 'Aiman Raza'], 'female')]]] },
      { name: 'Johar Campus', address: 'Block 9, Gulistan-e-Johar', teachers: [['Naveed Akram', 'male']],
        classes: [['Class 1', [...kid(['Ahsan Ali', 'Saad Butt'], 'male'), ...kid(['Maha Javed'], 'female')]]] },
    ] });
  await smallSchool({ n: 2, code: 'citymodel', name: 'City Model School', prefix: 'CM', age: 120, status: 'suspended',
    statusReason: 'Platform subscription not renewed since October. Reactivate once payment is received.',
    profile: { address: 'Main Bosan Road', city: 'Multan', phone: '+92 61 4500 000', email: 'info@citymodel.example.pk', website: '' },
    admin: ['Shahid Mehmood', 'admin@citymodel.example.pk', '+923008800002'],
    campuses: [{ name: 'Main Campus', address: 'Main Bosan Road', teachers: [['Asma Gul', 'female'], ['Waqas Haider', 'male']],
      classes: [['Class 3', [...kid(['Junaid Iqbal', 'Rizwan Ali'], 'male'), ...kid(['Amna Bibi', 'Sadia Noor', 'Kinza Malik'], 'female')]]] }] });

  await client.query('COMMIT');
  const counts = await one(`SELECT (SELECT count(*) FROM student) AS students, (SELECT count(*) FROM guardian) AS guardians, (SELECT count(*) FROM staff) AS staff, (SELECT count(*) FROM app_user) AS users`);
  console.log(`Seeded: ${counts.students} students, ${counts.guardians} guardians, ${counts.staff} staff, ${counts.users} user accounts.`);
  console.log(`Demo password for every account: ${DEMO_PASSWORD}`);
} catch (e) {
  await client.query('ROLLBACK');
  throw e;
} finally {
  await client.end();
}
