import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { loadPageForHost } from '#lib/server/custom-domains.js';
import { serviceClient } from '#lib/server/service-pb.js';

// A status page on the customer's own domain (#765). Reached only through the
// hook, which answers a request from outside for this path with a 404.
export const csr = false;

export const load: PageServerLoad = async ({ locals, url, setHeaders }) => {
	let page;
	try {
		page = await loadPageForHost(await serviceClient(), url.searchParams.get('host') ?? '');
	} catch (err) {
		console.error('custom domain: load failed', (err as Error)?.message);
		throw error(503, 'This status page is temporarily unavailable.');
	}
	if (!page) throw error(404, 'Not found');
	locals.pageTheme = page.theme;
	setHeaders({ 'cache-control': 'public, max-age=30' });
	return { page };
};
