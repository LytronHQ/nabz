<script lang="ts">
	import PublicStatusPage from '#lib/components/status-pages/public.svelte';

	let { data } = $props();
</script>

<PublicStatusPage page={data.page} noScript />
