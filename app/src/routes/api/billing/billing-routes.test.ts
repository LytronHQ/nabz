// The billing routes' gates (#681): what a deployment without Stripe, a partly
// configured one answer. The rules themselves are
// in lib/server/billing/*.test.ts; the real PocketBase path runs in e2e.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';

const env = vi.hoisted(() => ({
	HOSTED_PLANS: 'true',
	HEALTH_DEBUG_TOKEN: 'tok',
	STRIPE_SECRET_KEY: '',
	STRIPE_WEBHOOK_SECRET: '',
	STRIPE_PRICE_ID_PRO_MONTHLY: '',
	STRIPE_PRICE_ID_PRO_YEARLY: '',
	STRIPE_API_BASE: '',
	BILLING_PREVIEW_EMAILS: ''
}));
import { StripeError } from '#lib/server/billing/stripe.js';
vi.mock('$app/env/private', () => env);

const applied = vi.hoisted(() => vi.fn());
const lapses = vi.hoisted(() => vi.fn());
vi.mock('#lib/server/billing/apply.js', () => ({
	applyStripeEvent: (...a: unknown[]) => applied(...a),
	applyLapses: (...a: unknown[]) => lapses(...a)
}));
const store = vi.hoisted(() => ({ subscriptionForUser: vi.fn() }));
vi.mock('#lib/server/service-pb.js', () => ({ serviceClient: async () => ({}) }));
// Stripe's answers for the success path: a Checkout or Portal URL on Stripe's own
// origin, which the route must redirect to.
const sessions = vi.hoisted(() => ({ checkout: vi.fn(), portal: vi.fn() }));
vi.mock('#lib/server/billing/stripe.js', async (importOriginal) => {
	const real = await importOriginal<typeof import('#lib/server/billing/stripe.js')>();
	return {
		...real,
		createCheckoutSession: (...a: unknown[]) => sessions.checkout(...a),
		createPortalSession: (...a: unknown[]) => sessions.portal(...a),
		retrieveSubscription: (...a: unknown[]) => live(...a)
	};
});
vi.mock('#lib/server/billing/index.js', async (importOriginal) => {
	const real = await importOriginal<typeof import('#lib/server/billing/index.js')>();
	return { ...real, pocketbaseStore: () => store };
});

const live = vi.hoisted(() => vi.fn());
const { POST: webhook } = await import('./webhook/+server');
const { POST: checkout } = await import('./checkout/+server');
const { POST: portal } = await import('./portal/+server');
const { POST: lapse } = await import('../../internal/plan-lapse/+server');
const { onPreviewList, accountBilling, canOfferPro } = await import('#lib/server/billing/index.js');

function configure() {
	Object.assign(env, {
		STRIPE_SECRET_KEY: 'rk_test_x',
		STRIPE_WEBHOOK_SECRET: 'whsec_x',
		STRIPE_PRICE_ID_PRO_MONTHLY: 'price_m',
		STRIPE_PRICE_ID_PRO_YEARLY: 'price_y'
	});
}
beforeEach(() => {
	Object.assign(env, {
		HOSTED_PLANS: 'true',
		STRIPE_SECRET_KEY: '',
		STRIPE_WEBHOOK_SECRET: '',
		STRIPE_PRICE_ID_PRO_MONTHLY: '',
		STRIPE_PRICE_ID_PRO_YEARLY: '',
		BILLING_PREVIEW_EMAILS: ''
	});
	applied.mockReset().mockResolvedValue({ status: 200, result: 'applied' });
	lapses.mockReset().mockResolvedValue({ checked: 0, lapsed: 0, slowed: 0 });
	store.subscriptionForUser.mockReset().mockResolvedValue(null);
	live.mockReset().mockResolvedValue({ id: 'sub_1', status: 'canceled' });
	sessions.checkout
		.mockReset()
		.mockResolvedValue({ id: 'cs_1', url: 'https://checkout.stripe.com/c/pay/cs_1' });
	sessions.portal
		.mockReset()
		.mockResolvedValue({ url: 'https://billing.stripe.com/p/session/bps_1' });
});

const signed = (body: string, secret = 'whsec_x', t = Math.floor(Date.now() / 1000)) =>
	`t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;
const hook = (body: string, sig: string | null) =>
	webhook({
		request: new Request('https://nabz.example/api/billing/webhook', {
			method: 'POST',
			headers: {
				'content-type': 'application/json; charset=utf-8',
				...(sig ? { 'stripe-signature': sig } : {})
			},
			body
		})
	} as never) as Promise<Response>;

async function redirectOf(p: unknown): Promise<string> {
	try {
		await p;
	} catch (e) {
		const r = e as { status: number; location: string };
		expect(r.status).toBe(303);
		return r.location;
	}
	throw new Error('expected a redirect');
}
const form = (fields: Record<string, string>) =>
	new Request('https://nabz.example/api/billing/checkout', {
		method: 'POST',
		body: new URLSearchParams(fields)
	});
const user = (email = 'someone@example.com') => ({
	id: 'user00000000001',
	email,
	created: '2030-01-01 00:00:00.000Z'
});

describe('webhook', () => {
	const body = JSON.stringify({ id: 'evt_1', type: 'invoice.paid', data: { object: {} } });

	it('without Stripe configured answers 503 and touches nothing', async () => {
		const res = await hook(body, signed(body));
		expect(res.status).toBe(503);
		expect(applied).not.toHaveBeenCalled();
	});

	it('partly configured is off too', async () => {
		env.STRIPE_SECRET_KEY = 'rk_test_x';
		expect((await hook(body, signed(body))).status).toBe(503);
	});

	it('refuses an unsigned, wrongly signed or stale request with 400', async () => {
		configure();
		expect((await hook(body, null)).status).toBe(400);
		expect((await hook(body, signed(body, 'whsec_other'))).status).toBe(400);
		expect(
			(await hook(body, signed(body, 'whsec_x', Math.floor(Date.now() / 1000) - 600))).status
		).toBe(400);
		expect(applied).not.toHaveBeenCalled();
	});

	it('applies a correctly signed event and answers with its outcome', async () => {
		configure();
		const res = await hook(body, signed(body));
		expect(res.status).toBe(200);
		expect(applied).toHaveBeenCalledOnce();
		expect(applied.mock.calls[0][0]).toMatchObject({ id: 'evt_1', type: 'invoice.paid' });
		applied.mockResolvedValue({ status: 502, result: 'stripe-unavailable' });
		expect((await hook(body, signed(body))).status).toBe(502);
	});
});

describe('checkout', () => {
	const call = (u: ReturnType<typeof user> | null, fields = { interval: 'monthly' }) =>
		checkout({
			locals: { user: u },
			request: form(fields),
			url: new URL('https://nabz.example/api/billing/checkout')
		} as never);

	it('refuses without Stripe, even for an address on the preview list', async () => {
		env.BILLING_PREVIEW_EMAILS = 'someone@example.com';
		expect(await redirectOf(call(user()))).toBe('/account?billing=unavailable#plan');
	});

	it('a preview address with Stripe configured gets past the gate; a paying account does not buy twice', async () => {
		configure();
		env.BILLING_PREVIEW_EMAILS = '@example.com';
		store.subscriptionForUser.mockResolvedValue({
			id: 'r',
			user: 'u',
			plan: 'pro',
			status: 'past_due',
			source: 'stripe'
		});
		expect(await redirectOf(call(user()))).toBe('/account?billing=already-subscribed#plan');
	});

	// A refund leaves the row on Free while Stripe keeps billing; a second
	// Checkout would charge the account twice.
	it.each([
		['active', 'already-subscribed'],
		['unpaid', 'already-subscribed']
	])(
		'a Free row whose subscription is still %s in Stripe cannot buy another',
		async (status, code) => {
			configure();
			env.BILLING_PREVIEW_EMAILS = '@example.com';
			store.subscriptionForUser.mockResolvedValue({
				id: 'r',
				user: 'u',
				plan: 'free',
				status: 'canceled',
				source: 'stripe',
				stripe_subscription_id: 'sub_1'
			});
			live.mockResolvedValue({ id: 'sub_1', status });
			expect(await redirectOf(call(user()))).toBe(`/account?billing=${code}#plan`);
			expect(sessions.checkout).not.toHaveBeenCalled();
		}
	);

	// A sandbox purchase's id after the switch to live keys: nothing bills it.
	it.each([
		[404, 'https://checkout.stripe.com/x'],
		[500, '/account?billing=failed#plan']
	])('a subscription Stripe answers %i for', async (status, to) => {
		configure();
		env.BILLING_PREVIEW_EMAILS = '@example.com';
		store.subscriptionForUser.mockResolvedValue({
			id: 'r',
			user: 'u',
			plan: 'pro',
			status: 'canceled',
			source: 'stripe',
			stripe_subscription_id: 'sub_test'
		});
		live.mockRejectedValue(new StripeError(status, '/v1/subscriptions/sub_test', 'no'));
		sessions.checkout.mockResolvedValue({ url: 'https://checkout.stripe.com/x' });
		expect(await redirectOf(call(user()))).toBe(to);
	});

	it('an ended subscription can be bought again', async () => {
		configure();
		env.BILLING_PREVIEW_EMAILS = '@example.com';
		store.subscriptionForUser.mockResolvedValue({
			id: 'r',
			user: 'u',
			plan: 'pro',
			status: 'canceled',
			source: 'stripe',
			stripe_subscription_id: 'sub_1'
		});
		expect(await redirectOf(call(user()))).toBe('https://checkout.stripe.com/c/pay/cs_1');
	});

	it('an unknown interval is refused', async () => {
		configure();
		env.BILLING_PREVIEW_EMAILS = '@example.com';
		expect(await redirectOf(call(user(), { interval: 'weekly' }))).toBe(
			'/account?billing=failed#plan'
		);
	});

	it('signed out goes to sign in', async () => {
		expect(await redirectOf(call(null))).toBe('/signin');
	});

	// SvelteKit 3 refuses a redirect to another origin unless the route allows it;
	// without that, every Subscribe click was a 500 (found by billing.spec.ts).
	it('a preview address on Free is sent to Stripe Checkout', async () => {
		configure();
		env.BILLING_PREVIEW_EMAILS = '@example.com';
		expect(await redirectOf(call(user()))).toBe('https://checkout.stripe.com/c/pay/cs_1');
		expect(sessions.checkout).toHaveBeenCalledOnce();
		expect(sessions.checkout.mock.calls[0][1]).toMatchObject({
			userId: 'user00000000001',
			email: 'someone@example.com',
			interval: 'monthly',
			origin: 'https://nabz.example'
		});
	});

	it('Stripe failing sends the account back with a reason, not a 500', async () => {
		configure();
		env.BILLING_PREVIEW_EMAILS = '@example.com';
		sessions.checkout.mockRejectedValue(new Error('stripe down'));
		expect(await redirectOf(call(user()))).toBe('/account?billing=failed#plan');
	});
});

describe('portal', () => {
	it('needs Stripe and a Stripe customer', async () => {
		const call = () =>
			portal({
				locals: { user: user() },
				url: new URL('https://nabz.example/api/billing/portal')
			} as never);
		expect(await redirectOf(call())).toBe('/account?billing=unavailable#plan');
		configure();
		expect(await redirectOf(call())).toBe('/account?billing=no-customer#plan');
	});

	it('an account with a Stripe customer is sent to the portal', async () => {
		configure();
		store.subscriptionForUser.mockResolvedValue({
			id: 'r',
			user: 'u',
			plan: 'pro',
			status: 'active',
			source: 'stripe',
			stripe_customer_id: 'cus_1'
		});
		const res = portal({
			locals: { user: user() },
			url: new URL('https://nabz.example/api/billing/portal')
		} as never);
		expect(await redirectOf(res)).toBe('https://billing.stripe.com/p/session/bps_1');
		expect(sessions.portal.mock.calls[0][1]).toMatchObject({ customerId: 'cus_1' });
	});
});

describe('plan-lapse', () => {
	const call = (auth?: string) =>
		lapse({
			request: new Request('https://nabz.example/internal/plan-lapse', {
				method: 'POST',
				headers: auth ? { authorization: auth } : {}
			})
		} as never) as Promise<Response>;

	it('is a 404 without the token, and runs the lapse with it', async () => {
		await expect(call()).rejects.toMatchObject({ status: 404 });
		await expect(call('Bearer wrong')).rejects.toMatchObject({ status: 404 });
		const res = await call('Bearer tok');
		expect(res.status).toBe(200);
		expect(lapses).toHaveBeenCalledOnce();
	});

	it('does nothing on a self-hosted install', async () => {
		env.HOSTED_PLANS = '';
		expect(await (await call('Bearer tok')).json()).toEqual({ ok: true, skipped: 'self-hosted' });
		expect(lapses).not.toHaveBeenCalled();
	});
});

describe('who is offered Pro', () => {
	it('the preview list matches addresses and @domains, case-insensitively', () => {
		expect(onPreviewList('A@Example.com', 'a@example.com')).toBe(true);
		expect(onPreviewList('b@example.com', ' x@y.z, @example.com ')).toBe(true);
		expect(onPreviewList('b@notexample.com', '@example.com')).toBe(false);
		expect(onPreviewList('b@example.com', '')).toBe(false);
		expect(onPreviewList('', '@example.com')).toBe(false);
	});

	it('every account on the hosted service, without a preview list', () => {
		configure();
		expect(canOfferPro(user())).toBe(true);
		expect(canOfferPro(null)).toBe(false);
		env.HOSTED_PLANS = '';
		expect(canOfferPro(user())).toBe(false);
	});
});

// The button must not be shown where checkout would refuse it (`already-pro`).
describe('what /account offers', () => {
	const pbWith = (row: object | null) =>
		({
			filter: () => '',
			collection: () => ({ getList: async () => ({ items: row ? [row] : [] }) })
		}) as never;

	it('nothing to buy for an account an admin put on Pro', async () => {
		configure();
		const row = { plan: 'pro', status: 'active', source: 'admin' };
		expect((await accountBilling(pbWith(row), user(), null))?.offer ?? false).toBe(false);
		expect((await accountBilling(pbWith(null), user(), null))?.offer).toBe(true);
	});
});
