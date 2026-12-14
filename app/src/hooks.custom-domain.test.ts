import { describe, expect, it, vi } from 'vitest';
import { handle } from './hooks.server';

vi.mock('$app/env/private', () => ({
	HOSTED_PLANS: 'true',
	CF_SAAS_TOKEN: 't',
	CF_SAAS_ZONE_ID: 'z'
}));

function request(url: string, opts: { method?: string; isSubRequest?: boolean } = {}) {
	const fetched: string[] = [];
	const event = {
		url: new URL(url),
		request: new Request(url, {
			method: opts.method ?? 'GET',
			headers: { cookie: 'pb_auth=someone-elses' }
		}),
		isSubRequest: !!opts.isSubRequest,
		// As SvelteKit sets it: matched on the decoded path.
		route: { id: decodeURI(new URL(url).pathname) },
		locals: {} as Record<string, unknown>,
		fetch: async (path: string) => {
			fetched.push(path);
			return new Response('<h1>page</h1>', { headers: { 'set-cookie': 'x=1' } });
		}
	};
	const resolve = vi.fn(async () => new Response('resolved'));
	const run = handle({ event, resolve } as unknown as Parameters<typeof handle>[0]);
	return { run, event, fetched, resolve };
}

describe("a customer's domain (#765)", () => {
	it('serves its status page at /, without sign-in state or cookies', async () => {
		const r = request('https://status.example.com/');
		const res = await r.run;
		expect(await res.text()).toBe('<h1>page</h1>');
		expect(r.fetched).toEqual(['/custom-domain?host=status.example.com']);
		expect(res.headers.get('set-cookie')).toBeNull();
		expect(r.event.locals).toEqual({});
		expect(r.resolve).not.toHaveBeenCalled();
	});

	it.each([
		['https://status.example.com/signin', 'GET'],
		['https://status.example.com/api/health', 'GET'],
		['https://status.example.com/ping/abc', 'POST'],
		['https://status.example.com/', 'POST'],
		['https://status.example.com/custom-domain?host=other.example.com', 'GET'],
		['https://nabz.sh/custom-domain?host=status.example.com', 'GET'],
		['https://nabz.sh/%63ustom-domain?host=status.example.com', 'GET'],
		['https://customers.nabz.sh/signin', 'GET']
	])('answers 404 for %s (%s)', async (url, method) => {
		const r = request(url, { method });
		expect((await r.run).status).toBe(404);
		expect(r.fetched).toEqual([]);
		expect(r.resolve).not.toHaveBeenCalled();
	});
});
