// lib/assistant/tools.js — the tool list each role is offered, and dispatch.
//
// A tutor's request never contains the admin tools at all, so the model
// cannot even ask for another family's balance. The functions in data.js
// re-check the role anyway: the tool list is the first fence, not the only one.
const data = require('./data');

const dateRange = {
  from_date: { type: 'string', description: 'First day to include, YYYY-MM-DD (UK date). Omit for no lower bound.' },
  to_date: { type: 'string', description: 'Last day to include, YYYY-MM-DD (UK date), inclusive. Omit for no upper bound.' },
};

const obj = (properties = {}, required = []) => ({
  type: 'object', properties, required, additionalProperties: false,
});

const TOOLS = {
  get_lessons: {
    roles: ['tutor', 'admin'],
    run: data.getLessons,
    def: (role) => ({
      name: 'get_lessons',
      description: role === 'admin'
        ? 'List lessons in a date range for every tutor, or one tutor. Each lesson has time, student, tutor, subject, state (upcoming / outcome / not recorded), fee, family payment status and whether the tutor has been paid out.'
        : 'List the signed-in tutor\'s own lessons in a date range: time, student, subject, state (upcoming / outcome / not recorded), fee, family payment status and whether the tutor has been paid out for it.',
      input_schema: obj({
        ...dateRange,
        student_name: { type: 'string', description: 'Only lessons for students whose name contains this.' },
        include_cancelled: { type: 'boolean', description: 'Include cancelled lessons. Default false.' },
        ...(role === 'admin' ? { tutor_name: { type: 'string', description: 'Exact tutor name to filter by. Omit for all tutors.' } } : {}),
      }),
    }),
  },
  get_earnings_summary: {
    roles: ['tutor', 'admin'],
    run: data.getEarningsSummary,
    def: (role) => ({
      name: 'get_earnings_summary',
      description: (role === 'admin' ? 'For one named tutor: ' : 'For the signed-in tutor: ')
        + 'counts of lessons taught / upcoming / unrecorded in a date range, and money: earned, projected (if every scheduled lesson goes ahead), paid out already, and awaiting payout (split by whether the family has paid). Use for "how much will I make this week/month", "how many lessons have I done", "what have I been paid".',
      input_schema: obj({
        ...dateRange,
        ...(role === 'admin' ? { tutor_name: { type: 'string', description: 'Exact tutor name.' } } : {}),
      }, role === 'admin' ? ['tutor_name'] : []),
    }),
  },
  get_lessons_awaiting_outcome: {
    roles: ['tutor', 'admin'],
    run: data.getLessonsAwaitingOutcome,
    def: (role) => ({
      name: 'get_lessons_awaiting_outcome',
      description: 'Finished lessons where nobody has recorded what happened yet. These are not billed to the family or paid to the tutor until recorded.',
      input_schema: obj(role === 'admin' ? { tutor_name: { type: 'string', description: 'Exact tutor name. Omit for all tutors.' } } : {}),
    }),
  },
  get_students: {
    roles: ['tutor', 'admin'],
    run: data.getStudents,
    def: (role) => ({
      name: 'get_students',
      description: role === 'admin'
        ? 'All enrolments: student, parent, subject, level, status, rate per lesson and tutor.'
        : 'The signed-in tutor\'s students: one row per student and subject, with level, status and rate per lesson.',
      input_schema: obj({ include_inactive: { type: 'boolean', description: 'Include paused, ended and pending enrolments. Default false.' } }),
    }),
  },
  get_family_balances: {
    roles: ['admin'],
    run: data.getFamilyBalances,
    def: () => ({
      name: 'get_family_balances',
      description: 'Per family: money owed for lessons that already happened, split into payment failed / payment link sent / not yet billed, the oldest unpaid lesson, and whether they are BEHIND or within their normal billing cycle. Use for "are payments up to date", "who owes us money and how much".',
      input_schema: obj(),
    }),
  },
  get_business_summary: {
    roles: ['admin'],
    run: data.getBusinessSummary,
    def: () => ({
      name: 'get_business_summary',
      description: 'Whole-business numbers for a date range: lessons taught / upcoming / cancelled, value billed, collected from families, outstanding, refunded, tutor share, Seeds margin, and a per-tutor breakdown.',
      input_schema: obj(dateRange),
    }),
  },
  get_tutor_payouts: {
    roles: ['admin'],
    run: data.getTutorPayouts,
    def: () => ({
      name: 'get_tutor_payouts',
      description: 'Per tutor: earnings not yet paid out, split into ready to pay (family has paid) and waiting on the family; whether their bank is connected and whether the next automatic payout will pay them.',
      input_schema: obj(),
    }),
  },
  get_pending_signups: {
    roles: ['admin'],
    run: data.getPendingSignups,
    def: () => ({
      name: 'get_pending_signups',
      description: 'Accounts waiting for an admin to approve them.',
      input_schema: obj(),
    }),
  },
  propose_lesson: {
    roles: ['tutor', 'admin'],
    run: data.proposeLesson,
    proposes: true,
    def: (role) => ({
      name: 'propose_lesson',
      description: 'Prepare a lesson booking — one-off, weekly or fortnightly — for '
        + (role === 'admin' ? 'any student' : 'one of the signed-in tutor\'s own students')
        + '. This does NOT book anything: it shows the user a confirmation card with every date, the fee and any clashes, and the booking happens only if they press Confirm. If the student or time is ambiguous, ask the user rather than guessing.',
      input_schema: obj({
        student_name: { type: 'string', description: 'Student\'s name as the user said it (first name is fine).' },
        subject: { type: 'string', description: 'Subject, if the student has more than one.' },
        first_lesson_local: { type: 'string', description: 'First lesson in UK time, YYYY-MM-DDTHH:MM (24-hour).' },
        repeat: { type: 'string', enum: ['none', 'weekly', 'fortnightly'], description: 'none = a single lesson.' },
        number_of_lessons: { type: 'integer', description: 'Total lessons in the series including the first (1–26). Required when repeating.' },
        duration_mins: { type: 'integer', description: 'Length in minutes. Default 55.' },
      }, ['student_name', 'first_lesson_local', 'repeat']),
    }),
  },
};

function toolsFor(role) {
  return Object.values(TOOLS).filter((t) => t.roles.includes(role)).map((t) => t.def(role));
}

// Runs one tool call. Returns { content, isError, proposal }.
async function runTool(caller, name, input) {
  const tool = TOOLS[name];
  if (!tool || !tool.roles.includes(caller.role)) {
    return { content: `Unknown tool ${name}.`, isError: true };
  }
  try {
    const result = await tool.run(caller, input || {});
    const proposal = tool.proposes && result?.ok ? result.proposal : null;
    // The model gets the summary; the full proposal (every date) goes to
    // the confirmation card, not back into the conversation.
    const forModel = proposal
      ? { ok: true, summary: result.summary, clashes: proposal.clashes,
          shown_to_user: 'A confirmation card with every date is now on screen. Nothing is booked until the user presses Confirm on it.' }
      : result;
    return { content: JSON.stringify(forModel), isError: false, proposal };
  } catch (e) {
    if (e instanceof data.ToolError) return { content: e.message, isError: true };
    throw e;
  }
}

module.exports = { toolsFor, runTool };
