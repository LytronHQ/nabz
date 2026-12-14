// A status page's own theme (#773). It is written into the document on the server:
// the same page was light on nabz.sh, from the signed-in viewer's saved theme, and
// dark on the customer's domain, which only had the device setting.

export type PageTheme = 'auto' | 'light' | 'dark';

export const pageTheme = (raw: unknown): PageTheme =>
	raw === 'light' || raw === 'dark' ? raw : 'auto';

/**
 * Mark the root element of a status page. `data-page-theme` tells app.html's
 * script to leave the viewer's saved theme and accent alone. Without a theme (any
 * other page) the document is returned as it was.
 */
export function pageThemeHtml(html: string, theme: PageTheme | undefined): string {
	if (!theme) return html;
	const forced =
		theme === 'auto' ? '' : ` data-theme="${theme}"${theme === 'dark' ? ' class="dark"' : ''}`;
	return html.replace('<html lang="en"', `<html lang="en" data-page-theme${forced}`);
}
