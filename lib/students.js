// lib/students.js — the one students row per family.
//
// A family's students row is keyed on parent_email (unique). It is normally
// created when admin approves the signup (api/auth.js) or by a first
// booking, but accounts approved before that existed have none, and nothing
// that needs a student_id — an enrolment above all — can be made for them.
// This finds the row or makes it from the account's own profile.
const { dbGet, dbPost } = require('./db');
const { normalizeEmail } = require('./validate');

async function ensureStudentRecord({ email, name }) {
  const normalized = normalizeEmail(email);
  if (!normalized) return null;
  const existing = await dbGet(`/students?parent_email=eq.${encodeURIComponent(normalized)}&limit=1`);
  if (existing.length) return existing[0];
  const created = await dbPost('/students', {
    parent_email: normalized,
    parent_name: name || normalized,
    student_name: name || normalized,
  });
  return Array.isArray(created) ? created[0] : created;
}

module.exports = { ensureStudentRecord };
