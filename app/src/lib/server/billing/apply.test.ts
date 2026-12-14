import { beforeEach, describe, expect, it } from 'vitest';
import { GRACE_DAYS, PLANS, resolvePlan } from '#lib/plans.js';
import {
	applyLapses,
	applyStripeEvent,
	type BillingEventRecord,
	type BillingStore,
	type MonitorRow,
	type SubscriptionRow
} from './apply';
import type { BillingConfig, StripeSubscription } from './stripe';

const DAY = 86_400_000;
const NOW = Date.parse('2030-06-01T00:00:00Z');
const sec = (ms: number) => Math.floor(ms / 1000);
const USER = 'user00000000001';
const OTHER = 'user00000000002';
const NEW_USER_CREATED = '2030-01-01 00:00:00.000Z';

const CONFIG: BillingConfig = {
	secretKey: 'rk_test',
	webhookSecret: 'whsec',
	prices: { monthly: 'price_m', yearly: 'price_y' },
	apiBase: 'http://stripe.test'
};

/** BillingStore in memory, with the same semantics as the PocketBase one. */
class MemoryStore implements BillingStore {
	users = new Set([USER, OTHER]);
	subs: SubscriptionRow[] = [];
	events: BillingEventRecord[] = [];
	monitors: (MonitorRow & { user: string })[] = [];
	private n = 0;

	async eventSeen(id: string) {
		return this.events.some((e) => e.event_id === id);
	}
	async recordEvent(r: BillingEventRecord) {
		if (await this.eventSeen(r.event_id)) return false;
		this.events.push(r);
		return true;
	}
	async userExists(id: string) {
		return this.users.has(id);
	}
	async subscriptionForUser(id: string) {
		return this.subs.find((s) => s.user === id) ?? null;
	}
	async subscriptionForStripe({
		subscriptionId,
		customerId
	}: {
		subscriptionId?: string | null;
		customerId?: string | null;
	}) {
		return (
			(subscriptionId && this.subs.find((s) => s.stripe_subscription_id === subscriptionId)) ||
			(customerId && this.subs.find((s) => s.stripe_customer_id === customerId)) ||
			null
		);
	}
	async saveSubscription(
		user: string,
		existing: SubscriptionRow | null,
		data: Partial<SubscriptionRow>
	) {
		if (existing)
			Object.assign(
				this.subs.find((s) => s.id === existing.id)!,
				data
			);
		else
			this.subs.push({
				id: `sub${++this.n}`,
				plan: 'free',
				status: 'canceled',
				source: 'stripe',
				...data,
				user
			});
	}
	async lapseCandidates() {
		return this.subs.filter(
			(s) =>
				s.source === 'stripe' &&
				s.status === 'canceled' &&
				s.current_period_end &&
				!s.lapse_applied_at
		);
	}
	async monitorsFasterThan(user: string, seconds: number) {
		return this.monitors.filter((m) => m.user === user && m.interval > 0 && m.interval < seconds);
	}
	async slowedMonitors(user: string) {
		return this.monitors.filter((m) => m.user === user && Number(m.interval_before_lapse) > 0);
	}
	async updateMonitor(id: string, data: Partial<MonitorRow>) {
		Object.assign(
			this.monitors.find((m) => m.id === id)!,
			data
		);
	}
}

/** A fake Stripe that holds subscriptions as they are "now". */
function fakeStripe(subs: Record<string, StripeSubscription>, opts: { down?: boolean } = {}) {
	const calls: string[] = [];
	const fetcher = (async (url: string) => {
		calls.push(url);
		if (opts.down) return new Response('{"error":{}}', { status: 503 });
		const id = decodeURIComponent(url.split('/v1/subscriptions/')[1] ?? '');
		const sub = subs[id];
		return sub ? Response.json(sub) : new Response('{"error":{}}', { status: 404 });
	}) as unknown as typeof fetch;
	return { fetcher, calls, opts };
}

function sub(
	id: string,
	status: string,
	extra: Partial<StripeSubscription> = {}
): StripeSubscription {
	return {
		id,
		status,
		customer: 'cus_1',
		cancel_at_period_end: false,
		metadata: { user_id: USER },
		items: {
			data: [
				{
					price: { id: 'price_m' },
					current_period_start: sec(NOW - 5 * DAY),
					current_period_end: sec(NOW + 25 * DAY)
				}
			]
		},
		...extra
	};
}

let eventN = 0;
function event(type: string, object: Record<string, unknown>, created = sec(NOW)) {
	return { id: `evt_${++eventN}`, type, created, data: { object } };
}

let store: MemoryStore;
beforeEach(() => {
	store = new MemoryStore();
});

const planOf = (user = USER, now = NOW) =>
	resolvePlan(store.subs.find((s) => s.user === user) ?? null, NEW_USER_CREATED, now).plan.id;

describe('applyStripeEvent: entitlement', () => {
	it('a completed checkout makes the account Pro, with the Stripe ids stored', async () => {
		const stripe = fakeStripe({ sub_1: sub('sub_1', 'active') });
		const out = await applyStripeEvent(
			event('checkout.session.completed', {
				id: 'cs_1',
				subscription: 'sub_1',
				customer: 'cus_1',
				metadata: { user_id: USER }
			}),
			{ config: CONFIG, store, fetcher: stripe.fetcher, nowMs: NOW }
		);
		expect(out).toEqual({ status: 200, result: 'applied' });
		expect(store.subs[0]).toMatchObject({
			user: USER,
			plan: 'pro',
			status: 'active',
			source: 'stripe',
			stripe_subscription_id: 'sub_1',
			stripe_customer_id: 'cus_1',
			stripe_price_id: 'price_m',
			current_period_end: new Date(NOW + 25 * DAY).toISOString().replace(/\.\d+Z$/, '.000Z')
		});
		expect(planOf()).toBe('pro');
		expect(store.events).toHaveLength(1);
		expect(store.events[0]).toMatchObject({ attributed: true, user_id: USER });
	});

	it('the same event twice is applied once (Stripe retries and duplicates)', async () => {
		const stripe = fakeStripe({ sub_1: sub('sub_1', 'active') });
		const e = event('customer.subscription.created', sub('sub_1', 'active') as never);
		await applyStripeEvent(e, { config: CONFIG, store, fetcher: stripe.fetcher, nowMs: NOW });
		store.subs[0].note = 'touched by hand';
		expect(
			await applyStripeEvent(e, { config: CONFIG, store, fetcher: stripe.fetcher, nowMs: NOW })
		).toEqual({
			status: 200,
			result: 'duplicate'
		});
		expect(stripe.calls).toHaveLength(1);
		expect(store.events).toHaveLength(1);
		expect(store.subs[0].note).toBe('touched by hand');
	});

	it('events in any order end at what Stripe holds now: a stale "active" after "deleted" grants nothing', async () => {
		const ended = sub('sub_1', 'canceled', { ended_at: sec(NOW - DAY) });
		const stripe = fakeStripe({ sub_1: ended });
		await applyStripeEvent(event('customer.subscription.deleted', ended as never), {
			config: CONFIG,
			store,
			fetcher: stripe.fetcher,
			nowMs: NOW
		});
		// The older "updated: active" arrives last. Its payload says active; Stripe says canceled.
		await applyStripeEvent(
			event('customer.subscription.updated', sub('sub_1', 'active') as never, sec(NOW - 10 * DAY)),
			{
				config: CONFIG,
				store,
				fetcher: stripe.fetcher,
				nowMs: NOW
			}
		);
		expect(store.subs).toHaveLength(1);
		expect(store.subs[0]).toMatchObject({
			status: 'canceled',
			ended_at: new Date(sec(NOW - DAY) * 1000).toISOString()
		});
	});

	it('a failed payment is past_due and still Pro', async () => {
		const stripe = fakeStripe({ sub_1: sub('sub_1', 'past_due') });
		await applyStripeEvent(
			event('invoice.payment_failed', {
				id: 'in_1',
				customer: 'cus_1',
				parent: { subscription_details: { subscription: 'sub_1', metadata: { user_id: USER } } }
			}),
			{ config: CONFIG, store, fetcher: stripe.fetcher, nowMs: NOW }
		);
		expect(store.subs[0]).toMatchObject({ status: 'past_due', plan: 'pro' });
		expect(planOf(USER, NOW + 400 * DAY)).toBe('pro');
	});

	it('a cancellation keeps Pro through the period end plus the 14-day grace', async () => {
		const end = NOW + 10 * DAY;
		const atEnd = sub('sub_1', 'active', {
			cancel_at_period_end: true,
			items: {
				data: [
					{
						price: { id: 'price_m' },
						current_period_start: sec(NOW - 20 * DAY),
						current_period_end: sec(end)
					}
				]
			}
		});
		const stripe = fakeStripe({ sub_1: atEnd });
		await applyStripeEvent(event('customer.subscription.updated', atEnd as never), {
			config: CONFIG,
			store,
			fetcher: stripe.fetcher,
			nowMs: NOW
		});
		expect(store.subs[0]).toMatchObject({ status: 'active', cancel_at_period_end: true });

		// The period ends; Stripe deletes it.
		stripe.opts.down = false;
		Object.assign(atEnd, { status: 'canceled', ended_at: sec(end) });
		await applyStripeEvent(event('customer.subscription.deleted', atEnd as never), {
			config: CONFIG,
			store,
			fetcher: stripe.fetcher,
			nowMs: end
		});
		expect(store.subs[0]).toMatchObject({ status: 'canceled', plan: 'pro' });
		expect(planOf(USER, end + (GRACE_DAYS - 1) * DAY)).toBe('pro');
		expect(planOf(USER, end + (GRACE_DAYS + 1) * DAY)).toBe('free');
	});

	it('a subscription cancelled at once starts its grace when it ended, not at the period end', async () => {
		const endedAt = NOW - DAY;
		const stripe = fakeStripe({ sub_1: sub('sub_1', 'canceled', { ended_at: sec(endedAt) }) });
		await applyStripeEvent(
			event('customer.subscription.deleted', { id: 'sub_1', metadata: { user_id: USER } }),
			{
				config: CONFIG,
				store,
				fetcher: stripe.fetcher,
				nowMs: NOW
			}
		);
		expect(store.subs[0].current_period_end).toBe(new Date(sec(endedAt) * 1000).toISOString());
	});

	it('finds the account from the stored subscription or customer when an event has no user_id', async () => {
		const stripe = fakeStripe({ sub_1: sub('sub_1', 'active', { metadata: {} }) });
		store.subs.push({
			id: 'r1',
			user: OTHER,
			plan: 'pro',
			status: 'active',
			source: 'stripe',
			stripe_subscription_id: 'sub_1',
			stripe_customer_id: 'cus_9'
		});
		await applyStripeEvent(
			event('invoice.paid', {
				id: 'in_1',
				customer: 'cus_9',
				parent: { subscription_details: { subscription: 'sub_1' } }
			}),
			{
				config: CONFIG,
				store,
				fetcher: stripe.fetcher,
				nowMs: NOW
			}
		);
		expect(store.events[0]).toMatchObject({ attributed: true, user_id: OTHER });
	});

	it('an event no account can be found for is recorded and applied to nobody', async () => {
		const stripe = fakeStripe({ sub_x: sub('sub_x', 'active', { metadata: {} }) });
		const out = await applyStripeEvent(
			event('customer.subscription.created', {
				id: 'sub_x',
				customer: 'cus_unknown',
				metadata: { user_id: 'nosuchuser00000' }
			}),
			{ config: CONFIG, store, fetcher: stripe.fetcher, nowMs: NOW }
		);
		expect(out).toEqual({ status: 200, result: 'unattributed' });
		expect(store.subs).toHaveLength(0);
		expect(store.events[0]).toMatchObject({
			attributed: false,
			user_id: '',
			subscription: 'sub_x',
			customer: 'cus_unknown'
		});
	});

	it('when Stripe cannot be read, answers 502 and records nothing, so the retry applies it', async () => {
		const stripe = fakeStripe({ sub_1: sub('sub_1', 'active') }, { down: true });
		const e = event('customer.subscription.created', sub('sub_1', 'active') as never);
		expect(
			await applyStripeEvent(e, { config: CONFIG, store, fetcher: stripe.fetcher, nowMs: NOW })
		).toEqual({
			status: 502,
			result: 'stripe-unavailable'
		});
		expect(store.events).toHaveLength(0);
		stripe.opts.down = false;
		expect(
			(await applyStripeEvent(e, { config: CONFIG, store, fetcher: stripe.fetcher, nowMs: NOW }))
				.result
		).toBe('applied');
		expect(planOf()).toBe('pro');
	});

	it('an old subscription ending never undoes the current one', async () => {
		const stripe = fakeStripe({
			sub_old: sub('sub_old', 'canceled', { ended_at: sec(NOW) }),
			sub_new: sub('sub_new', 'active')
		});
		await applyStripeEvent(
			event('customer.subscription.created', { id: 'sub_new', metadata: { user_id: USER } }),
			{ config: CONFIG, store, fetcher: stripe.fetcher, nowMs: NOW }
		);
		await applyStripeEvent(
			event('customer.subscription.deleted', { id: 'sub_old', metadata: { user_id: USER } }),
			{ config: CONFIG, store, fetcher: stripe.fetcher, nowMs: NOW }
		);
		expect(store.subs[0]).toMatchObject({ stripe_subscription_id: 'sub_new', status: 'active' });
	});

	it('a plan an admin set is not downgraded by Stripe, but a live subscription takes it over', async () => {
		store.subs.push({ id: 'r1', user: USER, plan: 'pro', status: 'active', source: 'admin' });
		const stripe = fakeStripe({
			sub_c: sub('sub_c', 'canceled', { ended_at: sec(NOW) }),
			sub_1: sub('sub_1', 'active')
		});
		await applyStripeEvent(
			event('customer.subscription.deleted', { id: 'sub_c', metadata: { user_id: USER } }),
			{ config: CONFIG, store, fetcher: stripe.fetcher, nowMs: NOW }
		);
		expect(store.subs[0]).toMatchObject({ source: 'admin', status: 'active' });
		await applyStripeEvent(
			event('customer.subscription.created', { id: 'sub_1', metadata: { user_id: USER } }),
			{ config: CONFIG, store, fetcher: stripe.fetcher, nowMs: NOW }
		);
		expect(store.subs[0]).toMatchObject({ source: 'stripe', stripe_subscription_id: 'sub_1' });
	});

	it('event types billing does not handle are answered 200 and ignored', async () => {
		expect(
			await applyStripeEvent(event('customer.created', { id: 'cus_1' }), {
				config: CONFIG,
				store,
				nowMs: NOW
			})
		).toEqual({
			status: 200,
			result: 'ignored'
		});
		expect(store.events).toHaveLength(0);
	});
});

describe('applyStripeEvent: a period nobody paid for', () => {
	const DAYS = 86_400;
	const period = (start: number, end: number) => ({
		items: {
			data: [{ price: { id: 'price_m' }, current_period_start: start, current_period_end: end }]
		}
	});
	const deliver = (s: StripeSubscription) =>
		applyStripeEvent(event('customer.subscription.updated', { ...s }), {
			config: CONFIG,
			store,
			fetcher: fakeStripe({ [s.id]: s }).fetcher,
			nowMs: NOW
		});

	it.each(['incomplete', 'incomplete_expired'])(
		'gives nothing for a first payment that is %s',
		async (status) => {
			await deliver(sub('sub_1', status, period(sec(NOW), sec(NOW) + 30 * DAYS)));
			expect(planOf()).toBe('free');
		}
	);

	it.each(['unpaid', 'paused'])(
		'ends the paid time where the %s period starts, however often it is renewed',
		async (status) => {
			const start = sec(NOW) - 20 * DAYS;
			await deliver(sub('sub_1', 'past_due', period(start, start + 30 * DAYS)));
			await deliver(sub('sub_1', status, period(start, start + 30 * DAYS)));
			expect(Date.parse(store.subs[0].current_period_end!)).toBe(start * 1000);
			expect(planOf()).toBe('free');
			await deliver(sub('sub_1', status, period(start + 30 * DAYS, start + 60 * DAYS)));
			expect(Date.parse(store.subs[0].current_period_end!)).toBe(start * 1000);
		}
	);
});

describe('applyStripeEvent: refunds', () => {
	async function subscribed() {
		const stripe = fakeStripe({ sub_1: sub('sub_1', 'active') });
		await applyStripeEvent(
			event('customer.subscription.created', { id: 'sub_1', metadata: { user_id: USER } }),
			{ config: CONFIG, store, fetcher: stripe.fetcher, nowMs: NOW }
		);
		return stripe;
	}

	it('a full refund puts the account back on Free at once', async () => {
		await subscribed();
		await applyStripeEvent(
			event('charge.refunded', { id: 'ch_1', customer: 'cus_1', refunded: true }, sec(NOW)),
			{ config: CONFIG, store, nowMs: NOW }
		);
		expect(store.subs[0]).toMatchObject({
			plan: 'free',
			status: 'canceled',
			refunded_at: new Date(NOW).toISOString()
		});
		expect(planOf()).toBe('free');
	});

	it('a partial refund changes no plan', async () => {
		await subscribed();
		await applyStripeEvent(
			event('charge.refunded', { id: 'ch_1', customer: 'cus_1', refunded: false }),
			{ config: CONFIG, store, nowMs: NOW }
		);
		expect(planOf()).toBe('pro');
	});

	it('a late event for the refunded period does not restore Pro; a new paid period does', async () => {
		const stripe = await subscribed();
		await applyStripeEvent(
			event('charge.refunded', { id: 'ch_1', customer: 'cus_1', refunded: true }),
			{ config: CONFIG, store, nowMs: NOW }
		);
		await applyStripeEvent(
			event('invoice.paid', {
				id: 'in_1',
				customer: 'cus_1',
				parent: { subscription_details: { subscription: 'sub_1', metadata: { user_id: USER } } }
			}),
			{
				config: CONFIG,
				store,
				fetcher: stripe.fetcher,
				nowMs: NOW + 1000
			}
		);
		expect(planOf(USER, NOW + 1000)).toBe('free');

		// A month later the subscription renews: a period that started after the refund.
		const later = NOW + 30 * DAY;
		const renewed = sub('sub_1', 'active', {
			items: {
				data: [
					{
						price: { id: 'price_m' },
						current_period_start: sec(later - 1000),
						current_period_end: sec(later + 29 * DAY)
					}
				]
			}
		});
		const stripe2 = fakeStripe({ sub_1: renewed });
		await applyStripeEvent(
			event('invoice.paid', {
				id: 'in_2',
				customer: 'cus_1',
				parent: { subscription_details: { subscription: 'sub_1', metadata: { user_id: USER } } }
			}),
			{
				config: CONFIG,
				store,
				fetcher: stripe2.fetcher,
				nowMs: later
			}
		);
		expect(planOf(USER, later)).toBe('pro');
		expect(store.subs[0].refunded_at).toBeNull();
	});
});

describe('applyLapses: the slowdown after the grace', () => {
	function lapsed(endMs: number, extra: Partial<SubscriptionRow> = {}) {
		store.subs.push({
			id: 'r1',
			user: USER,
			plan: 'pro',
			status: 'canceled',
			source: 'stripe',
			stripe_subscription_id: 'sub_1',
			stripe_customer_id: 'cus_1',
			current_period_end: new Date(endMs).toISOString().replace('T', ' '),
			...extra
		});
		store.monitors.push(
			{ id: 'm30', user: USER, interval: 30 },
			{ id: 'm60', user: USER, interval: 60 },
			{ id: 'm600', user: USER, interval: 600 },
			{ id: 'other', user: OTHER, interval: 30 }
		);
	}
	const intervals = () =>
		Object.fromEntries(
			store.monitors.map((m) => [m.id, [m.interval, m.interval_before_lapse ?? null]])
		);

	it('slows monitors faster than Free allows, keeps the old interval, stops and deletes nothing', async () => {
		lapsed(NOW - (GRACE_DAYS + 1) * DAY);
		expect(await applyLapses(store, NOW)).toEqual({ checked: 1, lapsed: 1, slowed: 2 });
		const floor = PLANS.free.minIntervalSeconds;
		expect(intervals()).toEqual({
			m30: [floor, 30],
			m60: [floor, 60],
			m600: [600, null],
			other: [30, null]
		});
		expect(store.monitors).toHaveLength(4);
		expect(store.subs[0].lapse_applied_at).toBe(new Date(NOW).toISOString());
	});

	it('runs once: a second call changes nothing', async () => {
		lapsed(NOW - (GRACE_DAYS + 1) * DAY);
		await applyLapses(store, NOW);
		store.monitors.find((m) => m.id === 'm600')!.interval = 600;
		expect(await applyLapses(store, NOW + 3600_000)).toEqual({ checked: 0, lapsed: 0, slowed: 0 });
	});

	it('does nothing inside the grace, for a live subscription, or for an admin-set plan', async () => {
		lapsed(NOW - (GRACE_DAYS - 1) * DAY);
		expect((await applyLapses(store, NOW)).lapsed).toBe(0);
		store.subs[0].current_period_end = new Date(NOW - 100 * DAY).toISOString();
		store.subs[0].status = 'past_due';
		expect((await applyLapses(store, NOW)).lapsed).toBe(0);
		store.subs[0].status = 'canceled';
		store.subs[0].source = 'admin';
		expect((await applyLapses(store, NOW)).lapsed).toBe(0);
		expect(intervals().m30).toEqual([30, null]);
	});

	it('subscribing again puts the intervals back, unless the user changed one since', async () => {
		lapsed(NOW - (GRACE_DAYS + 1) * DAY);
		await applyLapses(store, NOW);
		store.monitors.find((m) => m.id === 'm60')!.interval = 900; // the user chose 15 min meanwhile
		const stripe = fakeStripe({ sub_2: sub('sub_2', 'active') });
		await applyStripeEvent(
			event('customer.subscription.created', { id: 'sub_2', metadata: { user_id: USER } }),
			{
				config: CONFIG,
				store,
				fetcher: stripe.fetcher,
				nowMs: NOW + DAY
			}
		);
		expect(intervals()).toEqual({
			m30: [30, null],
			m60: [900, null],
			m600: [600, null],
			other: [30, null]
		});
		expect(store.subs[0]).toMatchObject({
			status: 'active',
			lapse_applied_at: null,
			stripe_subscription_id: 'sub_2'
		});
	});
});
