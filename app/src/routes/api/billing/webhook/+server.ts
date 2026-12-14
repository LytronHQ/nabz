import type { RequestHandler } from '@sveltejs/kit';
import { applyStripeEvent } from '#lib/server/billing/apply.js';
import { currentBilling, pocketbaseStore } from '#lib/server/billing/index.js';
import { verifyStripeSignature } from '#lib/server/billing/stripe.js';
import { serviceClient } from '#lib/server/service-pb.js';

// Stripe's webhook (#681). Stripe sends no Origin, but a JSON Content-Type, which
// SvelteKit's CSRF check lets through; the Worker wrapper also marks this path
// same-origin, in case Stripe ever sends a form type (scripts/wrap-worker.mjs).
// Authenticity is the signature, checked here over the raw body before anything
// is parsed.
export const POST: RequestHandler = async ({ request }) => {
	const billing = currentBilling();
	if (billing.state !== 'on') {
		return Response.json({ error: 'billing is not configured' }, { status: 503 });
	}
	const raw = await request.text();
	const ok = await verifyStripeSignature(
		raw,
		request.headers.get('stripe-signature'),
		billing.config.webhookSecret
	);
	if (!ok) return Response.json({ error: 'bad signature' }, { status: 400 });

	let event: Parameters<typeof applyStripeEvent>[0];
	try {
		event = JSON.parse(raw);
	} catch {
		return Response.json({ error: 'not json' }, { status: 400 });
	}

	let store;
	try {
		store = pocketbaseStore(await serviceClient());
	} catch (err) {
		console.error('billing webhook: no PocketBase', (err as Error)?.message);
		return Response.json({ error: 'unavailable' }, { status: 503 });
	}
	try {
		const outcome = await applyStripeEvent(event, { config: billing.config, store });
		return Response.json({ result: outcome.result }, { status: outcome.status });
	} catch (err) {
		// Any non-2xx makes Stripe send the event again, and applying it is idempotent.
		console.error('billing webhook: failed', (err as Error)?.message);
		return Response.json({ error: 'failed' }, { status: 500 });
	}
};
