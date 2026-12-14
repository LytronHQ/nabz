import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
	STRIPE_API_VERSION,
	billingState,
	createCheckoutSession,
	createPortalSession,
	listInvoices,
	retrieveSubscription,
	signStripePayload,
	verifyStripeSignature,
	type BillingConfig
} from './stripe';

const SECRET = 'whsec_test_secret';
const NOW = Date.parse('2030-06-01T00:00:00Z');
const T = Math.floor(NOW / 1000);
const BODY = '{"id":"evt_1","type":"invoice.paid"}';
// Computed with node:crypto, not with the code under test, so a bug shared by the
// signer and the verifier cannot pass.
const hmac = (t: number, body: string, secret = SECRET) =>
	createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');

describe('verifyStripeSignature', () => {
	it('accepts the HMAC-SHA256 of "t.body" under the endpoint secret', async () => {
		expect(await verifyStripeSignature(BODY, `t=${T},v1=${hmac(T, BODY)}`, SECRET, NOW)).toBe(true);
	});

	it('refuses another secret, another body, or a re-serialised body', async () => {
		expect(
			await verifyStripeSignature(BODY, `t=${T},v1=${hmac(T, BODY, 'whsec_other')}`, SECRET, NOW)
		).toBe(false);
		expect(await verifyStripeSignature(BODY + ' ', `t=${T},v1=${hmac(T, BODY)}`, SECRET, NOW)).toBe(
			false
		);
		const reparsed = JSON.stringify(JSON.parse(BODY), null, 1);
		expect(await verifyStripeSignature(reparsed, `t=${T},v1=${hmac(T, BODY)}`, SECRET, NOW)).toBe(
			false
		);
	});

	it('refuses a timestamp outside 300 seconds either way (a replay)', async () => {
		const old = T - 301;
		expect(await verifyStripeSignature(BODY, `t=${old},v1=${hmac(old, BODY)}`, SECRET, NOW)).toBe(
			false
		);
		const future = T + 301;
		expect(
			await verifyStripeSignature(BODY, `t=${future},v1=${hmac(future, BODY)}`, SECRET, NOW)
		).toBe(false);
		const edge = T - 300;
		expect(await verifyStripeSignature(BODY, `t=${edge},v1=${hmac(edge, BODY)}`, SECRET, NOW)).toBe(
			true
		);
	});

	it('refuses a signature moved onto another timestamp', async () => {
		expect(await verifyStripeSignature(BODY, `t=${T + 1},v1=${hmac(T, BODY)}`, SECRET, NOW)).toBe(
			false
		);
	});

	it('accepts any one of several v1 values (a secret rotation) and ignores v0', async () => {
		const header = `t=${T},v1=${'0'.repeat(64)},v0=${hmac(T, BODY)},v1=${hmac(T, BODY)}`;
		expect(await verifyStripeSignature(BODY, header, SECRET, NOW)).toBe(true);
		expect(await verifyStripeSignature(BODY, `t=${T},v0=${hmac(T, BODY)}`, SECRET, NOW)).toBe(
			false
		);
	});

	it('refuses a missing or malformed header', async () => {
		for (const header of [
			null,
			'',
			'garbage',
			`v1=${hmac(T, BODY)}`,
			`t=abc,v1=${hmac(T, BODY)}`,
			`t=${T}`
		]) {
			expect(await verifyStripeSignature(BODY, header, SECRET, NOW)).toBe(false);
		}
		expect(await verifyStripeSignature(BODY, `t=${T},v1=${hmac(T, BODY)}`, '', NOW)).toBe(false);
	});

	it('signStripePayload writes a header Stripe would', async () => {
		expect(await signStripePayload(BODY, SECRET, NOW)).toBe(`t=${T},v1=${hmac(T, BODY)}`);
	});
});

describe('billingState', () => {
	const all = {
		STRIPE_SECRET_KEY: 'rk_test_x',
		STRIPE_WEBHOOK_SECRET: 'whsec_x',
		STRIPE_PRICE_ID_PRO_MONTHLY: 'price_m',
		STRIPE_PRICE_ID_PRO_YEARLY: 'price_y'
	};

	it('nothing set is off: a deployment without Stripe runs as before', () => {
		expect(billingState({})).toEqual({ state: 'off' });
		expect(billingState({ STRIPE_API_BASE: 'http://fake' })).toEqual({ state: 'off' });
	});

	it('some set is partial, and names what is missing', () => {
		expect(billingState({ STRIPE_SECRET_KEY: 'rk_test_x' })).toEqual({
			state: 'partial',
			missing: [
				'STRIPE_WEBHOOK_SECRET',
				'STRIPE_PRICE_ID_PRO_MONTHLY',
				'STRIPE_PRICE_ID_PRO_YEARLY'
			]
		});
	});

	it('all set is on, against api.stripe.com unless overridden', () => {
		const s = billingState(all);
		expect(s.state === 'on' && s.config.apiBase).toBe('https://api.stripe.com');
		const fake = billingState({ ...all, STRIPE_API_BASE: 'http://stripe-fake:8080/' });
		expect(fake.state === 'on' && fake.config.apiBase).toBe('http://stripe-fake:8080');
	});
});

const CONFIG: BillingConfig = {
	secretKey: 'rk_test_key',
	webhookSecret: SECRET,
	prices: { monthly: 'price_monthly', yearly: 'price_yearly' },
	apiBase: 'http://stripe.test'
};

function fakeFetch(response: unknown, status = 200) {
	return vi.fn(
		// eslint-disable-next-line @typescript-eslint/no-unused-vars -- typed so the calls can be read back
		async (_url: string | URL | Request, _init?: RequestInit) =>
			new Response(JSON.stringify(response), {
				status,
				headers: { 'content-type': 'application/json' }
			})
	);
}

describe('Stripe requests', () => {
	it('checkout: Managed Payments on, the price for the interval, user_id on session and subscription', async () => {
		const f = fakeFetch({ id: 'cs_1', url: 'https://checkout.stripe.test/cs_1' });
		const out = await createCheckoutSession(
			CONFIG,
			{
				userId: 'abc123abc123abc',
				email: 'buyer@example.com',
				interval: 'yearly',
				origin: 'https://nabz.example'
			},
			f as unknown as typeof fetch
		);
		expect(out).toEqual({ id: 'cs_1', url: 'https://checkout.stripe.test/cs_1' });
		const [url, init] = f.mock.calls[0];
		expect(url).toBe('http://stripe.test/v1/checkout/sessions');
		expect(init!.method).toBe('POST');
		const h = new Headers(init!.headers);
		expect(h.get('authorization')).toBe('Bearer rk_test_key');
		expect(h.get('stripe-version')).toBe(STRIPE_API_VERSION);
		const body = Object.fromEntries(new URLSearchParams(String(init!.body)));
		expect(body).toEqual({
			mode: 'subscription',
			customer_email: 'buyer@example.com',
			'line_items[0][price]': 'price_yearly',
			'line_items[0][quantity]': '1',
			'managed_payments[enabled]': 'true',
			'metadata[user_id]': 'abc123abc123abc',
			'subscription_data[metadata][user_id]': 'abc123abc123abc',
			success_url: 'https://nabz.example/account?billing=paid#plan',
			cancel_url: 'https://nabz.example/account?billing=cancelled#plan'
		});
	});

	it('a Stripe error throws with the status, never the key', async () => {
		const f = fakeFetch({ error: { message: 'No such price' } }, 400);
		const err = await createCheckoutSession(
			CONFIG,
			{ userId: 'u', interval: 'monthly', origin: 'https://x' },
			f as unknown as typeof fetch
		).catch((e) => e);
		expect(String(err.message)).toContain('400');
		expect(String(err.message)).not.toContain('rk_test_key');
	});

	it('portal: the customer and a return to the plan card', async () => {
		const f = fakeFetch({ url: 'https://billing.stripe.test/p' });
		expect(
			await createPortalSession(
				CONFIG,
				{ customerId: 'cus_1', origin: 'https://nabz.example' },
				f as unknown as typeof fetch
			)
		).toEqual({ url: 'https://billing.stripe.test/p' });
		const body = Object.fromEntries(new URLSearchParams(String(f.mock.calls[0][1]!.body)));
		expect(body).toEqual({ customer: 'cus_1', return_url: 'https://nabz.example/account#plan' });
	});

	it('subscription is a GET of the id', async () => {
		const f = fakeFetch({ id: 'sub_1', status: 'active', customer: 'cus_1' });
		await retrieveSubscription(CONFIG, 'sub_1', f as unknown as typeof fetch);
		expect(f.mock.calls[0][0]).toBe('http://stripe.test/v1/subscriptions/sub_1');
		expect(f.mock.calls[0][1]!.method).toBe('GET');
	});

	it('invoices: the customer, newest twelve, no drafts', async () => {
		const f = fakeFetch({
			data: [
				{
					id: 'in_2',
					number: 'A-2',
					created: T,
					total: 900,
					currency: 'usd',
					status: 'paid',
					hosted_invoice_url: 'https://i/2',
					invoice_pdf: 'https://p/2'
				},
				{ id: 'in_d', status: 'draft', created: T }
			]
		});
		const out = await listInvoices(CONFIG, 'cus_1', f as unknown as typeof fetch);
		expect(f.mock.calls[0][0]).toBe('http://stripe.test/v1/invoices?customer=cus_1&limit=12');
		expect(out).toEqual([
			{
				id: 'in_2',
				number: 'A-2',
				created: new Date(NOW).toISOString(),
				total: 900,
				currency: 'usd',
				status: 'paid',
				url: 'https://i/2',
				pdf: 'https://p/2'
			}
		]);
	});
});
