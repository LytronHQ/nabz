import { test, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// adapter-cloudflare 9's output: the Worker and the config `wrangler deploy` is
// redirected to in worker/, the static assets in client/. Returns the entry the
// wrapper replaces. Inside the project (node_modules is ignored everywhere):
// vitest's module runner will not load a file from outside the root.
function fakeBuild(stubWorker: string, assetsDirectory = '../client') {
	const dir = mkdtempSync(join(resolve('node_modules'), '.wrap-worker-'));
	const worker = join(dir, '.svelte-kit', 'cloudflare', 'worker');
	mkdirSync(worker, { recursive: true });
	mkdirSync(join(dir, '.svelte-kit', 'cloudflare', 'client'), { recursive: true });
	writeFileSync(
		join(worker, 'wrangler.json'),
		JSON.stringify({ main: 'index.js', assets: { directory: assetsDirectory } })
	);
	writeFileSync(join(worker, 'index.js'), stubWorker);
	return { dir, entry: join(worker, 'index.js') };
}

// The cron beat POSTed to /internal/liveness with only an authorization header.
// SvelteKit 3 rejects a mutative request without a Content-Type as cross-site,
// so every beat got a 403 before the handler ran and production /api/health
// read "web" unhealthy (#588). Runs the real wrapper over a stub worker.
test('the scheduled liveness beat carries a content-type and the site origin', async () => {
	const { dir, entry } = fakeBuild(
		'export default { fetch: async (req) => { globalThis.__beat = req; return new Response(null, { status: 204 }); } };\n'
	);
	execFileSync('node', [resolve('scripts/wrap-worker.mjs')], { cwd: dir });

	const worker = (await import(/* @vite-ignore */ pathToFileURL(entry).href)).default;
	const pending: Promise<unknown>[] = [];
	await worker.scheduled(
		{},
		{ HEALTH_DEBUG_TOKEN: 'tok', WEB_URL: 'https://nabz.example/' },
		{ waitUntil: (p: Promise<unknown>) => pending.push(p) }
	);
	await Promise.all(pending);

	const req = (globalThis as unknown as { __beat: Request }).__beat;
	expect(req.method).toBe('POST');
	expect(req.url).toBe('https://nabz.example/internal/liveness');
	expect(req.headers.get('authorization')).toBe('Bearer tok');
	expect(req.headers.get('content-type')).toBe('application/json');
	expect(req.headers.get('origin')).toBe('https://nabz.example');
	rmSync(dir, { recursive: true, force: true });
});

// Customers' cron jobs POST check-ins with curl: no Origin, often no
// Content-Type. SvelteKit 3 refused them with a 403 before /ping ran (#588).
test('a check-in POST reaches the app as same-origin; other routes are left alone', async () => {
	const { dir, entry } = fakeBuild(
		'export default { fetch: async (req) => { (globalThis.__seen ||= []).push(req); return new Response(null, { status: 204 }); } };\n'
	);
	execFileSync('node', [resolve('scripts/wrap-worker.mjs')], { cwd: dir });
	const worker = (await import(/* @vite-ignore */ pathToFileURL(entry).href)).default;
	const g = globalThis as unknown as { __seen: Request[] };
	g.__seen = [];

	await worker.fetch(new Request('https://nabz.example/ping/tok123', { method: 'POST' }), {}, {});
	await worker.fetch(
		new Request('https://nabz.example/signin', {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: 'a=b'
		}),
		{},
		{}
	);
	await worker.fetch(new Request('https://nabz.example/ping/tok123'), {}, {});

	expect(g.__seen).toHaveLength(3);
	expect(g.__seen[0].headers.get('origin')).toBe('https://nabz.example');
	expect(g.__seen[0].method).toBe('POST');
	// A browser form route keeps whatever origin it came with (none here): SvelteKit decides.
	expect(g.__seen[1].headers.get('origin')).toBeNull();
	expect(g.__seen[2].headers.get('origin')).toBeNull();
	rmSync(dir, { recursive: true, force: true });
});

// Stripe's webhook (#681): a server with no Origin, authenticated by its signature.
// Marked same-origin on that exact path only, so a Content-Type change on
// Stripe's side cannot turn payment events into a 403 before the route runs.
test('the Stripe webhook POST reaches the app as same-origin; a lookalike path does not', async () => {
	const { dir, entry } = fakeBuild(
		'export default { fetch: async (req) => { (globalThis.__hook ||= []).push(req); return new Response(null, { status: 204 }); } };\n'
	);
	execFileSync('node', [resolve('scripts/wrap-worker.mjs')], { cwd: dir });
	const worker = (await import(/* @vite-ignore */ pathToFileURL(entry).href)).default;
	const g = globalThis as unknown as { __hook: Request[] };
	g.__hook = [];
	await worker.fetch(
		new Request('https://nabz.example/api/billing/webhook', {
			method: 'POST',
			headers: { 'content-type': 'text/plain', 'stripe-signature': 't=1,v1=ab' },
			body: '{}'
		}),
		{},
		{}
	);
	await worker.fetch(
		new Request('https://nabz.example/api/billing/webhook/x', { method: 'POST' }),
		{},
		{}
	);
	expect(g.__hook).toHaveLength(2);
	expect(g.__hook[0].headers.get('origin')).toBe('https://nabz.example');
	expect(g.__hook[0].headers.get('stripe-signature')).toBe('t=1,v1=ab');
	expect(await g.__hook[0].text()).toBe('{}');
	expect(g.__hook[1].headers.get('origin')).toBeNull();
	rmSync(dir, { recursive: true, force: true });
});

// v8 kept the server bundle in the assets directory and needed an .assetsignore
// line to keep the renamed one private. The wrapper must never put it where it
// would be served.
test('refuses to leave the server bundle inside the assets directory', () => {
	const { dir } = fakeBuild('export default {};\n', '.');
	expect(() =>
		execFileSync('node', [resolve('scripts/wrap-worker.mjs')], { cwd: dir, stdio: 'pipe' })
	).toThrow(/inside the assets directory/);
	rmSync(dir, { recursive: true, force: true });
});
