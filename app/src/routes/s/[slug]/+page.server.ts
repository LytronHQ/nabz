import { error, redirect } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { customDomainsEnabled, liveDomainOf } from '#lib/server/custom-domains.js';
import { serviceClient } from '#lib/server/service-pb.js';
import { loadPublicStatusPage } from '#lib/server/status-pages.js';

/** A failure here must not take the page down with it. */
async function domainOfSlug(pb: Awaited<ReturnType<typeof serviceClient>>, slug: string) {
	try {
		const found = await pb
			.collection('status_pages')
			.getList(1, 1, { filter: pb.filter('slug = {:s}', { s: slug }), fields: 'id' });
		return found.items[0] ? await liveDomainOf(pb, found.items[0].id) : null;
	} catch (err) {
		console.error('status page: domain lookup failed', (err as Error)?.message);
		return null;
	}
}

// The public status page (#679). No sign-in; what it shows is decided entirely
// by loadPublicStatusPage, which returns only what the owner chose.
export const load: PageServerLoad = async ({ locals, params, setHeaders }) => {
	let pb;
	try {
		pb = await serviceClient();
	} catch {
		throw error(503, 'This status page is temporarily unavailable.');
	}
	let page;
	try {
		page = await loadPublicStatusPage(pb, params.slug);
	} catch (err) {
		console.error('status page: load failed', (err as Error)?.message);
		throw error(503, 'This status page is temporarily unavailable.');
	}
	if (!page) throw error(404, 'Not found');
	// One address per page (#773): with a domain that answers, this one forwards.
	// Temporary, so removing the domain brings the page back here.
	const domain = customDomainsEnabled() ? await domainOfSlug(pb, params.slug) : null;
	if (domain) throw redirect(302, `https://${domain}/`, { external: true });
	locals.pageTheme = page.theme;
	// Short: a visitor checking during an outage must not see a stale "all up".
	setHeaders({ 'cache-control': 'public, max-age=30' });
	return { page };
};
