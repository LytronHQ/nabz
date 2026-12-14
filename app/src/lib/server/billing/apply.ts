// What a Stripe event does to an account (#681), and what a lapse does to its
// monitors. Pure of PocketBase: everything goes through a BillingStore, so the
// rules are tested against an in-memory one and the e2e stack tests the real one.
//
// The worst any of this can do is put an account back on Free. Nothing here
// deletes, pauses or stops anything (epic #677, and the terms say so).

import { GRACE_DAYS, PLANS, parseTime } from '#lib/plans.js';
import {
	retrieveSubscription,
	secondsToIso,
	type BillingConfig,
	type Fetcher,
	type StripeSubscription
} from './stripe.js';

/** The `subscriptions` row, as far as billing reads and writes it. */
export interface SubscriptionRow {
	id: string;
	user: string;
	plan: string;
	status: string;
	source: string;
	current_period_end?: string | null;
	stripe_customer_id?: string | null;
	stripe_subscription_id?: string | null;
	stripe_price_id?: string | null;
	cancel_at_period_end?: boolean | null;
	ended_at?: string | null;
	refunded_at?: string | null;
	lapse_applied_at?: string | null;
	note?: string | null;
}

export type SubscriptionWrite = Omit<Partial<SubscriptionRow>, 'id'>;

export interface MonitorRow {
	id: string;
	interval: number;
	interval_before_lapse?: number | null;
}

export interface BillingEventRecord {
	event_id: string;
	type: string;
	user_id: string;
	attributed: boolean;
	subscription: string;
	customer: string;
	note: string;
}

export interface BillingStore {
	eventSeen(eventId: string): Promise<boolean>;
	/** Resolves false when the event id is already recorded (a concurrent delivery). */
	recordEvent(record: BillingEventRecord): Promise<boolean>;
	userExists(userId: string): Promise<boolean>;
	subscriptionForUser(userId: string): Promise<SubscriptionRow | null>;
	subscriptionForStripe(ref: {
		subscriptionId?: string | null;
		customerId?: string | null;
	}): Promise<SubscriptionRow | null>;
	saveSubscription(
		userId: string,
		existing: SubscriptionRow | null,
		data: SubscriptionWrite
	): Promise<void>;
	/** Rows that may be past their grace and not yet slowed. */
	lapseCandidates(): Promise<SubscriptionRow[]>;
	monitorsFasterThan(userId: string, seconds: number): Promise<MonitorRow[]>;
	slowedMonitors(userId: string): Promise<MonitorRow[]>;
	updateMonitor(id: string, data: Partial<MonitorRow>): Promise<void>;
}

/** The events #681 handles. Anything else is answered 200 and ignored. */
export const HANDLED_EVENTS = [
	'checkout.session.completed',
	'customer.subscription.created',
	'customer.subscription.updated',
	'customer.subscription.deleted',
	'invoice.paid',
	'invoice.payment_failed',
	'charge.refunded'
] as const;

interface StripeEvent {
	id?: string;
	type?: string;
	created?: number;
	data?: { object?: Record<string, unknown> };
}

type Obj = Record<string, unknown>;
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const idOf = (v: unknown): string | null =>
	str(v) ?? (v && typeof v === 'object' ? str((v as Obj).id) : null);
const get = (o: unknown, ...path: string[]): unknown =>
	path.reduce<unknown>(
		(at, key) => (at && typeof at === 'object' ? (at as Obj)[key] : undefined),
		o
	);

/**
 * Who and what an event is about, from wherever this kind of object keeps it.
 *
 * - The user: `metadata.user_id` on a session or subscription; an invoice keeps
 *   its subscription's metadata under `parent.subscription_details` (basil and
 *   later) or `subscription_details` (before). A charge carries none.
 * - The subscription: a session and an invoice name it `subscription` (an
 *   invoice under `parent.subscription_details.subscription` since basil); a
 *   subscription is itself, `id`.
 */
export function eventRefs(type: string, object: Obj) {
	const userId =
		str(get(object, 'metadata', 'user_id')) ??
		str(get(object, 'parent', 'subscription_details', 'metadata', 'user_id')) ??
		str(get(object, 'subscription_details', 'metadata', 'user_id'));
	const subscriptionId = type.startsWith('customer.subscription.')
		? str(object.id)
		: (idOf(object.subscription) ??
			idOf(get(object, 'parent', 'subscription_details', 'subscription')));
	return { userId, subscriptionId, customerId: idOf(object.customer) };
}

/** Stripe's subscription status, in the three this app keeps. */
export function statusFor(stripeStatus: string): 'active' | 'past_due' | 'canceled' {
	switch (stripeStatus) {
		case 'active':
		case 'trialing':
			return 'active';
		case 'past_due':
			// Stripe is retrying the card. Still paid (#681).
			return 'past_due';
		default:
			// canceled, unpaid, paused, incomplete, incomplete_expired: not paid.
			return 'canceled';
	}
}

function itemPeriod(sub: StripeSubscription): { start: number | null; end: number | null } {
	const item = Array.isArray(sub.items?.data) ? sub.items!.data![0] : undefined;
	// The renewal is on the subscription ITEM since basil (2025-03-31), which took
	// `current_period_end` off the Subscription. The old field is read last, only
	// for an endpoint still rendering an older version.
	return {
		start: item?.current_period_start ?? sub.current_period_start ?? null,
		end: item?.current_period_end ?? sub.current_period_end ?? null
	};
}

/**
 * The row a subscription, as Stripe holds it now, says this account should have.
 * Null when the subscription must not touch the row.
 */
export function subscriptionWrite(
	row: SubscriptionRow | null,
	sub: StripeSubscription,
	nowMs: number
): SubscriptionWrite | null {
	const status = statusFor(sub.status);
	const live = status !== 'canceled';
	const period = itemPeriod(sub);

	// Another subscription than the one on the row: its late events never undo the
	// current one. Only a live one takes the row over (someone who subscribed
	// again after an earlier subscription ended).
	if (row?.stripe_subscription_id && row.stripe_subscription_id !== sub.id && !live) return null;
	// A first payment that never succeeded bought nothing. Writing its period
	// would give Pro for that whole period to a declined card.
	if (sub.status === 'incomplete' || sub.status === 'incomplete_expired') return null;
	// A plan set by hand (a comp, or a customer moved by an admin) is never
	// downgraded by Stripe; a live paid subscription does take it over.
	if (row && row.source === 'admin' && !live) return null;

	const refundStands =
		!!row?.refunded_at &&
		row.stripe_subscription_id === sub.id &&
		!(period.start !== null && period.start * 1000 > (parseTime(row.refunded_at) ?? 0));

	const endedAt =
		secondsToIso(sub.ended_at) ??
		(sub.status === 'canceled' ? new Date(nowMs).toISOString() : null);
	// `unpaid` and `paused` sit in a period nobody paid for, so the paid time ended
	// where it starts. They keep renewing, so an end already on the row for this
	// subscription is never moved later.
	let paidUntil = secondsToIso(period.end);
	if (sub.status === 'unpaid' || sub.status === 'paused') {
		paidUntil = secondsToIso(period.start) ?? paidUntil;
	}
	const ownEnd =
		row?.stripe_subscription_id === sub.id && row.status === 'canceled'
			? parseTime(row.current_period_end)
			: null;
	let endedPaidUntil = endedAt ? minIso(endedAt, paidUntil) : paidUntil;
	if (ownEnd !== null) {
		const own = new Date(ownEnd).toISOString();
		endedPaidUntil = endedPaidUntil ? minIso(own, endedPaidUntil) : own;
	}

	const write: SubscriptionWrite = {
		plan: 'pro',
		status,
		source: 'stripe',
		stripe_subscription_id: sub.id,
		stripe_customer_id: idOf(sub.customer) ?? row?.stripe_customer_id ?? '',
		stripe_price_id: sub.items?.data?.[0]?.price?.id ?? row?.stripe_price_id ?? '',
		cancel_at_period_end: sub.cancel_at_period_end === true,
		// A subscription that ended early (cancelled at once, not at period end)
		// starts its grace when it ended, not when the period would have.
		current_period_end:
			(status === 'canceled' ? endedPaidUntil : secondsToIso(period.end)) ??
			row?.current_period_end ??
			'',
		ended_at: status === 'canceled' ? endedAt : null
	};
	if (refundStands) {
		// A full refund put the account on Free (the refund policy). Only a new paid
		// period, one that starts after the refund, undoes that.
		write.plan = 'free';
		write.status = 'canceled';
		write.current_period_end = row!.current_period_end;
	} else if (row?.refunded_at) {
		write.refunded_at = null;
	}
	return write;
}

function minIso(a: string, b: string | null): string {
	if (!b) return a;
	return Date.parse(a) <= Date.parse(b) ? a : b;
}

export type WebhookOutcome =
	| { status: 200; result: 'applied' | 'duplicate' | 'ignored' | 'unattributed' | 'no-change' }
	| { status: 500 | 502; result: 'stripe-unavailable' | 'store-failed' };

/**
 * Applies one verified, parsed event. The caller has already checked the
 * signature over the raw body.
 *
 * - A replay of an event already applied (Stripe retries, and may deliver one
 *   event more than once) is answered 200 and changes nothing.
 * - An event no account can be found for is recorded and applied to nobody, so
 *   it can be looked up and assigned by hand.
 * - When Stripe cannot be read, the answer is 502 and nothing is recorded, so
 *   Stripe sends the event again (for up to three days in live mode).
 */
export async function applyStripeEvent(
	event: StripeEvent,
	deps: { config: BillingConfig; store: BillingStore; fetcher?: Fetcher; nowMs?: number }
): Promise<WebhookOutcome> {
	const { store, config } = deps;
	const nowMs = deps.nowMs ?? Date.now();
	const type = event.type ?? '';
	const eventId = event.id ?? '';
	const object = (event.data?.object ?? {}) as Obj;
	if (!eventId || !(HANDLED_EVENTS as readonly string[]).includes(type)) {
		return { status: 200, result: 'ignored' };
	}
	if (await store.eventSeen(eventId)) return { status: 200, result: 'duplicate' };

	const refs = eventRefs(type, object);
	let row: SubscriptionRow | null = null;
	let userId: string | null = null;
	if (refs.userId && (await store.userExists(refs.userId))) {
		userId = refs.userId;
		row = await store.subscriptionForUser(userId);
	} else {
		row = await store.subscriptionForStripe(refs);
		userId = row?.user ?? null;
	}

	const record = (attributed: boolean, note: string) =>
		store.recordEvent({
			event_id: eventId,
			type,
			user_id: attributed && userId ? userId : '',
			attributed,
			subscription: refs.subscriptionId ?? '',
			customer: refs.customerId ?? '',
			note: note.slice(0, 500)
		});

	if (!userId) {
		await record(
			false,
			refs.userId ? `no account ${refs.userId}` : 'no user_id, subscription or customer known'
		);
		return { status: 200, result: 'unattributed' };
	}

	let write: SubscriptionWrite | null = null;
	if (type === 'charge.refunded') {
		// `refunded` is true only once the whole charge is refunded. A partial refund
		// is a goodwill credit and changes no plan.
		if (object.refunded === true) {
			const at = secondsToIso(event.created) ?? new Date(nowMs).toISOString();
			write = {
				plan: 'free',
				status: 'canceled',
				source: 'stripe',
				refunded_at: at,
				// The grace before monitors slow starts at the refund.
				current_period_end: at,
				stripe_customer_id: refs.customerId ?? row?.stripe_customer_id ?? ''
			};
			if (row?.source === 'admin' && !row.stripe_subscription_id) write = null;
		}
	} else if (refs.subscriptionId) {
		let sub: StripeSubscription;
		try {
			sub = await retrieveSubscription(config, refs.subscriptionId, deps.fetcher);
		} catch (err) {
			console.error('billing: reading the subscription failed', (err as Error)?.message);
			return { status: 502, result: 'stripe-unavailable' };
		}
		write = subscriptionWrite(row, sub, nowMs);
	}

	try {
		if (write) {
			const wasLapsed = !!row?.lapse_applied_at;
			const nowLive =
				write.plan === 'pro' && (write.status === 'active' || write.status === 'past_due');
			if (wasLapsed && nowLive) {
				await restoreIntervals(store, userId);
				write.lapse_applied_at = null;
			}
			await store.saveSubscription(userId, row, write);
		}
		await record(true, write ? `${write.plan}/${write.status}` : 'no change');
	} catch (err) {
		console.error('billing: saving the event failed', (err as Error)?.message);
		return { status: 500, result: 'store-failed' };
	}
	return { status: 200, result: write ? 'applied' : 'no-change' };
}

/* --- The lapse ----------------------------------------------------------- */

/**
 * Slows the monitors of every account whose paid plan ended more than GRACE_DAYS
 * ago (#681, the terms): checks faster than Free's fastest interval move to it.
 * Nothing is stopped, paused or deleted, and the interval each monitor had is
 * kept so that subscribing again puts it back.
 *
 * Run hourly by the evaluator over the web's /internal/plan-lapse, not by the
 * Worker's Cron Trigger, which Cloudflare runs late or not at all (#656). It is
 * idempotent: an account is marked once slowed, and a missed hour only delays it.
 */
export async function applyLapses(
	store: BillingStore,
	nowMs: number = Date.now()
): Promise<{ checked: number; lapsed: number; slowed: number }> {
	const floor = PLANS.free.minIntervalSeconds;
	const graceMs = GRACE_DAYS * 86_400_000;
	let lapsed = 0;
	let slowed = 0;
	const rows = await store.lapseCandidates();
	for (const row of rows) {
		if (row.source !== 'stripe' || row.lapse_applied_at) continue;
		if (row.status === 'active' || row.status === 'past_due') continue;
		const end = parseTime(row.current_period_end);
		if (end === null || nowMs < end + graceMs) continue;
		for (const m of await store.monitorsFasterThan(row.user, floor)) {
			await store.updateMonitor(m.id, { interval: floor, interval_before_lapse: m.interval });
			slowed++;
		}
		await store.saveSubscription(row.user, row, {
			lapse_applied_at: new Date(nowMs).toISOString()
		});
		lapsed++;
	}
	return { checked: rows.length, lapsed, slowed };
}

/** Puts back the intervals a lapse slowed, unless the user has changed them since. */
async function restoreIntervals(store: BillingStore, userId: string): Promise<void> {
	const floor = PLANS.free.minIntervalSeconds;
	for (const m of await store.slowedMonitors(userId)) {
		const before = Number(m.interval_before_lapse);
		if (m.interval === floor && before > 0) {
			await store.updateMonitor(m.id, { interval: before, interval_before_lapse: null });
		} else {
			await store.updateMonitor(m.id, { interval_before_lapse: null });
		}
	}
}
