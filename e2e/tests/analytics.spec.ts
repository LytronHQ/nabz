import { expect, test } from '@playwright/test';

// #731: visits are counted on public pages only. The script is answered here, so
// nothing leaves the test machine.
const BEACON = 'script[src*="cloudflareinsights.com"]';

test.beforeEach(async ({ page }) => {
	await page.route('**/beacon.min.js', (route) =>
		route.fulfill({ contentType: 'text/javascript', body: '' })
	);
});

test('a visitor is counted on public pages, and leaving them drops the script', async ({
	page
}) => {
	await page.goto('/');
	await expect(page.locator(BEACON)).toHaveCount(1);
	await expect(page.locator(BEACON)).toHaveAttribute('data-cf-beacon', /"spa":false/);
	await page.evaluate(() => Object.assign(window, { sameDocument: true }));

	await page.locator('a[href$="signin"]').first().click();
	await expect(page).toHaveURL(/signin/);
	await expect(page.locator(BEACON)).toHaveCount(0);
	// A new document, not a client-side step with the script still running.
	expect(await page.evaluate(() => 'sameDocument' in window)).toBe(false);
});

test('private pages never load it', async ({ page }) => {
	for (const path of ['/signin', '/s/no-such-page']) {
		await page.goto(path, { waitUntil: 'networkidle' });
		await expect(page.locator(BEACON), path).toHaveCount(0);
	}
});
