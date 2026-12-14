import { describe, expect, it, vi } from 'vitest';
import { readStatusPageForm } from './server/status-pages.js';
import { pageThemeHtml } from './page-theme.js';

vi.mock('$app/env/private', () => ({ HOSTED_PLANS: 'true' }));

// A status page's own theme (#773).
describe('the theme of a status page', () => {
	const read = (theme?: string) => {
		const fd = new FormData();
		if (theme !== undefined) fd.set('theme', theme);
		return readStatusPageForm(fd).theme;
	};

	it('is light or dark when chosen, else the visitor device', () => {
		expect([read('light'), read('dark'), read(), read('pink')]).toEqual([
			'light',
			'dark',
			'auto',
			'auto'
		]);
	});

	it("is written into the document, so the viewer's app theme cannot replace it", () => {
		const html = '<html lang="en">';
		expect(pageThemeHtml(html, 'dark')).toBe(
			'<html lang="en" data-page-theme data-theme="dark" class="dark">'
		);
		expect(pageThemeHtml(html, 'light')).toBe(
			'<html lang="en" data-page-theme data-theme="light">'
		);
		expect(pageThemeHtml(html, 'auto')).toBe('<html lang="en" data-page-theme>');
		expect(pageThemeHtml(html, undefined)).toBe(html);
	});
});
