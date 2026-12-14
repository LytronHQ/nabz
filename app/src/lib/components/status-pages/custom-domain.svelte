<script lang="ts">
	import { enhance } from '$app/forms';
	import { resolve } from '$app/paths';
	import { Pill } from '#lib/components/common/index.js';
	import { CNAME_TARGET } from '#lib/custom-domain.js';
	import type { DomainView } from '#lib/server/custom-domains.js';

	// The page's own domain (#765): add it, create the CNAME, watch it go live.
	interface Props {
		domain: DomainView | null;
		/** Whether the plan allows adding one. An existing domain stays either way. */
		allowed: boolean;
		error?: string;
		typed?: string;
	}
	let { domain, allowed, error, typed = '' }: Props = $props();
</script>

<div class="card">
	<div class="card__h">
		<h3>Custom domain</h3>
		{#if domain}
			<Pill tone={domain.live ? 'up' : 'pending'} label={domain.live ? 'Live' : 'Waiting'} />
		{/if}
	</div>
	<div class="cd">
		{#if domain}
			<p>
				{#if domain.live}
					This page is served at
					<a href={`https://${domain.hostname}/`} target="_blank" rel="noopener">
						{domain.hostname}
					</a>.
				{:else if domain.proof}
					Create both records where you manage DNS, then press "Check again". The TXT record shows
					the domain is yours.
				{:else}
					Your records are in place. The certificate follows on its own, usually within minutes.
				{/if}
			</p>
			{#if domain.proof}
				<dl class="cd-rec">
					<dt>Type</dt>
					<dd>TXT</dd>
					<dt>Name</dt>
					<dd>{domain.proof.name}</dd>
					<dt>Value</dt>
					<dd>{domain.proof.value}</dd>
				</dl>
			{/if}
			<dl class="cd-rec">
				<dt>Type</dt>
				<dd>CNAME</dd>
				<dt>Name</dt>
				<dd>{domain.hostname}</dd>
				<dt>Target</dt>
				<dd>{CNAME_TARGET}</dd>
			</dl>
			{#if !domain.live}
				<p class="cd-note">
					If your DNS is at Cloudflare, set the record to "DNS only". Keep it as long as you use the
					domain.
				</p>
				{#each domain.problems as problem (problem)}
					<p class="cd-problem">{problem}</p>
				{/each}
			{/if}
			{#if error}<p class="cd-problem" role="alert">{error}</p>{/if}
			<div class="cd-actions">
				{#if !domain.live}
					<form method="POST" action="?/checkDomain" use:enhance>
						<button type="submit" class="btn btn-ghost">Check again</button>
					</form>
				{/if}
				<form
					method="POST"
					action="?/removeDomain"
					use:enhance={({ cancel }) => {
						if (!confirm('Remove this domain? The page stops working there at once.')) cancel();
					}}
				>
					<button type="submit" class="btn btn-ghost">Remove domain</button>
				</form>
			</div>
		{:else if allowed}
			<p>Serve this page from a subdomain of your own, over HTTPS.</p>
			<form class="cd-add" method="POST" action="?/addDomain" use:enhance>
				<div class="field">
					<label for="cd-host">Domain</label>
					<input
						id="cd-host"
						name="hostname"
						type="text"
						required
						maxlength="253"
						autocomplete="off"
						spellcheck="false"
						placeholder="status.example.com"
						value={typed}
					/>
					{#if error}<span class="field-err field-err--flow">{error}</span>{/if}
				</div>
				<button type="submit" class="btn btn-ghost">Add domain</button>
			</form>
		{:else}
			<p>
				Your own domain, such as status.example.com, is part of the
				<a href={resolve('/pricing')}>Pro plan</a>.
			</p>
		{/if}
	</div>
</div>

<style>
	.cd {
		padding: 16px;
		font-size: 14px;
	}
	.cd p {
		margin: 0 0 12px;
		overflow-wrap: anywhere;
	}
	.cd a {
		color: var(--accent);
	}
	.cd-rec {
		display: grid;
		/* One label width, so the two records line up. */
		grid-template-columns: 7ch minmax(0, 1fr);
		gap: 6px 16px;
		margin: 0 0 12px;
		padding: 12px;
		border: 1px solid var(--border);
		border-radius: var(--radius-btn);
		font-family: var(--font-mono, monospace);
		font-size: 13px;
	}
	.cd-rec dt {
		color: var(--ink-3);
	}
	.cd-rec dd {
		margin: 0;
		overflow-wrap: anywhere;
	}
	.cd-note {
		color: var(--ink-3);
		font-size: 13px;
	}
	.cd-problem {
		color: var(--down);
		font-size: 13px;
	}
	.cd-actions {
		display: flex;
		flex-wrap: wrap;
		gap: 10px;
	}
	.cd-add {
		display: flex;
		flex-wrap: wrap;
		align-items: flex-end;
		gap: 10px;
	}
	.cd-add .field {
		flex: 1 1 240px;
		margin: 0;
	}
</style>
