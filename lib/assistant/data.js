// lib/assistant/data.js — what the assistant's tools actually do.
//
// Every function here takes the *verified* caller (from lib/auth.js) and
// decides scope itself. Nothing the model sends can widen it: a tutor's
// lessons are always filtered by the tutor's own name from their profile,
// and the admin-only functions refuse any other role even though the tutor's
// tool list never offers them. The model chooses which question to ask; the
// code decides whose data answers it.
//
// Money is computed here, in integer pence, with the same rules the portal
// and the billing/payout sweeps use — never left to the model to add up.
const { dbGet } = require('../db');
const { BILLABLE_OUTCOMES } = require('../cancellationPolicy');
const { formatLondon, londonDayRange, londonToUtc, addLondonWeeks } = require('../time');
const { MAX_OCCURRENCES } = require('../lessons');

// The tutor's share of a lesson fee. Same figure as api/analytics.js,
// the auto-payout sweep and the tutor Earnings page.
const TUTOR_SHARE = 0.78;
// Auto-payout skips a tutor whose eligible total is under this (api/lifecycle.js).
const PAYOUT_MINIMUM_PENCE = 5000;
// Lists handed to the model are capped: a long list costs money on every
// later turn and is unreadable in a chat anyway.
const LIST_CAP = 60;

const TAUGHT = ['delivered', 'partial'];

class ToolError extends Error {}

const share = (pence) => Math.round(pence * TUTOR_SHARE);
const sum = (rows, f = (b) => b.fee_pence || 0) => rows.reduce((s, b) => s + f(b), 0);
const gbp = (pence) => `£${(pence / 100).toFixed(2)}`;
const isBillable = (b) => BILLABLE_OUTCOMES.includes(b.delivery_status);

function requireAdminRole(caller) {
  if (caller.role !== 'admin') throw new ToolError('Only an admin can see that.');
}

// The tutor's identity, from their own profile row — never from the request.
async function tutorIdentity(caller) {
  const rows = await dbGet(`/profiles?id=eq.${caller.id}&select=tutor_name,tutor_id,full_name&limit=1`);
  const p = rows[0] || {};
  if (!p.tutor_name) throw new ToolError('Your account is not linked to a tutor record yet — ask an admin to link it.');
  let tutorId = p.tutor_id || null;
  if (!tutorId) {
    const t = await dbGet(`/tutors?name=eq.${encodeURIComponent(p.tutor_name)}&select=id&limit=1`);
    tutorId = t[0]?.id || null;
  }
  return { tutorName: p.tutor_name, tutorId };
}

function parseRange(input) {
  const { from_date: fromDate, to_date: toDate } = input || {};
  for (const [k, v] of [['from_date', fromDate], ['to_date', toDate]]) {
    if (v != null && !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new ToolError(`${k} must be YYYY-MM-DD`);
  }
  const { from, to } = londonDayRange(fromDate, toDate);
  if (fromDate && !from) throw new ToolError('from_date is not a real date');
  if (toDate && !to) throw new ToolError('to_date is not a real date');
  return { from, to, label: `${fromDate || 'the beginning'} to ${toDate || 'now and beyond'}` };
}

function rangeFilter({ from, to }) {
  let q = '';
  if (from) q += `&start_time=gte.${from.toISOString()}`;
  if (to) q += `&start_time=lt.${to.toISOString()}`;
  return q;
}

const BOOKING_FIELDS = 'id,start_time,end_time,tutor_name,subject,lesson_type,fee_pence,status,payment_status,delivery_status,paid_out_at,student_id,students(student_name,parent_name)';

async function bookingsFor(scope, range, extra = '') {
  const who = scope.tutorName ? `tutor_name=eq.${encodeURIComponent(scope.tutorName)}&` : '';
  return dbGet(`/bookings?${who}select=${BOOKING_FIELDS}${rangeFilter(range)}${extra}&order=start_time.asc`);
}

// One booking, the way a person would describe it.
function describe(b, { forTutor } = {}) {
  const now = Date.now();
  const finished = b.end_time ? new Date(b.end_time).getTime() < now : new Date(b.start_time).getTime() < now;
  let state;
  if (b.status === 'requested') state = 'requested, not yet confirmed';
  else if (b.delivery_status) state = `outcome: ${b.delivery_status.replace('_', ' ')}`;
  else if (b.status === 'cancelled') state = 'cancelled';
  else if (finished) state = 'finished, outcome not recorded yet';
  else state = 'upcoming';
  const out = {
    when: formatLondon(b.start_time),
    student: b.students?.student_name || 'Unknown student',
    subject: b.subject || '—',
    type: b.lesson_type,
    state,
    fee: b.fee_pence ? gbp(b.fee_pence) : 'free',
    family_payment: b.payment_status,
  };
  if (!forTutor) out.tutor = b.tutor_name;
  if (b.fee_pence > 0 && isBillable(b)) {
    out.tutor_paid_out = b.paid_out_at ? `yes, ${formatLondon(b.paid_out_at)}` : 'not yet';
  }
  return out;
}

function capList(rows) {
  if (rows.length <= LIST_CAP) return { items: rows };
  return { items: rows.slice(0, LIST_CAP), truncated: `${rows.length - LIST_CAP} more not shown — ask about a narrower date range.` };
}

// ── Shared by tutor and admin ────────────────────────────────────────────

async function getLessons(caller, input) {
  const range = parseRange(input);
  let scope;
  if (caller.role === 'admin') {
    scope = { tutorName: input?.tutor_name || null };
  } else {
    scope = await tutorIdentity(caller);
  }
  const includeCancelled = !!input?.include_cancelled;
  let rows = await bookingsFor(scope, range);
  // A late cancellation is billable and stays visible; a plain cancellation
  // is noise unless asked for.
  if (!includeCancelled) rows = rows.filter((b) => b.status !== 'cancelled' || isBillable(b));
  if (input?.student_name) {
    const q = String(input.student_name).toLowerCase();
    rows = rows.filter((b) => (b.students?.student_name || '').toLowerCase().includes(q));
  }
  return {
    range: range.label,
    count: rows.length,
    ...capList(rows.map((b) => describe(b, { forTutor: caller.role !== 'admin' }))),
  };
}

// Earned, projected, paid out — the tutor's money for a period. For an admin,
// the same summary for one named tutor.
async function getEarningsSummary(caller, input) {
  let scope;
  if (caller.role === 'admin') {
    if (!input?.tutor_name) throw new ToolError('tutor_name is required for an admin. Use get_business_summary for everyone.');
    scope = { tutorName: input.tutor_name };
  } else {
    scope = await tutorIdentity(caller);
  }
  const range = parseRange(input);
  const rows = await bookingsFor(scope, range);
  const now = Date.now();

  const billable = rows.filter((b) => b.fee_pence > 0 && isBillable(b));
  const taught = rows.filter((b) => TAUGHT.includes(b.delivery_status));
  const open = rows.filter((b) => !b.delivery_status && !['cancelled', 'requested'].includes(b.status));
  const upcoming = open.filter((b) => new Date(b.start_time).getTime() > now);
  const awaitingOutcome = open.filter((b) => new Date(b.end_time || b.start_time).getTime() <= now);
  const paidOut = billable.filter((b) => b.paid_out_at);
  const notPaidOut = billable.filter((b) => !b.paid_out_at);
  const readyForPayout = notPaidOut.filter((b) => b.payment_status === 'paid');
  const waitingOnFamily = notPaidOut.filter((b) => b.payment_status !== 'paid');

  const earned = share(sum(billable));
  const projectedExtra = share(sum(upcoming) + sum(awaitingOutcome));

  return {
    tutor: scope.tutorName,
    range: range.label,
    lessons: {
      taught: taught.length,
      no_shows_and_late_cancellations_charged: billable.length - taught.filter((b) => b.fee_pence > 0).length,
      free_lessons_taught: taught.filter((b) => !b.fee_pence).length,
      upcoming: upcoming.length,
      finished_but_outcome_not_recorded: awaitingOutcome.length,
    },
    money: {
      tutor_share_percent: Math.round(TUTOR_SHARE * 100),
      earned: gbp(earned),
      projected_total_if_every_scheduled_lesson_goes_ahead: gbp(earned + projectedExtra),
      still_to_earn_from_scheduled_or_unrecorded_lessons: gbp(projectedExtra),
      paid_out_already: gbp(share(sum(paidOut))),
      awaiting_payout_family_has_paid: gbp(share(sum(readyForPayout))),
      awaiting_payout_family_not_paid_yet: gbp(share(sum(waitingOnFamily))),
    },
    notes: [
      'Earned = billable outcomes (delivered, partial, no-show, late cancellation) × tutor share.',
      'Lessons with no recorded outcome are not billed or paid until the outcome is recorded.',
      `Payouts run automatically (weekly on Sundays or monthly on the 1st) once the family has paid, if the total is at least ${gbp(PAYOUT_MINIMUM_PENCE)}.`,
    ],
  };
}

async function getLessonsAwaitingOutcome(caller, input) {
  let who = '';
  if (caller.role === 'admin') {
    if (input?.tutor_name) who = `tutor_name=eq.${encodeURIComponent(input.tutor_name)}&`;
  } else {
    const { tutorName } = await tutorIdentity(caller);
    who = `tutor_name=eq.${encodeURIComponent(tutorName)}&`;
  }
  const rows = await dbGet(
    `/bookings?${who}delivery_status=is.null&status=not.in.(requested,cancelled)` +
    `&end_time=lte.${new Date().toISOString()}&select=${BOOKING_FIELDS}&order=start_time.asc`,
  );
  return {
    count: rows.length,
    unbilled_value: gbp(sum(rows)),
    why_it_matters: 'Until an outcome is recorded the family is not billed and the tutor is not paid. Record it from the Schedule page.',
    ...capList(rows.map((b) => describe(b, { forTutor: caller.role !== 'admin' }))),
  };
}

// Active enrolments: who the caller teaches (tutor) or everyone (admin).
async function listEnrolments(caller, { includeInactive = false } = {}) {
  const status = includeInactive ? '' : '&status=eq.active';
  if (caller.role === 'admin') {
    return dbGet(`/enrolments?select=id,subject,level,status,rate_pence,tutor_id,student_id,students(student_name,parent_name),tutors(name)${status}&order=created_at.asc`);
  }
  const { tutorId } = await tutorIdentity(caller);
  if (!tutorId) return [];
  return dbGet(`/enrolments?tutor_id=eq.${tutorId}&select=id,subject,level,status,rate_pence,tutor_id,student_id,students(student_name,parent_name),tutors(name)${status}&order=created_at.asc`);
}

async function getStudents(caller, input) {
  const rows = await listEnrolments(caller, { includeInactive: !!input?.include_inactive });
  return {
    count: rows.length,
    ...capList(rows.map((e) => ({
      student: e.students?.student_name || 'Unknown',
      parent: e.students?.parent_name || undefined,
      subject: e.subject,
      level: e.level,
      status: e.status,
      rate_per_lesson: gbp(e.rate_pence || 0),
      ...(caller.role === 'admin' ? { tutor: e.tutors?.name || 'no tutor assigned' } : {}),
    }))),
  };
}

// ── Admin only ───────────────────────────────────────────────────────────

// Who owes what. "Owed" means a lesson that happened (or was charged under
// the cancellation policy) and has not been paid for. Upcoming lessons are
// not owed yet, and are deliberately left out.
async function getFamilyBalances(caller) {
  requireAdminRole(caller);
  const [rows, students] = await Promise.all([
    dbGet(
      `/bookings?fee_pence=gt.0&payment_status=in.(unbilled,invoiced,failed)` +
      `&select=id,start_time,end_time,fee_pence,status,payment_status,delivery_status,student_id,tutor_name,subject&order=start_time.asc`,
    ),
    dbGet('/students?select=id,student_name,parent_name,parent_email,billing_cycle'),
  ]);
  const byId = new Map(students.map((s) => [s.id, s]));
  const now = Date.now();
  const DAY = 86400000;
  const families = new Map();

  for (const b of rows) {
    const finished = new Date(b.end_time || b.start_time).getTime() <= now;
    const owed = isBillable(b);
    const unrecorded = finished && !b.delivery_status && !['cancelled', 'requested'].includes(b.status);
    if (!owed && !unrecorded) continue;
    const s = byId.get(b.student_id) || {};
    const key = b.student_id || 'unknown';
    if (!families.has(key)) {
      families.set(key, {
        student: s.student_name || 'Unknown student', parent: s.parent_name || null,
        parent_email: s.parent_email || null, billing_cycle: s.billing_cycle || 'weekly',
        failed: 0, invoiced: 0, not_yet_billed: 0, unrecorded_lessons: 0, unrecorded_value: 0,
        oldest_unpaid: null, lessons_owed: 0,
      });
    }
    const f = families.get(key);
    if (unrecorded) { f.unrecorded_lessons++; f.unrecorded_value += b.fee_pence; continue; }
    f.lessons_owed++;
    if (b.payment_status === 'failed') f.failed += b.fee_pence;
    else if (b.payment_status === 'invoiced') f.invoiced += b.fee_pence;
    else f.not_yet_billed += b.fee_pence;
    if (!f.oldest_unpaid || b.start_time < f.oldest_unpaid) f.oldest_unpaid = b.start_time;
  }

  const list = [...families.values()].map((f) => {
    const total = f.failed + f.invoiced + f.not_yet_billed;
    const ageDays = f.oldest_unpaid ? Math.floor((now - new Date(f.oldest_unpaid).getTime()) / DAY) : 0;
    // Under periodic billing, "not yet billed" is normal for one cycle.
    // Past the cycle plus a few days' grace, the billing run should have
    // caught it — so it is behind, not just pending.
    const cycleDays = f.billing_cycle === 'monthly' ? 31 : 7;
    const behind = f.failed > 0 || (f.invoiced > 0 && ageDays > 7) || (f.not_yet_billed > 0 && ageDays > cycleDays + 3);
    return {
      student: f.student, parent: f.parent, parent_email: f.parent_email,
      billing_cycle: f.billing_cycle,
      total_owed: gbp(total), total_owed_pence: total, failed_pence: f.failed,
      payment_failed: gbp(f.failed),
      payment_link_sent_awaiting_payment: gbp(f.invoiced),
      not_yet_billed: gbp(f.not_yet_billed),
      lessons_owed: f.lessons_owed,
      oldest_unpaid_lesson: f.oldest_unpaid ? formatLondon(f.oldest_unpaid) : null,
      days_since_oldest_unpaid: ageDays,
      status: behind ? 'BEHIND — needs chasing' : (total > 0 ? 'within normal billing cycle' : 'paid up'),
      ...(f.unrecorded_lessons ? {
        lessons_without_outcome: f.unrecorded_lessons,
        value_waiting_on_tutor_outcome: gbp(f.unrecorded_value),
      } : {}),
    };
  }).sort((a, b) => b.total_owed_pence - a.total_owed_pence);

  const behind = list.filter((f) => f.status.startsWith('BEHIND'));
  return {
    families_with_money_outstanding: list.filter((f) => f.total_owed_pence > 0).length,
    families_behind: behind.length,
    total_outstanding: gbp(list.reduce((s, f) => s + f.total_owed_pence, 0)),
    total_behind: gbp(behind.reduce((s, f) => s + f.total_owed_pence, 0)),
    total_failed: gbp(list.reduce((s, f) => s + f.failed_pence, 0)),
    definitions: [
      'Owed = a lesson delivered, partly delivered, no-showed or cancelled late, not yet paid. Upcoming lessons are not counted.',
      'Not yet billed = waiting for the family\'s next weekly/monthly billing run; only a problem once older than the cycle.',
      'Lessons without an outcome cannot be billed until the tutor records what happened.',
    ],
    ...capList(list.map(({ total_owed_pence, failed_pence, ...f }) => f)),
  };
}

async function getBusinessSummary(caller, input) {
  requireAdminRole(caller);
  const range = parseRange(input);
  const rows = await bookingsFor({ tutorName: null }, range);
  const now = Date.now();
  const billable = rows.filter((b) => b.fee_pence > 0 && isBillable(b));
  const upcoming = rows.filter((b) => !b.delivery_status && !['cancelled', 'requested'].includes(b.status)
    && new Date(b.start_time).getTime() > now);
  const byTutor = {};
  for (const b of rows) {
    const t = b.tutor_name || 'Unassigned';
    byTutor[t] = byTutor[t] || { lessons_taught: 0, upcoming: 0, billable_value: 0, collected: 0 };
    if (TAUGHT.includes(b.delivery_status)) byTutor[t].lessons_taught++;
    if (upcoming.includes(b)) byTutor[t].upcoming++;
    if (b.fee_pence > 0 && isBillable(b)) byTutor[t].billable_value += b.fee_pence;
    if (b.payment_status === 'paid') byTutor[t].collected += b.fee_pence;
  }
  return {
    range: range.label,
    lessons: {
      taught: rows.filter((b) => TAUGHT.includes(b.delivery_status)).length,
      no_shows: rows.filter((b) => b.delivery_status === 'no_show').length,
      cancelled: rows.filter((b) => b.status === 'cancelled').length,
      upcoming: upcoming.length,
      free_trials_and_consultations: rows.filter((b) => ['trial', 'consultation'].includes(b.lesson_type)).length,
    },
    money: {
      billable_value_of_lessons_in_range: gbp(sum(billable)),
      collected_from_families: gbp(sum(rows.filter((b) => b.payment_status === 'paid'))),
      outstanding_from_families: gbp(sum(billable.filter((b) => b.payment_status !== 'paid' && b.payment_status !== 'refunded'))),
      refunded: gbp(sum(rows.filter((b) => b.payment_status === 'refunded'))),
      tutor_share_of_billable: gbp(share(sum(billable))),
      seeds_margin_of_billable: gbp(sum(billable) - share(sum(billable))),
      scheduled_value_still_to_come: gbp(sum(upcoming)),
    },
    by_tutor: Object.fromEntries(Object.entries(byTutor).map(([t, v]) => [t, {
      lessons_taught: v.lessons_taught, upcoming: v.upcoming,
      billable_value: gbp(v.billable_value), collected: gbp(v.collected),
    }])),
    note: 'Lessons are counted by their scheduled date within the range.',
  };
}

async function getTutorPayouts(caller) {
  requireAdminRole(caller);
  const [rows, accounts] = await Promise.all([
    dbGet(`/bookings?fee_pence=gt.0&paid_out_at=is.null&delivery_status=in.(${BILLABLE_OUTCOMES.join(',')})&select=tutor_name,fee_pence,payment_status`),
    dbGet('/tutor_accounts?select=tutor_name,onboarding_complete,payouts_enabled,payout_cycle'),
  ]);
  const acct = new Map(accounts.map((a) => [a.tutor_name, a]));
  const tutors = {};
  for (const b of rows) {
    const t = tutors[b.tutor_name] = tutors[b.tutor_name] || { ready: 0, waiting: 0 };
    if (b.payment_status === 'paid') t.ready += b.fee_pence; else t.waiting += b.fee_pence;
  }
  return {
    tutors: Object.entries(tutors).map(([name, v]) => {
      const a = acct.get(name);
      const ready = share(v.ready);
      return {
        tutor: name,
        ready_to_pay_out_family_has_paid: gbp(ready),
        earned_but_family_not_paid_yet: gbp(share(v.waiting)),
        bank_connected: !!(a && a.onboarding_complete),
        payout_cycle: a?.payout_cycle || 'weekly',
        will_auto_pay: !!(a && a.onboarding_complete) && ready >= PAYOUT_MINIMUM_PENCE,
      };
    }),
    note: `Auto-payout needs a connected bank (Stripe) account and at least ${gbp(PAYOUT_MINIMUM_PENCE)} ready.`,
  };
}

async function getPendingSignups(caller) {
  requireAdminRole(caller);
  const rows = await dbGet('/profiles?role=eq.pending&select=full_name,email,subject,level,created_at&order=created_at.asc');
  return {
    count: rows.length,
    ...capList(rows.map((p) => ({
      name: p.full_name || '—', email: p.email, subject: p.subject || '—', level: p.level || '—',
      signed_up: formatLondon(p.created_at),
    }))),
    how_to_approve: 'Admin portal → Students → pending accounts.',
  };
}

// ── Action proposals (write nothing) ─────────────────────────────────────

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();

// Works out exactly which lessons "book X every other Tuesday" would create,
// and returns them as a proposal for the person to confirm. It writes
// nothing: the booking only happens when they press Confirm, which goes
// through lib/lessons.js and re-checks everything with their own identity.
async function proposeLesson(caller, input) {
  const name = norm(input?.student_name);
  if (!name) throw new ToolError('student_name is required');
  const repeat = input?.repeat || 'none';
  if (!['none', 'weekly', 'fortnightly'].includes(repeat)) throw new ToolError('repeat must be none, weekly or fortnightly');
  const count = repeat === 'none' ? 1 : Number(input?.number_of_lessons || 0);
  if (!Number.isInteger(count) || count < 1 || count > MAX_OCCURRENCES) {
    throw new ToolError(`number_of_lessons must be a whole number from 1 to ${MAX_OCCURRENCES} for a repeating lesson`);
  }
  const duration = input?.duration_mins == null ? 55 : Number(input.duration_mins);
  if (!Number.isInteger(duration) || duration < 15 || duration > 180) throw new ToolError('duration_mins must be between 15 and 180');
  const start = londonToUtc(input?.first_lesson_local);
  if (!start || !/T\d{2}:\d{2}$/.test(String(input?.first_lesson_local))) {
    throw new ToolError('first_lesson_local must be a UK date and time like 2026-12-15T16:00');
  }
  if (start.getTime() <= Date.now()) throw new ToolError('That time is in the past. Ask the user for a future date.');

  const enrolments = await listEnrolments(caller);
  let matches = enrolments.filter((e) => {
    const student = norm(e.students?.student_name);
    return student.includes(name) || name.split(' ').every((part) => student.includes(part));
  });
  if (input?.subject) {
    const subj = norm(input.subject);
    const bySubject = matches.filter((e) => norm(e.subject).includes(subj) || subj.includes(norm(e.subject)));
    if (bySubject.length) matches = bySubject;
  }
  if (!matches.length) {
    return {
      ok: false,
      problem: `No active enrolment found for "${input.student_name}".`,
      active_students: [...new Set(enrolments.map((e) => `${e.students?.student_name} (${e.subject})`))].slice(0, 30),
    };
  }
  if (matches.length > 1) {
    return {
      ok: false,
      problem: 'More than one enrolment matches. Ask the user which one.',
      candidates: matches.map((e) => `${e.students?.student_name} — ${e.level} ${e.subject} with ${e.tutors?.name || 'no tutor'}`),
    };
  }
  const e = matches[0];
  if (!e.tutor_id) {
    return { ok: false, problem: `${e.students?.student_name}'s ${e.subject} enrolment has no tutor assigned yet, so a lesson can't be booked. An admin needs to assign one.` };
  }

  const interval = repeat === 'fortnightly' ? 2 : 1;
  const tutorName = e.tutors?.name || null;
  const dates = [];
  for (let i = 0; i < count; i++) {
    const s = i === 0 ? start : addLondonWeeks(start, i * interval);
    const end = new Date(s.getTime() + duration * 60000);
    let clash = false;
    if (tutorName) {
      const c = await dbGet(
        `/bookings?tutor_name=eq.${encodeURIComponent(tutorName)}&status=neq.cancelled` +
        `&start_time=gte.${s.toISOString()}&start_time=lt.${end.toISOString()}&select=id&limit=1`,
      );
      clash = c.length > 0;
    }
    dates.push({ start: s.toISOString(), label: formatLondon(s), clash });
  }
  const clashes = dates.filter((d) => d.clash).length;
  const fee = e.rate_pence || 0;

  const proposal = {
    kind: 'create_lesson',
    enrolmentId: e.id,
    studentName: e.students?.student_name,
    subject: e.subject,
    level: e.level,
    tutorName,
    startTime: start.toISOString(),
    intervalWeeks: interval,
    occurrences: count,
    durationMins: duration,
    lessonType: e.level === 'A-Level' ? 'alevel' : 'gcse',
    feePence: fee,
    repeat,
    dates,
    clashes,
  };
  return {
    ok: true,
    proposal,
    summary: `${count} × ${duration}-min ${e.level} ${e.subject} lesson${count > 1 ? 's' : ''} for ${e.students?.student_name}`
      + ` with ${tutorName}, ${repeat === 'none' ? 'on' : `${repeat} from`} ${formatLondon(start)}, ${gbp(fee)} each`
      + (clashes ? `. ${clashes} date(s) clash with an existing lesson and will be skipped.` : '.'),
  };
}

module.exports = {
  ToolError, TUTOR_SHARE,
  getLessons, getEarningsSummary, getLessonsAwaitingOutcome, getStudents,
  getFamilyBalances, getBusinessSummary, getTutorPayouts, getPendingSignups,
  proposeLesson,
};
