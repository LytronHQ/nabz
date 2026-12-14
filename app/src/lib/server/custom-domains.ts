import type PocketBase from 'pocketbase';
import { CF_API_BASE, CF_SAAS_TOKEN, CF_SAAS_ZONE_ID, DOH_URL } from '$app/env/private';
import { hostnameError, normalizeHostname } from '#lib/custom-domain.js';
import { getAccountPlan, hostedPlans } from '#lib/server/plan.js';
import { loadPublicStatusPage, type PublicStatusPage } from '#lib/server/status-pages.js';

// A customer's own domain for a status page (#765), through Cloudflare for SaaS:
// the customer proves the domain is theirs with a TXT record, we register the
// hostname on our zone, their CNAME points at us, and Cloudflare issues the
// certificate and sends the requests to this Worker.
// custom_domains rows are written only with the service client: a user who could
// write one could claim a hostname without proving or registering anything. A row
// with no cf_id is a claim that is not proven yet, and serves nothing.

export type DomainView = {
	hostname: string;
	/** The TXT record still to be found, or null once ownership is proven. */
	proof: { name: string; value: string } | null;
	live: boolean;
	/** Cloudflare's own words for what is still missing, if it said anything. */
	problems: string[];
};

export type DomainResult = { ok: true } | { ok: false; status: number; message: string };

type Hostname = {
	id: string;
	status?: string;
	ssl?: { status?: string; validation_errors?: { message?: string }[] };
	verification_errors?: string[];
};
type CfAnswer<T> = { ok: boolean; status: number; code: number | null; result: T | null };

const DUPLICATE = 1406;
const UNAVAILABLE = 'Could not reach the domain service. Try again in a few minutes.';

/** Off without the token and zone, so a self-hosted install never shows it. */
export function customDomainsEnabled(): boolean {
	return hostedPlans() && !!CF_SAAS_TOKEN && !!CF_SAAS_ZONE_ID;
}

async function cf<T>(method: string, path: string, body?: unknown): Promise<CfAnswer<T>> {
	const base = CF_API_BASE || 'https://api.cloudflare.com/client/v4';
	try {
		const res = await fetch(`${base}/zones/${CF_SAAS_ZONE_ID}/custom_hostnames${path}`, {
			method,
			headers: {
				authorization: `Bearer ${CF_SAAS_TOKEN}`,
				'content-type': 'application/json'
			},
			body: body ? JSON.stringify(body) : undefined,
			signal: AbortSignal.timeout(10_000)
		});
		const json = (await res.json()) as {
			success?: boolean;
			result?: T;
			errors?: { code?: number }[];
		};
		const ok = res.ok && json.success === true;
		const code = json.errors?.[0]?.code ?? null;
		if (!ok) console.error(`custom domain: ${method} answered ${res.status}, code ${code}`);
		return { ok, status: res.status, code, result: json.result ?? null };
	} catch (err) {
		console.error(`custom domain: ${method} failed`, (err as Error)?.message);
		return { ok: false, status: 0, code: null, result: null };
	}
}

const SSL = { method: 'http', type: 'dv' };

/**
 * The value names the account, so a record left behind by an earlier owner of the
 * domain proves nothing for anyone else. Without this, whoever added a hostname
 * first owned it, and a CNAME left in place after removal could be taken over.
 */
export async function proofRecord(userId: string, hostname: string) {
	const digest = await crypto.subtle.digest(
		'SHA-256',
		new TextEncoder().encode(`${userId}:${hostname}`)
	);
	const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
	return { name: `_nabz.${hostname}`, value: `nabz-verify=${hex.slice(0, 32)}` };
}

async function hasTxt({ name, value }: { name: string; value: string }): Promise<boolean> {
	const base = DOH_URL || 'https://cloudflare-dns.com/dns-query';
	try {
		const res = await fetch(`${base}?name=${encodeURIComponent(name)}&type=TXT`, {
			headers: { accept: 'application/dns-json' },
			signal: AbortSignal.timeout(10_000)
		});
		const json = (await res.json()) as { Answer?: { data?: string }[] };
		return !!json.Answer?.some((a) => a.data?.replaceAll('"', '') === value);
	} catch (err) {
		console.error('custom domain: DNS lookup failed', (err as Error)?.message);
		return false;
	}
}

async function firstRow(pb: PocketBase, expr: string, params: Record<string, string>) {
	const res = await pb.collection('custom_domains').getList(1, 1, {
		filter: pb.filter(expr, params)
	});
	return res.items[0] ?? null;
}

const rowOfPage = (pb: PocketBase, userId: string, pageId: string) =>
	firstRow(pb, 'user = {:u} && status_page = {:p}', { u: userId, p: pageId });

type DomainRow = {
	id: string;
	hostname?: string;
	cf_id?: string;
	live?: boolean;
	checked?: number;
};

const isActive = (h: Hostname | null) => h?.status === 'active' && h.ssl?.status === 'active';

/**
 * Store what Cloudflare just said about a hostname, and return whether it is live.
 * No answer keeps the old state; the time is noted anyway, so an outage does not
 * put a Cloudflare call in front of every visit.
 */
async function record(service: PocketBase, row: DomainRow, found: CfAnswer<Hostname>) {
	const known = found.ok || found.status === 404;
	const live = known ? found.ok && isActive(found.result) : !!row.live;
	try {
		await service.collection('custom_domains').update(row.id, { live, checked: Date.now() });
	} catch (err) {
		console.error('custom domain: could not record its state', (err as Error)?.message);
	}
	return live;
}

/** How long a stored state is trusted before Cloudflare is asked again. */
const RECHECK_MS = 5 * 60_000;

/**
 * Whether /s/<slug> may send visitors to this domain (#773). A domain can stop
 * working without its owner ever opening the editor, so the answer expires.
 */
async function isLive(service: PocketBase, row: DomainRow) {
	if (Date.now() - (row.checked ?? 0) < RECHECK_MS) return !!row.live;
	return record(service, row, await cf<Hostname>('GET', `/${row.cf_id}`));
}

/** The domain a page is served at, or null while it has none that answers. */
export async function liveDomainOf(service: PocketBase, pageId: string): Promise<string | null> {
	const row = await firstRow(service, "status_page = {:p} && cf_id != ''", { p: pageId });
	return row && (await isLive(service, row)) ? String(row.hostname) : null;
}

/** The same, for each of a user's pages: page id to hostname. */
export async function liveDomains(
	service: PocketBase,
	userId: string
): Promise<Record<string, string>> {
	const rows = await service.collection('custom_domains').getFullList({
		filter: service.filter("user = {:u} && cf_id != ''", { u: userId })
	});
	const found = await Promise.all(
		rows.map(async (r) =>
			(await isLive(service, r)) ? [String(r.status_page), String(r.hostname)] : null
		)
	);
	return Object.fromEntries(found.filter((e) => e !== null));
}

/** The page's domain and where it stands, or null when it has none. */
export async function getDomain(
	service: PocketBase,
	userId: string,
	pageId: string
): Promise<DomainView | null> {
	const row = await rowOfPage(service, userId, pageId);
	if (!row) return null;
	const hostname = String(row.hostname);
	if (!row.cf_id) {
		return { hostname, proof: await proofRecord(userId, hostname), live: false, problems: [] };
	}
	const found = await cf<Hostname>('GET', `/${row.cf_id}`);
	const h = found.result;
	await record(service, row, found);
	const live = found.ok && isActive(h);
	return {
		hostname,
		proof: null,
		live,
		problems: [
			...(h?.verification_errors ?? []),
			...(h?.ssl?.validation_errors ?? []).map((e) => e.message ?? '').filter(Boolean)
		]
	};
}

type User = { id: string; created?: string | null };

const refuse = (message: string, status = 400): DomainResult => ({ ok: false, status, message });
const PRO_ONLY = 'Your own domain is part of the Pro plan.';

/**
 * Note the domain a user wants for one of their pages. Nothing is registered until
 * they prove it is theirs. `userPb` is the user's own client, so the owner rule
 * decides whether the page is theirs. The plan is asked here and at registration
 * only: a domain that works keeps working after a plan lapses.
 */
export async function addDomain(
	userPb: PocketBase,
	service: PocketBase,
	user: User,
	pageId: string,
	raw: string
): Promise<DomainResult> {
	const hostname = normalizeHostname(raw);
	const invalid = hostnameError(hostname);
	if (invalid) return refuse(invalid);

	const page = await userPb.collection('status_pages').getOne(pageId);
	if (page.user !== user.id) return refuse('Status page not found.', 404);
	const { plan } = await getAccountPlan(userPb, user);
	if (!plan.customDomain) return refuse(PRO_ONLY, 402);
	if (await rowOfPage(service, user.id, pageId)) {
		return refuse('This page already has a domain. Remove it first.');
	}
	if (await firstRow(service, 'user = {:u} && hostname = {:h}', { u: user.id, h: hostname })) {
		return refuse('Another of your status pages has that domain.');
	}
	// Someone else's row does not refuse this one: the TXT record decides.
	await service.collection('custom_domains').create({
		user: user.id,
		status_page: pageId,
		hostname,
		cf_id: ''
	});
	return { ok: true };
}

/** Register a claim whose TXT record is in place. */
async function register(
	userPb: PocketBase,
	service: PocketBase,
	user: User,
	row: { id: string; hostname?: string }
): Promise<DomainResult> {
	const hostname = String(row.hostname);
	const { plan } = await getAccountPlan(userPb, user);
	if (!plan.customDomain) return refuse(PRO_ONLY, 402);
	if (!(await hasTxt(await proofRecord(user.id, hostname)))) {
		return refuse('The TXT record is not visible yet. DNS changes can take a few minutes.');
	}

	const holder = () => firstRow(service, "hostname = {:h} && cf_id != ''", { h: hostname });
	// An earlier holder no longer controls the domain: this user just proved they do.
	const old = await holder();
	if (old) {
		const gone = await cf('DELETE', `/${old.cf_id}`);
		if (!gone.ok && gone.status !== 404) return refuse(UNAVAILABLE, 503);
		await service.collection('custom_domains').delete(old.id);
	}

	let made = await cf<Hostname>('POST', '', { hostname, ssl: SSL });
	const created = made.ok;
	if (made.code === DUPLICATE) {
		// No row holds it, so it is left over from a deleted page or account.
		const found = await cf<Hostname[]>('GET', `?hostname=${encodeURIComponent(hostname)}`);
		made = { ...found, result: found.result?.[0] ?? null };
	}
	if (!made.ok || !made.result) return refuse(UNAVAILABLE, 503);

	try {
		await service.collection('custom_domains').update(row.id, { cf_id: made.result.id });
	} catch (err) {
		if (created && !(await holder())) await cf('DELETE', `/${made.result.id}`);
		throw err;
	}
	return { ok: true };
}

/**
 * "Check again": look for the TXT record, or, once registered, ask Cloudflare to
 * validate now (it backs off for hours between tries).
 */
export async function checkDomain(
	userPb: PocketBase,
	service: PocketBase,
	user: User,
	pageId: string
): Promise<DomainResult> {
	const row = await rowOfPage(service, user.id, pageId);
	if (!row) return { ok: true };
	if (!row.cf_id) return register(userPb, service, user, row);
	await cf('PATCH', `/${row.cf_id}`, { ssl: SSL });
	return { ok: true };
}

export async function removeDomain(
	service: PocketBase,
	userId: string,
	pageId: string
): Promise<DomainResult> {
	const row = await rowOfPage(service, userId, pageId);
	if (!row) return { ok: true };
	if (row.cf_id) {
		const gone = await cf('DELETE', `/${row.cf_id}`);
		if (!gone.ok && gone.status !== 404) return refuse(UNAVAILABLE, 503);
	}
	await service.collection('custom_domains').delete(row.id);
	return { ok: true };
}

/** The status page served on a customer's hostname, or null. */
export async function loadPageForHost(
	service: PocketBase,
	host: string
): Promise<PublicStatusPage | null> {
	const row = await firstRow(service, "hostname = {:h} && cf_id != ''", { h: host });
	if (!row) return null;
	const found = await service.collection('status_pages').getList(1, 1, {
		filter: service.filter('id = {:p} && user = {:u}', {
			p: row.status_page as string,
			u: row.user as string
		})
	});
	const slug = found.items[0]?.slug as string | undefined;
	return slug ? loadPublicStatusPage(service, slug) : null;
}
