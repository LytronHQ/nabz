import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type PocketBase from 'pocketbase';
import {
	addDomain,
	checkDomain,
	getDomain,
	liveDomainOf,
	proofRecord,
	removeDomain
} from './custom-domains.js';

vi.mock('$app/env/private', () => ({
	HOSTED_PLANS: 'true',
	CF_SAAS_TOKEN: 't',
	CF_SAAS_ZONE_ID: 'z',
	CF_API_BASE: 'http://cf.test',
	DOH_URL: 'http://dns.test'
}));

type Row = Record<string, unknown>;
const OWNER = 'user00000000001';
const PRO = [{ id: 's', user: OWNER, plan: 'pro', status: 'active' }];
const user = { id: OWNER, created: '2030-01-01T00:00:00Z' };

function fakePb(db: { custom_domains?: Row[]; subscriptions?: Row[]; pageOwner?: string }) {
	const domains = [...(db.custom_domains ?? [])];
	const pb = {
		filter: (expr: string, params: Record<string, string>) =>
			expr.replace(/\{:(\w+)\}/g, (_, k) => `'${params[k]}'`),
		collection: (name: string) => ({
			getOne: async (id: string) => ({ id, user: db.pageOwner ?? OWNER }),
			getList: async (_p: number, _n: number, { filter }: { filter: string }) => {
				if (name === 'subscriptions') return { items: db.subscriptions ?? [] };
				const wanted = [...filter.matchAll(/(\w+) (!?=) '([^']*)'/g)];
				const match = (d: Row) => wanted.every(([, k, op, v]) => (d[k] === v) === (op === '='));
				return { items: domains.filter(match) };
			},
			create: async (body: Row) => void domains.push({ id: 'row1', ...body }),
			update: async (id: string, body: Row) => {
				const i = domains.findIndex((d) => d.id === id);
				domains[i] = { ...domains[i], ...body };
			},
			delete: async (id: string) =>
				void domains.splice(
					domains.findIndex((d) => d.id === id),
					1
				)
		})
	};
	return { pb: pb as unknown as PocketBase, domains };
}

let calls: string[];
let answers: Record<string, { status: number; body: unknown }>;
beforeEach(() => {
	calls = [];
	answers = { POST: { status: 201, body: { success: true, result: { id: 'ch1' } } } };
	vi.stubGlobal('fetch', async (url: string, init: { method?: string }) => {
		if (url.startsWith('http://dns.test')) {
			calls.push('DNS');
			return new Response(JSON.stringify(answers.DNS?.body ?? { Status: 3 }));
		}
		calls.push(`${init.method} ${url.replace('http://cf.test/zones/z/custom_hostnames', '')}`);
		const a = answers[init.method!];
		return new Response(JSON.stringify(a.body), { status: a.status });
	});
});
afterEach(() => vi.unstubAllGlobals());

const add = (pb: PocketBase, host = 'status.example.com') => addDomain(pb, pb, user, 'page1', host);
const check = (pb: PocketBase) => checkDomain(pb, pb, user, 'page1');

const claim = {
	id: 'row1',
	user: OWNER,
	status_page: 'page1',
	hostname: 'status.example.com',
	cf_id: ''
};
const row = { ...claim, cf_id: 'ch1' };
const theirs = { ...row, id: 'x', user: 'other', status_page: 'p2', cf_id: 'old' };

async function publish(userId: string) {
	const { value } = await proofRecord(userId, claim.hostname);
	answers.DNS = { status: 200, body: { Answer: [{ data: `"${value}"` }] } };
}

describe('adding a custom domain (#765)', () => {
	it('notes the claim and registers nothing yet', async () => {
		const { pb, domains } = fakePb({ subscriptions: PRO });
		expect(await add(pb, 'HTTPS://Status.Example.com/')).toEqual({ ok: true });
		expect(calls).toEqual([]);
		expect(domains).toEqual([
			expect.objectContaining({ hostname: 'status.example.com', cf_id: '', user: OWNER })
		]);
	});

	it('is refused on Free', async () => {
		const { pb, domains } = fakePb({});
		expect(await add(pb)).toMatchObject({ ok: false, status: 402 });
		expect(domains).toEqual([]);
	});

	it("is refused on someone else's page", async () => {
		const { pb, domains } = fakePb({ subscriptions: PRO, pageOwner: 'other' });
		expect(await add(pb)).toMatchObject({ ok: false, status: 404 });
		expect(domains).toEqual([]);
	});

	it("is not blocked by someone else's row: the TXT record decides", async () => {
		const { pb, domains } = fakePb({ subscriptions: PRO, custom_domains: [theirs] });
		expect(await add(pb)).toEqual({ ok: true });
		expect(domains).toHaveLength(2);
	});
});

describe('proving a domain (#765)', () => {
	it("registers nothing without the account's own TXT record", async () => {
		const { pb, domains } = fakePb({
			subscriptions: PRO,
			custom_domains: [claim, theirs]
		});
		expect(await check(pb)).toMatchObject({ ok: false });
		await publish('other');
		expect(await check(pb)).toMatchObject({ ok: false });
		expect(calls.filter((c) => !c.startsWith('DNS'))).toEqual([]);
		expect(domains).toEqual([claim, theirs]);
	});

	it('registers once the record is there', async () => {
		const { pb, domains } = fakePb({ subscriptions: PRO, custom_domains: [claim] });
		await publish(OWNER);
		expect(await check(pb)).toEqual({ ok: true });
		expect(domains[0].cf_id).toBe('ch1');
	});

	it('takes the domain from an earlier holder', async () => {
		answers.DELETE = { status: 200, body: { success: true, result: {} } };
		const { pb, domains } = fakePb({ subscriptions: PRO, custom_domains: [claim, theirs] });
		await publish(OWNER);
		expect(await check(pb)).toEqual({ ok: true });
		expect(calls).toContain('DELETE /old');
		expect(domains).toEqual([{ ...claim, cf_id: 'ch1' }]);
	});

	it('reuses a registration no row holds any more', async () => {
		answers.POST = { status: 409, body: { success: false, errors: [{ code: 1406 }] } };
		answers.GET = { status: 200, body: { success: true, result: [{ id: 'left' }] } };
		const { pb, domains } = fakePb({ subscriptions: PRO, custom_domains: [claim] });
		await publish(OWNER);
		expect(await check(pb)).toEqual({ ok: true });
		expect(domains[0].cf_id).toBe('left');
	});

	it('stays unproven when Cloudflare refuses', async () => {
		answers.POST = { status: 403, body: { success: false, errors: [{ code: 1404 }] } };
		const { pb, domains } = fakePb({ subscriptions: PRO, custom_domains: [claim] });
		await publish(OWNER);
		expect(await check(pb)).toMatchObject({ ok: false, status: 503 });
		expect(domains[0].cf_id).toBe('');
	});
});

describe('an existing custom domain (#765)', () => {
	it('is live only when the hostname and the certificate are both active', async () => {
		const { pb } = fakePb({ custom_domains: [row] });
		for (const [status, ssl, live] of [
			['active', 'active', true],
			['active', 'pending_validation', false],
			['pending', 'active', false]
		]) {
			answers.GET = {
				status: 200,
				body: { success: true, result: { id: 'ch1', status, ssl: { status: ssl } } }
			};
			expect((await getDomain(pb, OWNER, 'page1'))?.live).toBe(live);
		}
	});

	it('is kept when Cloudflare cannot delete it, and removed when it is already gone', async () => {
		const kept = fakePb({ custom_domains: [row] });
		answers.DELETE = { status: 500, body: { success: false } };
		expect(await removeDomain(kept.pb, OWNER, 'page1')).toMatchObject({ ok: false });
		expect(kept.domains).toHaveLength(1);

		answers.DELETE = { status: 404, body: { success: false, errors: [{ code: 1436 }] } };
		expect(await removeDomain(kept.pb, OWNER, 'page1')).toEqual({ ok: true });
		expect(kept.domains).toHaveLength(0);
	});
});

// /s/<slug> forwards to the domain (#773), so a stored "live" must not outlive the domain.
describe('the one address of a status page', () => {
	const hostname = (status: string) => ({
		status: 200,
		body: { success: true, result: { id: 'ch1', status, ssl: { status: 'active' } } }
	});

	it('is its domain once Cloudflare says so, asked at most every few minutes', async () => {
		const { pb } = fakePb({ custom_domains: [row] });
		answers.GET = hostname('active');
		expect(await liveDomainOf(pb, 'page1')).toBe('status.example.com');
		expect(await liveDomainOf(pb, 'page1')).toBe('status.example.com');
		expect(calls).toEqual(['GET /ch1']);
	});

	it.each([
		['the CNAME is gone', hostname('moved')],
		['the hostname was deleted', { status: 404, body: { success: false } }]
	])('is /s/ again when %s', async (_, answer) => {
		const { pb } = fakePb({ custom_domains: [{ ...row, live: true, checked: 0 }] });
		answers.GET = answer;
		expect(await liveDomainOf(pb, 'page1')).toBeNull();
	});

	it('keeps what it knew while Cloudflare cannot be asked, without asking on every visit', async () => {
		const { pb } = fakePb({ custom_domains: [{ ...row, live: true, checked: 0 }] });
		answers.GET = { status: 500, body: { success: false } };
		expect(await liveDomainOf(pb, 'page1')).toBe('status.example.com');
		expect(await liveDomainOf(pb, 'page1')).toBe('status.example.com');
		expect(calls).toEqual(['GET /ch1']);
	});
});
