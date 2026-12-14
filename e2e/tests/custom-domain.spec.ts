import { test, expect, chromium, type Page } from '@playwright/test';
import { signIn } from './helpers';

// A status page on the customer's own domain (#765), against the fixture's fake
// Cloudflare. The domain resolves to the e2e web through Chromium's own resolver,
// so the request arrives with that Host, as it does through Cloudflare.

const RUN = Date.now().toString(36);
const SLUG = `cd-${RUN}`;
const HOST = `status-${RUN}.e2e.test`;
const FIXTURE = process.env.E2E_FIXTURE || 'http://127.0.0.1:8788';
const WEB = new URL(process.env.E2E_WEB || 'http://127.0.0.1:4390');
const SHOWN = `cd-shown-${RUN}`;

async function openEditor(page: Page) {
	await page.goto('/status-pages');
	await page
		.getByRole('listitem')
		.filter({ hasText: `Own domain ${RUN}` })
		.getByRole('link', { name: 'Edit' })
		.click();
	await expect(page.getByRole('heading', { name: 'Custom domain' })).toBeVisible();
}

async function onDomain(path: string) {
	const browser = await chromium.launch({
		args: [`--host-resolver-rules=MAP ${HOST} ${WEB.hostname}`]
	});
	const page = await browser.newPage();
	const res = await page.goto(`http://${HOST}:${WEB.port}${path}`);
	return { browser, page, res: res! };
}

test.describe.serial('a status page on its own domain', () => {
	test('the owner adds a domain and is told the record to create', async ({ page }) => {
		await signIn(page);
		const made = await page.evaluate(async (name) => {
			const fd = new FormData();
			fd.set('name', name);
			fd.set('type', 'website');
			fd.set('target', 'http://fixture:8080/status/200');
			fd.set('interval', '300');
			fd.set('enabled', 'true');
			return (await fetch('/api/monitors', { method: 'POST', body: fd })).status;
		}, SHOWN);
		expect(made).toBe(201);
		await page.goto('/status-pages');
		await page.getByLabel('Title').fill(`Own domain ${RUN}`);
		await page.getByLabel('Address').fill(SLUG);
		await page.getByRole('checkbox', { name: SHOWN }).check();
		await page.getByLabel('Page theme').selectOption('dark');
		await page.getByRole('button', { name: 'Create page' }).click();
		await expect(page.getByText(`Your page is live at /s/${SLUG}.`)).toBeVisible();

		// The page keeps its own theme against the viewer's app theme and device (#773).
		await page.emulateMedia({ colorScheme: 'light' });
		await page.evaluate(() => {
			localStorage.setItem('wm-theme', 'light');
			localStorage.setItem('wm-accent', 'blue');
		});
		await page.goto(`/s/${SLUG}`);
		await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
		await expect(page.locator('html')).not.toHaveAttribute('data-accent', /./);
		await page.evaluate(() => localStorage.clear());

		await openEditor(page);
		await page.getByLabel('Domain').fill('www.nabz.sh');
		await page.getByRole('button', { name: 'Add domain' }).click();
		await expect(page.getByText('That domain cannot be used.')).toBeVisible();

		await page.getByLabel('Domain').fill(HOST);
		await page.getByRole('button', { name: 'Add domain' }).click();
		await expect(page.getByText('customers.nabz.sh')).toBeVisible();
		await expect(page.getByText('Waiting', { exact: true })).toBeVisible();

		// Nothing is registered, or served, until the TXT record is there.
		await page.getByRole('button', { name: 'Check again' }).click();
		await expect(page.getByText('The TXT record is not visible yet.')).toBeVisible();
		const unproven = await onDomain('/');
		expect(unproven.res.status()).toBe(404);
		await unproven.browser.close();

		const value = (await page.getByText(/^nabz-verify=/).textContent())!.trim();
		const txt = await fetch(
			`${FIXTURE}/cloudflare/test/txt?name=_nabz.${HOST}&value=${encodeURIComponent(value)}`,
			{ method: 'POST' }
		);
		expect(txt.status).toBe(200);
		await page.getByRole('button', { name: 'Check again' }).click();
		await expect(page.getByText('Your records are in place.')).toBeVisible();

		const activated = await fetch(`${FIXTURE}/cloudflare/test/activate?hostname=${HOST}`, {
			method: 'POST'
		});
		expect(activated.status).toBe(200);
		await page.reload();
		await expect(page.getByText('Live', { exact: true })).toBeVisible();

		// One address from now on: the domain.
		await expect(page.getByText(`Served at https://${HOST}.`)).toBeVisible();
		const old = await fetch(new URL(`/s/${SLUG}`, WEB), { redirect: 'manual' });
		expect(old.status).toBe(302);
		expect(old.headers.get('location')).toBe(`https://${HOST}/`);
		await page.goto('/status-pages');
		await expect(page.getByText(`https://${HOST}`)).toBeVisible();
	});

	test('the domain serves the status page and nothing else, with no cookie', async () => {
		const home = await onDomain('/');
		expect(home.res.status()).toBe(200);
		await expect(
			home.page.getByRole('heading', { name: `Own domain ${RUN}`, level: 1 })
		).toBeVisible();
		await expect(home.page.getByText(SHOWN)).toBeVisible();
		await expect(home.page.getByRole('navigation')).toHaveCount(0);
		await expect(home.page.getByText(/Updated .* UTC/)).toBeVisible();
		expect(home.res.headers()['set-cookie']).toBeUndefined();
		await expect(home.page.locator('html')).toHaveAttribute('data-theme', 'dark');
		const [r, g, b] = await home.page.locator('body').evaluate((el) =>
			getComputedStyle(el)
				.backgroundColor.match(/[\d.]+/g)!
				.map(Number)
		);
		expect(r + g + b).toBeLessThan(150);
		expect(await home.page.locator('link[rel="manifest"]').count()).toBe(0);
		// The stylesheet loaded from the customer's host too.
		expect(await home.page.locator('.sp').evaluate((el) => getComputedStyle(el).maxWidth)).toBe(
			'760px'
		);
		await home.browser.close();

		for (const path of ['/signin', '/dashboard', '/api/health', '/pricing', '/custom-domain']) {
			const other = await onDomain(path);
			expect(other.res.status(), path).toBe(404);
			expect(other.res.headers()['set-cookie'], path).toBeUndefined();
			await other.browser.close();
		}
	});

	test('the internal route is closed on the app itself', async ({ page }) => {
		for (const path of ['/custom-domain', '/%63ustom-domain']) {
			const res = await page.goto(`${path}?host=${HOST}`);
			expect(res?.status(), path).toBe(404);
		}
	});

	test('removing the domain stops it, and the page stays at /s/', async ({ page }) => {
		await signIn(page);
		await openEditor(page);
		page.on('dialog', (d) => d.accept());
		await page.getByRole('button', { name: 'Remove domain' }).click();
		await expect(page.getByRole('button', { name: 'Add domain' })).toBeVisible();

		const gone = await onDomain('/');
		expect(gone.res.status()).toBe(404);
		await gone.browser.close();
		expect((await page.goto(`/s/${SLUG}`))?.status()).toBe(200);

		await openEditor(page);
		await page.getByRole('button', { name: 'Delete page' }).click();
		await expect(page).toHaveURL(/\/status-pages$/);
	});
});
