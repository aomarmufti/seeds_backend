# Going live with Stripe

What has to happen, in order, before the first real family is charged. The
code needs no changes for this: every key comes from the environment. Allow
about an hour, most of it waiting for Stripe to review the account.

The admin-only health check at `/api/health` (backend) shows each of these
as it becomes true, under `launch` and `stripe`.

## 1. Activate the Stripe account

In the Stripe Dashboard, with **Test mode off**:

1. **Settings → Business**: complete the business profile and bank account.
   Stripe will not release live keys until this is approved.
2. **Settings → Public details**: statement descriptor `SEEDS TUITION` (it
   is what families see on their bank statement) and a support email.
3. **Connect → Get started**: choose **Express** accounts, country **United
   Kingdom**. Tutors are paid with transfers to Express accounts; without
   Connect enabled, **Set up payouts** on a tutor's Profile fails.
4. **Settings → Billing → Customer portal**: turn it on and allow customers
   to update their payment method. The portal button on a family's Payments
   page opens it.

## 2. Create the live webhook

**Developers → Webhooks → Add endpoint** (live mode):

- URL: `https://<backend domain>/api/webhook`
- Events:
  - `checkout.session.completed`
  - `checkout.session.expired`
  - `payment_intent.succeeded`
  - `payment_intent.payment_failed`
  - `setup_intent.succeeded`

Copy the endpoint's **signing secret** (`whsec_…`). The test-mode endpoint
has a different secret; the live one is the one that goes into production.

## 3. Set the environment variables

**Backend project (Vercel) → Settings → Environment Variables → Production:**

| Variable | Value |
|---|---|
| `STRIPE_SECRET_KEY` | the live secret key, `sk_live_…` (or a restricted `rk_live_…` key) |
| `STRIPE_WEBHOOK_SECRET` | the live endpoint's `whsec_…` from step 2 |

**Frontend project (Vercel) → Production:**

| Variable | Value |
|---|---|
| `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` | the live publishable key, `pk_live_…` |

The two halves must match: a live secret key with a test publishable key
(or the other way round) saves cards that can never be charged. A
production frontend build with no publishable key set shows "Card payments
aren't configured" rather than a card form that cannot work; the built-in
test key is only used by `npm run dev`.

`NEXT_PUBLIC_…` values are baked into the frontend at build time, so
**redeploy the frontend** after setting it. Redeploy the backend too.

Leave the **Preview** environment on test keys, so pull-request previews can
never charge anyone.

## 4. Clear test-mode Stripe ids from the database

Ids created in test mode do not exist in live mode, and Stripe answers
"No such customer" (or account) to every request that uses one. Before the
first live charge, in Supabase, clear what testing left behind:

```sql
-- Families: a new live customer is created on their first card setup.
update students set stripe_customer_id = null, stripe_payment_method_id = null
 where stripe_customer_id is not null;

-- Bookings carry a copy of the customer id.
update bookings set stripe_customer_id = null where stripe_customer_id is not null;

-- Tutors: each one runs "Set up payouts" again, against live Connect.
update tutor_accounts
   set stripe_account_id = null, onboarding_complete = false,
       charges_enabled = false, payouts_enabled = false
 where stripe_account_id is not null;
```

Check the column names against the current schema before running this, and
take a backup first (Supabase → Database → Backups). Do it only once, at the
switch: after go-live these columns hold real ids.

Bookings that were "paid" in test mode were never paid. Either cancel them,
or leave them and know that the revenue figures include them.

## 5. Prove it with one real lesson

1. Every tutor opens **Profile → Set up payouts** and completes Stripe's
   form. The Tutors & payouts page shows who is connected.
2. One family (yours) saves a real card on **Payments**.
3. Book a lesson, mark it delivered, and run billing (the daily cron, or
   wait for it). The family's Payments page shows the charge as paid; the
   Stripe Dashboard shows the payment and the webhook delivery as `200`.
4. Refund it from **Bookings** if it was only a test.
5. `/api/health` shows `launch.stripeLiveMode: ✓ live keys` and
   `stats.stripeWebhooksReceivedLast7Days: ✓ receiving events`.

## If something goes wrong

- **Webhook deliveries failing with 400** in the Stripe Dashboard: the
  `STRIPE_WEBHOOK_SECRET` is the test one, or from a different endpoint.
- **"No such customer" / "No such destination"**: a test id survived step 4.
- **Card form says payments aren't configured**: the frontend was not
  redeployed after setting `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY`.
- **To go back to test mode**: restore the test keys in both projects and
  redeploy. Ids created in live mode are then the ones that don't exist.
