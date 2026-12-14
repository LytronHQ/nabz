import { error, fail, redirect } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { readStatusPageForm, saveStatusPage } from '#lib/server/status-pages.js';
import {
	addDomain,
	checkDomain,
	customDomainsEnabled,
	getDomain,
	removeDomain
} from '#lib/server/custom-domains.js';
import { pageTheme } from '#lib/page-theme.js';
import { getAccountPlan } from '#lib/server/plan.js';
import { serviceClient } from '#lib/server/service-pb.js';

// Edit or delete one status page (#679). The owner rule on status_pages makes
// another user's page a 404 here.
export const load: PageServerLoad = async ({ locals, params }) => {
	if (!locals.user) throw redirect(303, '/signin');
	const pb = locals.pb!;
	let rec;
	try {
		rec = await pb.collection('status_pages').getOne(params.id);
	} catch {
		throw error(404, 'Status page not found');
	}
	const monitors = await pb.collection('monitors').getFullList({
		filter: pb.filter('user = {:u}', { u: locals.user.id }),
		sort: 'name',
		fields: 'id,name'
	});
	// null hides the section. A failure here must not take the edit form with it.
	let customDomain = null;
	if (customDomainsEnabled()) {
		try {
			customDomain = {
				domain: await getDomain(await serviceClient(), locals.user.id, rec.id),
				allowed: (await getAccountPlan(pb, locals.user)).plan.customDomain
			};
		} catch (err) {
			console.error('custom domain: read failed', (err as Error)?.message);
		}
	}
	return {
		customDomain,
		statusPage: {
			id: rec.id,
			title: rec.title as string,
			slug: rec.slug as string,
			description: (rec.description as string) ?? '',
			monitors: (rec.monitors as string[]) ?? [],
			theme: pageTheme(rec.theme)
		},
		monitors: monitors.map((m) => ({ id: m.id, name: m.name as string }))
	};
};

export const actions: Actions = {
	async update({ locals, request, params }) {
		if (!locals.user) return fail(401, { message: 'You are not signed in.', errors: {} });
		const input = readStatusPageForm(await request.formData());
		try {
			const res = await saveStatusPage(locals.pb!, locals.user, input, params.id);
			if (!res.ok) return fail(res.status, { message: res.message, errors: res.errors, input });
		} catch (err) {
			console.error('status page: update failed', (err as Error)?.message);
			return fail(503, { message: 'Could not save the page. Try again.', errors: {}, input });
		}
		return { success: true, message: 'Saved.' };
	},
	async addDomain({ locals, request, params }) {
		if (!locals.user) return fail(401, { message: 'You are not signed in.', errors: {} });
		if (!customDomainsEnabled()) return fail(404, { message: 'Not available.', errors: {} });
		const hostname = String((await request.formData()).get('hostname') ?? '');
		try {
			const res = await addDomain(
				locals.pb!,
				await serviceClient(),
				locals.user,
				params.id,
				hostname
			);
			if (!res.ok) return fail(res.status, { domainError: res.message, hostname, errors: {} });
		} catch (err) {
			console.error('custom domain: add failed', (err as Error)?.message);
			return fail(503, { domainError: 'Could not add the domain. Try again.', errors: {} });
		}
		return { success: true, message: 'Domain added. Now create the DNS record below.' };
	},
	async checkDomain({ locals, params }) {
		if (!locals.user) return fail(401, { message: 'You are not signed in.', errors: {} });
		if (!customDomainsEnabled()) return fail(404, { message: 'Not available.', errors: {} });
		try {
			const res = await checkDomain(locals.pb!, await serviceClient(), locals.user, params.id);
			if (!res.ok) return fail(res.status, { domainError: res.message, errors: {} });
		} catch (err) {
			console.error('custom domain: check failed', (err as Error)?.message);
			return fail(503, { domainError: 'Could not check the domain. Try again.', errors: {} });
		}
		return { success: true, message: 'Domain checked.' };
	},

	async removeDomain({ locals, params }) {
		if (!locals.user) return fail(401, { message: 'You are not signed in.', errors: {} });
		if (!customDomainsEnabled()) return fail(404, { message: 'Not available.', errors: {} });
		try {
			const res = await removeDomain(await serviceClient(), locals.user.id, params.id);
			if (!res.ok) return fail(res.status, { domainError: res.message, errors: {} });
		} catch (err) {
			console.error('custom domain: remove failed', (err as Error)?.message);
			return fail(503, { domainError: 'Could not remove the domain. Try again.', errors: {} });
		}
		return { success: true, message: 'Domain removed.' };
	},
	async delete({ locals, params }) {
		if (!locals.user) return fail(401, { message: 'You are not signed in.', errors: {} });
		// Release the domain first: once the page and its row are gone, nothing
		// remembers the registration, so a failed release keeps the page.
		if (customDomainsEnabled()) {
			try {
				const res = await removeDomain(await serviceClient(), locals.user.id, params.id);
				if (!res.ok) return fail(res.status, { message: res.message, errors: {} });
			} catch (err) {
				console.error('custom domain: release failed', (err as Error)?.message);
				return fail(503, { message: 'Could not delete the page. Try again.', errors: {} });
			}
		}
		try {
			await locals.pb!.collection('status_pages').delete(params.id);
		} catch (err) {
			console.error('status page: delete failed', (err as Error)?.message);
			return fail(503, { message: 'Could not delete the page. Try again.', errors: {} });
		}
		throw redirect(303, '/status-pages');
	}
};
