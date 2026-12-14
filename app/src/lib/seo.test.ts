import { describe, expect, it } from 'vitest';
import { canonicalOrigin, indexablePaths } from './seo';

describe('indexablePaths', () => {
	it('lists the landing page, the tools and, when hosted, plans and comparisons', () => {
		const paths = indexablePaths(true);
		for (const p of ['/', '/tools', '/tools/ssl', '/pricing', '/compare/uptimerobot']) {
			expect(paths).toContain(p);
		}
		expect(new Set(paths).size).toBe(paths.length);
	});

	it('leaves plans and comparisons out on a self-hosted install', () => {
		const paths = indexablePaths(false);
		expect(paths).toContain('/tools/ssl');
		expect(paths.filter((p) => p === '/pricing' || p.startsWith('/compare/'))).toEqual([]);
	});

	it('never offers a signed-in or per-user page', () => {
		const paths = indexablePaths(true);
		expect(paths.length).toBeGreaterThan(5);
		expect(paths.filter((p) => /^\/(s|ping|dashboard|account|monitors|try)\b/.test(p))).toEqual([]);
	});
});

describe('canonicalOrigin', () => {
	it('names the apex for www', () => {
		expect(canonicalOrigin(new URL('https://www.nabz.sh/pricing'))).toBe('https://nabz.sh');
	});

	it('keeps any other host and port', () => {
		expect(canonicalOrigin(new URL('http://127.0.0.1:4390/'))).toBe('http://127.0.0.1:4390');
	});
});
