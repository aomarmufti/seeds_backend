const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadWithMocks, makeRes } = require('./helpers/loadWithMocks');

test('reschedule-booking succeeds when no conflict', async () => {
  const handler = loadWithMocks('api/analytics.js', {
    db: { supabaseRequest: async () => ({ ok: true, json: async () => ({}) }) },
  });
  const res = makeRes();
  await handler({ method: 'POST', body: { action: 'reschedule-booking', bookingId: 'b1', newStartTime: new Date().toISOString() } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
});

test('reschedule-booking returns a friendly 409 on tutor overlap', async () => {
  const handler = loadWithMocks('api/analytics.js', {
    db: {
      supabaseRequest: async () => ({
        ok: false,
        json: async () => ({ code: '23P01', message: 'conflicting key value violates exclusion constraint "bookings_no_tutor_overlap"' }),
      }),
    },
  });
  const res = makeRes();
  await handler({ method: 'POST', body: { action: 'reschedule-booking', bookingId: 'b1', newStartTime: new Date().toISOString() } }, res);
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.conflict, true);
});

test('reschedule-booking requires bookingId and newStartTime', async () => {
  const handler = loadWithMocks('api/analytics.js');
  const res = makeRes();
  await handler({ method: 'POST', body: { action: 'reschedule-booking' } }, res);
  assert.equal(res.statusCode, 400);
});

test('cancel-booking marks the booking cancelled without a refund when unpaid', async () => {
  const handler = loadWithMocks('api/analytics.js', {
    db: {
      dbGet: async () => [{ id: 'b1', stripe_payment_intent_id: null }],
      supabaseRequest: async () => ({ ok: true, json: async () => ({}) }),
    },
  });
  const res = makeRes();
  await handler({ method: 'POST', body: { action: 'cancel-booking', bookingId: 'b1' } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.refunded, false);
});

test('unknown analytics POST action returns 400', async () => {
  const handler = loadWithMocks('api/analytics.js');
  const res = makeRes();
  await handler({ method: 'POST', body: { action: 'not-a-real-action' } }, res);
  assert.equal(res.statusCode, 400);
});

// SCRUM-13: this endpoint's own comment documented "any authenticated
// request" as the intended access model, but the requireAuth call
// implementing it was missing — every student's name/email/phone/Stripe
// customer id was reachable with zero authentication.
test('resource=students requires authentication', async () => {
  const handler = loadWithMocks('api/analytics.js', {
    auth: { requireAuth: async (req, res) => { res.status(401).json({ error: 'Unauthorized' }); return null; } },
  });
  const res = makeRes();
  await handler({ method: 'GET', query: { resource: 'students' } }, res);
  assert.equal(res.statusCode, 401);
});

test('resource=students gives an admin every record', async () => {
  const paths = [];
  const handler = loadWithMocks('api/analytics.js', {
    db: { dbGet: async (p) => { paths.push(p); return [{ id: 's1', student_name: 'S' }, { id: 's2' }]; } },
  });
  const res = makeRes();
  await handler({ method: 'GET', query: { resource: 'students' } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.length, 2);
  assert.ok(paths[0].startsWith('/students?select=*'));
});

// The leak this replaces: every family's row, phone numbers and Stripe ids
// included, went to any signed-in user and the portal filtered client-side.
test('resource=students gives a tutor only the families they teach, without phone or Stripe ids', async () => {
  const paths = [];
  const handler = loadWithMocks('api/analytics.js', {
    auth: { requireAuth: async () => ({ id: 'tutor-1', role: 'tutor', email: 'tutor@example.com' }) },
    db: {
      dbGet: async (p) => {
        paths.push(p);
        if (p.startsWith('/profiles?')) return [{ tutor_id: 'tut-1', tutor_name: 'Ms Tutor' }];
        if (p.startsWith('/enrolments?')) return [{ student_id: 'enrolled' }];
        if (p.startsWith('/students?assigned_tutor=')) return [{ id: 'assigned' }];
        if (p.startsWith('/bookings?')) return [{ student_id: 'booked' }, { student_id: 'enrolled' }];
        if (p.startsWith('/students?id=in.')) {
          return [
            { id: 'enrolled', student_name: 'E', bookings: [{ id: 'b1', tutor_name: 'Ms Tutor' }, { id: 'b2', tutor_name: 'Someone Else' }] },
            { id: 'assigned', student_name: 'A', bookings: [] },
            { id: 'booked', student_name: 'B' },
          ];
        }
        return [];
      },
    },
  });
  const res = makeRes();
  await handler({ method: 'GET', query: { resource: 'students' } }, res);
  assert.equal(res.statusCode, 200);

  const fetch = paths.find((p) => p.startsWith('/students?id=in.'));
  assert.ok(fetch, 'fetches only the scoped ids');
  for (const id of ['enrolled', 'assigned', 'booked']) assert.ok(fetch.includes(id));
  assert.ok(!fetch.includes('*'), 'no select=*');
  assert.ok(!fetch.includes('parent_phone') && !fetch.includes('stripe'), 'no phone or Stripe columns');

  const enrolled = res.body.find((s) => s.id === 'enrolled');
  assert.deepEqual(enrolled.bookings.map((b) => b.id), ['b1'], "another tutor's lessons are dropped");
  assert.deepEqual(enrolled.tutor_names, ['Ms Tutor']);
  assert.deepEqual(res.body.find((s) => s.id === 'assigned').tutor_names, []);
});

test('resource=students gives a tutor with no students an empty list without fetching students', async () => {
  const paths = [];
  const handler = loadWithMocks('api/analytics.js', {
    auth: { requireAuth: async () => ({ id: 'tutor-1', role: 'tutor', email: 'tutor@example.com' }) },
    db: {
      dbGet: async (p) => {
        paths.push(p);
        if (p.startsWith('/profiles?')) return [{ tutor_id: 'tut-1', tutor_name: 'Ms Tutor' }];
        return [];
      },
    },
  });
  const res = makeRes();
  await handler({ method: 'GET', query: { resource: 'students' } }, res);
  assert.deepEqual(res.body, []);
  assert.ok(!paths.some((p) => p.startsWith('/students?id=in.')));
});

test('resource=students gives a family only its own record', async () => {
  const paths = [];
  const handler = loadWithMocks('api/analytics.js', {
    auth: { requireAuth: async () => ({ id: 'parent-1', role: 'student', email: 'Parent@Example.com' }) },
    db: { dbGet: async (p) => { paths.push(p); return [{ id: 'mine' }]; } },
  });
  const res = makeRes();
  await handler({ method: 'GET', query: { resource: 'students' } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(paths.length, 1);
  assert.ok(paths[0].startsWith('/students?parent_email=eq.parent%40example.com'));
  assert.ok(!paths[0].includes('*'));
});

test('resource=students refuses a pending account', async () => {
  const handler = loadWithMocks('api/analytics.js', {
    auth: { requireAuth: async () => ({ id: 'p-1', role: 'pending', email: 'new@example.com' }) },
    db: { dbGet: async () => { throw new Error('must not query'); } },
  });
  const res = makeRes();
  await handler({ method: 'GET', query: { resource: 'students' } }, res);
  assert.equal(res.statusCode, 403);
});

test('resource=my-bookings returns only the caller\'s own bookings, scoped by their email', async () => {
  const handler = loadWithMocks('api/analytics.js', {
    auth: {
      requireAuth: async () => ({ id: 'parent-1', role: 'student', email: 'parent@example.com' }),
    },
    db: {
      dbGet: async (path) => {
        if (path.startsWith('/students')) return [{ id: 's1', stripe_customer_id: 'cus_1' }];
        return [{
          id: 'b1', subject: 'Maths', tutor_name: 'Azeem', lesson_type: 'gcse',
          start_time: '2026-08-01T10:00:00Z', fee_pence: 4000, status: 'confirmed',
          stripe_payment_intent_id: 'pi_1', payment_link: null,
        }];
      },
    },
  });
  const res = makeRes();
  await handler({ method: 'GET', query: { resource: 'my-bookings' } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.recentBookings.length, 1);
  assert.equal(res.body.recentBookings[0].parentEmail, 'parent@example.com');
  assert.equal(res.body.recentBookings[0].stripeCustomerId, 'cus_1');
});

test('resource=my-bookings requires an authenticated caller', async () => {
  const handler = loadWithMocks('api/analytics.js', {
    auth: { requireAuth: async (req, res) => { res.status(401).json({ error: 'Unauthorized' }); return null; } },
  });
  const res = makeRes();
  await handler({ method: 'GET', query: { resource: 'my-bookings' } }, res);
  assert.equal(res.statusCode, 401);
});

test('resource=my-bookings returns an empty list for a caller with no student record', async () => {
  const handler = loadWithMocks('api/analytics.js', {
    auth: { requireAuth: async () => ({ id: 'parent-2', role: 'student', email: 'nobody@example.com' }) },
    db: { dbGet: async () => [] },
  });
  const res = makeRes();
  await handler({ method: 'GET', query: { resource: 'my-bookings' } }, res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.recentBookings, []);
});

// SCRUM-13/live-bug: the tutor portal's "My Calendar" previously called the
// admin-only default resource with zero auth, which always 401'd for a
// real tutor — booked lessons never appeared. This is the fix.
test('resource=my-tutor-bookings returns only the caller\'s own bookings, scoped by their tutor_name', async () => {
  const handler = loadWithMocks('api/analytics.js', {
    auth: { requireAuth: async () => ({ id: 'tutor-1', role: 'tutor', email: 'tutor@example.com' }) },
    db: {
      dbGet: async (path) => {
        if (path.startsWith('/profiles')) return [{ tutor_name: 'Azeem Omar-Mufti' }];
        return [{
          id: 'b1', subject: 'Maths', tutor_name: 'Azeem Omar-Mufti', lesson_type: 'gcse',
          start_time: '2026-08-01T10:00:00Z', fee_pence: 4000, status: 'confirmed',
          meet_link: 'https://meet.example.com/x', student_id: 's1',
          students: { student_name: 'Jamie', parent_email: 'parent@example.com', stripe_customer_id: 'cus_1' },
        }];
      },
    },
  });
  const res = makeRes();
  await handler({ method: 'GET', query: { resource: 'my-tutor-bookings' } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.recentBookings.length, 1);
  assert.equal(res.body.recentBookings[0].studentName, 'Jamie');
  assert.equal(res.body.recentBookings[0].meetLink, 'https://meet.example.com/x');
  assert.equal(res.body.recentBookings[0].studentId, 's1');
});

test('resource=my-tutor-bookings requires an authenticated caller', async () => {
  const handler = loadWithMocks('api/analytics.js', {
    auth: { requireAuth: async (req, res) => { res.status(401).json({ error: 'Unauthorized' }); return null; } },
  });
  const res = makeRes();
  await handler({ method: 'GET', query: { resource: 'my-tutor-bookings' } }, res);
  assert.equal(res.statusCode, 401);
});

test('resource=my-tutor-bookings returns an empty list for a caller with no tutor_name', async () => {
  const handler = loadWithMocks('api/analytics.js', {
    auth: { requireAuth: async () => ({ id: 'student-1', role: 'student', email: 'student@example.com' }) },
    db: { dbGet: async () => [] },
  });
  const res = makeRes();
  await handler({ method: 'GET', query: { resource: 'my-tutor-bookings' } }, res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.recentBookings, []);
});

// Live bug: the admin dashboard's revenue/lesson figures counted any
// fee-bearing booking regardless of whether it was actually paid, or even
// cancelled — a scheduled-but-unpaid, payment_failed, or cancelled booking
// inflated "Total Revenue", the monthly chart, and every per-tutor figure.
// Under periodic billing every non-cancelled booking is status='confirmed'
// immediately (payment is deferred to the family's billing cycle), so
// payment_status — not status — is now the only thing that can tell "paid"
// apart from "confirmed but not yet billed/declined".
test('default admin dashboard only counts actually-paid bookings as revenue', async () => {
  const handler = loadWithMocks('api/analytics.js', {
    db: {
      dbGet: async (path) => {
        if (path.startsWith('/bookings')) {
          const now = new Date().toISOString();
          return [
            { id: 'b1', tutor_name: 'Azeem', lesson_type: 'gcse', fee_pence: 4000, status: 'confirmed', payment_status: 'paid', start_time: now },
            { id: 'b2', tutor_name: 'Azeem', lesson_type: 'gcse', fee_pence: 4000, status: 'confirmed', payment_status: 'unbilled', start_time: now },
            { id: 'b3', tutor_name: 'Azeem', lesson_type: 'gcse', fee_pence: 4000, status: 'confirmed', payment_status: 'failed', start_time: now },
            { id: 'b4', tutor_name: 'Azeem', lesson_type: 'gcse', fee_pence: 4000, status: 'cancelled', payment_status: 'unbilled', start_time: now },
          ];
        }
        if (path.startsWith('/students')) return [];
        if (path.startsWith('/payouts')) return [];
        return [];
      },
    },
  });
  const res = makeRes();
  await handler({ method: 'GET', query: {} }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.revenue.total, 4000, 'only the payment_status=paid booking should count as revenue');
  assert.equal(res.body.byType.gcse, 3, 'cancelled booking excluded from the lesson-type breakdown');
  assert.equal(res.body.tutors.Azeem.lessons, 3, 'cancelled booking excluded from per-tutor lesson count');
  assert.equal(res.body.tutors.Azeem.revenue, 4000, 'only the payment_status=paid booking counts toward per-tutor revenue');
});
