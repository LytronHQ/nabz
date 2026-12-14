// Stripe, as nabz uses it (#681): Managed Payments, so Stripe is the merchant of
// record. Everything here is plain `fetch` with form bodies, because the Worker
// runtime is what runs it and the official SDK adds nothing these few calls need.
//
// Copied from inkla's working integration (apps/api/src/routes/billing.ts) and
// changed where nabz differs: a PocketBase row instead of D1, one paid plan, and
// every subscription event re-read from Stripe so that delivery order does not
// matter (Stripe: "Stripe doesn't guarantee the delivery of events in the order
// that they're generated").

/**
 * The API version every request is pinned to.
 *
 * `managed_payments[enabled]` is documented from the dahlia train on. On an older
 * account default the parameter is not refused, it is ignored: the sale goes
 * through with Stripe as a plain processor, and the VAT is ours. inkla pins this
 * same version and has taken payments on it.
 */
export const STRIPE_API_VERSION = '2026-04-22.dahlia';

/** Stripe's own default tolerance for a signed webhook's timestamp. */
export const SIGNATURE_TOLERANCE_SECONDS = 300;

/** One request to Stripe. Bounded, so a slow Stripe cannot hold a page or a webhook. */
const STRIPE_TIMEOUT_MS = 10_000;

/** The names deploy-web, the README and the setup doc use. All four or none. */
export const STRIPE_VARS = [
	'STRIPE_SECRET_KEY',
	'STRIPE_WEBHOOK_SECRET',
	'STRIPE_PRICE_ID_PRO_MONTHLY',
	'STRIPE_PRICE_ID_PRO_YEARLY'
] as const;

export type StripeEnv = Partial<Record<(typeof STRIPE_VARS)[number] | 'STRIPE_API_BASE', string>>;

export interface BillingConfig {
	secretKey: string;
	webhookSecret: string;
	prices: { monthly: string; yearly: string };
	apiBase: string;
}

export type BillingState =
	| { state: 'off' }
	| { state: 'partial'; missing: string[] }
	| { state: 'on'; config: BillingConfig };

/**
 * Whether this deployment takes payments. None of the variables: billing is off
 * and the app runs as it always did. Some of them: a half-configured billing
 * that would take money it cannot attribute, or attribute what it cannot take,
 * so it is treated as off here and deploy-web refuses to ship it.
 */
export function billingState(env: StripeEnv): BillingState {
	const missing = STRIPE_VARS.filter((name) => !env[name]);
	if (missing.length === STRIPE_VARS.length) return { state: 'off' };
	if (missing.length > 0) return { state: 'partial', missing };
	return {
		state: 'on',
		config: {
			secretKey: env.STRIPE_SECRET_KEY!,
			webhookSecret: env.STRIPE_WEBHOOK_SECRET!,
			prices: {
				monthly: env.STRIPE_PRICE_ID_PRO_MONTHLY!,
				yearly: env.STRIPE_PRICE_ID_PRO_YEARLY!
			},
			apiBase: (env.STRIPE_API_BASE || 'https://api.stripe.com').replace(/\/$/, '')
		}
	};
}

export type Interval = 'monthly' | 'yearly';
export const INTERVALS: readonly Interval[] = ['monthly', 'yearly'];

/* --- Signatures ---------------------------------------------------------- */

const encoder = new TextEncoder();

function hex(bytes: ArrayBuffer): string {
	return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Compares two strings in time that depends only on their length. */
function sameString(a: string, b: string): boolean {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return diff === 0;
}

/**
 * Stripe's `Stripe-Signature`: `t=<unix seconds>,v1=<hex HMAC-SHA256 of "t.body">`.
 *
 * - Over the RAW body. A body parsed and serialised again is not the bytes Stripe
 *   signed, and fails.
 * - `t` is signed with it and must be within the tolerance, so a captured request
 *   cannot be replayed later to reactivate a lapsed subscription.
 * - A header carries one `v1` per active secret during a rotation, and any one
 *   matching is valid. `v0` and anything unknown is ignored, as Stripe says to.
 */
export async function verifyStripeSignature(
	raw: string,
	header: string | null,
	secret: string,
	nowMs: number = Date.now()
): Promise<boolean> {
	if (!header || !secret) return false;
	const pairs = header.split(',').map((part) => {
		const at = part.indexOf('=');
		return at < 0 ? ['', ''] : [part.slice(0, at).trim(), part.slice(at + 1).trim()];
	});
	const ts = pairs.find(([k]) => k === 't')?.[1];
	const signatures = pairs.filter(([k]) => k === 'v1').map(([, v]) => v.toLowerCase());
	if (!ts || !/^\d+$/.test(ts) || signatures.length === 0) return false;
	if (Math.abs(nowMs / 1000 - Number(ts)) > SIGNATURE_TOLERANCE_SECONDS) return false;

	const key = await crypto.subtle.importKey(
		'raw',
		encoder.encode(secret),
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign']
	);
	const expected = hex(await crypto.subtle.sign('HMAC', key, encoder.encode(`${ts}.${raw}`)));
	return signatures.some((candidate) => sameString(expected, candidate));
}

/** The header a test (or the fake Stripe) signs a body with. */
export async function signStripePayload(
	raw: string,
	secret: string,
	nowMs: number = Date.now()
): Promise<string> {
	const t = Math.floor(nowMs / 1000);
	const key = await crypto.subtle.importKey(
		'raw',
		encoder.encode(secret),
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign']
	);
	return `t=${t},v1=${hex(await crypto.subtle.sign('HMAC', key, encoder.encode(`${t}.${raw}`)))}`;
}

/* --- Requests ------------------------------------------------------------ */

export type Fetcher = typeof fetch;

export class StripeError extends Error {
	constructor(
		readonly status: number,
		readonly path: string,
		detail: string
	) {
		// Stripe's own message reaches the log, never a page: "something went wrong"
		// cost inkla a day once. It never contains the key.
		super(`stripe ${path} answered ${status}: ${detail.slice(0, 300)}`);
	}
}

/** A form body the way Stripe reads one: `a[b][c]=v`. */
function formBody(params: Record<string, string>): URLSearchParams {
	return new URLSearchParams(params);
}

async function stripeRequest<T>(
	config: BillingConfig,
	method: 'GET' | 'POST',
	path: string,
	params: Record<string, string> | null,
	fetcher: Fetcher
): Promise<T> {
	const query = method === 'GET' && params ? `?${formBody(params)}` : '';
	const res = await fetcher(`${config.apiBase}${path}${query}`, {
		method,
		headers: {
			Authorization: `Bearer ${config.secretKey}`,
			'Stripe-Version': STRIPE_API_VERSION,
			...(method === 'POST' ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {})
		},
		body: method === 'POST' && params ? formBody(params) : undefined,
		signal: AbortSignal.timeout(STRIPE_TIMEOUT_MS)
	});
	if (!res.ok) throw new StripeError(res.status, path, await res.text().catch(() => ''));
	return (await res.json()) as T;
}

/**
 * The Checkout Session that sells Pro.
 *
 * Managed Payments creates a subscription only through Checkout: not from the
 * Subscriptions API, not from Elements. So this is the only way in, and the
 * browser just follows the URL.
 *
 * The price comes from this deployment's secrets, picked by `interval`, never
 * from the browser. `metadata[user_id]` is on the session AND on the subscription
 * (`subscription_data`): the events that come later (renewals, cancellations,
 * failed payments) carry the subscription, not the session, and without it a
 * renewal a year from now could not be matched to an account.
 */
export async function createCheckoutSession(
	config: BillingConfig,
	input: { userId: string; email?: string; interval: Interval; origin: string },
	fetcher: Fetcher = fetch
): Promise<{ id: string; url: string }> {
	const price = config.prices[input.interval];
	const session = await stripeRequest<{ id?: string; url?: string }>(
		config,
		'POST',
		'/v1/checkout/sessions',
		{
			mode: 'subscription',
			// Filled in on Checkout, so the buyer does not retype it, or type another
			// one and split Stripe's records from the account. Stripe refuses ''.
			...(input.email ? { customer_email: input.email } : {}),
			'line_items[0][price]': price,
			'line_items[0][quantity]': '1',
			// The point of Managed Payments. Without it Stripe is a processor and the
			// tax liability is ours.
			'managed_payments[enabled]': 'true',
			'metadata[user_id]': input.userId,
			'subscription_data[metadata][user_id]': input.userId,
			success_url: `${input.origin}/account?billing=paid#plan`,
			cancel_url: `${input.origin}/account?billing=cancelled#plan`
		},
		fetcher
	);
	if (!session.url || !session.id) throw new StripeError(200, '/v1/checkout/sessions', 'no url');
	return { id: session.id, url: session.url };
}

/** Reads a Checkout Session back (the setup audit asserts managed_payments on it). */
export async function retrieveCheckoutSession(
	config: BillingConfig,
	id: string,
	fetcher: Fetcher = fetch
): Promise<Record<string, unknown>> {
	return stripeRequest(
		config,
		'GET',
		`/v1/checkout/sessions/${encodeURIComponent(id)}`,
		null,
		fetcher
	);
}

/**
 * A Customer Portal session: cancel, change card, switch monthly/yearly, invoice
 * history, all on Stripe's page. What it offers is the portal configuration in
 * the Stripe dashboard (docs/stripe-setup.md), not this code.
 */
export async function createPortalSession(
	config: BillingConfig,
	input: { customerId: string; origin: string },
	fetcher: Fetcher = fetch
): Promise<{ url: string }> {
	const session = await stripeRequest<{ url?: string }>(
		config,
		'POST',
		'/v1/billing_portal/sessions',
		{ customer: input.customerId, return_url: `${input.origin}/account#plan` },
		fetcher
	);
	if (!session.url) throw new StripeError(200, '/v1/billing_portal/sessions', 'no url');
	return { url: session.url };
}

/** The parts of a Subscription this app reads. */
export interface StripeSubscription {
	id: string;
	status: string;
	customer: string | { id?: string } | null;
	cancel_at_period_end?: boolean | null;
	ended_at?: number | null;
	canceled_at?: number | null;
	metadata?: Record<string, string> | null;
	items?: {
		data?: Array<{
			price?: { id?: string } | null;
			current_period_start?: number | null;
			current_period_end?: number | null;
		}> | null;
	} | null;
	/** Before basil only; read last, for an endpoint still on an older version. */
	current_period_end?: number | null;
	current_period_start?: number | null;
}

/**
 * The subscription as it is now. Every subscription event is applied from this
 * rather than from the event's own copy, because events arrive in any order and
 * Stripe says not to order them by `created`: a stale `active` arriving after
 * `deleted` would otherwise re-grant Pro. Re-reading turns "which event came
 * last" into "what is true", whatever the order.
 */
export async function retrieveSubscription(
	config: BillingConfig,
	id: string,
	fetcher: Fetcher = fetch
): Promise<StripeSubscription> {
	return stripeRequest(config, 'GET', `/v1/subscriptions/${encodeURIComponent(id)}`, null, fetcher);
}

export interface InvoiceSummary {
	id: string;
	number: string | null;
	created: string;
	total: number;
	currency: string;
	status: string;
	url: string | null;
	pdf: string | null;
}

/** The account's recent invoices, newest first, for /account. */
export async function listInvoices(
	config: BillingConfig,
	customerId: string,
	fetcher: Fetcher = fetch
): Promise<InvoiceSummary[]> {
	const res = await stripeRequest<{
		data?: Array<{
			id: string;
			number?: string | null;
			created?: number;
			total?: number;
			currency?: string;
			status?: string;
			hosted_invoice_url?: string | null;
			invoice_pdf?: string | null;
		}>;
	}>(config, 'GET', '/v1/invoices', { customer: customerId, limit: '12' }, fetcher);
	return (res.data ?? [])
		.filter((inv) => inv.status !== 'draft')
		.map((inv) => ({
			id: inv.id,
			number: inv.number ?? null,
			created: secondsToIso(inv.created) ?? '',
			total: inv.total ?? 0,
			currency: inv.currency ?? 'usd',
			status: inv.status ?? '',
			url: inv.hosted_invoice_url ?? null,
			pdf: inv.invoice_pdf ?? null
		}));
}

/** Stripe counts in seconds; PocketBase and Date in milliseconds. */
export function secondsToIso(value: number | null | undefined): string | null {
	return typeof value === 'number' && Number.isFinite(value) && value > 0
		? new Date(value * 1000).toISOString()
		: null;
}
