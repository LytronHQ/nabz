import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/svelte';
import Form from './components/status-pages/form.svelte';

const values = { title: '', slug: '', description: '', monitors: [], theme: 'auto' };

// With no monitors the submit button is disabled; this line is the way out of it.
describe('the status page form with no monitors', () => {
	it('links to adding one', () => {
		const { getByRole } = render(Form, { values, monitors: [], origin: 'https://nabz.sh' });
		expect(getByRole('link', { name: 'Add one first' }).getAttribute('href')).toBe('/monitors/new');
	});
});
