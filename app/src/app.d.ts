// See https://kit.svelte.dev/docs/types#app
// for information about these interfaces
declare global {
	namespace App {
		// interface Error {}

		type PocketBase = import('pocketbase').default;
		interface Locals {
			/** Set while rendering a status page: its own theme (#773). */
			pageTheme?: import('#lib/page-theme.js').PageTheme;
			pb?: PocketBase;
			user?: PocketBase['authStore']['record'];
			// Opaque anonymous "try it" session token (#269); '' when signed out and no trial started.
			anonSession?: string;
			getPocketBaseFileUrl: (
				record: { [key: string]: unknown },
				fileName: string
			) => string | undefined;
		}
		// interface PageData {}
		// interface PageState {}
		// interface Platform {}
	}
}

export {};
