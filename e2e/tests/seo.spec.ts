import { expect, test } from '@playwright/test';

// #730: what a search engine and a link preview are told.
test('sitemap, robots and canonical links name the served site', async ({ request, baseURL }) => {
	const sitemap = await request.get('/sitemap.xml');
	expect(sitemap.status()).toBe(200);
	const locs = [...(await sitemap.text()).matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
	expect(locs).toContain(`${baseURL}/tools/ssl`);
	for (const loc of locs) expect((await request.get(loc)).status(), loc).toBe(200);

	expect(await (await request.get('/robots.txt')).text()).toContain(
		`Sitemap: ${baseURL}/sitemap.xml`
	);

	const html = await (await request.get('/tools')).text();
	expect(html).toContain(`<link rel="canonical" href="${baseURL}/tools"`);
	expect(html).toContain(`property="og:image" content="${baseURL}/og-image.png"`);
	expect(await (await request.get('/signin')).text()).not.toContain('rel="canonical"');
});
