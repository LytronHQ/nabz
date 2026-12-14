<script lang="ts">
	import LegalPage from '#lib/components/legal/legal-page.svelte';
</script>

<LegalPage title="Privacy Policy" lastUpdated="2026-12-14">
	<h2>Who we are</h2>
	<p>
		nabz ("we", "us") is an uptime-monitoring service run by Lytron Systems Ltd and operated from
		the United Kingdom, reachable at <a href="https://nabz.sh">nabz.sh</a>. This policy explains
		what personal data we collect, why, and your rights over it. Questions:
		<a href="mailto:privacy@nabz.sh">privacy@nabz.sh</a>.
	</p>

	<h2>What we collect</h2>
	<ul>
		<li>
			<strong>Account data</strong> — your email address, and an optional display name and avatar.
		</li>
		<li>
			<strong>Sign-in with GitHub or Google</strong> — only if you choose it. We receive your email address,
			name and profile picture from that provider, and keep your email, which provider you used and your
			account ID there. The name and picture fill in your profile the first time you sign in, and you
			can change them. We do not keep the provider's access token, and we cannot see your password there
			or anything else in that account.
		</li>
		<li>
			<strong>Monitoring configuration</strong> — the URLs, hosts, and settings of the monitors you create,
			your alert channels (e.g. a webhook URL, a Slack/Telegram destination, or a device's push notification
			subscription), and escalation policies.
		</li>
		<li>
			<strong>Monitoring results</strong> — the check results, incidents, and response-time history produced
			by running your monitors.
		</li>
		<li>
			<strong>Anonymous trials</strong> — if you use the "try it without signing up" feature, we
			store the single monitor you create against an opaque session token (no account, no personal
			data) and a one-way hash of your IP address for abuse control. This data is automatically
			deleted after <strong>one hour</strong>.
		</li>
	</ul>

	<h2>Why we process it</h2>
	<p>
		To provide the service: run your monitors, show you their status and history, and send the
		alerts you configure. We process this data to perform our contract with you and, for abuse
		prevention and security, on the basis of our legitimate interests. We do <strong>not</strong>
		sell your data or use it for advertising.
	</p>

	<h2>Where it is processed (sub-processors)</h2>
	<p>
		We host and process data with a small number of providers, chosen for EU data residency where
		possible:
	</p>
	<ul>
		<li>
			<strong>Hetzner</strong> — our servers. Your account data, the datastore, and its processing are
			in Germany. Checks run from probes in Germany and Singapore: a probe in Singapore receives the targets
			of the monitors you run from that region, and the check results it produces.
		</li>
		<li>
			<strong>Cloudflare</strong> — serving and protecting the web application, and backup storage (R2).
		</li>
		<li>
			<strong>MailerSend</strong> — sending transactional and alert email (account verification, password
			resets, and your incident alerts).
		</li>
		<li>
			<strong>Stripe</strong> — only once Pro is on sale, and only if you subscribe. Stripe is the merchant
			of record through Stripe Managed Payments: it takes the payment, is liable for sales tax and VAT,
			issues your invoice, and handles refunds and disputes. It is a separate controller for your payment
			details, which it collects on its own checkout page; we never see them and receive only a subscription
			status and a reference. Until Pro is on sale, no data goes to Stripe.
		</li>
		<li>
			<strong>GitHub and Google</strong> — only if you sign in with one of them. You sign in on their
			page, and they send us the account details listed above.
		</li>
		<li>
			<strong>Your browser's push service</strong> — only if you turn on push notifications. Alerts reach
			your device through the push service its browser uses (Google for Chrome and Android, Apple for
			Safari and iOS, Mozilla for Firefox, Microsoft for Edge on Windows). Each alert is encrypted for
			your device before it leaves our servers, so the push service relays it without being able to read
			it.
		</li>
	</ul>

	<h2>Retention</h2>
	<p>
		Account and monitoring data is kept for as long as your account is active. Raw check results are
		retained for a rolling window and then summarised or removed. Anonymous-trial data is deleted
		within one hour. When you delete your account, we delete your associated data, subject to any
		short-lived backups (below).
	</p>

	<h2>Backups</h2>
	<p>
		We take automatic encrypted backups of the datastore for disaster recovery. Backups are rotated
		and deleted on a schedule, so deleted data may persist briefly in a backup before it ages out.
	</p>

	<h2>Your rights</h2>
	<p>
		If you are in the UK or the EU/EEA (or a comparable jurisdiction) you have the right to access,
		correct, export, or delete your personal data, and to object to or restrict certain processing.
		You can change your email, display name, and password from your account page. To delete your
		account or exercise any other of these rights, contact <a href="mailto:privacy@nabz.sh">
			privacy@nabz.sh
		</a>.
	</p>

	<h2>Cookies</h2>
	<p>
		We use a small number of strictly-necessary cookies: a session cookie to keep you signed in, a
		security cookie for the sign-in flow, and — only if you use the anonymous trial — an encrypted
		session cookie holding the opaque trial token. We do not use advertising or third-party tracking
		cookies.
	</p>

	<h2>Visit statistics</h2>
	<p>
		On our public pages, for visitors who are not signed in, we count visits with Cloudflare Web
		Analytics: which page was opened, which site you came from, and general facts such as country,
		browser and load time. It sets no cookie and does not follow you across sites. It is never
		loaded on status pages, in the signed-in app, or on check-in addresses.
	</p>

	<h2>Changes</h2>
	<p>
		We may update this policy; the "last updated" date above reflects the current version. Material
		changes will be communicated through the service.
	</p>
</LegalPage>
