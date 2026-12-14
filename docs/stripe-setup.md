# Setting up Stripe billing

How to connect a Stripe account to nabz's billing (#681), from an empty account to a
test-mode purchase. Written before the account existed (#680) from docs.stripe.com. The live account
was then set up with the Stripe CLI and proven by a real purchase and refund
(2026-12-14), so the Dashboard wording of the steps was not clicked through. Steps
whose exact wording could not be confirmed say so.

Billing uses **Stripe Managed Payments**: Stripe (as "Sold through Link") is the
merchant of record, so it calculates, collects, files and remits sales tax, VAT and
GST, handles disputes and sends receipts. nabz only creates a Checkout Session with
`managed_payments[enabled]=true` and reacts to webhooks.

Until all four `STRIPE_*` values are set, billing is **off** and nothing changes: no
Subscribe button, checkout sends people back with "unavailable", the webhook answers
503, `/api/health` says `"billing":"off"`.
Setting only some of them fails `deploy-web` before anything is deployed.

Pro has been on sale since v0.15.0. Even with billing on, nobody can buy Pro while
`PRO_ON_SALE` (`app/src/lib/plans.ts`) is false, except the addresses in the `BILLING_PREVIEW_EMAILS` variable. That is how
the owner tests a real purchase in production before opening it to everyone.

## 0. Before you start

- The business must be in a [supported location](https://docs.stripe.com/payments/managed-payments/eligibility#supported-business-locations)
  (the UK, the EU, the US, Canada and a few others) and pass Stripe's eligibility
  review. Managed Payments does not work on Connect or platform-controlled accounts.
- Activate Managed Payments: Dashboard > **Settings** > [Managed Payments](https://dashboard.stripe.com/settings/managed-payments).
- Do everything below in **test mode (a sandbox) first**. Live mode repeats steps 1–6
  with live objects; the audit (step 7) only runs in test mode.

## 1. The product

Dashboard > [Product catalog](https://dashboard.stripe.com/test/products) > **Create product**:

| Field | Value |
|---|---|
| Name | `nabz Pro` |
| Description | Uptime monitoring: 100 monitors, checks every 30 seconds. (Keep it in line with the `pro` plan in `app/src/lib/plans.ts`.) |
| Product tax code | `txcd_10103001` — *Software as a service (SaaS) – business use*. It is on Stripe's [list of codes eligible for Managed Payments](https://docs.stripe.com/payments/managed-payments/eligibility#eligible-tax-codes); the Dashboard labels eligible codes "Eligible for Managed Payments". |

Business use, because nabz is sold to people running services. The personal-use code
(`txcd_10103000`) is also eligible; the distinction only changes US sales tax.

Then check, under Settings > Managed Payments, that Stripe's review marks the product
**Eligible**. (From inkla's setup: an ineligible product takes payments as plain
Stripe, which looks the same to the buyer and leaves the tax with us. Whether the
session's `managed_payments.enabled` read back by the audit also turns false for an
ineligible product is not documented, so look at the review itself.)

## 2. The prices, tax included

On the product, two recurring prices in USD, matching `priceMonthlyUsd` and
`priceYearlyUsd` in `app/src/lib/plans.ts` (today $9 a month and $90 a year):

| Price | Amount | Billing period | Include tax in price |
|---|---|---|---|
| Monthly | 9.00 USD | Monthly | **Yes** (tax behaviour *inclusive*) |
| Yearly | 90.00 USD | Yearly | **Yes** (tax behaviour *inclusive*) |

The tax behaviour matters: with none set, [Managed Payments adds tax on top](https://docs.stripe.com/payments/managed-payments/set-up#tax-behavior),
and the pricing page's "Incl. VAT / tax" would be wrong for every buyer. Stripe does
not let a price's tax behaviour change once it is set to inclusive or exclusive, so
get it right when creating the price. If the price form does not show the option,
set **Include tax in prices** in [Tax settings](https://dashboard.stripe.com/settings/tax) first, then
create the prices. (Unverified: where exactly the per-price switch sits in today's
Dashboard. The audit checks the result, `tax_behavior: inclusive`.)

Copy each price's ID (`price_…`): they become `STRIPE_PRICE_ID_PRO_MONTHLY` and
`STRIPE_PRICE_ID_PRO_YEARLY`.

## 3. The webhook endpoint

Dashboard > Developers > **Webhooks** > add an endpoint:

- **URL**: `https://<web host>/api/billing/webhook` (production:
  `https://nabz.sh/api/billing/webhook`; for staging, its own host).
- **Events** — exactly these, which is everything nabz handles
  (`HANDLED_EVENTS` in `app/src/lib/server/billing/apply.ts`):
  - `checkout.session.completed`
  - `customer.subscription.created`
  - `customer.subscription.updated`
  - `customer.subscription.deleted`
  - `invoice.paid`
  - `invoice.payment_failed`
  - `charge.refunded`
- **API version**: pin it to `2026-04-22.dahlia`, the version nabz sends on its own
  calls (`STRIPE_API_VERSION` in `app/src/lib/server/billing/stripe.ts`). The body of
  an event is rendered at the endpoint's version, or the account's default if the
  endpoint has none; nabz's own `Stripe-Version` header has no effect on it. nabz
  takes only ids, metadata and a charge's `refunded` flag from an event (in either
  shape) and reads the subscription back at its own version, so any version from
  `2025-03-31.basil` on works (the audit accepts those), but a pinned one cannot
  change under you. It is fixed when the endpoint is
  created. (Unverified: where the version picker sits in today's "add endpoint" form.)

Copy the endpoint's **signing secret** (`whsec_…`): it becomes `STRIPE_WEBHOOK_SECRET`.

**When you refund someone in full, cancel their subscription too.** nabz puts the
account on Free at the refund, but a refund does not stop Stripe from billing the
next period, and a new paid period brings Pro back.

How nabz treats what arrives: the signature is checked over the raw body with a
5-minute timestamp tolerance; every event id is recorded once, so a retry or a
replayed event changes nothing; and nabz never trusts the event's copy of the
subscription — it reads the subscription back from Stripe, so events arriving out of
order, late or twice all end at what Stripe holds now. Any 2xx tells Stripe to stop
retrying; nabz answers 503 when PocketBase is unreachable, so Stripe retries later.

## 4. The customer portal

Dashboard > Settings > Billing > [Customer portal](https://dashboard.stripe.com/test/settings/billing/portal).
"Manage billing" on /account opens it. Managed Payments customers can also manage
their subscription from Link; Stripe's docs allow [the Customer Portal in addition](https://docs.stripe.com/payments/managed-payments/how-it-works#manage-orders).

- **Cancel subscriptions**: on, **at the end of the billing period** (not
  immediately). nabz shows "cancelled, stays on Pro until …".
- **Invoice history**: on.
- **Payment methods**: on. (With Managed Payments, the subscription's default
  payment method cannot be changed through the API, only by the customer in the
  portal.)
- **Switch plans**: optional. If on, offer the monthly and yearly prices of `nabz Pro`
  only.
- Business information: link the terms (`https://nabz.sh/terms`) and privacy policy
  (`https://nabz.sh/privacy`).

## 5. The API key

Dashboard > Developers > [API keys](https://dashboard.stripe.com/apikeys) >
**Create restricted key**, named e.g. `nabz-web-test`. The web makes these calls
and nothing else (`app/src/lib/server/billing/stripe.ts`); Stripe maps GET to Read
and POST to Write:

| Call | Resource | Permission |
|---|---|---|
| `POST /v1/checkout/sessions` (Subscribe) | Checkout Sessions | Write |
| `POST /v1/billing_portal/sessions` (Manage billing) | Customer portal | Write |
| `GET /v1/subscriptions/:id` (every webhook) | Subscriptions | Read |
| `GET /v1/invoices?customer=` (/account) | Invoices | Read |

Everything else stays **None**. (Unverified: the exact labels of those rows in the key
form. If a call is refused, Stripe's error names the missing permission, and nabz's
log shows Stripe's message.)

The key becomes `STRIPE_SECRET_KEY`. An unrestricted `sk_…` key also works, but there
is no reason to give the web more than this.

## 6. Where the values go

| Name | Kind | Where |
|---|---|---|
| `STRIPE_SECRET_KEY` | secret | Bitwarden Secrets Manager, the environment's project |
| `STRIPE_WEBHOOK_SECRET` | secret | Bitwarden, same project |
| `STRIPE_PRICE_ID_PRO_MONTHLY` | secret* | Bitwarden, same project |
| `STRIPE_PRICE_ID_PRO_YEARLY` | secret* | Bitwarden, same project |
| `BILLING_PREVIEW_EMAILS` | variable | GitHub > the environment > Variables. Comma-separated addresses, or `@domain` for a whole domain. Empty = nobody. |

\* Not secret, but kept with the other three so they are always set together.

Then `./deploy/github/setup-env.sh <env> --sync` copies the Bitwarden values to the
GitHub environment, and the next `deploy-web` run pushes them to the Worker. Its
"Billing is configured all or none" step refuses a partial set, a key that is not
`sk_`/`rk_`, a secret that is not `whsec_`, or a price that is not `price_`, naming
only the variables (never a value). Afterwards `/api/health` reports
`"billing":"on"`.

Self-hosted (`deploy/remote-deploy.sh`): put the same names in the web's env file
(`deploy/web.env.example`); the same check runs before any node is touched. A
self-hosted deployment never shows plans, so billing stays out of sight there anyway.

## 7. The test-mode audit

Before anyone pays, run, with the **test-mode** key and prices:

```sh
STRIPE_SECRET_KEY=rk_test_… \
STRIPE_PRICE_ID_PRO_MONTHLY=price_… STRIPE_PRICE_ID_PRO_YEARLY=price_… \
STRIPE_WEBHOOK_URL=https://nabz.sh/api/billing/webhook \
node deploy/stripe-audit.mjs
```

The audit's own reads need more than the web's key: Prices and Products (Read),
Webhook Endpoints (Read), Customer portal (Read) besides Checkout Sessions (Write).
Use a second restricted test key for it, or the test-mode secret key; it refuses
live keys outright.

It proves, from Stripe's answers:

1. both prices exist, are active, recur monthly and yearly, and are **tax-inclusive**;
2. their product has a tax code;
3. a Checkout Session created exactly as nabz creates it, **read back** from Stripe,
   has `managed_payments.enabled = true` — the flag being sent is not enough, an
   account where Managed Payments is not active must fail here. The session is
   expired straight after, so it can never be paid;
4. the webhook endpoint exists, is enabled, sends all seven events and uses an API
   version from basil on;
5. the default portal configuration is active, cancels at the period end and shows
   invoices.

Exit 0 means every check ran and passed (it prints `n/n checks passed`); 1 means one
failed; 2 means it could not audit (missing values, a live key, a refused key,
Stripe unreachable). `deploy/stripe_audit_test.sh` runs it in CI against the e2e
fixture's fake Stripe, with each piece of this setup broken in turn.

## 8. A test purchase

With the test values deployed (staging, or production with `BILLING_PREVIEW_EMAILS`
set to your address):

1. Sign in as a preview address on Free, open /account: "Subscribe for $9 a month"
   and "Prices include tax." show.
2. Subscribe, pay with `4242 4242 4242 4242`, any future date, any CVC. Back on
   /account: "Your payment went through", Pro, "renews on …", one paid invoice.
3. Dashboard > Developers > Webhooks > the endpoint: every delivery answered 200.
4. Manage billing > cancel: /account says it stays Pro until the period end.
5. In the Dashboard, cancel the subscription immediately: /account shows Free and
   "Your subscription ended on …". Monitors faster than 5 minutes slow down 14 days
   later (the evaluator calls `/internal/plan-lapse` hourly); nothing is deleted.

## 9. Going live

Repeat steps 1–6 in live mode (live product, prices, webhook endpoint with its own
signing secret, live restricted key), then deploy with `BILLING_PREVIEW_EMAILS` set to
the owner's address and make one real purchase and refund. Opening Pro to everyone is
then a release that sets `PRO_ON_SALE = true` — the owner's decision, like every
production release.

**Before** the deploy with live keys, cancel every sandbox subscription bought on that
environment **immediately** (not at period end), while it still runs on the sandbox
keys, so the webhook marks its row canceled. A row left `active` can never be updated
again: the account stays on Pro unpaid and Checkout refuses it (#757).
