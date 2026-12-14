import { isRedirect, redirect, type RequestHandler } from '@sveltejs/kit';
import { resolvePlan } from '#lib/plans.js';
import { canOfferPro, currentBilling, pocketbaseStore } from '#lib/server/billing/index.js';
import {
	createCheckoutSession,
	INTERVALS,
	retrieveSubscription,
	StripeError,
	type Interval
} from '#lib/server/billing/stripe.js';
import { serviceClient } from '#lib/server/service-pb.js';

const back = (code: string) => `/account?billing=${code}#plan`;

// Subscribe to Pro (#681): a plain form POST from /account, answered with a 303 to
// Stripe's Checkout page, so it works without JavaScript. Every refusal goes back
// to the plan card with a code the page explains.
export const POST: RequestHandler = async ({ locals, request, url }) => {
	if (!locals.user) throw redirect(303, '/signin');
	const billing = currentBilling();
	// Not on sale and not on the preview list: refused as if billing were off, so
	// merging billing code sells nothing until plans.ts says so.
	if (billing.state !== 'on' || !canOfferPro(locals.user)) throw redirect(303, back('unavailable'));

	const form = await request.formData().catch(() => null);
	const interval = INTERVALS.find((i) => i === form?.get('interval')) as Interval | undefined;
	if (!interval) throw redirect(303, back('failed'));

	let location: string;
	try {
		const store = pocketbaseStore(await serviceClient());
		const row = await store.subscriptionForUser(locals.user.id);
		// One subscription per account: a second Checkout would be a second charge.
		// A paying account changes or cancels through the portal instead.
		if (
			row &&
			row.source === 'stripe' &&
			row.plan === 'pro' &&
			(row.status === 'active' || row.status === 'past_due')
		) {
			throw redirect(303, back('already-subscribed'));
		}
		// On Pro without paying (from before the launch, or set by an admin): there is
		// nothing to buy. A lapsed subscription in its grace may subscribe again.
		const { plan, reason } = resolvePlan(row, locals.user.created);
		if (plan.id === 'pro' && (reason === 'launch' || row?.source === 'admin')) {
			throw redirect(303, back('already-pro'));
		}
		// A row on Free does not mean Stripe stopped billing (a refund, an unpaid
		// subscription): ask Stripe before selling a second one.
		if (row?.stripe_subscription_id) {
			// 404: these keys know no such subscription (a sandbox purchase after the
			// switch to live keys), so nothing bills it. Failing here would lock the
			// account out of buying for good.
			const status = await retrieveSubscription(billing.config, row.stripe_subscription_id).then(
				(sub) => sub.status,
				(err) => {
					if (err instanceof StripeError && err.status === 404) return 'canceled';
					throw err;
				}
			);
			if (!['canceled', 'incomplete', 'incomplete_expired'].includes(status)) {
				throw redirect(303, back('already-subscribed'));
			}
		}
		const session = await createCheckoutSession(billing.config, {
			userId: locals.user.id,
			email: locals.user.email,
			interval,
			origin: url.origin
		});
		location = session.url;
	} catch (err) {
		if (isRedirect(err)) throw err;
		console.error('billing checkout failed', (err as Error)?.message);
		throw redirect(303, back('failed'));
	}
	// SvelteKit 3 refuses a redirect to another origin unless it is allowed here;
	// without this every click was a 500. The URL is Stripe's own answer to an
	// authenticated API call, never user input, and its origin is Stripe's to pick.
	throw redirect(303, location, { external: true });
};
