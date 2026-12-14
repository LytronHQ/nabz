import { isRedirect, redirect, type RequestHandler } from '@sveltejs/kit';
import { currentBilling, pocketbaseStore } from '#lib/server/billing/index.js';
import { createPortalSession } from '#lib/server/billing/stripe.js';
import { serviceClient } from '#lib/server/service-pb.js';

const back = (code: string) => `/account?billing=${code}#plan`;

// Manage billing (#681): Stripe's Customer Portal, for an account that has a
// Stripe customer. Not gated on PRO_ON_SALE: whoever has paid can always reach
// their invoices and cancel.
export const POST: RequestHandler = async ({ locals, url }) => {
	if (!locals.user) throw redirect(303, '/signin');
	const billing = currentBilling();
	if (billing.state !== 'on') throw redirect(303, back('unavailable'));
	let location: string;
	try {
		const row = await pocketbaseStore(await serviceClient()).subscriptionForUser(locals.user.id);
		if (!row?.stripe_customer_id) throw redirect(303, back('no-customer'));
		location = (
			await createPortalSession(billing.config, {
				customerId: row.stripe_customer_id,
				origin: url.origin
			})
		).url;
	} catch (err) {
		if (isRedirect(err)) throw err;
		console.error('billing portal failed', (err as Error)?.message);
		throw redirect(303, back('failed'));
	}
	// SvelteKit 3 refuses a redirect to another origin unless it is allowed here;
	// without this every click was a 500. The URL is Stripe's own answer to an
	// authenticated API call, never user input, and its origin is Stripe's to pick.
	throw redirect(303, location, { external: true });
};
