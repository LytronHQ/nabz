// Checks the built Cloudflare Worker before it can ship (#339, #588).
//
//   node scripts/check-worker.mjs            # expects a production build
//   CLOUDFLARE_ENV=staging node scripts/check-worker.mjs
//
// Run after `npm run build:cf`, by CI and by deploy-web right before
// `wrangler deploy`. Every one of these broke, or nearly broke, production
// without any error at build or deploy time:
//
// - The `scheduled` handler (the liveness beat) is added by
//   scripts/wrap-worker.mjs. Without it the Worker deploys fine and the beat
//   simply never runs; the evaluator then holds every heartbeat verdict (#339).
// - The /ping same-origin fix lives in the same wrapper. Without it SvelteKit
//   answers customers' bodiless `curl -X POST` check-ins with 403 (#588).
// - adapter-cloudflare 9 chooses the Wrangler environment at BUILD time
//   (CLOUDFLARE_ENV) and `wrangler deploy` then ignores `--env`: a build made
//   without it deploys the production Worker name, routes and vars even when
//   deploy-web was asked for staging. So the build's environment is checked
//   against the one the deploy is for.
// - The server bundle must stay out of the public assets directory.
//
// The wrapper is exercised for real: the built entry file is copied next to a
// stub of the adapter's worker and called through `fetch` and `scheduled`.

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { unstable_readConfig } from 'wrangler';

const WORKER_DIR = '.svelte-kit/cloudflare/worker';
const CONFIG = join(WORKER_DIR, 'wrangler.json');
const expectedEnv = process.env.CLOUDFLARE_ENV || undefined;
// unstable_readConfig falls back to CLOUDFLARE_ENV when `env` is undefined, so
// reading the top-level config would silently return staging's instead.
delete process.env.CLOUDFLARE_ENV;

let checks = 0;
async function check(name, fn) {
	try {
		await fn();
		checks++;
		console.log(`ok   ${name}`);
	} catch (e) {
		console.error(`FAIL ${name}\n     ${e.message.split('\n').join('\n     ')}`);
		process.exitCode = 1;
	}
}

if (!existsSync(CONFIG)) {
	console.error(`check-worker: ${CONFIG} not found — run \`npm run build:cf\` first`);
	process.exit(2);
}
const config = JSON.parse(readFileSync(CONFIG, 'utf8'));
const entry = join(WORKER_DIR, config.main ?? '');

await check(`built for environment ${expectedEnv ?? '(top level)'}`, () => {
	const source = unstable_readConfig({ config: 'wrangler.toml', env: expectedEnv });
	// deploy-web passes an unset WRANGLER_ENV as CLOUDFLARE_ENV="", and the build
	// then records targetEnvironment "" for what is the top-level config.
	const built = config.targetEnvironment || undefined;
	assert.equal(
		built,
		expectedEnv,
		`the build is for "${built ?? '(top level)'}"; build again with CLOUDFLARE_ENV=${expectedEnv ?? ''}`
	);
	assert.equal(config.name, source.name, 'Worker name differs from wrangler.toml');
	// JSON round trip: the TOML parser builds null-prototype objects.
	assert.deepEqual(
		config.routes ?? [],
		JSON.parse(JSON.stringify(source.routes ?? [])),
		'routes differ from wrangler.toml'
	);
	assert.deepEqual(config.triggers?.crons, ['*/2 * * * *'], 'cron trigger for the liveness beat');
	assert.equal(config.observability?.enabled, true, 'observability');
	for (const flag of ['nodejs_compat', 'global_fetch_strictly_public']) {
		assert.ok(config.compatibility_flags?.includes(flag), `compatibility flag ${flag}`);
	}
});

await check('a non-production build binds none of production’s routes', () => {
	if (!expectedEnv) return;
	const prod = unstable_readConfig({ config: 'wrangler.toml' });
	const prodPatterns = new Set(
		(prod.routes ?? []).map((r) => (typeof r === 'string' ? r : r.pattern))
	);
	assert.ok(prodPatterns.size > 0, 'wrangler.toml lists no production routes to compare against');
	const own = (config.routes ?? []).map((r) => (typeof r === 'string' ? r : r.pattern));
	assert.deepEqual(
		own.filter((p) => prodPatterns.has(p)),
		[],
		'production routes in a non-production build'
	);
	assert.notEqual(config.name, prod.name, 'non-production build uses the production Worker name');
});

await check('no server code in the public assets directory', () => {
	const assets = resolve(WORKER_DIR, config.assets?.directory ?? '.');
	assert.ok(relative(assets, resolve(entry)).startsWith('..'), `${entry} is inside ${assets}`);
	const files = readdirSync(assets, { recursive: true }).map(String);
	assert.ok(files.length > 0, `assets directory ${assets} is empty`);
	const leaked = files.filter((f) =>
		/(^|\/)(_worker[^/]*\.js|server\.js|index(\.generated)?\.js|wrangler\.json|\.dev\.vars)$/.test(
			f
		)
	);
	assert.deepEqual(leaked, [], 'server files among the assets');
});

// Load the built wrapper next to a stub of the adapter's worker, so only the
// wrapper's own behaviour is under test (the real one needs workerd).
const wrapper = existsSync(entry) ? readFileSync(entry, 'utf8') : '';
const imported = wrapper.match(/import worker from '(\.\/[^']+)'/)?.[1];
await check('the deployed entry is the nabz wrapper', () => {
	assert.ok(
		wrapper.includes('NABZ_CRON_WRAPPER'),
		`${entry} is not wrapped — did scripts/wrap-worker.mjs run?`
	);
	assert.ok(
		imported && existsSync(join(WORKER_DIR, imported)),
		`wrapped worker ${imported} is missing`
	);
});

const dir = mkdtempSync(join(tmpdir(), 'nabz-check-worker-'));
try {
	writeFileSync(
		join(dir, 'index.mjs'),
		imported ? wrapper.replace(imported, './stub.mjs') : wrapper
	);
	writeFileSync(
		join(dir, 'stub.mjs'),
		`export const calls = [];
export default { fetch: async (request) => { calls.push(request); return new Response('ok'); } };`
	);
	const stub = await import(pathToFileURL(join(dir, 'stub.mjs')).href);
	// An unwrapped entry imports `cloudflare:workers`, which Node cannot load:
	// that is a failure of the checks below, not a crash of this script.
	let worker = {};
	try {
		worker = (await import(pathToFileURL(join(dir, 'index.mjs')).href)).default ?? {};
	} catch (e) {
		console.error(`     (could not load ${entry} outside workerd: ${e.message})`);
	}

	await check('POST /ping/<token> without Origin reaches the app as same-origin', async () => {
		assert.equal(typeof worker.fetch, 'function', 'no fetch handler');
		await worker.fetch(new Request('https://nabz.sh/ping/abc', { method: 'POST' }), {}, {});
		const req = stub.calls.at(-1);
		assert.ok(req, 'the request never reached the app');
		assert.equal(req.headers.get('origin'), 'https://nabz.sh');
	});

	await check(
		'POST /api/billing/webhook without Origin reaches the app as same-origin',
		async () => {
			await worker.fetch(
				new Request('https://nabz.sh/api/billing/webhook', { method: 'POST', body: '{}' }),
				{},
				{}
			);
			assert.equal(stub.calls.at(-1).headers.get('origin'), 'https://nabz.sh');
			await worker.fetch(
				new Request('https://nabz.sh/api/billing/webhooks', { method: 'POST' }),
				{},
				{}
			);
			assert.equal(
				stub.calls.at(-1).headers.get('origin'),
				null,
				'origin added to a lookalike path'
			);
		}
	);

	await check('other routes keep their Origin check', async () => {
		await worker.fetch(new Request('https://nabz.sh/signin', { method: 'POST' }), {}, {});
		assert.equal(stub.calls.at(-1).headers.get('origin'), null, 'origin added outside /ping/');
	});

	await check('a customer domain gets its page, styles and fonts, no other file', async () => {
		assert.deepEqual(
			config.assets?.run_worker_first,
			['/*', '!/_app/immutable/*'],
			'static files are served without the wrapper seeing them'
		);
		const env = { WEB_URL: 'https://nabz.sh', CF_SAAS_ZONE_ID: 'zone' };
		const status = async (url, vars = env) => {
			const before = stub.calls.length;
			const res = await worker.fetch(new Request(url), vars, {});
			return [res.status, stub.calls.length - before];
		};
		for (const host of ['status.example.com', 'customers.nabz.sh']) {
			for (const path of ['/manifest.webmanifest', '/favicon.svg', '/service-worker.js'])
				assert.deepEqual(await status(`https://${host}${path}`), [404, 0], host + path);
		}
		for (const path of ['/', '/fonts/a.woff2', '/_app/immutable/a.css'])
			assert.deepEqual(await status(`https://status.example.com${path}`), [200, 1], path);
		for (const host of ['nabz.sh', 'www.nabz.sh', 'localhost', '127.0.0.1'])
			assert.deepEqual(await status(`https://${host}/manifest.webmanifest`), [200, 1], host);
		// Self-hosted and staging have no custom domains: any name is the app.
		assert.deepEqual(
			await status('https://up.example.com/manifest.webmanifest', {
				WEB_URL: 'https://up.example.com'
			}),
			[200, 1]
		);
	});

	await check('scheduled() posts the liveness beat to /internal/liveness', async () => {
		assert.equal(typeof worker.scheduled, 'function', 'no scheduled handler');
		stub.calls.length = 0;
		const pending = [];
		await worker.scheduled(
			{ cron: '*/2 * * * *', scheduledTime: Date.now() },
			{ HEALTH_DEBUG_TOKEN: 'test-token', WEB_URL: 'https://nabz.sh/' },
			{ waitUntil: (p) => pending.push(p) }
		);
		await Promise.all(pending);
		assert.equal(stub.calls.length, 1, `expected one request, got ${stub.calls.length}`);
		const req = stub.calls[0];
		assert.equal(req.method, 'POST');
		assert.equal(req.url, 'https://nabz.sh/internal/liveness');
		assert.equal(req.headers.get('authorization'), 'Bearer test-token');
		assert.equal(req.headers.get('content-type'), 'application/json');
		assert.equal(req.headers.get('origin'), 'https://nabz.sh');
	});
} finally {
	rmSync(dir, { recursive: true, force: true });
}

const EXPECTED_CHECKS = 9;
if (process.exitCode) {
	console.error(`check-worker: FAILED (${checks}/${EXPECTED_CHECKS} passed)`);
} else if (checks !== EXPECTED_CHECKS) {
	console.error(`check-worker: only ${checks}/${EXPECTED_CHECKS} checks ran`);
	process.exitCode = 2;
} else {
	console.log(`check-worker: all ${checks} checks passed`);
}
