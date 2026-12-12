const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadWithMocks, makeRes } = require('./helpers/loadWithMocks');

// SCRUM-46: business health signals reusing existing data (bookings,
// payment failures, pending payouts, webhook activity) rather than a
// separate paid monitoring service.

test('health stats summarizes bookings/payment failures/payouts/webhooks', async () => {
  const handler = loadWithMocks('api/health.js', {
    db: {
      dbGet: async (path) => {
        if (path.startsWith('/bookings?start_time')) return [{ id: 'b1' }, { id: 'b2' }];
        if (path.startsWith('/bookings?status=eq.payment_failed')) return [{ id: 'b3' }];
        if (path.startsWith('/payouts?status=eq.requested')) return [{ amount_pence: 5000 }, { amount_pence: 3000 }];
        if (path.startsWith('/stripe_webhook_events')) return [{ event_id: 'evt_1' }];
        return [];
      },
    },
  });
  const res = makeRes();
  await handler({}, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.stats.bookingsToday, 2);
  assert.equal(res.body.stats.paymentFailuresLast7Days, 1);
  assert.equal(res.body.stats.pendingPayoutsCount, 2);
  assert.equal(res.body.stats.pendingPayoutsPence, 8000);
  assert.match(res.body.stats.stripeWebhooksReceivedLast7Days, /receiving events/);
});

test('health stats flags no recent webhook activity', async () => {
  const handler = loadWithMocks('api/health.js', {
    db: { dbGet: async () => [] },
  });
  const res = makeRes();
  await handler({}, res);
  assert.equal(res.statusCode, 200);
  assert.match(res.body.stats.stripeWebhooksReceivedLast7Days, /none received/);
});

test('health reports whether the deployment can take real money', async () => {
  const saved = { ...process.env };
  process.env.STRIPE_SECRET_KEY = '';
  process.env.STRIPE_WEBHOOK_SECRET = '';
  process.env.EMAIL_FROM = 'onboarding@resend.dev';
  process.env.FRONTEND_URL = 'http://localhost:3000';
  try {
    const handler = loadWithMocks('api/health.js', { db: { dbGet: async () => [] } });
    const res = makeRes();
    await handler({}, res);
    assert.match(res.body.launch.stripeLiveMode, /test keys/);
    assert.match(res.body.launch.stripeWebhookSecret, /missing/);
    assert.match(res.body.launch.emailSender, /not on a verified domain/);
    assert.match(res.body.launch.frontendUrl, /not an https URL/);
    assert.equal(res.body.env.STRIPE_WEBHOOK_SECRET, '✗ MISSING');
    assert.ok(!('STRIPE_PUBLISHABLE_KEY' in res.body.env), 'the backend never reads the publishable key');
  } finally {
    process.env = saved;
  }
});

test('health recognises live Stripe keys', async () => {
  const saved = { ...process.env };
  process.env.STRIPE_SECRET_KEY = 'sk_live_x';
  try {
    const handler = loadWithMocks('api/health.js', { db: { dbGet: async () => [] } });
    // health.js requires stripe lazily; stand it in so the test never
    // reaches Stripe's servers with a fake key.
    const stripePath = require.resolve('stripe');
    require.cache[stripePath] = {
      id: stripePath, filename: stripePath, loaded: true,
      exports: () => ({ accounts: { retrieve: async () => ({ id: 'acct_1' }), list: async () => ({}) } }),
    };
    const res = makeRes();
    await handler({}, res);
    assert.match(res.body.launch.stripeLiveMode, /live keys/);
    assert.equal(res.body.stripe.mode, 'LIVE');
  } finally {
    process.env = saved;
  }
});
