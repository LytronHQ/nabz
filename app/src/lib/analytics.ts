// Cookie-less visit counts on the hosted service's public pages (#731), through
// Cloudflare Web Analytics. The script reports the address of the page it runs on,
// so it must never be running while the address is a private one: a status page,
// a signed-in page, a link that carries a token.

import { indexablePaths } from './seo';

export const BEACON_SRC = 'https://static.cloudflareinsights.com/beacon.min.js';

export function isCountedPath(path: string): boolean {
	return indexablePaths(true).includes(path);
}

/**
 * Whether this document may load the script. Decided once, for the page the
 * document was opened on: every later step to a private page is a full load (see
 * the root layout), so history never holds a private entry of the same document.
 */
export function mayCount(visit: {
	token: string;
	signedIn: boolean;
	path: string;
	origin: string;
	referrer: string;
}): boolean {
	if (!visit.token || visit.signedIn || !isCountedPath(visit.path)) return false;
	// The script also reports the referrer, which on our own origin is a full path.
	if (URL.canParse(visit.referrer)) {
		const from = new URL(visit.referrer);
		if (from.origin === visit.origin && !isCountedPath(from.pathname)) return false;
	}
	return true;
}

export function loadBeacon(doc: Document, token: string): void {
	const script = doc.createElement('script');
	script.type = 'module';
	script.src = BEACON_SRC;
	// spa: false — it must not follow client-side navigations by itself.
	script.dataset.cfBeacon = JSON.stringify({ token, spa: false });
	doc.head.append(script);
}
