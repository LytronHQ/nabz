// What search engines and link previews are told about the site (#730).

import { COMPETITORS } from './compare';
import { TOOLS } from './tools/tools';

/** Pages every install has. */
const PAGES = ['/', '/tools', '/changelog', '/privacy', '/terms'];

/**
 * The pages worth finding in a search. Plans, and the comparisons that quote their
 * prices, exist only on the hosted service: a self-hosted install has no business
 * advertising them.
 */
export function indexablePaths(hosted: boolean): string[] {
	const paths = [...PAGES, ...TOOLS.map((t) => `/tools/${t.id}`)];
	if (hosted) {
		paths.push('/pricing', '/refunds', ...COMPETITORS.map((c) => `/compare/${c.slug}`));
	}
	return paths;
}

/**
 * nabz.sh and www.nabz.sh serve the same Worker; search engines must be told they
 * are one site. Taken from the request so a self-hosted install names itself.
 */
export function canonicalOrigin(url: { origin: string }): string {
	return url.origin.replace('://www.', '://');
}
