import { describe, expect, it } from 'vitest';
import { hostnameError, normalizeHostname } from './custom-domain.js';

describe('a custom domain (#765)', () => {
	it('reads what people paste as a hostname', () => {
		expect(normalizeHostname(' HTTPS://Status.Example.com./x?y ')).toBe('status.example.com');
		expect(normalizeHostname('status.bücher.example:443')).toBe('status.xn--bcher-kva.example');
		expect(normalizeHostname('a@status.example.com')).toBe('');
		expect(normalizeHostname('two words')).toBe('');
	});

	it('accepts a subdomain of someone else', () => {
		for (const host of [
			'status.example.com',
			'a.b.example.co.uk',
			'status.xn--bcher-kva.example'
		]) {
			expect(hostnameError(host), host).toBeNull();
		}
	});

	// The router treats a host as a customer's only when this accepts it, so every
	// name the app itself answers on must be refused.
	it('refuses our own names, addresses, apex domains and local names', () => {
		for (const host of [
			'nabz.sh',
			'www.nabz.sh',
			'pb.staging.nabz.sh',
			'nabz-staging.lytron-systems-ltd.workers.dev',
			'localhost',
			'web',
			'127.0.0.1',
			'192.168.1.20',
			'[::1]',
			'example.com',
			'status.printer.local',
			'-a.example.com',
			'a_b.example.com'
		]) {
			expect(hostnameError(host), host).not.toBeNull();
		}
	});
});
