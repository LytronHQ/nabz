import type { RequestHandler } from './$types';
import { canonicalOrigin, indexablePaths } from '#lib/seo.js';
import { hostedPlans } from '#lib/server/plan.js';

export const GET: RequestHandler = ({ url }) => {
	const origin = canonicalOrigin(url);
	const urls = indexablePaths(hostedPlans())
		.map((path) => `\t<url><loc>${origin}${path}</loc></url>`)
		.join('\n');
	return new Response(
		`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`,
		{ headers: { 'content-type': 'application/xml; charset=utf-8' } }
	);
};
