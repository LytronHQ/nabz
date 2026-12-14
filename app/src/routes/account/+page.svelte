<script lang="ts">
	import { enhance } from '$app/forms';
	import { resolve } from '$app/paths';
	import { Meta, PageHeader, Pill, ProviderMark } from '#lib/components/common/index.js';
	import { providerLabel } from '#lib/utils/oauth-providers.js';
	import { PLANS, formatHistory, formatInterval, listChannels } from '#lib/plans.js';
	import type { ActionData, PageData } from './$types';

	interface Props {
		data: PageData;
		form: ActionData;
	}

	let { data, form }: Props = $props();

	let user = $derived(data.user);
	let formErrors = $derived(
		(form as { errors?: { field: string; message: string }[] } | null)?.errors
	);
	let avatarPreview: string | null = $state(null);

	// What /auth/callback reported after a Connect from this page (#622).
	let connectMessage = $derived.by(() => {
		const c = data.connect;
		if (!c) return null;
		const name = providerLabel(c.provider || 'that provider');
		switch (c.outcome) {
			case 'connected':
				return { ok: true, text: `${name} is connected. You can now sign in with it.` };
			case 'cancelled':
				return { ok: true, text: `Connecting ${name} was cancelled. Nothing was changed.` };
			case 'taken':
				return {
					ok: false,
					text: `That ${name} account is already connected to another nabz account, so it was not connected here. Sign in to that account and disconnect it there first.`
				};
			default:
				return { ok: false, text: "Connecting didn't complete. Please try again." };
		}
	});

	const since = (iso: string | null) =>
		iso
			? new Date(iso.replace(' ', 'T')).toLocaleDateString(undefined, {
					year: 'numeric',
					month: 'short',
					day: 'numeric'
				})
			: '';

	// Plan and usage (#678). The meter fills to the share of the monitor limit used.
	let plan = $derived(data.plan);
	let monitorShare = $derived(
		plan.monitors === null
			? 0
			: Math.min(100, Math.round((plan.monitors / plan.monitorLimit) * 100))
	);
	let channelText = $derived.by(() => {
		if (plan.allChannels) return 'Every channel';
		const text = listChannels(plan.channelTypes);
		return text.charAt(0).toUpperCase() + text.slice(1);
	});

	// Billing (#681). Null unless this deployment has Stripe and the account may
	// subscribe or has paid before, so the card is unchanged everywhere else.
	let billing = $derived(data.billing);
	const day = (iso: string | null) =>
		iso
			? new Date(iso).toLocaleDateString(undefined, {
					year: 'numeric',
					month: 'short',
					day: 'numeric'
				})
			: '';
	const money = (cents: number, currency: string) =>
		new Intl.NumberFormat(undefined, {
			style: 'currency',
			currency: currency.toUpperCase()
		}).format(cents / 100);
	let billingMessage = $derived.by(() => {
		switch (billing?.outcome) {
			case 'paid':
				return {
					ok: true,
					// The webhook often beats the redirect back: do not promise a plan
					// the card above already shows.
					text:
						plan.planId === 'pro'
							? 'Thank you. Your payment went through and you are on Pro.'
							: 'Thank you. Your payment went through; Pro starts as soon as Stripe confirms it, usually within a minute.'
				};
			case 'cancelled':
				return { ok: true, text: 'Checkout was cancelled. Nothing was charged.' };
			case 'already-subscribed':
				return {
					ok: false,
					text: 'You already have a subscription. Use Manage billing to change it.'
				};
			case 'already-pro':
				return { ok: false, text: 'Your account is already on Pro, so there is nothing to buy.' };
			case 'unavailable':
				return { ok: false, text: 'Subscribing is not available at the moment.' };
			case 'no-customer':
				return { ok: false, text: 'There is no billing account to manage yet.' };
			case 'failed':
				return { ok: false, text: "That didn't go through. Please try again in a minute." };
			default:
				return null;
		}
	});

	function onAvatarChange(e: Event) {
		const file = (e.currentTarget as HTMLInputElement).files?.[0];
		avatarPreview = file ? URL.createObjectURL(file) : null;
	}
</script>

<Meta title="Account" />

<PageHeader title="Account" sub="Manage your profile, email, password, and how you sign in." />

{#if !form?.message && connectMessage}
	<div
		class="alert-error"
		style={connectMessage.ok
			? 'background:var(--up-wash);color:var(--up);border-color:var(--up-wash)'
			: ''}
	>
		{connectMessage.text}
	</div>
{/if}

{#if form?.message}
	<div
		class="alert-error"
		style={form.success
			? 'background:var(--up-wash);color:var(--up);border-color:var(--up-wash)'
			: ''}
	>
		{form.message}
		{#if formErrors}
			<ul style="margin:6px 0 0;padding-left:18px">
				{#each formErrors as error, i (i)}
					<li>{error.field}: {error.message}</li>
				{/each}
			</ul>
		{/if}
	</div>
{/if}

<!-- Profile -->
<div class="card">
	<div class="card__h">
		<h3>Profile</h3>
		<span class="hint">name &amp; avatar</span>
	</div>
	<div class="acct-body">
		<form method="POST" action="?/updateProfile" enctype="multipart/form-data" use:enhance>
			<div class="acct-avatar">
				{#if avatarPreview || user?.avatar}
					<img class="acct-avatar__img" src={avatarPreview || user?.avatar} alt="Your avatar" />
				{:else}
					<span class="acct-avatar__ph"></span>
				{/if}
				<div class="acct-avatar__ctl">
					<label class="btn btn-ghost" for="avatar">Choose image…</label>
					<input
						id="avatar"
						name="avatar"
						type="file"
						accept="image/*"
						onchange={onAvatarChange}
						hidden
					/>
					{#if user?.avatar}
						<label class="acct-remove">
							<input type="checkbox" name="removeAvatar" /> Remove current avatar
						</label>
					{/if}
				</div>
			</div>
			<div class="field">
				<label for="name">Display name</label>
				<input
					id="name"
					name="name"
					type="text"
					value={user?.name ?? ''}
					placeholder="Your name"
					autocomplete="name"
				/>
			</div>
			<button type="submit" class="btn btn-primary">Save profile</button>
		</form>
	</div>
</div>

<!-- Plan (#678) -->
<div class="card" id="plan">
	<div class="card__h">
		<h3>Plan</h3>
		<span class="hint">{plan.planName}</span>
	</div>
	<div class="acct-body">
		{#if !plan.limited}
			<p class="acct-current">
				This nabz runs on its own servers, so there are no plan limits: every monitor, check
				interval, channel and status page is available.
			</p>
		{:else}
			<p class="acct-current">
				You are on the <strong>{plan.planName}</strong> plan{#if plan.reason === 'launch'}, free for
					accounts that joined before plans existed{/if}.
			</p>
			<dl class="acct-plan">
				<div class="acct-plan__row">
					<dt>Monitors</dt>
					<dd>
						{#if plan.monitors === null}
							Up to {plan.monitorLimit}
						{:else}
							{plan.monitors} of {plan.monitorLimit}
						{/if}
						<span
							class="acct-plan__meter"
							class:acct-plan__meter--full={plan.monitors !== null &&
								plan.monitors >= plan.monitorLimit}
							role="presentation"
						>
							<span style="inline-size:{monitorShare}%"></span>
						</span>
					</dd>
				</div>
				<div class="acct-plan__row">
					<dt>Fastest check</dt>
					<dd>Every {formatInterval(plan.minIntervalSeconds)}</dd>
				</div>
				<div class="acct-plan__row">
					<dt>Alert channels</dt>
					<dd>{channelText}</dd>
				</div>
				<div class="acct-plan__row">
					<dt>History shown</dt>
					<dd>Last {formatHistory(plan.historyDays)}</dd>
				</div>
			</dl>
			<p class="acct-note">
				Limits apply when you add something or make a check faster. What you already have keeps
				running.{#if !billing?.offer && !billing?.manage}
					Paid plans are not on sale yet.{/if}
			</p>
			{#if billing}
				<div class="acct-billing" id="billing">
					{#if billingMessage}
						<p
							class="acct-billing__msg"
							class:acct-billing__msg--ok={billingMessage.ok}
							role="status"
						>
							{billingMessage.text}
						</p>
					{/if}
					{#if billing.status === 'active'}
						<p class="acct-current">
							{#if billing.endsAt}
								Your subscription is cancelled and stays on Pro until {day(billing.endsAt)}.
							{:else if billing.renewsAt}
								Your Pro subscription renews on {day(billing.renewsAt)}.
							{:else}
								Your Pro subscription is active.
							{/if}
						</p>
					{:else if billing.status === 'past_due'}
						<p class="acct-current acct-billing__warn">
							Your last payment did not go through. Stripe is trying again, and you stay on Pro
							meanwhile. Update your card under Manage billing.
						</p>
					{:else if billing.status === 'canceled' && billing.endsAt}
						<p class="acct-current">
							Your subscription ended on {day(billing.endsAt)}.
						</p>
					{:else if billing.status === 'refunded'}
						<p class="acct-current">Your payment was refunded, so the account is on Free.</p>
					{/if}
					{#if billing.slowsAt}
						<p class="acct-note">
							On {day(billing.slowsAt)}, monitors checked faster than every {formatInterval(
								PLANS.free.minIntervalSeconds
							)} slow to that. Nothing is stopped or deleted, and subscribing again puts them back.
						</p>
					{:else if billing.slowed && billing.status !== 'active' && billing.status !== 'past_due'}
						<p class="acct-note">
							Monitors that were faster than Free allows now run every {formatInterval(
								PLANS.free.minIntervalSeconds
							)}. Subscribing again puts their old intervals back.
						</p>
					{/if}
					{#if billing.offer && billing.status !== 'active' && billing.status !== 'past_due' && data.plan.reason !== 'launch'}
						<form method="POST" action="/api/billing/checkout" class="acct-billing__buy">
							<button type="submit" name="interval" value="monthly" class="btn btn-primary">
								Subscribe for ${PLANS.pro.priceMonthlyUsd} a month
							</button>
							<button type="submit" name="interval" value="yearly" class="btn btn-ghost">
								Or ${PLANS.pro.priceYearlyUsd} a year
							</button>
						</form>
						<p class="acct-note">
							Prices include tax. Payment is handled by Stripe, who sell Pro to you on our behalf.
							Stripe cannot take payments from some countries, Iran among them.
						</p>
					{/if}
					{#if billing.manage}
						<form method="POST" action="/api/billing/portal">
							<button type="submit" class="btn btn-ghost">Manage billing</button>
						</form>
						<p class="acct-note">
							Change your card or plan, cancel, or download receipts on Stripe.
						</p>
					{/if}
					{#if billing.manage}
						<div class="acct-invoices">
							<h4>Invoices</h4>
							{#if billing.invoices === null}
								<p class="acct-note">
									Invoices could not be loaded. Manage billing lists them too.
								</p>
							{:else if billing.invoices.length === 0}
								<p class="acct-note">No invoices yet.</p>
							{:else}
								<ul>
									{#each billing.invoices as inv (inv.id)}
										<li>
											<span class="acct-invoices__date">{day(inv.created)}</span>
											<span class="acct-invoices__sum">{money(inv.total, inv.currency)}</span>
											<span class="acct-invoices__status">{inv.status}</span>
											{#if inv.url}
												<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- Stripe's hosted invoice, not an app path -->
												<a href={inv.url} rel="noopener noreferrer" target="_blank">View</a>
											{/if}
										</li>
									{/each}
								</ul>
							{/if}
						</div>
					{/if}
				</div>
			{/if}
		{/if}
	</div>
</div>

<!-- Email -->
<div class="card">
	<div class="card__h">
		<h3>Email</h3>
		{#if user?.verified}
			<Pill tone="up" label="Verified" />
		{:else}
			<Pill tone="pending" label="Unverified" />
		{/if}
	</div>
	<div class="acct-body">
		<div class="field">
			<label for="current-email">Current email</label>
			<div id="current-email" class="mono acct-current">{user?.email}</div>
		</div>
		{#if !user?.verified}
			<form method="POST" action="?/resendVerification" use:enhance>
				<button type="submit" class="btn btn-ghost">Resend verification email</button>
			</form>
		{/if}
		<form method="POST" action="?/changeEmail" use:enhance>
			<div class="field">
				<label for="newEmail">New email</label>
				<input
					id="newEmail"
					name="newEmail"
					type="email"
					placeholder="new@example.com"
					autocomplete="email"
					required
				/>
			</div>
			<button type="submit" class="btn btn-primary">Change email</button>
			<p class="acct-note">
				We'll email a confirmation link to the new address; the change takes effect once you open
				it.
			</p>
		</form>
	</div>
</div>

<!-- Sign-in methods (#622) -->
{#if data.signInMethods.length}
	<div class="card">
		<div class="card__h">
			<h3>Sign-in methods</h3>
			<span class="hint">ways into this account</span>
		</div>
		<div class="acct-body">
			<ul class="acct-methods">
				<li>
					<span class="acct-method__name">Email and password</span>
					<span class="acct-method__state">Always on</span>
				</li>
				{#each data.signInMethods as method (method.provider)}
					<li>
						<span class="acct-method__name">
							<ProviderMark name={method.provider} />
							{providerLabel(method.provider)}
						</span>
						{#if method.linkId}
							<span class="acct-method__state">
								<Pill tone="up" label="Connected" />
								<span class="acct-method__since">since {since(method.since)}</span>
							</span>
							<form method="POST" action="?/disconnect" use:enhance>
								<input type="hidden" name="linkId" value={method.linkId} />
								<button
									type="submit"
									class="btn btn-ghost"
									aria-label={`Disconnect ${providerLabel(method.provider)}`}
								>
									Disconnect
								</button>
							</form>
						{:else}
							<span class="acct-method__state">Not connected</span>
							<a
								class="btn btn-ghost"
								href={resolve('/auth/connect/[provider]', { provider: method.provider })}
								data-sveltekit-reload
								aria-label={`Connect ${providerLabel(method.provider)}`}
							>
								Connect
							</a>
						{/if}
					</li>
				{/each}
			</ul>
			{#if data.signInMethodsError}
				<p class="acct-note">
					Couldn't load which of these are connected right now. Reload the page to try again.
				</p>
			{:else}
				<p class="acct-note">
					Connecting works even when that account uses a different email. After a disconnect you can
					still sign in with your email and password, or reset the password by email.
				</p>
			{/if}
		</div>
	</div>
{/if}

<!-- Password -->
<div class="card">
	<div class="card__h">
		<h3>Password</h3>
		<span class="hint">change or reset</span>
	</div>
	<div class="acct-body">
		<form method="POST" action="?/changePassword" use:enhance>
			<div class="field">
				<label for="oldPassword">Current password</label>
				<input
					id="oldPassword"
					name="oldPassword"
					type="password"
					autocomplete="current-password"
					required
				/>
			</div>
			<div class="field">
				<label for="password">New password</label>
				<input id="password" name="password" type="password" autocomplete="new-password" required />
			</div>
			<div class="field">
				<label for="passwordConfirm">Confirm new password</label>
				<input
					id="passwordConfirm"
					name="passwordConfirm"
					type="password"
					autocomplete="new-password"
					required
				/>
			</div>
			<button type="submit" class="btn btn-primary">Change password</button>
		</form>
		<div class="acct-divider"></div>
		<form method="POST" action="?/sendPasswordReset" use:enhance>
			<p class="acct-note">Prefer a reset link by email instead?</p>
			<button type="submit" class="btn btn-ghost">Send password-reset link</button>
		</form>
	</div>
</div>

<style>
	.acct-body {
		padding: 16px;
		display: flex;
		flex-direction: column;
		gap: 14px;
		align-items: flex-start;
	}
	.acct-body form {
		display: flex;
		flex-direction: column;
		gap: 14px;
		align-items: flex-start;
		width: 100%;
	}
	.acct-body :global(.field) {
		margin-bottom: 0;
		width: 100%;
		max-width: 420px;
	}
	.acct-current {
		font-size: 14px;
		color: var(--ink);
	}
	.acct-note {
		font-size: 12px;
		color: var(--ink-3);
		margin: 0;
	}
	.acct-divider {
		height: 1px;
		background: var(--border);
		width: 100%;
		margin: 4px 0;
	}
	.acct-avatar {
		display: flex;
		flex-direction: row;
		align-items: center;
		gap: 16px;
	}
	.acct-avatar__img,
	.acct-avatar__ph {
		width: 64px;
		height: 64px;
		border-radius: 50%;
		flex: 0 0 64px;
		object-fit: cover;
		border: 1px solid var(--border);
	}
	.acct-avatar__ph {
		background: conic-gradient(from 200deg, var(--accent), var(--up), var(--pending));
	}
	.acct-avatar__ctl {
		display: flex;
		flex-direction: column;
		gap: 8px;
		align-items: flex-start;
	}
	.acct-methods {
		list-style: none;
		margin: 0;
		padding: 0;
		width: 100%;
		max-width: 560px;
	}
	.acct-methods li {
		display: grid;
		grid-template-columns: 1fr auto auto;
		align-items: center;
		gap: 12px;
		padding: 10px 0;
		border-bottom: 1px solid var(--border);
		min-height: 52px;
	}
	.acct-methods li:last-child {
		border-bottom: 0;
	}
	.acct-methods li form {
		width: auto;
	}
	.acct-method__name {
		display: inline-flex;
		align-items: center;
		gap: 9px;
		font-size: 14px;
		font-weight: 560;
		color: var(--ink);
	}
	.acct-method__name :global(svg) {
		width: 18px;
		height: 18px;
		flex: 0 0 18px;
	}
	.acct-method__state {
		display: inline-flex;
		align-items: center;
		gap: 8px;
		font-size: 12.5px;
		color: var(--ink-3);
	}
	.acct-method__since {
		white-space: nowrap;
	}
	@media (max-width: 560px) {
		.acct-methods li {
			grid-template-columns: 1fr auto;
		}
		.acct-method__state {
			grid-column: 1;
			grid-row: 2;
		}
		.acct-methods li > form,
		.acct-methods li > a {
			grid-column: 2;
			grid-row: 1 / span 2;
		}
	}
	.acct-plan {
		margin: 0;
		width: 100%;
		max-width: 560px;
	}
	.acct-plan__row {
		display: grid;
		grid-template-columns: 9rem 1fr;
		gap: 12px;
		align-items: center;
		padding: 9px 0;
		border-bottom: 1px solid var(--border);
		font-size: 14px;
	}
	.acct-plan__row:last-child {
		border-bottom: 0;
	}
	.acct-plan dt {
		color: var(--ink-3);
		font-size: 12.5px;
	}
	.acct-plan dd {
		margin: 0;
		color: var(--ink);
		display: flex;
		align-items: center;
		gap: 12px;
		flex-wrap: wrap;
		font-variant-numeric: tabular-nums;
	}
	.acct-plan__meter {
		display: inline-block;
		inline-size: 120px;
		block-size: 6px;
		border: 1px solid var(--border);
		border-radius: 3px;
		overflow: hidden;
	}
	.acct-plan__meter > span {
		display: block;
		block-size: 100%;
		background: var(--accent);
	}
	.acct-plan__meter--full > span {
		background: var(--pending);
	}
	@media (max-width: 420px) {
		.acct-plan__row {
			grid-template-columns: 1fr;
			gap: 4px;
		}
	}
	.acct-billing {
		display: flex;
		flex-direction: column;
		gap: 12px;
		align-items: flex-start;
		width: 100%;
		max-width: 560px;
		padding-top: 14px;
		border-top: 1px solid var(--border);
	}
	.acct-billing form {
		flex-direction: row;
		flex-wrap: wrap;
		gap: 10px;
	}
	.acct-billing__msg {
		margin: 0;
		font-size: 13px;
		padding: 8px 10px;
		border-radius: 6px;
		background: var(--down-wash, var(--surface-2));
		color: var(--down, var(--ink));
	}
	.acct-billing__msg--ok {
		background: var(--up-wash);
		color: var(--up);
	}
	.acct-billing__warn {
		color: var(--pending);
	}
	.acct-invoices {
		width: 100%;
	}
	.acct-invoices h4 {
		margin: 0 0 6px;
		font-size: 12.5px;
		font-weight: 500;
		color: var(--ink-3);
	}
	.acct-invoices ul {
		list-style: none;
		margin: 0;
		padding: 0;
	}
	.acct-invoices li {
		display: grid;
		grid-template-columns: 1fr auto auto auto;
		gap: 12px;
		align-items: center;
		padding: 7px 0;
		border-bottom: 1px solid var(--border);
		font-size: 13.5px;
		font-variant-numeric: tabular-nums;
	}
	.acct-invoices li:last-child {
		border-bottom: 0;
	}
	.acct-invoices__status {
		color: var(--ink-3);
		font-size: 12px;
		text-transform: capitalize;
	}
	.acct-remove {
		display: inline-flex;
		align-items: center;
		gap: 7px;
		font-size: 12px;
		color: var(--ink-3);
	}
</style>
