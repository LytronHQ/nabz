#!/usr/bin/env node
// stripe-audit.mjs — checks a Stripe TEST-mode account is set up the way nabz's
// billing (#681) needs it, before anyone pays (docs/stripe-setup.md, step 7).
//
//   STRIPE_SECRET_KEY=sk_test_... \
//   STRIPE_PRICE_ID_PRO_MONTHLY=price_... STRIPE_PRICE_ID_PRO_YEARLY=price_... \
//   node deploy/stripe-audit.mjs
//
// Optional: STRIPE_WEBHOOK_URL (default https://nabz.sh/api/billing/webhook),
// STRIPE_API_BASE (default https://api.stripe.com; the e2e fixture's fake Stripe in
// deploy/stripe_audit_test.sh).
//
// What it proves, each from Stripe's own answer:
//   1. both prices exist, are active, recur monthly/yearly and are tax-INCLUSIVE
//      (Managed Payments adds tax on top of a price with no tax behaviour, so the
//      advertised "$9" would not be what people pay);
//   2. their product has a tax code (Managed Payments refuses products without an
//      eligible one);
//   3. a Checkout Session created exactly as nabz creates it, READ BACK, has
//      managed_payments.enabled = true. Sending the flag is not proof: an account
//      where Managed Payments is not active must not pass. The session is expired
//      afterwards, so it can never be paid;
//   4. a webhook endpoint for nabz exists, is enabled, sends every event nabz
//      handles, and renders them in an API version that has period dates on the
//      subscription items (2025-03-31.basil or later);
//   5. the default customer portal configuration is active, lets people cancel at
//      the period end and shows invoice history.
//
// It refuses a live key: the audit creates objects, and live mode is for people.
// Exit: 0 every check ran and passed · 1 a check failed · 2 could not audit
// (not configured, live key, Stripe unreachable). It prints ids, never the key.

const HANDLED_EVENTS = [
	// Kept equal to HANDLED_EVENTS in app/src/lib/server/billing/apply.ts; the
	// test compares the two lists.
	'checkout.session.completed',
	'customer.subscription.created',
	'customer.subscription.updated',
	'customer.subscription.deleted',
	'invoice.paid',
	'invoice.payment_failed',
	'charge.refunded'
];
// Same as STRIPE_API_VERSION in app/src/lib/server/billing/stripe.ts.
const API_VERSION = '2026-04-22.dahlia';
// Period dates moved to the subscription items in basil.
const MIN_EVENT_API_VERSION = '2025-03-31';

const env = process.env;
const key = env.STRIPE_SECRET_KEY || '';
const prices = {
	month: env.STRIPE_PRICE_ID_PRO_MONTHLY || '',
	year: env.STRIPE_PRICE_ID_PRO_YEARLY || ''
};
const base = (env.STRIPE_API_BASE || 'https://api.stripe.com').replace(/\/+$/, '');
const hookUrl = env.STRIPE_WEBHOOK_URL || 'https://nabz.sh/api/billing/webhook';

const cannot = (msg) => {
	console.error(`cannot audit: ${msg}`);
	process.exit(2);
};

const missing = [
	['STRIPE_SECRET_KEY', key],
	['STRIPE_PRICE_ID_PRO_MONTHLY', prices.month],
	['STRIPE_PRICE_ID_PRO_YEARLY', prices.year]
]
	.filter(([, v]) => !v)
	.map(([n]) => n);
if (missing.length) cannot(`${missing.join(', ')} not set`);
if (!/^(sk|rk)_test_/.test(key))
	cannot(
		'STRIPE_SECRET_KEY is not a test-mode key (sk_test_ or rk_test_); the audit never runs in live mode'
	);

async function stripe(method, path, params) {
	const form = params ? new URLSearchParams(params) : null;
	const url = `${base}${path}${method === 'GET' && form ? `?${form}` : ''}`;
	let res;
	try {
		res = await fetch(url, {
			method,
			headers: {
				Authorization: `Bearer ${key}`,
				'Stripe-Version': API_VERSION,
				...(method === 'POST' ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {})
			},
			body: method === 'POST' && form ? form : undefined,
			signal: AbortSignal.timeout(15_000)
		});
	} catch (err) {
		cannot(`${method} ${path}: ${err.message}`);
	}
	const body = await res.json().catch(() => ({}));
	if (res.status === 401 || res.status === 403)
		cannot(
			`${method} ${path} answered ${res.status}: ${body?.error?.message ?? ''} (does the key have this permission?)`
		);
	return { status: res.status, body };
}

let ran = 0;
let failed = 0;
function check(name, ok, detail = '') {
	ran++;
	if (!ok) failed++;
	console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
}

// 1-2. prices and their product
for (const [interval, id] of Object.entries(prices)) {
	const { status, body: p } = await stripe('GET', `/v1/prices/${encodeURIComponent(id)}`, {
		'expand[]': 'product'
	});
	if (status !== 200) {
		check(`price ${id} exists`, false, `answered ${status}: ${p?.error?.message ?? ''}`);
		continue;
	}
	check(`price ${id} is in test mode`, p.livemode === false);
	check(`price ${id} is active`, p.active === true);
	check(
		`price ${id} recurs every ${interval}`,
		p.recurring?.interval === interval && (p.recurring?.interval_count ?? 1) === 1,
		`recurring ${JSON.stringify(p.recurring ?? null)}`
	);
	check(
		`price ${id} includes tax`,
		p.tax_behavior === 'inclusive',
		`tax_behavior ${p.tax_behavior}`
	);
	const product = typeof p.product === 'object' && p.product ? p.product : null;
	check(
		`price ${id}'s product has a tax code`,
		!!product?.tax_code,
		product ? `${product.id} tax_code ${product.tax_code ?? 'none'}` : 'product not expanded'
	);
}

// 3. a session as nabz makes it, read back
{
	const created = await stripe('POST', '/v1/checkout/sessions', {
		mode: 'subscription',
		'line_items[0][price]': prices.month,
		'line_items[0][quantity]': '1',
		'managed_payments[enabled]': 'true',
		'metadata[user_id]': 'stripeaudit0000',
		'subscription_data[metadata][user_id]': 'stripeaudit0000',
		success_url: 'https://nabz.sh/account?billing=paid#plan',
		cancel_url: 'https://nabz.sh/account?billing=cancelled#plan'
	});
	check(
		'a Managed Payments checkout session can be created',
		created.status === 200 && !!created.body.id,
		created.status === 200
			? created.body.id
			: `answered ${created.status}: ${created.body?.error?.message ?? ''}`
	);
	if (created.status === 200 && created.body.id) {
		const sid = encodeURIComponent(created.body.id);
		const read = await stripe('GET', `/v1/checkout/sessions/${sid}`);
		check(
			'the session read back has managed_payments.enabled = true',
			read.status === 200 && read.body.managed_payments?.enabled === true,
			`managed_payments ${JSON.stringify(read.body.managed_payments ?? null)}`
		);
		const expired = await stripe('POST', `/v1/checkout/sessions/${sid}/expire`);
		check(
			'the audit session is expired (never payable)',
			expired.status === 200 && expired.body.status === 'expired',
			`status ${expired.body.status ?? expired.status}`
		);
	}
}

// 4. the webhook endpoint
{
	const { status, body } = await stripe('GET', '/v1/webhook_endpoints', { limit: '100' });
	const mine = status === 200 ? (body.data ?? []).filter((w) => w.url === hookUrl) : [];
	check(
		`a webhook endpoint for ${hookUrl} exists`,
		mine.length > 0,
		status === 200 ? `${body.data?.length ?? 0} endpoints in the account` : `answered ${status}`
	);
	const w = mine.find((x) => x.status === 'enabled');
	if (mine.length) {
		check('it is enabled', !!w);
		const events = w?.enabled_events ?? [];
		const absent = events.includes('*') ? [] : HANDLED_EVENTS.filter((e) => !events.includes(e));
		check(
			'it sends every event nabz handles',
			!!w && absent.length === 0,
			absent.length ? `missing ${absent.join(', ')}` : ''
		);
		const v = w?.api_version ?? '';
		check(
			`its events use API version ${MIN_EVENT_API_VERSION} or later`,
			!!v && v.slice(0, 10) >= MIN_EVENT_API_VERSION,
			`api_version ${v || 'the account default'}`
		);
	}
}

// 5. the customer portal
{
	const { status, body } = await stripe('GET', '/v1/billing_portal/configurations', {
		is_default: 'true',
		limit: '1'
	});
	const c = status === 200 ? body.data?.[0] : null;
	check(
		'a default customer portal configuration exists and is active',
		c?.active === true,
		status === 200 ? '' : `answered ${status}`
	);
	if (c) {
		const cancel = c.features?.subscription_cancel;
		check(
			'the portal lets people cancel at the end of the period',
			cancel?.enabled === true && cancel?.mode === 'at_period_end',
			`subscription_cancel ${JSON.stringify({ enabled: cancel?.enabled, mode: cancel?.mode })}`
		);
		check('the portal shows invoice history', c.features?.invoice_history?.enabled === true);
	}
}

if (ran === 0) cannot('no check ran');
console.log(`\n${ran - failed}/${ran} checks passed`);
process.exit(failed ? 1 : 0);
