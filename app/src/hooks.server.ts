import { redirect } from '@sveltejs/kit';
import type { Handle } from '@sveltejs/kit/hooks';
import { dev } from '$app/env';
import { COOKIE_SECURE } from '$app/env/private';
import { readAnonToken } from '#lib/server/anon.js';
import { cookieSecure } from '#lib/server/cookie-secure.js';
import { pageThemeHtml } from '#lib/page-theme.js';
import { CNAME_TARGET, hostnameError } from '#lib/custom-domain.js';
import { customDomainsEnabled } from '#lib/server/custom-domains.js';
import { createPocketBase } from '#lib/server/pb-client.js';

/** Where a user with `must_change_password` is sent. */
const FORCED_CHANGE_PATH = '/change-password';

/** Paths that stay reachable while the forced-change gate is up.
 *
 *  The gate has to leave three things alone or it becomes a trap: the change page
 *  itself (or the redirect loops), signing out (a user who cannot change their
 *  password must still be able to leave), and the framework's own asset/data
 *  routes — SvelteKit fetches `__data.json` for a navigation, and redirecting
 *  those breaks the page rather than guarding it. */
export function isPasswordChangeExempt(pathname: string): boolean {
	if (pathname === FORCED_CHANGE_PATH || pathname.startsWith(FORCED_CHANGE_PATH + '/')) return true;
	// Leaving must always be possible, and a user who has forgotten the seeded
	// password needs the reset flow — being unable to change it is exactly the
	// state that would otherwise lock them out permanently. /auth is the OAuth
	// callback; redirecting mid-callback breaks the sign-in it is completing.
	if (pathname === '/logout' || pathname === '/signin' || pathname === '/reset-password')
		return true;
	if (pathname.startsWith('/auth/') || pathname === '/auth') return true;
	// Static and build assets, plus SvelteKit's internal data requests: a
	// navigation fetches `__data.json`, and redirecting that breaks the page
	// rather than guarding it.
	if (pathname.startsWith('/_app/') || pathname.startsWith('/favicon')) return true;
	if (pathname.endsWith('__data.json')) return true;
	// Everything else — including the landing page — is gated. The requirement is
	// that nothing is reachable until the password is changed, and a partial gate
	// invites "which pages are safe?" arguments later.
	return false;
}

/** The route that renders a status page on a customer's own domain (#765). */
const CUSTOM_DOMAIN_PATH = '/custom-domain';

function requestHost(request: Request, url: URL): string {
	// The header, not url.host: adapter-node builds the URL from its own ORIGIN.
	return (request.headers.get('host') ?? url.host)
		.toLowerCase()
		.replace(/:\d+$/, '')
		.replace(/\.$/, '');
}

/** The request's hostname when it is a customer's domain, else null. */
function customHost(request: Request, url: URL): string | null {
	if (!customDomainsEnabled()) return null;
	const host = requestHost(request, url);
	return hostnameError(host) === null ? host : null;
}

/**
 * A customer's domain serves their status page and nothing else: no sign-in, no
 * app, no API, and no cookie read or set. Their domain is not ours, so a session
 * must never exist on it.
 */
async function serveCustomDomain(
	event: Parameters<Handle>[0]['event'],
	host: string
): Promise<Response> {
	const plain = (status: number, text: string) =>
		new Response(text, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });
	const method = event.request.method;
	if (event.url.pathname !== '/' || (method !== 'GET' && method !== 'HEAD')) {
		return plain(404, 'Not found');
	}
	const res = await event.fetch(`${CUSTOM_DOMAIN_PATH}?host=${encodeURIComponent(host)}`);
	if (res.status === 404) return plain(404, 'No status page at this address.');
	if (!res.ok) return plain(res.status, 'This status page is temporarily unavailable.');
	const headers = new Headers(res.headers);
	headers.delete('set-cookie');
	return new Response(res.body, { status: res.status, headers });
}

export const handle: Handle = async ({ event, resolve }) => {
	// Only the request made just above may reach the route: it names the host.
	// The route id, not the path: SvelteKit matches the decoded path, so
	// /%63ustom-domain reached this route past a check on the raw one.
	if (event.route.id === CUSTOM_DOMAIN_PATH) {
		if (!event.isSubRequest) return new Response('Not found', { status: 404 });
		return resolve(event, {
			// nabz's install prompt and social cards do not belong on their domain.
			transformPageChunk: ({ html }) =>
				pageThemeHtml(html, event.locals.pageTheme).replace(
					/<link rel="manifest"[^>]*>|<meta\s+(property="og:|name="twitter:|name="description")[^>]*>/g,
					''
				)
		});
	}
	// The CNAME target is a name on our own zone: the catch-all route would put the
	// whole app on it.
	if (customDomainsEnabled() && requestHost(event.request, event.url) === CNAME_TARGET) {
		return new Response('Not found', { status: 404 });
	}

	const host = customHost(event.request, event.url);
	if (host) return serveCustomDomain(event, host);

	// Carries the Cloudflare Access service token and disables auto-cancellation
	// (see #lib/server/pb-client).
	event.locals.pb = createPocketBase();
	event.locals.getPocketBaseFileUrl = (record, fileName) =>
		event.locals.pb?.files.getURL(record, fileName);

	event.locals.pb.authStore.loadFromCookie(event.request.headers.get('cookie') || '');

	try {
		if (event.locals.pb.authStore.isValid) {
			await event.locals.pb.collection('users').authRefresh();
			const user = structuredClone(event.locals.pb.authStore.record);
			if (user) {
				// NOT the raw PocketBase file URL: PocketBase is behind Access and
				// a browser cannot present a service token (#338). Point at our own
				// proxy instead, which fetches the file server-side. The filename
				// rides along as a cache-buster so a new upload isn't served stale.
				user.avatar = user.avatar ? `/api/avatar?v=${encodeURIComponent(user.avatar)}` : '';
			}

			event.locals.user = user;
		}
	} catch {
		event.locals.pb.authStore.clear();
	}

	// Forced password change (#392). Enforced HERE, in the hook, because route
	// guarding elsewhere is per-page: a check added to each +page.server.ts is one
	// forgotten file away from a hole, and a client-side banner is not enforcement
	// at all — the underlying load functions would still run and return data.
	//
	// Applies to ANY user carrying the flag, not just seeded accounts. Ordinary
	// signups never set it, so they never see this.
	if (event.locals.user?.must_change_password && !isPasswordChangeExempt(event.url.pathname)) {
		throw redirect(303, FORCED_CHANGE_PATH);
	}

	// Anonymous "try it" session (#269) — the signed token, independent of auth.
	event.locals.anonSession = readAnonToken(event.cookies);

	const response = await resolve(event, {
		// Set by the public status page's load (#773).
		transformPageChunk: ({ html }) => pageThemeHtml(html, event.locals.pageTheme)
	});

	// COOKIE_SECURE, not the build mode (#394). `dev` is a BUILD-time constant, so
	// a production build served over plain HTTP — which is what the libvirt dev
	// fleet is — emitted a Secure cookie the browser then dropped, silently, making
	// every sign-in look like a rejected password. Falls back to `!dev` wherever
	// COOKIE_SECURE is unset, so nothing changes for environments that have not set
	// it.
	const isProd = cookieSecure(COOKIE_SECURE, dev);
	// append, not set: replacing would clobber any cookie an endpoint set during
	// resolve (e.g. the anon_session cookie from /api/anon/monitors).
	response.headers.append(
		'set-cookie',
		event.locals.pb.authStore.exportToCookie({ secure: isProd, sameSite: 'Lax' })
	);

	return response;
};
