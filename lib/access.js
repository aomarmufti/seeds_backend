// lib/access.js — who may act on which student or tutor record.
//
// Moved out of api/lifecycle.js unchanged so the AI assistant (api/assistant.js)
// can apply exactly the same ownership rules as the portal's own endpoints,
// rather than a second, drifting copy of them.
const { dbGet } = require('./db');

// SCRUM-13: none of notes/homework/progress/lessons/availability originally
// checked who was calling — any caller who knew or guessed a studentId could
// read or write another family's private tutoring data. This resolves
// whether `caller` is allowed to act on `studentId`: the student's own
// parent, the tutor actually assigned to them (via a real booking, not a
// client-supplied tutorName), or an admin.
async function verifyStudentAccess(caller, studentId) {
  if (caller.role === 'admin') return true;
  const students = await dbGet(`/students?id=eq.${studentId}&select=parent_email&limit=1`);
  const parentEmail = students[0]?.parent_email;
  if (parentEmail && parentEmail.toLowerCase() === caller.email.toLowerCase()) return true;
  const callerProfile = await dbGet(`/profiles?id=eq.${caller.id}&select=tutor_name&limit=1`);
  const myTutorName = callerProfile[0]?.tutor_name;
  if (!myTutorName) return false;
  const bookings = await dbGet(
    `/bookings?student_id=eq.${studentId}&tutor_name=eq.${encodeURIComponent(myTutorName)}&limit=1`
  );
  return bookings.length > 0;
}

// Same idea for endpoints keyed by tutorName instead of studentId (a
// tutor's own availability, or a tutor creating a lesson for themselves).
async function verifyTutorIdentity(caller, tutorName) {
  if (caller.role === 'admin') return true;
  const callerProfile = await dbGet(`/profiles?id=eq.${caller.id}&select=tutor_name&limit=1`);
  return callerProfile[0]?.tutor_name === tutorName;
}

module.exports = { verifyStudentAccess, verifyTutorIdentity };
