#!/usr/bin/env node
// Creates (or repairs) the three accounts the frontend's sign-in journey
// suite (seeds-frontend/tests-uat) signs in with: a family, a tutor and an
// admin, plus an active enrolment linking the family to the tutor so both
// portals have something real to show.
//
// Safe to run again: each step finds what already exists and only fills in
// what's missing, and passwords are reset to the ones given.
//
// Nothing is written without --yes. Without it the script prints what it
// would do. Point it at a staging project if you have one; against
// production these are real accounts, so give them addresses you control
// and names that are obviously test accounts.
//
//   SUPABASE_URL=… SUPABASE_SERVICE_KEY=… \
//   UAT_FAMILY_EMAIL=… UAT_FAMILY_PASSWORD=… \
//   UAT_TUTOR_EMAIL=…  UAT_TUTOR_PASSWORD=… \
//   UAT_ADMIN_EMAIL=…  UAT_ADMIN_PASSWORD=… \
//   node scripts/seed-uat-accounts.js [--yes]
//
// Credentials only ever come from the environment; never commit them.
const { supabaseRequest, supabaseAdminRequest, dbGet } = require('../lib/db');

const WRITE = process.argv.includes('--yes');

const ACCOUNTS = [
  { role: 'tutor', env: 'TUTOR', fullName: 'UAT Tutor', tutorName: 'UAT Tutor', subjects: 'Mathematics' },
  { role: 'student', env: 'FAMILY', fullName: 'UAT Family', studentName: 'UAT Student' },
  { role: 'admin', env: 'ADMIN', fullName: 'UAT Admin' },
];

function need(name) {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set`);
  return v;
}

async function json(res) {
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.msg || body.message || JSON.stringify(body));
  return body;
}

function say(msg) { console.log(`${WRITE ? '' : '[dry run] '}${msg}`); }

async function ensureUser({ email, password, fullName }) {
  const existing = await dbGet(`/profiles?email=eq.${encodeURIComponent(email)}&select=id&limit=1`);
  if (existing.length) {
    say(`${email}: account exists, resetting its password`);
    if (WRITE) {
      await json(await supabaseAdminRequest(`/auth/v1/admin/users/${existing[0].id}`, {
        method: 'PUT', body: JSON.stringify({ password, email_confirm: true }),
      }));
    }
    return existing[0].id;
  }
  say(`${email}: creating account`);
  if (!WRITE) return null;
  const user = await json(await supabaseAdminRequest('/auth/v1/admin/users', {
    method: 'POST',
    body: JSON.stringify({ email, password, email_confirm: true, user_metadata: { full_name: fullName } }),
  }));
  return user.id;
}

async function upsert(path, row) {
  if (!WRITE) return;
  await json(await supabaseRequest(path, {
    method: 'POST', prefer: 'resolution=merge-duplicates,return=minimal', body: JSON.stringify(row),
  }));
}

async function main() {
  need('SUPABASE_URL');
  need('SUPABASE_SERVICE_KEY');
  const ids = {};

  for (const a of ACCOUNTS) {
    const email = need(`UAT_${a.env}_EMAIL`).trim().toLowerCase();
    const password = need(`UAT_${a.env}_PASSWORD`);
    if (password.length < 12) throw new Error(`UAT_${a.env}_PASSWORD should be at least 12 characters`);
    const id = await ensureUser({ email, password, fullName: a.fullName });

    const profile = { id, email, full_name: a.fullName, role: a.role };
    if (a.role === 'tutor') {
      say(`tutors: ensuring "${a.tutorName}"`);
      await upsert('/tutors?on_conflict=name', { name: a.tutorName, email, subjects: a.subjects });
      const tutor = WRITE ? (await dbGet(`/tutors?name=eq.${encodeURIComponent(a.tutorName)}&select=id&limit=1`))[0] : null;
      ids.tutorId = tutor?.id;
      Object.assign(profile, { tutor_name: a.tutorName, tutor_id: tutor?.id || null });
    }
    if (a.role === 'student') {
      say(`students: ensuring the record for ${email}`);
      await upsert('/students?on_conflict=parent_email', {
        parent_email: email, parent_name: a.fullName, student_name: a.studentName,
      });
      const student = WRITE ? (await dbGet(`/students?parent_email=eq.${encodeURIComponent(email)}&select=id&limit=1`))[0] : null;
      ids.studentId = student?.id;
    }
    say(`profiles: ${email} is ${a.role}`);
    if (id) await upsert('/profiles?on_conflict=id', profile);
  }

  say('enrolments: UAT Student studies GCSE Mathematics with UAT Tutor (active)');
  if (WRITE) {
    const existing = await dbGet(
      `/enrolments?student_id=eq.${ids.studentId}&tutor_id=eq.${ids.tutorId}&subject=eq.Mathematics&select=id,status&limit=1`
    );
    if (!existing.length) {
      await json(await supabaseRequest('/enrolments', {
        method: 'POST',
        body: JSON.stringify({
          student_id: ids.studentId, tutor_id: ids.tutorId, subject: 'Mathematics',
          level: 'GCSE', status: 'active', rate_pence: 4000,
        }),
      }));
    } else if (existing[0].status !== 'active') {
      await json(await supabaseRequest(`/enrolments?id=eq.${existing[0].id}`, {
        method: 'PATCH', body: JSON.stringify({ status: 'active', ended_at: null }),
      }));
    }
  }

  console.log(WRITE ? 'Done.' : 'Nothing was written. Run again with --yes to apply.');
}

main().catch((e) => { console.error(`Failed: ${e.message}`); process.exit(1); });
