import type { LayoutServerLoad } from './$types';
import { ADMIN_EMAILS, WEB_ANALYTICS_TOKEN } from '$app/env/private';
import { isAdminUser } from '#lib/server/admin.js';
import { customDomainsEnabled } from '#lib/server/custom-domains.js';

export const load: LayoutServerLoad = async ({ locals, url }) => {
	// Read the path so SvelteKit reruns this on every navigation. Without a
	// dependency it reused its first result on client-side navigations, so when a
	// session ended under an open tab (a password reset invalidates every token)
	// the sign-in page appeared inside the signed-in shell (#633). It costs
	// nothing: locals.user is already resolved by the hook for every request.
	void url.pathname;
	return {
		user: locals.user,
		// Drives the admin-only nav link. The /admin routes gate server-side
		// regardless — this just decides whether to show the link.
		isAdmin: isAdminUser(locals.user, ADMIN_EMAILS),
		// Public by nature: it is written into the page it counts (#731).
		analyticsToken: WEB_ANALYTICS_TOKEN,
		// The pricing table offers a custom domain only where one can be had (#765).
		customDomains: customDomainsEnabled()
	};
};
