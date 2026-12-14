import { test, expect, type Page } from '@playwright/test';
import { USER, PASS as USER_PASS } from './helpers';

// Billing through Stripe (#681), against the fixture's fake Stripe (stripe.mjs):
// the web's STRIPE_API_BASE points at it, its Checkout and Portal pages stand in
// for Stripe's, and it sends signed webhooks to the web, out of order and twice.
//
// Pro is not on sale (PRO_ON_SALE), so only BILLING_PREVIEW_EMAILS
// (@billing.e2e.local here) is offered it; every other account must see the plan
// card as it was before billing existed.

const RUN = Date.now().toString(36);
const EMAIL = `e2e-billing-${RUN}@billing.e2e.local`;
const PASS = `billing-pass-${RUN}`;
const MONITOR = `billing-${RUN}`;
const WEB = process.env.E2E_WEB_URL || 'http://127.0.0.1:4390';
const FAKE = `${process.env.E2E_FIXTURE || 'http://127.0.0.1:8788'}/stripe`;
const LAPSE_TOKEN = 'e2e-health-token';
const DAY = 86_400;

async function signInAs(page: Page, email: string, password: string) {
	await page.goto('/signin');
	await page.getByLabel('Email', { exact: true }).fill(email);
	await page.getByLabel('Password').fill(password);
	await page.getByRole('button', { name: 'Sign in' }).click();
	await expect(page).toHaveURL(/\/dashboard|\/change-password/);
}

// The signed-in account's id, from the session cookie's token. The fake Stripe
// knows its subscriptions by the user_id nabz put in their metadata.
async function userId(page: Page): Promise<string> {
	const cookie = (await page.context().cookies()).find((c) => c.name === 'pb_auth');
	const { token } = JSON.parse(decodeURIComponent(cookie!.value));
	return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).id;
}

type FakeSub = { id: string; status: string; metadata: { user_id: string } };
async function fakeState(uid: string) {
	const res = await fetch(`${FAKE}/test/deliveries?user=${uid}`);
	return (await res.json()) as {
		deliveries: { event: string; type: string; status: number }[];
		subscriptions: FakeSub[];
	};
}

const plan = (page: Page) => page.locator('#plan');
const subscribe = (page: Page) => page.getByRole('button', { name: /Subscribe for \$\d+ a month/ });

async function payMonthly(page: Page) {
	await page.goto('/account');
	await subscribe(page).click();
	await expect(page).toHaveURL(/127\.0\.0\.1:\d+\/stripe\/checkout\/cs_test_/);
	await page.getByRole('button', { name: 'Pay' }).click();
	await expect(page).toHaveURL(/\/account\?billing=paid#plan$/);
}

// The monitor's interval as the API returns it, fetched inside the page (the
// session cookie is Secure; see plans.spec.ts).
async function intervalOf(page: Page, name: string): Promise<number> {
	return page.evaluate(async (name) => {
		const list = await (await fetch('/api/monitors?perPage=200')).json();
		const items = (list.items ?? list) as { id: string; name: string; interval: number }[];
		const m = items.find((i) => i.name === name);
		if (!m) throw new Error(`no monitor ${name}`);
		return m.interval;
	}, name);
}

test.describe.serial('Subscribing to Pro through Stripe', () => {
	test('an account not on the preview list is offered nothing, and checkout refuses it', async ({
		page
	}) => {
		await signInAs(page, USER, USER_PASS);
		await page.goto('/account');
		await expect(plan(page)).toContainText('Paid plans are not on sale yet.');
		await expect(subscribe(page)).toHaveCount(0);
		await expect(page.getByRole('button', { name: 'Manage billing' })).toHaveCount(0);
		const landed = await page.evaluate(async () => {
			const fd = new FormData();
			fd.set('interval', 'monthly');
			return (await fetch('/api/billing/checkout', { method: 'POST', body: fd })).url;
		});
		expect(landed).toMatch(/\/account\?billing=unavailable#plan$|\/account\?billing=unavailable$/);
	});

	test('a preview account signs up on Free and is offered Pro, tax included', async ({ page }) => {
		await page.goto('/signup');
		await page.getByLabel('Email').fill(EMAIL);
		await page.getByLabel('Password', { exact: true }).fill(PASS);
		await page.getByLabel('Confirm password').fill(PASS);
		await page.getByRole('button', { name: 'Sign up' }).click();
		await expect(page).not.toHaveURL(/\/signup$/, { timeout: 15_000 });

		await signInAs(page, EMAIL, PASS);
		await page.goto('/account');
		await expect(plan(page)).toContainText('Free');
		await expect(subscribe(page)).toBeVisible();
		await expect(page.getByRole('button', { name: /a year/ })).toBeVisible();
		await expect(plan(page)).toContainText('Prices include tax.');
		await expect(plan(page)).not.toContainText('Paid plans are not on sale yet.');
	});

	test('leaving Checkout charges nothing and changes nothing', async ({ page }) => {
		await signInAs(page, EMAIL, PASS);
		await page.goto('/account');
		await subscribe(page).click();
		await page.getByRole('link', { name: 'Back' }).click();
		await expect(page).toHaveURL(/\/account\?billing=cancelled#plan$/);
		await expect(page.getByRole('status')).toContainText('Checkout was cancelled');
		await expect(plan(page)).toContainText('Free');
	});

	test('paying makes the account Pro, from webhooks that came out of order and twice', async ({
		page
	}) => {
		await signInAs(page, EMAIL, PASS);
		await payMonthly(page);
		await expect(page.getByRole('status')).toContainText('you are on Pro');
		await expect(plan(page)).toContainText('Pro');
		await expect(plan(page)).toContainText(/Your Pro subscription renews on/);
		await expect(page.getByRole('button', { name: 'Manage billing' })).toBeVisible();
		await expect(subscribe(page)).toHaveCount(0);
		const invoices = page.locator('.acct-invoices li');
		await expect(invoices).toHaveCount(1);
		await expect(invoices.first()).toContainText('$9.00');
		await expect(invoices.first()).toContainText('paid');

		// invoice.paid before checkout.session.completed, and the session twice:
		// the web answered every one 200 (a retry is not an error).
		const { deliveries, subscriptions } = await fakeState(await userId(page));
		expect(subscriptions).toHaveLength(1);
		const mine = deliveries.slice(-4);
		expect(mine.map((d) => d.type)).toEqual([
			'invoice.paid',
			'checkout.session.completed',
			'customer.subscription.created',
			'checkout.session.completed'
		]);
		expect(mine.every((d) => d.status === 200)).toBe(true);
	});

	test('a wrongly signed webhook is refused and changes nothing', async () => {
		const body = JSON.stringify({
			id: `evt_forged_${RUN}`,
			type: 'charge.refunded',
			data: { object: {} }
		});
		const t = Math.floor(Date.now() / 1000);
		const res = await fetch(`${WEB}/api/billing/webhook`, {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				'stripe-signature': `t=${t},v1=${'0'.repeat(64)}`
			},
			body
		});
		expect(res.status).toBe(400);
	});

	test('Pro allows a 30 second monitor', async ({ page }) => {
		await signInAs(page, EMAIL, PASS);
		await page.goto('/monitors/new');
		await page.getByLabel('Name', { exact: true }).fill(MONITOR);
		await page.getByLabel('URL', { exact: true }).fill('http://fixture:8080/status/200');
		await page.getByLabel('Interval (seconds)').fill('30');
		await page.getByRole('button', { name: 'Add monitor' }).click();
		await expect(page).toHaveURL(/\/monitors$/);
		expect(await intervalOf(page, MONITOR)).toBe(30);
	});

	test('cancelling in the portal keeps Pro until the period ends', async ({ page }) => {
		await signInAs(page, EMAIL, PASS);
		await page.goto('/account');
		await page.getByRole('button', { name: 'Manage billing' }).click();
		await expect(page).toHaveURL(/\/stripe\/portal\/bps_/);
		await page.getByRole('button', { name: 'Cancel plan' }).click();
		await expect(page).toHaveURL(/\/account#plan$/);
		await expect(plan(page)).toContainText('Pro');
		await expect(plan(page)).toContainText(/cancelled and stays on Pro until/);
		await expect(plan(page)).toContainText(
			/monitors checked faster than every 5 minutes slow to that/
		);
	});

	test('when it ends, the account is Free; a late, stale event does not bring Pro back', async ({
		page
	}) => {
		await signInAs(page, EMAIL, PASS);
		const uid = await userId(page);
		const before = await fakeState(uid);
		const sub = before.subscriptions[0];
		const created = before.deliveries.find((d) => d.type === 'customer.subscription.created')!;

		// Ended two days ago: inside the grace, so still Pro and offered Subscribe.
		// Resubscribing lands on ?billing=paid before the webhook does, and the
		// message must not say Pro starts later (#752).
		const recent = Math.floor(Date.now() / 1000) - 2 * DAY;
		const lapsed = await fetch(`${FAKE}/test/subscriptions/${sub.id}`, {
			method: 'POST',
			body: JSON.stringify({
				status: 'canceled',
				ended_at: recent,
				item: { current_period_end: recent }
			})
		});
		expect(await lapsed.json()).toMatchObject({ status: 200 });
		await page.goto('/account?billing=paid#plan');
		await expect(plan(page)).toContainText(/Your subscription ended on/);
		await expect(page.getByRole('status')).toContainText('you are on Pro');

		// The period ended 20 days ago: past the 14-day grace.
		const ended = Math.floor(Date.now() / 1000) - 20 * DAY;
		const res = await fetch(`${FAKE}/test/subscriptions/${sub.id}`, {
			method: 'POST',
			body: JSON.stringify({
				status: 'canceled',
				ended_at: ended,
				item: { current_period_end: ended }
			})
		});
		expect(await res.json()).toMatchObject({ status: 200 });

		// customer.subscription.created again, under a new id, still carrying the
		// old "active" snapshot: what a delayed event looks like. The web reads the
		// subscription back from Stripe, so it changes nothing.
		const late = await fetch(`${FAKE}/test/late/${created.event}`, { method: 'POST' });
		expect(await late.json()).toMatchObject({ status: 200 });
		// And the very same event again: a replay.
		const again = await fetch(`${FAKE}/test/resend/${created.event}`, { method: 'POST' });
		expect(await again.json()).toMatchObject({ status: 200 });

		await page.goto('/account');
		await expect(plan(page)).toContainText('Free');
		await expect(plan(page)).toContainText(/Your subscription ended on/);
		await expect(subscribe(page)).toBeVisible();
		await expect(page.getByRole('button', { name: 'Manage billing' })).toBeVisible();
		// Nothing slowed yet: that is the lapse's job, and it has not run.
		expect(await intervalOf(page, MONITOR)).toBe(30);
	});

	// Called as the evaluator calls it (evaluator/webbeat.go): a JSON body. A POST
	// with no content type is refused by SvelteKit's CSRF check before the route runs.
	const runLapse = (token?: string) =>
		fetch(`${WEB}/internal/plan-lapse`, {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				...(token ? { authorization: `Bearer ${token}` } : {})
			},
			body: '{}'
		});

	test('the lapse slows monitors past the grace, and deletes nothing', async ({ page }) => {
		expect((await runLapse()).status).toBe(404);
		expect((await runLapse('wrong-token')).status).toBe(404);
		const res = await runLapse(LAPSE_TOKEN);
		expect(res.status).toBe(200);
		const out = await res.json();
		expect(out.lapsed).toBeGreaterThanOrEqual(1);
		expect(out.slowed).toBeGreaterThanOrEqual(1);

		await signInAs(page, EMAIL, PASS);
		expect(await intervalOf(page, MONITOR)).toBe(300);
		await page.goto('/account');
		await expect(plan(page)).toContainText(/now run every 5 minutes/);

		// Run again: already applied, so nothing more happens to this account.
		const second = await (await runLapse(LAPSE_TOKEN)).json();
		expect(second.slowed).toBe(0);
	});

	test('subscribing again puts the old interval back', async ({ page }) => {
		await signInAs(page, EMAIL, PASS);
		await payMonthly(page);
		await expect(plan(page)).toContainText(/Your Pro subscription renews on/);
		expect(await intervalOf(page, MONITOR)).toBe(30);
		await expect(page.locator('.acct-invoices li')).toHaveCount(2);
	});
});
