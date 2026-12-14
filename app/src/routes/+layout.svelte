<script lang="ts">
	import { resolve } from '$app/paths';

	import { UserNav } from '#lib/components/common/user-nav/index.js';
	import { Toaster } from '#lib/components/common/index.js';
	import { UpdateBanner } from '#lib/components/common/update-banner/index.js';
	import { afterNavigate, beforeNavigate } from '$app/navigation';
	import { page } from '$app/state';
	import { browser } from '$app/env';
	import { onMount } from 'svelte';
	import { watchThemeColor } from '#lib/utils/window-chrome.js';
	import { canonicalOrigin, indexablePaths } from '#lib/seo.js';
	import { isCountedPath, loadBeacon, mayCount } from '#lib/analytics.js';
	import '../app.css';

	let { data, children } = $props();
	let { user } = $derived(data);
	let origin = $derived(canonicalOrigin(page.url));
	// The hosted list is the superset; which of them this install links to is the
	// sitemap's concern (#730).
	let indexable = $derived(indexablePaths(true).includes(page.url.pathname));
	// A public status page (#679) looks the same to everyone: no app shell, even
	// for a signed-in visitor, so an owner sees exactly what their customers see.
	// /pricing and /tools (#682, #684) carry their own public header the same way.
	let publicPage = $derived(
		page.url.pathname.startsWith('/s/') ||
			page.url.pathname === '/custom-domain' ||
			page.url.pathname === '/pricing' ||
			page.url.pathname === '/tools' ||
			page.url.pathname.startsWith('/tools/') ||
			page.url.pathname.startsWith('/compare/')
	);

	// Off-canvas sidebar drawer on small screens (#189). On desktop the sidebar is a
	// static column; below the breakpoint it slides in over a backdrop, opened by the
	// mobile top-bar hamburger and closed on navigate / Escape / backdrop tap.
	let navOpen = $state(false);

	afterNavigate(({ shallow, type }) => {
		if (shallow && type === 'goto') return;

		return (navOpen = false);
	});

	function onKeydown(e: KeyboardEvent) {
		if (e.key === 'Escape') navOpen = false;
	}
	// Visit counts (#731). `counting` is true only in a document whose script is loaded.
	let counting = false;
	onMount(() => {
		counting = mayCount({
			token: data.analyticsToken,
			signedIn: !!data.user,
			path: page.url.pathname,
			origin: location.origin,
			referrer: document.referrer
		});
		if (counting) loadBeacon(document, data.analyticsToken);
	});
	// Leaving the public pages drops the script's document, so it never runs while
	// the address bar shows a private one.
	beforeNavigate((nav) => {
		if (!counting || nav.willUnload || !nav.to || isCountedPath(nav.to.url.pathname)) return;
		nav.cancel();
		location.assign(nav.to.url.href);
	});

	// The installed app's window buttons take the strip's colour (#635).
	onMount(() => watchThemeColor());

	// Lock background scroll while the drawer is open.
	$effect(() => {
		if (browser) document.body.style.overflow = navOpen ? 'hidden' : '';
	});
</script>

<svelte:window onkeydown={onKeydown} />

<svelte:head>
	<meta property="og:image" content="{origin}/og-image.png" />
	<meta name="twitter:image" content="{origin}/og-image.png" />
	{#if indexable}
		<link rel="canonical" href="{origin}{page.url.pathname}" />
		<meta property="og:url" content="{origin}{page.url.pathname}" />
	{/if}
</svelte:head>

<Toaster />
<UpdateBanner />

<!-- The installed app's own title bar (desktop "window controls overlay"): the
     browser's bar is gone and the window buttons sit over this strip, which can
     be dragged to move the window. Hidden everywhere else. On every page, signed
     in or not, or a signed-out window could not be moved. -->
<div class="app-titlebar" aria-hidden="true">
	<span class="mark">
		<svg
			viewBox="0 0 24 24"
			fill="none"
			stroke="#fff"
			stroke-width="2.4"
			stroke-linecap="round"
			stroke-linejoin="round"
		>
			<path d="M3 12h4l2.5-7 5 14 2.5-7H21"></path>
		</svg>
	</span>
	<b>nabz</b>
</div>

{#if user && !publicPage}
	<div class="app-shell" class:nav-open={navOpen}>
		<header class="app-topbar">
			<button
				type="button"
				class="app-burger"
				aria-label="Open menu"
				aria-expanded={navOpen}
				onclick={() => (navOpen = true)}
			>
				<svg
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					stroke-width="2"
					stroke-linecap="round"
				>
					<path d="M3 6h18M3 12h18M3 18h18"></path>
				</svg>
			</button>
			<a class="brand" href={resolve('dashboard')}>
				<span class="mark">
					<svg
						viewBox="0 0 24 24"
						fill="none"
						stroke="#fff"
						stroke-width="2.4"
						stroke-linecap="round"
						stroke-linejoin="round"
					>
						<path d="M3 12h4l2.5-7 5 14 2.5-7H21"></path>
					</svg>
				</span>
				<b>nabz</b>
			</a>
		</header>
		<UserNav {user} isAdmin={data.isAdmin} />
		<button
			type="button"
			class="app-backdrop"
			aria-label="Close menu"
			tabindex="-1"
			onclick={() => (navOpen = false)}
		></button>
		<main class="app-main">
			<div class="stack">
				{@render children?.()}
			</div>
		</main>
	</div>
{:else}
	{@render children?.()}
{/if}
