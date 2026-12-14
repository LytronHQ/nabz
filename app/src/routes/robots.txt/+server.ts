import type { RequestHandler } from './$types';
import { canonicalOrigin } from '#lib/seo.js';

// The public pages are crawlable; app internals, the machine endpoints and the
// anonymous try-it flow are not. A route rather than a static file so the sitemap
// line names the install that served it (#730).
const PRIVATE = [
	'/api/',
	'/ping/',
	'/auth/',
	'/admin/',
	'/signin',
	'/account',
	'/dashboard',
	'/monitors',
	'/incidents',
	'/alerts',
	'/escalations',
	'/try/'
];

export const GET: RequestHandler = ({ url }) =>
	new Response(
		[
			'User-agent: *',
			...PRIVATE.map((path) => `Disallow: ${path}`),
			'',
			`Sitemap: ${canonicalOrigin(url)}/sitemap.xml`,
			''
		].join('\n'),
		{ headers: { 'content-type': 'text/plain; charset=utf-8' } }
	);
