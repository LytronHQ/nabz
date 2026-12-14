// Billing as the routes use it (#681): this deployment's configuration, who may
// see Subscribe, and the PocketBase side of the BillingStore.

import type PocketBase from 'pocketbase';
import {
	BILLING_PREVIEW_EMAILS,
	STRIPE_API_BASE,
	STRIPE_PRICE_ID_PRO_MONTHLY,
	STRIPE_PRICE_ID_PRO_YEARLY,
	STRIPE_SECRET_KEY,
	STRIPE_WEBHOOK_SECRET
} from '$app/env/private';
import { GRACE_DAYS, PRO_ON_SALE, parseTime, resolvePlan } from '#lib/plans.js';
import { hostedPlans } from '#lib/server/plan.js';
import type { BillingStore, MonitorRow, SubscriptionRow, SubscriptionWrite } from './apply.js';
import {
	billingState,
	listInvoices,
	type BillingState,
	type Fetcher,
	type InvoiceSummary
} from './stripe.js';

let warned = false;

/** This deployment's billing. A partial configuration reads as off, loudly. */
export function currentBilling(): BillingState {
	const state = billingState({
		STRIPE_SECRET_KEY,
		STRIPE_WEBHOOK_SECRET,
		STRIPE_PRICE_ID_PRO_MONTHLY,
		STRIPE_PRICE_ID_PRO_YEARLY,
		STRIPE_API_BASE
	});
	if (state.state === 'partial' && !warned) {
		warned = true;
		// Names only, never values. deploy-web refuses this; seeing it means the
		// values were set some other way.
		console.error(`billing is off: ${state.missing.join(', ')} not set`);
	}
	return state;
}

/** Whether an email is on BILLING_PREVIEW_EMAILS (an address, or "@domain"). */
export function onPreviewList(
	email: string | null | undefined,
	list: string = BILLING_PREVIEW_EMAILS
): boolean {
	const address = (email ?? '').trim().toLowerCase();
	if (!address) return false;
	return list
		.split(/[\s,]+/)
		.map((entry) => entry.trim().toLowerCase())
		.filter(Boolean)
		.some((entry) => (entry.startsWith('@') ? address.endsWith(entry) : address === entry));
}

/**
 * Whether this account may be offered Pro: billing configured, plans on (nabz's
 * own hosted service), and either Pro is on sale or the account is on the
 * preview list (which matters only while PRO_ON_SALE is false).
 */
export function canOfferPro(
	user: { id: string; email?: string | null } | null | undefined
): boolean {
	if (!user || !hostedPlans()) return false;
	if (currentBilling().state !== 'on') return false;
	return PRO_ON_SALE || onPreviewList(user.email);
}

/**
 * On Pro without paying (from before the launch, or set by an admin): there is
 * nothing to sell, so /account hides Subscribe where checkout would refuse it.
 */
export function proAtNoCharge(row: SubscriptionRow | null, created?: string): boolean {
	const { plan, reason } = resolvePlan(row, created);
	return plan.id === 'pro' && (reason === 'launch' || row?.source === 'admin');
}

/** The BillingStore over PocketBase, as the web's service account. */
export function pocketbaseStore(pb: PocketBase): BillingStore {
	const subs = () => pb.collection('subscriptions');
	const first = async (filter: string): Promise<SubscriptionRow | null> => {
		const res = await subs().getList(1, 1, { filter, skipTotal: true });
		return (res.items[0] as unknown as SubscriptionRow | undefined) ?? null;
	};
	// PocketBase clears a date or number field with "" more reliably than with null.
	const clean = <T extends object>(data: T): Record<string, unknown> =>
		Object.fromEntries(Object.entries(data).map(([k, v]) => [k, v === null ? '' : v]));

	return {
		async eventSeen(eventId) {
			const res = await pb.collection('billing_events').getList(1, 1, {
				filter: pb.filter('event_id = {:e}', { e: eventId }),
				skipTotal: true,
				fields: 'id'
			});
			return res.items.length > 0;
		},
		async recordEvent(record) {
			try {
				await pb.collection('billing_events').create(record);
				return true;
			} catch (err) {
				// The unique index on event_id: a second delivery racing the first.
				if (
					(err as { status?: number })?.status === 400 &&
					(await this.eventSeen(record.event_id))
				) {
					return false;
				}
				throw err;
			}
		},
		async userExists(userId) {
			if (!/^[a-z0-9]{15}$/.test(userId)) return false;
			// A list, not getOne: the users listRule lets the service account in
			// (deploy/setup-pocketbase.sh), the default viewRule does not.
			const res = await pb.collection('users').getList(1, 1, {
				filter: pb.filter('id = {:id}', { id: userId }),
				fields: 'id',
				skipTotal: true
			});
			return res.items.length > 0;
		},
		subscriptionForUser: (userId) => first(pb.filter('user = {:u}', { u: userId })),
		async subscriptionForStripe({ subscriptionId, customerId }) {
			if (subscriptionId) {
				const row = await first(pb.filter('stripe_subscription_id = {:s}', { s: subscriptionId }));
				if (row) return row;
			}
			if (customerId) return first(pb.filter('stripe_customer_id = {:c}', { c: customerId }));
			return null;
		},
		async saveSubscription(userId, existing, data: SubscriptionWrite) {
			if (existing) {
				await subs().update(existing.id, clean(data));
			} else {
				await subs().create(
					clean({ plan: 'free', status: 'canceled', source: 'stripe', ...data, user: userId })
				);
			}
		},
		async lapseCandidates() {
			return (await subs().getFullList({
				filter:
					'source = "stripe" && status = "canceled" && current_period_end != "" && lapse_applied_at = ""'
			})) as unknown as SubscriptionRow[];
		},
		async monitorsFasterThan(userId, seconds) {
			return (await pb.collection('monitors').getFullList({
				filter: pb.filter('user = {:u} && interval > 0 && interval < {:s}', {
					u: userId,
					s: seconds
				}),
				fields: 'id,interval,interval_before_lapse'
			})) as unknown as MonitorRow[];
		},
		async slowedMonitors(userId) {
			return (await pb.collection('monitors').getFullList({
				filter: pb.filter('user = {:u} && interval_before_lapse > 0', { u: userId }),
				fields: 'id,interval,interval_before_lapse'
			})) as unknown as MonitorRow[];
		},
		async updateMonitor(id, data) {
			await pb.collection('monitors').update(id, clean(data));
		}
	};
}

/** The /account?billing=... outcomes the billing routes send people back with. */
export const BILLING_OUTCOMES = [
	'paid',
	'cancelled',
	'failed',
	'unavailable',
	'already-subscribed',
	'already-pro',
	'no-customer'
] as const;
export type BillingOutcome = (typeof BILLING_OUTCOMES)[number];

export type AccountBilling = {
	/** Show Subscribe (monthly and yearly). */
	offer: boolean;
	/** Show Manage billing: the account has a Stripe customer. */
	manage: boolean;
	status: 'none' | 'active' | 'past_due' | 'canceled' | 'refunded';
	/** When an active subscription renews. */
	renewsAt: string | null;
	/** When a cancelled subscription's paid period ends (or ended). */
	endsAt: string | null;
	/** When monitors are slowed, if the account does not subscribe again. */
	slowsAt: string | null;
	/** Monitors were slowed after the grace. */
	slowed: boolean;
	/** Null when Stripe could not be read: the page says so instead of "no invoices". */
	invoices: InvoiceSummary[] | null;
	outcome: BillingOutcome | null;
};

const iso = (v: string | null | undefined) => {
	const t = parseTime(v);
	return t === null ? null : new Date(t).toISOString();
};

/**
 * What the /account plan card shows about billing, or null when billing is not
 * part of this deployment (no Stripe, or self-hosted): the card is then exactly
 * what it was before #681.
 */
export async function accountBilling(
	pb: PocketBase,
	user: { id: string; email?: string | null; created?: string },
	outcome: string | null,
	fetcher?: Fetcher
): Promise<AccountBilling | null> {
	const billing = currentBilling();
	if (billing.state !== 'on' || !hostedPlans()) return null;
	const row = await pb
		.collection('subscriptions')
		.getList(1, 1, { filter: pb.filter('user = {:u}', { u: user.id }), skipTotal: true })
		.then((r) => (r.items[0] as unknown as SubscriptionRow | undefined) ?? null)
		.catch(() => null);
	const fromStripe = row?.source === 'stripe';
	const customer = row?.stripe_customer_id || null;
	const offer = canOfferPro(user) && !proAtNoCharge(row, user.created);
	if (!offer && !customer) return null;

	let status: AccountBilling['status'] = 'none';
	if (fromStripe && row) {
		if (row.refunded_at && row.plan === 'free') status = 'refunded';
		else if (row.status === 'active' || row.status === 'past_due') status = row.status;
		else status = 'canceled';
	}
	const end = iso(row?.current_period_end);
	const endMs = parseTime(row?.current_period_end);
	const cancelling =
		status === 'canceled' || (status === 'active' && row?.cancel_at_period_end === true);
	return {
		offer,
		manage: !!customer,
		status,
		renewsAt: status === 'active' && !row?.cancel_at_period_end ? end : null,
		endsAt: cancelling ? end : null,
		slowsAt:
			(status === 'canceled' || status === 'refunded' || cancelling) &&
			endMs !== null &&
			!row?.lapse_applied_at
				? new Date(endMs + GRACE_DAYS * 86_400_000).toISOString()
				: null,
		slowed: !!row?.lapse_applied_at,
		invoices: customer
			? await listInvoices(billing.config, customer, fetcher).catch(() => null)
			: [],
		outcome: (BILLING_OUTCOMES as readonly string[]).includes(outcome ?? '')
			? (outcome as BillingOutcome)
			: null
	};
}
