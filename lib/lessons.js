// lib/lessons.js — create one lesson, or a repeating series, inside an
// enrolment.
//
// Moved out of api/lifecycle.js (resource=lessons) so the two ways a lesson
// gets created — the portal's Add-lesson modal, and the AI assistant's
// confirmed proposal (api/assistant.js) — run the same checks: active
// enrolment, caller owns it, one free trial, tutor clash detection. A second
// copy of these rules is how a booking path ends up skipping one of them.
//
// Returns { status, body } rather than writing to `res`, so each caller can
// shape its own response.
const { dbGet, dbPost } = require('./db');
const { resolvePrice } = require('./pricing');
const { isValidId } = require('./validate');
const { getMeetingLink } = require('./tutors');
const { trialConsumed } = require('./trialEligibility');
const { verifyStudentAccess } = require('./access');
const { addLondonWeeks } = require('./time');

// A term and a half. Long enough for "every week until the exams", short
// enough that a typo can't fill a tutor's calendar for years.
const MAX_OCCURRENCES = 26;

async function createLessons(caller, b) {
  b = b || {};
  if (!b.enrolmentId || !b.startTime) {
    return { status: 400, body: { error: 'enrolmentId and startTime required' } };
  }
  if (!isValidId(b.enrolmentId)) {
    return { status: 400, body: { error: 'Invalid enrolmentId' } };
  }
  const start = new Date(b.startTime);
  if (Number.isNaN(start.getTime())) {
    return { status: 400, body: { error: 'startTime is not a valid date' } };
  }
  // 1 = weekly (the default, and the only option before the assistant),
  // 2 = fortnightly. Anything else is refused rather than guessed at.
  const interval = b.intervalWeeks == null ? 1 : Number(b.intervalWeeks);
  if (![1, 2].includes(interval)) {
    return { status: 400, body: { error: 'intervalWeeks must be 1 (weekly) or 2 (fortnightly)' } };
  }
  const weeks = b.recurringWeeks && b.recurringWeeks > 1 ? Math.floor(b.recurringWeeks) : 1;
  if (weeks > MAX_OCCURRENCES) {
    return { status: 400, body: { error: `A series can have at most ${MAX_OCCURRENCES} lessons` } };
  }

  try {
    // Fetch the enrolment to validate it exists and is active
    const enrolments = await dbGet(`/enrolments?id=eq.${b.enrolmentId}&limit=1`);
    if (!enrolments.length) {
      return { status: 404, body: { error: 'Enrolment not found' } };
    }
    const enrolment = enrolments[0];
    if (enrolment.status !== 'active') {
      return { status: 409, body: { error: 'Enrolment is not active' } };
    }

    const studentId = enrolment.student_id;
    const tutorId = enrolment.tutor_id;
    const subject = enrolment.subject;
    const ratePence = enrolment.rate_pence;

    // Verify caller access
    const isTutor = tutorId && caller.role === 'tutor'
      ? (await dbGet(`/profiles?id=eq.${caller.id}&tutor_id=eq.${tutorId}&limit=1`)).length > 0
      : false;
    const isParent = await verifyStudentAccess(caller, studentId);

    if (!isTutor && !isParent) {
      return { status: 403, body: { error: 'Forbidden' } };
    }

    // Get tutor name for conflict detection and meeting link
    let tutorName = null;
    if (tutorId) {
      const tutors = await dbGet(`/tutors?id=eq.${tutorId}&select=name&limit=1`);
      tutorName = tutors[0]?.name;
    }

    const meetingLink = tutorName ? await getMeetingLink(tutorName) : null;
    // The enrolment decides what kind of lesson this is; the caller only
    // decides whether it is one of the free ones (trial, consultation).
    // Taking a client's word for a paid type let an A-Level enrolment book
    // 'gcse' lessons, and resolvePrice never matched the enrolment's
    // 'A-Level' spelling anyway.
    const lessonType = ['trial', 'consultation'].includes(b.lessonType)
      ? b.lessonType
      : (enrolment.level === 'A-Level' ? 'alevel' : 'gcse');

    // SCRUM-94: refuse a second trial only when the first was actually
    // taught. Left to the database this lands in the wrong place — the
    // booking would insert happily and then refuse to be marked delivered,
    // stranding a tutor who had just taught the lesson.
    if (lessonType === 'trial') {
      const { consumed, booking: usedBy } = await trialConsumed(dbGet, studentId);
      if (consumed) {
        return {
          status: 409,
          body: {
            error: 'This student has already had their free trial lesson.',
            conflict: true,
            ...(usedBy?.start_time ? { trialTakenOn: usedBy.start_time } : {}),
          },
        };
      }
    }

    const price = resolvePrice(lessonType, lessonType === 'alevel' ? 'alevel' : enrolment.level);
    const created = [];

    for (let i = 0; i < weeks; i++) {
      // Same UK wall-clock time each time, across clock changes — see lib/time.js.
      const slotStart = i === 0 ? start : addLondonWeeks(start, i * interval);
      const slotEnd   = new Date(slotStart.getTime() + (b.durationMins || price.duration) * 60 * 1000);

      // ── Conflict detection (if tutor assigned) ──────────────────────
      if (tutorName) {
        const conflicts = await dbGet(
          `/bookings?tutor_name=eq.${encodeURIComponent(tutorName)}&status=neq.cancelled&start_time=gte.${slotStart.toISOString()}&start_time=lt.${slotEnd.toISOString()}&limit=1`
        );
        if (conflicts.length) {
          if (weeks === 1) {
            return {
              status: 409,
              body: {
                error: `${tutorName} already has a lesson at that time. Please choose a different slot.`,
                conflict: true,
                existingLesson: { startTime: conflicts[0].start_time },
              },
            };
          }
          // Skip conflicting week in recurring series
          created.push({ skipped: true, startTime: slotStart.toISOString(), reason: 'conflict' });
          continue;
        }
      }

      // A free lesson is free whatever the enrolment's rate: the trial used
      // to be charged at the enrolment's hourly rate because the rate won.
      // A zero rate (a bursary place) is a real rate, hence ?? not ||.
      const fee = price.amount === 0 ? 0 : (ratePence ?? price.amount);
      const booking = await dbPost('/bookings', {
        student_id: studentId,
        enrolment_id: b.enrolmentId,
        tutor_name: tutorName || null,
        subject: subject || null,
        lesson_type: lessonType,
        start_time: slotStart.toISOString(),
        duration_mins: b.durationMins || price.duration,
        fee_pence: fee,
        status: (!isTutor && fee === 0) ? 'requested' : 'confirmed',
        payment_status: fee === 0 ? 'free' : 'unbilled',
        meet_link: meetingLink,
      });
      created.push(booking);
    }
    const booked = created.filter(c => !c.skipped);
    const skipped = created.filter(c => c.skipped);
    return {
      status: 201,
      body: {
        success: true,
        created: booked.length,
        skipped: skipped.length,
        bookings: booked,
        ...(skipped.length ? {
          note: `${skipped.length} slot(s) skipped due to conflicts`,
          skippedDates: skipped.map(s => s.startTime),
        } : {}),
      },
    };
  } catch (e) {
    // The backstop under the check above. Two index names now, because the
    // rule split in two: one trial actually taught, and one waiting to
    // happen at a time (SCRUM-94).
    if (e.message.includes('bookings_one_consumed_trial_per_student')) {
      return { status: 409, body: { error: 'This student has already had their free trial lesson.', conflict: true } };
    }
    if (e.message.includes('bookings_one_open_trial_per_student')) {
      return { status: 409, body: { error: 'This student already has a free trial lesson booked.', conflict: true } };
    }
    return { status: 500, body: { error: e.message } };
  }
}

module.exports = { createLessons, MAX_OCCURRENCES };
