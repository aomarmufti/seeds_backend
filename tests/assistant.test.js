// api/assistant.js — the portal assistant.
//
// What these pin down, in order of how bad it would be to get wrong:
//   1. Scope. A tutor's question can only ever read that tutor's lessons, even
//      if the model asks for someone else's; admin tools are never offered to
//      a tutor and refuse to run for one.
//   2. Proposals write nothing. Only the confirm route creates lessons, and it
//      goes through lib/lessons.js with the caller's own identity.
//   3. Money. Earned / projected / paid-out follow the same rules as the
//      Earnings page and the payout sweep.
// The Anthropic client is replaced by a script of canned responses, so no
// test touches the network and each asserts exactly what the model was sent.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadWithMocks, makeRes } = require('./helpers/loadWithMocks');
const { londonDate } = require('../lib/time');

const tutorCaller = { id: 'tutor-user-1', role: 'tutor', email: 'azeem@example.com' };
const adminCaller = { id: 'admin-1', role: 'admin', email: 'admin@example.com' };
const studentCaller = { id: 'parent-1', role: 'student', email: 'parent@example.com' };

const DAY = 86400000;
const iso = (offsetDays, hour = 16) => {
  const d = new Date(Date.now() + offsetDays * DAY);
  d.setUTCHours(hour, 0, 0, 0);
  return d.toISOString();
};
const endOf = (start, mins = 55) => new Date(new Date(start).getTime() + mins * 60000).toISOString();

function booking(over) {
  const start = over.start_time || iso(-3);
  return {
    id: over.id || Math.random().toString(36).slice(2),
    start_time: start, end_time: endOf(start), tutor_name: 'Azeem Omar-Mufti', subject: 'Maths',
    lesson_type: 'gcse', fee_pence: 4000, status: 'confirmed', payment_status: 'unbilled',
    delivery_status: null, paid_out_at: null, student_id: 'stu-1',
    students: { student_name: 'Ibrahim Khan', parent_name: 'Sara Khan' },
    ...over,
  };
}

// A scripted stand-in for the Anthropic client. Each entry is either a
// response object or a function of the request params returning one.
function fakeClient(script) {
  const calls = [];
  const create = async (params) => {
    calls.push(JSON.parse(JSON.stringify(params)));
    const next = script.shift();
    if (!next) throw new Error('fake client ran out of responses');
    return typeof next === 'function' ? next(params) : next;
  };
  return { calls, client: { beta: { messages: { create } }, messages: { create } } };
}

const toolUse = (name, input, id = 'tu_1') => ({
  stop_reason: 'tool_use',
  content: [{ type: 'tool_use', id, name, input }],
  usage: { input_tokens: 100, output_tokens: 20 },
});
const finalText = (text) => ({
  stop_reason: 'end_turn',
  content: [{ type: 'text', text }],
  usage: { input_tokens: 150, output_tokens: 30 },
});

function load({ caller = tutorCaller, client, db = {}, configured = true, rpc, extraMocks = {} } = {}) {
  const queries = [];
  const posts = [];
  const handler = loadWithMocks('api/assistant.js', {
    auth: { requireAuth: async (req, res) => { if (!caller) { res.status(401).json({ error: 'Unauthorized' }); return null; } return caller; } },
    db: {
      dbGet: async (p) => {
        queries.push(p);
        if (db.dbGet) { const r = await db.dbGet(p); if (r !== undefined) return r; }
        if (p.startsWith('/profiles?id=eq.tutor-user-1')) return [{ tutor_name: 'Azeem Omar-Mufti', tutor_id: 'tut-1', full_name: 'Azeem' }];
        return [];
      },
      dbPost: async (p, body) => { posts.push({ p, body }); return { id: `new-${posts.length}`, ...body }; },
      dbRpc: rpc || (async () => true),
      supabaseRequest: async (p, opts) => { posts.push({ p, body: opts && opts.body }); return { ok: true, json: async () => ({}) }; },
    },
    extra: {
      'lib/assistant/client.js': { getClient: () => client, isConfigured: () => configured },
      ...extraMocks,
    },
  });
  return { handler, queries, posts };
}

const ask = (handler, text, query = {}) => {
  const res = makeRes();
  return handler({ method: 'POST', query, headers: {}, body: { messages: [{ role: 'user', content: text }] } }, res).then(() => res);
};

// ── Access ────────────────────────────────────────────────────────────────

test('a signed-out caller is refused', async () => {
  const { handler } = load({ caller: null, client: fakeClient([]).client });
  const res = await ask(handler, 'hi');
  assert.equal(res.statusCode, 401);
});

test('a family account cannot use the assistant', async () => {
  const { handler } = load({ caller: studentCaller, client: fakeClient([]).client });
  const res = await ask(handler, 'how much do I owe?');
  assert.equal(res.statusCode, 403);
});

test('says plainly when the API key is missing, without calling anything', async () => {
  const f = fakeClient([]);
  const { handler } = load({ client: f.client, configured: false });
  const res = await ask(handler, 'hi');
  assert.equal(res.statusCode, 503);
  assert.match(res.body.error, /switched on/);
  assert.equal(f.calls.length, 0);
});

test('the daily question cap returns 429 before any model call', async () => {
  const f = fakeClient([]);
  const { handler } = load({ client: f.client, rpc: async () => false });
  const res = await ask(handler, 'hi');
  assert.equal(res.statusCode, 429);
  assert.equal(f.calls.length, 0);
});

test('malformed history is a 400, not a model call', async () => {
  const f = fakeClient([]);
  const { handler } = load({ client: f.client });
  const res = makeRes();
  await handler({ method: 'POST', query: {}, headers: {}, body: { messages: [{ role: 'user', content: 'x'.repeat(5000) }] } }, res);
  assert.equal(res.statusCode, 400);
  assert.equal(f.calls.length, 0);
});

// ── Scope ─────────────────────────────────────────────────────────────────

test('a tutor is never offered the admin tools', async () => {
  const f = fakeClient([finalText('Hello')]);
  const { handler } = load({ client: f.client });
  await ask(handler, 'hi');
  const names = f.calls[0].tools.map((t) => t.name).sort();
  assert.deepEqual(names, ['get_earnings_summary', 'get_lessons', 'get_lessons_awaiting_outcome', 'get_students', 'propose_lesson']);
  // and nothing in a tutor's tool schema lets the model name another tutor
  assert.ok(!JSON.stringify(f.calls[0].tools).includes('tutor_name'));
});

test('an admin tool requested by name during a tutor session is refused, and no family data is read', async () => {
  const f = fakeClient([toolUse('get_family_balances', {}), finalText('I cannot see that.')]);
  const { handler, queries } = load({ client: f.client });
  const res = await ask(handler, 'who owes money?');
  assert.equal(res.statusCode, 200);
  const result = f.calls[1].messages.at(-1).content[0];
  assert.equal(result.is_error, true);
  assert.ok(!queries.some((q) => q.startsWith('/students')), 'students table must not be read');
});

test("a tutor's lesson lookup is filtered by their own name even if the model names another tutor", async () => {
  const f = fakeClient([toolUse('get_lessons', { tutor_name: 'Suleiman', from_date: '2026-01-01' }), finalText('ok')]);
  const { handler, queries } = load({ client: f.client });
  await ask(handler, 'what are Suleiman\'s lessons?');
  const bookingQueries = queries.filter((q) => q.startsWith('/bookings'));
  assert.equal(bookingQueries.length, 1);
  assert.match(bookingQueries[0], /tutor_name=eq\.Azeem%20Omar-Mufti/);
  assert.ok(!bookingQueries[0].includes('Suleiman'));
});

// ── Money ─────────────────────────────────────────────────────────────────

test('tutor earnings: earned, projected, paid out and awaiting payout follow the payout rules', async () => {
  const rows = [
    booking({ delivery_status: 'delivered', payment_status: 'paid', paid_out_at: iso(-1) }), // paid out
    booking({ delivery_status: 'delivered', payment_status: 'paid' }),                       // ready for payout
    booking({ delivery_status: 'no_show', payment_status: 'unbilled' }),                     // billable, family not paid
    booking({ delivery_status: 'waived', payment_status: 'unbilled' }),                      // not billable
    booking({ start_time: iso(-2), delivery_status: null }),                                 // finished, unrecorded
    booking({ start_time: iso(2) }),                                                         // upcoming
    booking({ start_time: iso(3), status: 'cancelled', delivery_status: 'waived' }),         // cancelled
    booking({ delivery_status: 'delivered', fee_pence: 0, lesson_type: 'trial', payment_status: 'free' }),
  ];
  const f = fakeClient([toolUse('get_earnings_summary', {}), finalText('done')]);
  const { handler } = load({ client: f.client, db: { dbGet: async (p) => (p.startsWith('/bookings') ? rows : undefined) } });
  await ask(handler, 'how much have I earned?');
  const out = JSON.parse(f.calls[1].messages.at(-1).content[0].content);
  // billable: 3 × £40 = £120 → 78% = £93.60
  assert.equal(out.money.earned, '£93.60');
  // + upcoming £40 + unrecorded £40 = £80 → £62.40
  assert.equal(out.money.still_to_earn_from_scheduled_or_unrecorded_lessons, '£62.40');
  assert.equal(out.money.projected_total_if_every_scheduled_lesson_goes_ahead, '£156.00');
  assert.equal(out.money.paid_out_already, '£31.20');
  assert.equal(out.money.awaiting_payout_family_has_paid, '£31.20');
  assert.equal(out.money.awaiting_payout_family_not_paid_yet, '£31.20');
  assert.equal(out.lessons.taught, 3); // two paid deliveries + the free trial
  assert.equal(out.lessons.free_lessons_taught, 1);
  assert.equal(out.lessons.upcoming, 1);
  assert.equal(out.lessons.finished_but_outcome_not_recorded, 1);
});

test('admin family balances: failed payments and stale unbilled lessons are flagged as behind; upcoming lessons are not owed', async () => {
  const rows = [
    booking({ student_id: 'stu-1', delivery_status: 'delivered', payment_status: 'failed', start_time: iso(-4) }),
    booking({ student_id: 'stu-2', delivery_status: 'delivered', payment_status: 'unbilled', start_time: iso(-2) }),
    booking({ student_id: 'stu-3', delivery_status: 'delivered', payment_status: 'unbilled', start_time: iso(-20) }),
    booking({ student_id: 'stu-3', start_time: iso(5) }), // upcoming: not owed
  ];
  const students = [
    { id: 'stu-1', student_name: 'Amina', parent_name: 'A Parent', billing_cycle: 'weekly' },
    { id: 'stu-2', student_name: 'Yusuf', parent_name: 'Y Parent', billing_cycle: 'weekly' },
    { id: 'stu-3', student_name: 'Zara', parent_name: 'Z Parent', billing_cycle: 'weekly' },
  ];
  const f = fakeClient([toolUse('get_family_balances', {}), finalText('done')]);
  const { handler } = load({
    caller: adminCaller, client: f.client,
    db: { dbGet: async (p) => (p.startsWith('/bookings') ? rows : p.startsWith('/students') ? students : undefined) },
  });
  await ask(handler, 'are payments up to date?');
  const out = JSON.parse(f.calls[1].messages.at(-1).content[0].content);
  assert.equal(out.total_outstanding, '£120.00');
  assert.equal(out.total_failed, '£40.00');
  assert.equal(out.families_behind, 2);
  const byName = Object.fromEntries(out.items.map((x) => [x.student, x]));
  assert.match(byName.Amina.status, /BEHIND/);
  assert.match(byName.Zara.status, /BEHIND/);
  assert.equal(byName.Zara.total_owed, '£40.00', 'the upcoming lesson is not owed');
  assert.equal(byName.Yusuf.status, 'within normal billing cycle');
});

// ── Proposals and confirmation ────────────────────────────────────────────

const ENROLMENT = {
  id: '33333333-3333-3333-3333-333333333333', subject: 'Mathematics', level: 'GCSE', status: 'active',
  rate_pence: 4000, tutor_id: 'tut-1', student_id: 'stu-1',
  students: { student_name: 'Ibrahim Khan' }, tutors: { name: 'Azeem Omar-Mufti' },
};

test('propose_lesson returns a proposal card and writes nothing', async () => {
  const first = `${londonDate(new Date(Date.now() + 10 * DAY))}T16:00`;
  const f = fakeClient([
    toolUse('propose_lesson', { student_name: 'ibrahim', first_lesson_local: first, repeat: 'fortnightly', number_of_lessons: 3 }),
    finalText('Please check the card and press Confirm.'),
  ]);
  const { handler, posts } = load({ client: f.client, db: { dbGet: async (p) => (p.startsWith('/enrolments') ? [ENROLMENT] : undefined) } });
  const res = await ask(handler, 'book ibrahim every other week at 4pm, 3 lessons');
  assert.equal(res.statusCode, 200);
  assert.equal(posts.length, 0, 'nothing may be written by a proposal');
  assert.equal(res.body.proposals.length, 1);
  const p = res.body.proposals[0];
  assert.equal(p.enrolmentId, ENROLMENT.id);
  assert.equal(p.intervalWeeks, 2);
  assert.equal(p.dates.length, 3);
  assert.equal(new Date(p.dates[1].start) - new Date(p.dates[0].start) >= 13 * DAY, true);
  // the model sees a summary, not the instruction that it has booked anything
  const toModel = JSON.parse(f.calls[1].messages.at(-1).content[0].content);
  assert.match(toModel.shown_to_user, /Nothing is booked/);
});

test('propose_lesson asks for clarification when two enrolments match', async () => {
  const first = `${londonDate(new Date(Date.now() + 10 * DAY))}T16:00`;
  const f = fakeClient([toolUse('propose_lesson', { student_name: 'ibrahim', first_lesson_local: first, repeat: 'none' }), finalText('Which one?')]);
  const two = [ENROLMENT, { ...ENROLMENT, id: '44444444-4444-4444-4444-444444444444', subject: 'Physics' }];
  const { handler } = load({ client: f.client, db: { dbGet: async (p) => (p.startsWith('/enrolments') ? two : undefined) } });
  const res = await ask(handler, 'book ibrahim');
  assert.equal(res.body.proposals.length, 0);
  const toModel = JSON.parse(f.calls[1].messages.at(-1).content[0].content);
  assert.equal(toModel.ok, false);
  assert.equal(toModel.candidates.length, 2);
});

test('confirm-lesson creates a fortnightly series at the same UK time across the clock change, and audits it', async () => {
  const f = fakeClient([]);
  const { handler, posts } = load({
    client: f.client,
    db: {
      dbGet: async (p) => {
        if (p.startsWith('/enrolments?id=eq.')) return [ENROLMENT];
        if (p.startsWith('/profiles?id=eq.tutor-user-1&tutor_id=eq.tut-1')) return [{ id: 'tutor-user-1' }];
        if (p.startsWith('/tutors?id=eq.')) return [{ name: 'Azeem Omar-Mufti' }];
        return undefined;
      },
    },
  });
  const res = makeRes();
  await handler({
    method: 'POST', headers: {}, query: { action: 'confirm-lesson' },
    // 16 March 2027, 4pm GMT; the clocks go forward on 28 March.
    body: { enrolmentId: ENROLMENT.id, startTime: '2027-03-16T16:00:00.000Z', intervalWeeks: 2, occurrences: 2, durationMins: 55, lessonType: 'gcse' },
  }, res);
  assert.equal(res.statusCode, 201);
  assert.equal(f.calls.length, 0, 'confirming never involves the model');
  const created = posts.filter((x) => x.p === '/bookings').map((x) => x.body.start_time);
  assert.deepEqual(created, ['2027-03-16T16:00:00.000Z', '2027-03-30T15:00:00.000Z']); // 4pm GMT, then 4pm BST
  assert.ok(posts.some((x) => x.p === '/admin_audit_log' && x.body.includes('assistant-create-lesson')));
});

test('confirm-lesson for an enrolment the tutor does not teach is refused', async () => {
  const { handler, posts } = load({
    client: fakeClient([]).client,
    db: {
      dbGet: async (p) => {
        if (p.startsWith('/enrolments?id=eq.')) return [{ ...ENROLMENT, tutor_id: 'someone-else' }];
        if (p.startsWith('/profiles?id=eq.tutor-user-1&tutor_id')) return [];
        if (p.startsWith('/students?id=eq.')) return [{ parent_email: 'other@example.com' }];
        if (p.startsWith('/profiles?id=eq.tutor-user-1&select=tutor_name&')) return [{ tutor_name: 'Azeem Omar-Mufti' }];
        return undefined;
      },
    },
  });
  const res = makeRes();
  await handler({ method: 'POST', headers: {}, query: { action: 'confirm-lesson' }, body: { enrolmentId: ENROLMENT.id, startTime: '2027-03-16T16:00:00.000Z', occurrences: 1 } }, res);
  assert.equal(res.statusCode, 403);
  assert.equal(posts.filter((x) => x.p === '/bookings').length, 0);
});

// ── Model call shape ──────────────────────────────────────────────────────

test('the stable system prompt is cached and the date sits after the cache breakpoint', async () => {
  const f = fakeClient([finalText('hi')]);
  const { handler } = load({ client: f.client });
  await ask(handler, 'hi');
  const sys = f.calls[0].system;
  assert.deepEqual(sys[0].cache_control, { type: 'ephemeral' });
  assert.ok(!sys[0].text.includes('Calendar facts'));
  assert.match(sys[1].text, /Calendar facts/);
  assert.equal(f.calls[0].output_config.effort, 'low');
});

test('a provider failure never reaches the browser verbatim', async () => {
  const f = fakeClient([() => { throw new Error('secret upstream detail'); }]);
  const { handler } = load({ client: f.client });
  const res = await ask(handler, 'hi');
  assert.equal(res.statusCode, 500);
  assert.ok(!JSON.stringify(res.body).includes('secret upstream detail'));
});

test('the portal lessons endpoint refuses an interval other than weekly or fortnightly', async () => {
  const handler = loadWithMocks('api/lifecycle.js', { auth: { requireAuth: async () => tutorCaller } });
  const res = makeRes();
  await handler({ method: 'POST', headers: {}, query: { resource: 'lessons' },
    body: { enrolmentId: ENROLMENT.id, startTime: '2027-03-16T16:00:00.000Z', recurringWeeks: 4, intervalWeeks: 3 } }, res);
  assert.equal(res.statusCode, 400);
  assert.match(res.body.error, /intervalWeeks/);
});
