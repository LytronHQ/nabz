// A stand-in for Stripe (#681), so the billing journey runs end to end with no
// Stripe account: the web's STRIPE_API_BASE points here, the "hosted" Checkout and
// Portal pages are served here, and the webhooks are signed and sent to the web
// the way Stripe sends them (HMAC-SHA256 of "t.body" under the endpoint secret).
//
// It checks what nabz must send (the key, Stripe-Version, Managed Payments on, a
// known price) so a request Stripe would refuse fails here too.
//
// Env:
//   STRIPE_FAKE_KEY             the secret key the web must send (default rk_test_e2e)
//   STRIPE_FAKE_WEBHOOK_SECRET  signs the webhooks (default whsec_e2e)
//   STRIPE_FAKE_WEBHOOK_URL     where they go (default http://web:3000/api/billing/webhook)
//   STRIPE_FAKE_PUBLIC_URL      this server as the browser reaches it (default http://127.0.0.1:8788)
//   STRIPE_FAKE_PRICES          known price ids (default price_e2e_monthly,price_e2e_yearly)
//
// Routes, under /stripe:
//   POST /v1/checkout/sessions          create a session (form body, like Stripe)
//   GET  /v1/checkout/sessions/:id      read it back, managed_payments included
//   POST /v1/billing_portal/sessions    a portal session for a customer
//   GET  /v1/subscriptions/:id          the subscription as it is now
//   GET  /v1/invoices?customer=         the customer's invoices, newest first
//   GET  /v1/prices/:id                 a known price (expand[]=product works)
//   POST /v1/checkout/sessions/:id/expire
//   GET  /v1/webhook_endpoints          the one endpoint: the web's webhook
//   GET  /v1/billing_portal/configurations  the default portal configuration
//   GET  /checkout/:id                  the "hosted" Checkout page (a Pay button)
//   POST /checkout/:id/pay              pays: customer, subscription, invoice, webhooks
//   GET  /portal/:id                    the "hosted" Portal page
//   POST /portal/:id/cancel             cancel at period end, then back to nabz
//   POST /test/subscriptions/:id        the test changes a subscription and its webhook is sent
//   POST /test/resend/:eventId          send an event again (a Stripe retry)
//   POST /test/late/:eventId            its old snapshot under a new event id
//   GET  /test/deliveries               every delivery and the web's answer
//   POST /test/account                  breaks the account's setup, for deploy/stripe-audit.mjs
//                                       ({prices:{id:patch}, product, webhook, portal, managedPayments})

import { createHmac } from 'node:crypto';

const KEY = process.env.STRIPE_FAKE_KEY || 'rk_test_e2e';
const SECRET = process.env.STRIPE_FAKE_WEBHOOK_SECRET || 'whsec_e2e';
const HOOK_URL = process.env.STRIPE_FAKE_WEBHOOK_URL || 'http://web:3000/api/billing/webhook';
const PUBLIC = (process.env.STRIPE_FAKE_PUBLIC_URL || 'http://127.0.0.1:8788').replace(/\/+$/, '');
const PRICES = (process.env.STRIPE_FAKE_PRICES || 'price_e2e_monthly,price_e2e_yearly').split(',');
const MONTH = 30 * 86400;

const sessions = new Map();
const portals = new Map();
const subscriptions = new Map();
const invoices = [];
const events = new Map();
const deliveries = [];
let seq = 0;

// The account's setup, as docs/stripe-setup.md asks for it. deploy/stripe_audit_test.sh
// breaks pieces of it through /test/account and expects the audit to notice.
function freshAccount() {
	const product = {
		id: 'prod_e2e_pro',
		object: 'product',
		name: 'nabz Pro',
		tax_code: 'txcd_10103001'
	};
	const price = (id, interval) => ({
		id,
		object: 'price',
		active: true,
		livemode: false,
		product: product.id,
		currency: 'usd',
		unit_amount: interval === 'year' ? 9000 : 900,
		tax_behavior: 'inclusive',
		recurring: { interval, interval_count: 1 }
	});
	return {
		product,
		prices: Object.fromEntries(
			PRICES.map((p) => [p, price(p, p.includes('year') ? 'year' : 'month')])
		),
		webhook: {
			id: 'we_e2e',
			object: 'webhook_endpoint',
			url: process.env.STRIPE_FAKE_ENDPOINT_URL || 'https://nabz.sh/api/billing/webhook',
			status: 'enabled',
			api_version: '2026-04-22.dahlia',
			enabled_events: [
				'checkout.session.completed',
				'customer.subscription.created',
				'customer.subscription.updated',
				'customer.subscription.deleted',
				'invoice.paid',
				'invoice.payment_failed',
				'charge.refunded'
			]
		},
		portal: {
			id: 'bpc_e2e',
			object: 'billing_portal.configuration',
			active: true,
			is_default: true,
			features: {
				invoice_history: { enabled: true },
				subscription_cancel: { enabled: true, mode: 'at_period_end' }
			}
		},
		// Whether a session reads back with Managed Payments on: off is an account
		// where it was never activated.
		managedPayments: true
	};
}
let account = freshAccount();
const id = (prefix) =>
	`${prefix}_e2e${(++seq).toString().padStart(6, '0')}${Date.now().toString(36)}`;
const now = () => Math.floor(Date.now() / 1000);

function json(res, status, body) {
	res.writeHead(status, { 'content-type': 'application/json' });
	res.end(JSON.stringify(body));
}
function html(res, body) {
	res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
	res.end(`<!doctype html><meta charset="utf-8"><title>Fake Stripe</title>${body}`);
}
const stripeError = (res, status, message) =>
	json(res, status, { error: { type: 'invalid_request_error', message } });

async function body(req) {
	const chunks = [];
	for await (const c of req) chunks.push(c);
	return Buffer.concat(chunks).toString('utf8');
}

export function sign(payload, secret = SECRET, t = now()) {
	return `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${payload}`).digest('hex')}`;
}

async function deliver(event) {
	const payload = JSON.stringify(event);
	let status = 0;
	try {
		const res = await fetch(HOOK_URL, {
			method: 'POST',
			headers: {
				'content-type': 'application/json; charset=utf-8',
				'stripe-signature': sign(payload)
			},
			body: payload
		});
		status = res.status;
	} catch {
		status = -1;
	}
	deliveries.push({ event: event.id, type: event.type, status });
	return status;
}

function event(type, object) {
	const e = {
		id: id('evt'),
		object: 'event',
		type,
		created: now(),
		data: { object: structuredClone(object) }
	};
	events.set(e.id, e);
	return e;
}

const subscriptionDetails = (sub) => ({
	parent: {
		type: 'subscription_details',
		subscription_details: { subscription: sub.id, metadata: sub.metadata }
	}
});

export async function handleStripe(req, res, url) {
	const p = url.pathname.slice('/stripe'.length);

	if (p.startsWith('/v1/')) {
		if (req.headers.authorization !== `Bearer ${KEY}`)
			return stripeError(res, 401, 'Invalid API Key provided');
		if (!req.headers['stripe-version']) return stripeError(res, 400, 'Stripe-Version missing');
	}

	if (p === '/v1/checkout/sessions' && req.method === 'POST') {
		const f = new URLSearchParams(await body(req));
		if (f.get('mode') !== 'subscription') return stripeError(res, 400, 'mode must be subscription');
		if (f.get('managed_payments[enabled]') !== 'true')
			return stripeError(res, 400, 'Managed Payments not enabled');
		const price = f.get('line_items[0][price]');
		if (!PRICES.includes(price)) return stripeError(res, 400, `No such price: '${price}'`);
		const userId = f.get('metadata[user_id]');
		if (!userId || f.get('subscription_data[metadata][user_id]') !== userId)
			return stripeError(res, 400, 'user_id must be on the session and the subscription');
		const s = {
			id: id('cs_test'),
			object: 'checkout.session',
			mode: 'subscription',
			status: 'open',
			managed_payments: account.managedPayments ? { enabled: true } : null,
			metadata: { user_id: userId },
			price,
			customer: null,
			subscription: null,
			success_url: f.get('success_url'),
			cancel_url: f.get('cancel_url')
		};
		s.url = `${PUBLIC}/stripe/checkout/${s.id}`;
		sessions.set(s.id, s);
		return json(res, 200, s);
	}
	let m = p.match(/^\/v1\/checkout\/sessions\/([\w]+)$/);
	if (m && req.method === 'GET') {
		const s = sessions.get(m[1]);
		return s ? json(res, 200, s) : stripeError(res, 404, 'No such checkout.session');
	}
	m = p.match(/^\/v1\/checkout\/sessions\/([\w]+)\/expire$/);
	if (m && req.method === 'POST') {
		const s = sessions.get(m[1]);
		if (!s) return stripeError(res, 404, 'No such checkout.session');
		if (s.status !== 'open') return stripeError(res, 400, 'Only open sessions can be expired');
		s.status = 'expired';
		return json(res, 200, s);
	}
	m = p.match(/^\/v1\/prices\/([\w]+)$/);
	if (m && req.method === 'GET') {
		const price = account.prices[m[1]];
		if (!price) return stripeError(res, 404, `No such price: '${m[1]}'`);
		const expand = url.searchParams.getAll('expand[]').includes('product');
		return json(res, 200, { ...price, product: expand ? account.product : price.product });
	}
	if (p === '/v1/webhook_endpoints' && req.method === 'GET') {
		const data = account.webhook ? [account.webhook] : [];
		return json(res, 200, { object: 'list', data, has_more: false });
	}
	if (p === '/v1/billing_portal/configurations' && req.method === 'GET') {
		const wantDefault = url.searchParams.get('is_default');
		const data = [account.portal].filter(
			(c) => c && (wantDefault === null || String(c.is_default) === wantDefault)
		);
		return json(res, 200, { object: 'list', data, has_more: false });
	}
	if (p === '/v1/billing_portal/sessions' && req.method === 'POST') {
		const f = new URLSearchParams(await body(req));
		const customer = f.get('customer');
		if (![...subscriptions.values()].some((s) => s.customer === customer))
			return stripeError(res, 404, `No such customer: '${customer}'`);
		const s = {
			id: id('bps'),
			object: 'billing_portal.session',
			customer,
			return_url: f.get('return_url')
		};
		s.url = `${PUBLIC}/stripe/portal/${s.id}`;
		portals.set(s.id, s);
		return json(res, 200, s);
	}
	m = p.match(/^\/v1\/subscriptions\/([\w]+)$/);
	if (m && req.method === 'GET') {
		const s = subscriptions.get(m[1]);
		return s ? json(res, 200, s) : stripeError(res, 404, 'No such subscription');
	}
	if (p === '/v1/invoices' && req.method === 'GET') {
		const customer = url.searchParams.get('customer');
		const limit = Number(url.searchParams.get('limit') || 10);
		const data = invoices
			.filter((i) => i.customer === customer)
			.slice(-limit)
			.reverse();
		return json(res, 200, { object: 'list', data, has_more: false });
	}

	m = p.match(/^\/checkout\/([\w]+)$/);
	if (m && req.method === 'GET') {
		const s = sessions.get(m[1]);
		if (!s) return html(res, '<p>No such session</p>');
		return html(
			res,
			`<h1>Fake Stripe Checkout</h1><p>Price ${s.price}</p>
			<form method="post" action="/stripe/checkout/${s.id}/pay"><button>Pay</button></form>
			<a href="${s.cancel_url}">Back</a>`
		);
	}
	m = p.match(/^\/checkout\/([\w]+)\/pay$/);
	if (m && req.method === 'POST') {
		const s = sessions.get(m[1]);
		if (!s || s.status !== 'open') return html(res, '<p>Session is not open</p>');
		const customer =
			[...subscriptions.values()].find((x) => x.metadata.user_id === s.metadata.user_id)
				?.customer ?? id('cus');
		const t = now();
		const sub = {
			id: id('sub'),
			object: 'subscription',
			status: 'active',
			customer,
			cancel_at_period_end: false,
			ended_at: null,
			canceled_at: null,
			metadata: { ...s.metadata },
			items: {
				data: [{ price: { id: s.price }, current_period_start: t, current_period_end: t + MONTH }]
			}
		};
		subscriptions.set(sub.id, sub);
		Object.assign(s, { status: 'complete', customer, subscription: sub.id });
		const inv = {
			id: id('in'),
			object: 'invoice',
			number: `E2E-${invoices.length + 1}`,
			customer,
			created: t,
			total: s.price.endsWith('yearly') ? 9000 : 900,
			currency: 'usd',
			status: 'paid',
			hosted_invoice_url: `${PUBLIC}/stripe/invoice/${invoices.length + 1}`,
			invoice_pdf: `${PUBLIC}/stripe/invoice/${invoices.length + 1}.pdf`,
			...subscriptionDetails(sub)
		};
		invoices.push(inv);
		// Out of order on purpose: Stripe does not promise any order, and the
		// invoice often arrives before the session it came from.
		const completed = event('checkout.session.completed', s);
		await deliver(event('invoice.paid', inv));
		await deliver(completed);
		await deliver(event('customer.subscription.created', sub));
		// And once more, as a Stripe retry would.
		await deliver(completed);
		res.writeHead(303, { location: s.success_url });
		return res.end();
	}

	m = p.match(/^\/portal\/([\w]+)$/);
	if (m && req.method === 'GET') {
		const s = portals.get(m[1]);
		if (!s) return html(res, '<p>No such portal session</p>');
		return html(
			res,
			`<h1>Fake Stripe customer portal</h1>
			<form method="post" action="/stripe/portal/${s.id}/cancel"><button>Cancel plan</button></form>
			<a href="${s.return_url}">Return to nabz</a>`
		);
	}
	m = p.match(/^\/portal\/([\w]+)\/cancel$/);
	if (m && req.method === 'POST') {
		const s = portals.get(m[1]);
		const sub =
			s &&
			[...subscriptions.values()].find((x) => x.customer === s.customer && x.status === 'active');
		if (sub) {
			sub.cancel_at_period_end = true;
			sub.canceled_at = now();
			await deliver(event('customer.subscription.updated', sub));
		}
		res.writeHead(303, { location: s?.return_url || '/' });
		return res.end();
	}

	// Test controls. The test moves a subscription in time or state, the way a
	// month passing or a final failed payment would, and the webhook goes out.
	m = p.match(/^\/test\/subscriptions\/([\w]+)$/);
	if (m && req.method === 'POST') {
		const sub = subscriptions.get(m[1]);
		if (!sub) return json(res, 404, { error: 'no such subscription' });
		const change = JSON.parse((await body(req)) || '{}');
		const { item, ...rest } = change;
		Object.assign(sub, rest);
		if (item) Object.assign(sub.items.data[0], item);
		const type =
			sub.status === 'canceled' ? 'customer.subscription.deleted' : 'customer.subscription.updated';
		const e = event(type, sub);
		return json(res, 200, { event: e.id, status: await deliver(e) });
	}
	m = p.match(/^\/test\/resend\/([\w]+)$/);
	if (m && req.method === 'POST') {
		const e = events.get(m[1]);
		if (!e) return json(res, 404, { error: 'no such event' });
		return json(res, 200, { status: await deliver(e) });
	}
	// The same event's snapshot under a new event id: a delayed event that is not
	// a replay, so the web's dedupe does not catch it and only re-reading helps.
	m = p.match(/^\/test\/late\/([\w]+)$/);
	if (m && req.method === 'POST') {
		const old = events.get(m[1]);
		if (!old) return json(res, 404, { error: 'no such event' });
		const e = event(old.type, old.data.object);
		return json(res, 200, { event: e.id, status: await deliver(e) });
	}
	if (p === '/test/account' && req.method === 'POST') {
		const change = JSON.parse((await body(req)) || '{}');
		if (change.reset) account = freshAccount();
		for (const [pid, patch] of Object.entries(change.prices ?? {}))
			Object.assign(account.prices[pid], patch);
		if (change.product) Object.assign(account.product, change.product);
		if (change.webhook === null) account.webhook = null;
		else if (change.webhook) Object.assign(account.webhook, change.webhook);
		if (change.portal) Object.assign(account.portal, change.portal);
		if ('managedPayments' in change) account.managedPayments = change.managedPayments;
		return json(res, 200, account);
	}
	if (p === '/test/deliveries') {
		const forUser = url.searchParams.get('user');
		const subs = [...subscriptions.values()].filter(
			(s) => !forUser || s.metadata.user_id === forUser
		);
		return json(res, 200, { deliveries, subscriptions: subs });
	}

	return json(res, 404, { error: 'fake stripe: not found' });
}
