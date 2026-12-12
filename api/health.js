// api/health.js — full system diagnostics
// Visit https://seeds-backend-six.vercel.app/api/health for a complete status report
const { applyCors } = require('../lib/cors');
const { dbGet } = require('../lib/db');
const { requireAdmin } = require('../lib/auth');

module.exports = async (req, res) => {
  if (applyCors(req, res)) return;
  if (!(await requireAdmin(req, res))) return;

  const report = { time: new Date().toISOString(), env: {}, database: {}, stripe: {}, email: {} };

  // 1. Environment variables — the ones the code actually reads. The list
  // used to include STRIPE_PUBLISHABLE_KEY, which only the frontend uses
  // (as NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY), and miss the webhook and cron
  // secrets, without which payments and billing silently stop.
  const required = ['SUPABASE_URL', 'SUPABASE_SERVICE_KEY', 'SUPABASE_ANON_KEY',
                    'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'CRON_SECRET',
                    'RESEND_API_KEY', 'EMAIL_FROM', 'ADMIN_EMAIL', 'FRONTEND_URL',
                    'CAL_WEBHOOK_SIGNING_SECRET'];
  const optional = ['ANTHROPIC_API_KEY', 'ALLOWED_ORIGINS',
                    'MEET_LINK_AZEEM', 'MEET_LINK_SULEIMAN', 'MEET_LINK_ABDULMOEZ'];
  required.forEach(v => report.env[v] = process.env[v] ? '✓ set' : '✗ MISSING');
  optional.forEach(v => report.env[v] = process.env[v] ? '✓ set' : '– not set (optional)');

  // 2. Database tables
  const tables = ['students','bookings','payouts','leads','profiles',
                  'lesson_notes','homework','progress','messages','tutor_accounts'];
  for (const t of tables) {
    try {
      await dbGet(`/${t}?limit=1`);
      report.database[t] = '✓ ok';
    } catch (e) {
      report.database[t] = `✗ ${e.message.slice(0, 80)}`;
    }
  }

  // 3. Stripe + Connect
  if (process.env.STRIPE_SECRET_KEY) {
    try {
      const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
      const acct = await stripe.accounts.retrieve();
      report.stripe.key = '✓ valid';
      report.stripe.mode = process.env.STRIPE_SECRET_KEY.startsWith('sk_test') ? 'test' : 'LIVE';
      report.stripe.account = acct.id;
      try {
        await stripe.accounts.list({ limit: 1 });
        report.stripe.connect = '✓ enabled';
      } catch (e) {
        report.stripe.connect = '✗ NOT ENABLED — go to Stripe Dashboard → Connect → Get started, choose Express accounts';
      }
    } catch (e) {
      report.stripe.key = `✗ invalid: ${e.message.slice(0, 80)}`;
    }
  } else {
    report.stripe.key = '✗ STRIPE_SECRET_KEY missing';
  }

  // 4. Email note
  report.email.note = process.env.EMAIL_FROM === 'onboarding@resend.dev'
    ? '⚠ Using onboarding@resend.dev — Resend TEST mode can ONLY send to the email address that owns the Resend account. To email real students/parents, verify a domain in Resend and change EMAIL_FROM.'
    : `✓ sending from ${process.env.EMAIL_FROM}`;

  // 5. RLS status note — this check always used the service key, which bypasses
  // RLS by design, so it could never actually detect a misconfiguration. Removed
  // the misleading self-check; verify RLS via Supabase Dashboard → Advisors instead.
  report.security = { rls: 'Not checked here — this endpoint uses the service key, which bypasses RLS. Verify via Supabase Dashboard → Advisors.' };

  // 6. Business health signals (SCRUM-46) — reuses data already being
  // collected rather than standing up a separate paid monitoring service.
  try {
    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
    const weekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();
    const [bookingsToday, failedThisWeek, pendingPayouts, recentWebhooks] = await Promise.all([
      dbGet(`/bookings?start_time=gte.${todayStart}&status=neq.cancelled&select=id`),
      dbGet(`/bookings?status=eq.payment_failed&created_at=gte.${weekAgo}&select=id`),
      dbGet(`/payouts?status=eq.requested&select=amount_pence`),
      dbGet(`/stripe_webhook_events?received_at=gte.${weekAgo}&select=event_id&limit=1`),
    ]);
    report.stats = {
      bookingsToday: bookingsToday.length,
      paymentFailuresLast7Days: failedThisWeek.length,
      pendingPayoutsCount: pendingPayouts.length,
      pendingPayoutsPence: pendingPayouts.reduce((s, p) => s + p.amount_pence, 0),
      stripeWebhooksReceivedLast7Days: recentWebhooks.length > 0 ? '✓ receiving events' : '⚠ none received — check Stripe webhook config if this is unexpected',
    };
  } catch (e) {
    report.stats = { error: e.message };
  }

  // 7. Ready to take real money? Each line is something that has to be true
  // before the first real family is charged (docs/STRIPE-LIVE-RUNBOOK.md).
  // Reported, not counted as a problem: a staging deployment is meant to be
  // in test mode.
  const key = process.env.STRIPE_SECRET_KEY || '';
  report.launch = {
    stripeLiveMode: key.startsWith('sk_live') || key.startsWith('rk_live') ? '✓ live keys' : '⚠ test keys — no real card will be charged',
    stripeWebhookSecret: process.env.STRIPE_WEBHOOK_SECRET ? '✓ set (must be the live endpoint\'s secret once keys are live)' : '✗ missing — payments will never be marked paid',
    emailSender: !process.env.EMAIL_FROM || /resend\.dev$/i.test(process.env.EMAIL_FROM)
      ? '⚠ not on a verified domain — families will not receive email'
      : `✓ ${process.env.EMAIL_FROM}`,
    frontendUrl: /^https:\/\//.test(process.env.FRONTEND_URL || '') ? `✓ ${process.env.FRONTEND_URL}` : '⚠ FRONTEND_URL is not an https URL — links in emails will be wrong',
  };

  const problems = [
    ...Object.values(report.env), ...Object.values(report.database),
    ...Object.values(report.stripe),
  ].filter(v => String(v).startsWith('✗'));
  report.summary = problems.length ? `${problems.length} problem(s) found — see ✗ items` : '✓ All systems operational';

  res.status(200).json(report);
};
