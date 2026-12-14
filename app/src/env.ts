import { defineEnvVars } from '@sveltejs/kit/env';

// Every variable is optional and an unset one reads as ''. That matches how the
// code already treated `$env/dynamic/private` values: each consumer tests for a
// falsy value or falls back with `||` (never `??`, which '' would bypass), so an
// unset PB_URL, token or allowlist still means "not configured".
export const variables = defineEnvVars({
	COOKIE_SECURE: { schema: (input) => input ?? '' },
	ADMIN_EMAILS: { schema: (input) => input ?? '' },
	PB_URL: { schema: (input) => input ?? '' },
	WEB_PB_USERNAME: { schema: (input) => input ?? '' },
	WEB_PB_PASSWORD: { schema: (input) => input ?? '' },
	WEB_PB_COLLECTION: { schema: (input) => input ?? '' },
	HEALTH_DEBUG_TOKEN: { schema: (input) => input ?? '' },
	PKCE_FLOW_ENCRYPTION_KEY: { schema: (input) => input ?? '' },
	HEALTH_STALE_SECONDS: { schema: (input) => input ?? '' },
	WEB_BEAT_STALE_SECONDS: { schema: (input) => input ?? '' },
	CF_ACCESS_CLIENT_ID: { schema: (input) => input ?? '' },
	CF_ACCESS_CLIENT_SECRET: { schema: (input) => input ?? '' },
	// The public half of the Web Push key pair (#602). Public by nature: browsers
	// need it to subscribe. The private half lives only with the evaluator.
	VAPID_PUBLIC_KEY: { schema: (input) => input ?? '' },
	// "true" on nabz's own hosted environments only (#694): it turns on the Free and
	// Pro limits. Unset, as on any self-hosted install, every account is unlimited.
	HOSTED_PLANS: { schema: (input) => input ?? '' },
	// Cloudflare Web Analytics site token for the public pages (#731). Unset, as on
	// any self-hosted install, nothing is loaded and no visit is counted.
	WEB_ANALYTICS_TOKEN: { schema: (input) => input ?? '' },
	// Billing through Stripe Managed Payments (#681). All four or none: none means
	// billing is off, and a partial set fails deploy-web before it ships.
	STRIPE_SECRET_KEY: { schema: (input) => input ?? '' },
	STRIPE_WEBHOOK_SECRET: { schema: (input) => input ?? '' },
	STRIPE_PRICE_ID_PRO_MONTHLY: { schema: (input) => input ?? '' },
	STRIPE_PRICE_ID_PRO_YEARLY: { schema: (input) => input ?? '' },
	// A customer's own domain for a status page (#765): a token with "SSL and
	// Certificates: Edit" on the zone, and the zone's id. Unset = no such feature.
	CF_SAAS_TOKEN: { schema: (input) => input ?? '' },
	CF_SAAS_ZONE_ID: { schema: (input) => input ?? '' },
	// Only the e2e stack sets these two, to point at its fake Cloudflare and DNS.
	CF_API_BASE: { schema: (input) => input ?? '' },
	DOH_URL: { schema: (input) => input ?? '' },
	// Only the e2e stack sets this, to point at its fake Stripe. Unset = Stripe.
	STRIPE_API_BASE: { schema: (input) => input ?? '' },
	// Accounts that see Subscribe before PRO_ON_SALE (#681): a comma list of emails,
	// or "@domain" entries. For trying test-mode billing on dev and e2e; unset
	// everywhere else, so nobody can buy until plans.ts says Pro is on sale.
	BILLING_PREVIEW_EMAILS: { schema: (input) => input ?? '' }
});
