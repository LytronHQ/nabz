// What a customer may use as a status page's own domain (#765). The add form and
// the request router share it: a host this refuses is never treated as a
// customer's, so nabz's own names can never be captured.

/** Where a customer's CNAME points: the zone's Cloudflare for SaaS fallback origin. */
export const CNAME_TARGET = 'customers.nabz.sh';

const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const OWN = ['nabz.sh', 'workers.dev', 'local', 'localhost', 'internal', 'home.arpa'];

/** A typed value as a hostname: no scheme, path, port or trailing dot, punycode. */
export function normalizeHostname(raw: string): string {
	const text = raw
		.trim()
		.toLowerCase()
		.replace(/^[a-z]+:\/\//, '')
		.replace(/[/?#].*$/, '');
	if (!text || text.includes('@')) return '';
	try {
		return new URL(`http://${text}`).hostname.replace(/\.$/, '');
	} catch {
		return '';
	}
}

/** Why a normalised hostname cannot be used, or null when it can. */
export function hostnameError(host: string): string | null {
	const labels = host.split('.');
	if (!host || host.length > 253 || !labels.every((l) => LABEL.test(l))) {
		return 'Enter a domain name, such as status.example.com.';
	}
	if (OWN.some((d) => host === d || host.endsWith(`.${d}`))) return 'That domain cannot be used.';
	if (!/[a-z]/.test(labels[labels.length - 1])) return 'Enter a domain name, not an IP address.';
	// An apex domain cannot carry the CNAME on our Cloudflare plan.
	if (labels.length < 3) return 'Use a subdomain, such as status.example.com.';
	return null;
}
