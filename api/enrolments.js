// api/enrolments.js — GET, POST, PATCH /api/enrolments
// Handles CRUD operations for student enrolments (multi-subject/multi-tutor support)
// Routes: GET /api/enrolments?student_id=...&tutor_id=...&status=...
//         POST /api/enrolments (create new enrolment)
//         PATCH /api/enrolments (update enrolment by id in body)

const { applyCors } = require('../lib/cors');
const { dbGet, dbPost, dbPatch } = require('../lib/db');
const { requireAuth } = require('../lib/auth');
const { isValidId, normalizeEmail } = require('../lib/validate');
const { logAdminAction } = require('../lib/auditLog');
const { ensureStudentRecord } = require('../lib/students');

const LEVELS = ['GCSE', 'A-Level', 'KS3'];
const STATUSES = ['pending', 'active', 'paused', 'ended'];
// £0–£500 an hour. Zero is allowed on purpose (a bursary place); anything
// above this is a typo in pence-vs-pounds, not a price.
const MAX_RATE_PENCE = 50000;

function validRate(v) {
  return Number.isInteger(v) && v >= 0 && v <= MAX_RATE_PENCE;
}

async function tutorById(id) {
  if (!isValidId(id)) return null;
  const rows = await dbGet(`/tutors?id=eq.${id}&select=id,name&limit=1`);
  return rows[0] || null;
}

// students.assigned_tutor and profiles.assigned_tutor are the older,
// single-tutor way of saying who teaches a family, and the family portal
// still reads them. Fill them in when an enrolment gives a family its first
// tutor; never overwrite one that is already set, because a family with two
// subjects has two tutors and enrolments are the record of both.
async function mirrorFirstTutor(studentId, tutorName) {
  if (!studentId || !tutorName) return;
  try {
    const rows = await dbGet(`/students?id=eq.${studentId}&select=parent_email,assigned_tutor&limit=1`);
    const student = rows[0];
    if (!student || student.assigned_tutor) return;
    await dbPatch(`/students?id=eq.${studentId}`, { assigned_tutor: tutorName });
    if (student.parent_email) {
      await dbPatch(
        `/profiles?email=eq.${encodeURIComponent(student.parent_email)}&assigned_tutor=is.null`,
        { assigned_tutor: tutorName }
      );
    }
  } catch (e) {
    // The enrolment is the record; this is a convenience copy of it.
    console.warn('assigned_tutor mirror failed:', e.message);
  }
}

module.exports = async (req, res) => {
  if (applyCors(req, res)) return;

  // GET — fetch enrolments
  // Scoped by caller: admin sees everything, tutors see their own, students see their own
  if (req.method === 'GET') {
    const caller = await requireAuth(req, res);
    if (!caller) return;

    const { student_id, tutor_id, status } = req.query;
    // Embed the tutor's name. Every caller of this wants to show who teaches
    // an enrolment, and a tutor_id is a UUID to everyone but the database —
    // leaving the portals to resolve it means either an extra round trip or,
    // for a family, no way at all: no student-readable endpoint lists tutors.
    // The student's name is embedded for the same reason: a tutor choosing
    // which enrolment to book a lesson into needs to see who it is for.
    let path = '/enrolments?select=*,tutors(name),students(student_name,parent_name,parent_email)&order=created_at.desc';

    try {
      if (caller.role === 'admin') {
        // Admin can filter by any combination
        if (student_id) path += `&student_id=eq.${student_id}`;
        if (tutor_id) path += `&tutor_id=eq.${tutor_id}`;
        if (status) path += `&status=eq.${status}`;
      } else if (caller.role === 'tutor') {
        // Tutors see only their own enrolments
        const profile = await dbGet(`/profiles?id=eq.${caller.id}&select=tutor_id&limit=1`);
        const myTutorId = profile[0]?.tutor_id;
        if (!myTutorId) return res.status(403).json({ error: 'Tutor account not set up' });
        path += `&tutor_id=eq.${myTutorId}`;
        if (student_id) path += `&student_id=eq.${student_id}`;
      } else if (caller.role === 'student') {
        // Students see only their own enrolments
        // Look up their student record by parent_email
        const student = await dbGet(`/students?parent_email=eq.${encodeURIComponent(normalizeEmail(caller.email))}&select=id&limit=1`);
        const myStudentId = student[0]?.id;
        // An approved family with no record yet simply has no enrolments.
        if (!myStudentId) return res.status(200).json([]);
        path += `&student_id=eq.${myStudentId}`;
      } else {
        return res.status(403).json({ error: 'Unauthorized role' });
      }

      return res.status(200).json(await dbGet(path));
    } catch (e) {
      return res.status(500).json({ error: e.message });
    }
  }

  // POST — create a new enrolment
  // Admin/system only: creates an enrolment for a student
  if (req.method === 'POST') {
    const caller = await requireAuth(req, res);
    if (!caller) return;

    const { subject, level, tutor_id, status, rate_pence, account_id } = req.body || {};
    let { student_id } = req.body || {};

    // A family asking to study another subject is the one creation a student
    // may make, and it is a request rather than an arrangement: it lands as
    // 'pending' with no tutor and no negotiated rate, for admin to place.
    //
    // The design rule is that the student asks, the tutor teaches, and the
    // admin decides. A family choosing its own tutor or its own price sounds
    // friendly and quietly destroys capacity planning and margin, so those
    // stay admin's — a family that sends them is told no rather than ignored.
    const isRequest = caller.role === 'student';
    if (!isRequest && caller.role !== 'admin') {
      return res.status(403).json({ error: 'Only admins can create enrolments' });
    }
    if (isRequest) {
      if (tutor_id !== undefined || rate_pence !== undefined || (status && status !== 'pending')) {
        return res.status(403).json({
          error: 'A subject request can\'t set its own tutor, rate or status — we\'ll arrange those and confirm.',
        });
      }
    }

    // Validate required fields
    if (!subject || !String(subject).trim() || !level) {
      return res.status(400).json({ error: 'subject and level are required' });
    }
    if (!LEVELS.includes(level)) {
      return res.status(400).json({ error: 'level must be GCSE, A-Level, or KS3' });
    }
    const enrolmentStatus = status || 'pending';
    if (!STATUSES.includes(enrolmentStatus)) {
      return res.status(400).json({ error: 'status must be pending, active, paused, or ended' });
    }
    if (rate_pence !== undefined && !validRate(rate_pence)) {
      return res.status(400).json({ error: `rate_pence must be a whole number of pence between 0 and ${MAX_RATE_PENCE}` });
    }
    // An active enrolment is one lessons can be booked into, and a lesson
    // needs a tutor. Activating with nobody to teach it just moves the
    // failure to the first booking.
    if (enrolmentStatus === 'active' && !tutor_id) {
      return res.status(400).json({ error: 'Choose a tutor before making an enrolment active' });
    }

    // Default rate based on level if not provided
    const defaultRate = level === 'A-Level' ? 4500 : 4000;
    const finalRate = rate_pence !== undefined ? rate_pence : defaultRate;

    try {
      if (isRequest) {
        // A family requests for itself — any student_id on the body is
        // ignored. Approved families from before approval created a record
        // get one now rather than being told their account isn't set up.
        const profiles = await dbGet(`/profiles?id=eq.${caller.id}&select=full_name&limit=1`);
        const own = await ensureStudentRecord({ email: caller.email, name: profiles[0]?.full_name });
        if (!own) return res.status(403).json({ error: 'Student account not set up' });
        student_id = own.id;
      } else if (!student_id && account_id) {
        // Admin picked a family account rather than a student record.
        if (!isValidId(account_id)) return res.status(400).json({ error: 'Invalid account_id' });
        const profiles = await dbGet(`/profiles?id=eq.${account_id}&select=email,full_name,role&limit=1`);
        const profile = profiles[0];
        if (!profile) return res.status(404).json({ error: 'Account not found' });
        if (profile.role !== 'student') {
          return res.status(400).json({ error: 'Only a family account can be enrolled' });
        }
        const record = await ensureStudentRecord({ email: profile.email, name: profile.full_name });
        if (!record) return res.status(400).json({ error: 'That account has no email address' });
        student_id = record.id;
      }

      if (!student_id) {
        return res.status(400).json({ error: 'student_id or account_id is required' });
      }
      if (!isValidId(student_id)) {
        return res.status(400).json({ error: 'Invalid student_id' });
      }

      // Verify student exists
      const student = await dbGet(`/students?id=eq.${student_id}&limit=1`);
      if (!student.length) {
        return res.status(404).json({ error: 'Student not found' });
      }

      // Verify tutor exists if provided
      let tutor = null;
      if (tutor_id) {
        tutor = await tutorById(tutor_id);
        if (!tutor) {
          return res.status(404).json({ error: 'Tutor not found' });
        }
      }

      const enrolment = await dbPost('/enrolments', {
        student_id,
        subject: String(subject).trim(),
        level,
        tutor_id: tutor_id || null,
        status: enrolmentStatus,
        rate_pence: finalRate,
      });

      if (!isRequest) {
        await logAdminAction({
          actor: caller.email, action: 'create-enrolment', targetType: 'enrolment',
          targetId: enrolment?.id || null,
          details: { student_id, subject, level, tutor_id: tutor_id || null, status: enrolmentStatus, rate_pence: finalRate },
        });
        if (tutor) await mirrorFirstTutor(student_id, tutor.name);
      }

      return res.status(201).json(enrolment);
    } catch (e) {
      return res.status(500).json({ error: e.message });
    }
  }

  // PATCH — update an enrolment
  // Admin can update: status, tutor_id, rate_pence, level, subject, ended_at
  // Families can pause or end their own; tutors can't change enrolments.
  if (req.method === 'PATCH') {
    const caller = await requireAuth(req, res);
    if (!caller) return;

    const { id, status, tutor_id, rate_pence, ended_at, level, subject } = req.body || {};

    if (!id) {
      return res.status(400).json({ error: 'id is required' });
    }

    if (!isValidId(id)) {
      return res.status(400).json({ error: 'Invalid enrolment id' });
    }

    try {
      // Get the enrolment to check permissions
      const enrolment = await dbGet(`/enrolments?id=eq.${id}&limit=1`);
      if (!enrolment.length) {
        return res.status(404).json({ error: 'Enrolment not found' });
      }

      const current = enrolment[0];

      // Permission check
      if (caller.role === 'tutor') {
        // Tutors can only read their own enrolments, not modify them
        return res.status(403).json({ error: 'Tutors cannot directly modify enrolments' });
      } else if (caller.role === 'student') {
        // Students can only pause/end their own enrolments. normalizeEmail
        // because the stored parent_email is normalised and an exact match on
        // a differently-cased login would silently fail this check.
        const student = await dbGet(`/students?parent_email=eq.${encodeURIComponent(normalizeEmail(caller.email))}&select=id&limit=1`);
        const myStudentId = student[0]?.id;
        if (!myStudentId || current.student_id !== myStudentId) {
          return res.status(403).json({ error: 'Cannot modify another student\'s enrolment' });
        }
        // Students can only change status to 'paused' or 'ended'
        if (status && !['paused', 'ended'].includes(status)) {
          return res.status(400).json({ error: 'Students can only pause or end enrolments' });
        }
      } else if (caller.role !== 'admin') {
        return res.status(403).json({ error: 'Unauthorized' });
      }

      // What a caller may write, not merely what they may reach. The role
      // check above validated `status` for a student and then every field on
      // the body was applied regardless of who sent it — so a family could
      // PATCH their own enrolment with rate_pence: 1, or hand themselves any
      // tutor_id, and it would be written. Omitting `status` skipped the only
      // check that existed. Rate and tutor are commercial facts and are
      // admin's alone; a family may pause or end, and nothing else.
      const WRITABLE = caller.role === 'admin'
        ? ['status', 'tutor_id', 'rate_pence', 'ended_at', 'level', 'subject']
        : ['status'];

      const requested = { status, tutor_id, rate_pence, ended_at, level, subject };
      const refused = Object.keys(requested)
        .filter((k) => requested[k] !== undefined && !WRITABLE.includes(k));
      if (refused.length) {
        return res.status(403).json({
          error: `Only an admin can change ${refused.join(' and ')} on an enrolment.`,
        });
      }

      const update = {};
      for (const field of WRITABLE) {
        if (requested[field] !== undefined) update[field] = requested[field];
      }
      // The editor sends '' for "no tutor".
      if (update.tutor_id === '') update.tutor_id = null;

      if (status && !STATUSES.includes(status)) {
        return res.status(400).json({ error: 'Invalid status' });
      }
      if (level !== undefined && !LEVELS.includes(level)) {
        return res.status(400).json({ error: 'level must be GCSE, A-Level, or KS3' });
      }
      if (subject !== undefined) {
        if (!String(subject || '').trim()) return res.status(400).json({ error: 'subject cannot be empty' });
        update.subject = String(subject).trim();
      }
      if (rate_pence !== undefined && !validRate(rate_pence)) {
        return res.status(400).json({ error: `rate_pence must be a whole number of pence between 0 and ${MAX_RATE_PENCE}` });
      }
      let newTutor = null;
      if (tutor_id) {
        newTutor = await tutorById(tutor_id);
        if (!newTutor) return res.status(404).json({ error: 'Tutor not found' });
      }
      // Active means bookable, and a booking needs a tutor — whether this
      // update activates it or takes the tutor off an active one.
      const nextStatus = status || current.status;
      const nextTutor = tutor_id !== undefined ? tutor_id : current.tutor_id;
      if (nextStatus === 'active' && !nextTutor) {
        return res.status(400).json({ error: 'Choose a tutor before making an enrolment active' });
      }

      // If ending an enrolment, set ended_at automatically if not provided
      if (status === 'ended' && !ended_at) {
        update.ended_at = new Date().toISOString();
      }
      // Restarting an ended enrolment: it is no longer ended.
      if (status && status !== 'ended' && current.ended_at && ended_at === undefined) {
        update.ended_at = null;
      }

      if (Object.keys(update).length === 0) {
        return res.status(400).json({ error: 'No fields to update' });
      }

      const updated = await dbPatch(`/enrolments?id=eq.${id}`, update);

      if (caller.role === 'admin') {
        await logAdminAction({
          actor: caller.email, action: 'update-enrolment', targetType: 'enrolment', targetId: id,
          details: { before: pick(current, Object.keys(update)), after: update },
        });
        if (newTutor) await mirrorFirstTutor(current.student_id, newTutor.name);
      }

      return res.status(200).json(updated);
    } catch (e) {
      return res.status(500).json({ error: e.message });
    }
  }

  // Method not allowed
  return res.status(405).json({ error: 'Method not allowed' });
};

function pick(obj, keys) {
  const out = {};
  for (const k of keys) out[k] = obj?.[k] ?? null;
  return out;
}
