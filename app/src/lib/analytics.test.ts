import { describe, expect, it } from 'vitest';
import { isCountedPath, mayCount } from './analytics';

const visit = {
	token: 't',
	signedIn: false,
	path: '/',
	origin: 'https://nabz.sh',
	referrer: ''
};

describe('which visits are counted (#731)', () => {
	it('counts the public pages', () => {
		for (const path of ['/', '/pricing', '/tools', '/compare/uptimerobot']) {
			expect(mayCount({ ...visit, path }), path).toBe(true);
		}
	});

	it('never counts a status page, the app, sign-in or a ping address', () => {
		for (const path of ['/s/acme', '/dashboard', '/account', '/signin', '/ping/abc']) {
			expect(isCountedPath(path), path).toBe(false);
			expect(mayCount({ ...visit, path }), path).toBe(false);
		}
	});

	it('loads nothing without a token or for a signed-in visitor', () => {
		expect(mayCount({ ...visit, token: '' })).toBe(false);
		expect(mayCount({ ...visit, signedIn: true })).toBe(false);
	});

	it('does not report a private page as the referrer', () => {
		expect(mayCount({ ...visit, referrer: 'https://nabz.sh/s/acme' })).toBe(false);
		expect(mayCount({ ...visit, referrer: 'https://nabz.sh/pricing' })).toBe(true);
		expect(mayCount({ ...visit, referrer: 'https://news.ycombinator.com/item?id=1' })).toBe(true);
	});
});
