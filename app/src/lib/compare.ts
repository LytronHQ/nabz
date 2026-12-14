// "nabz vs …" pages (#683, #732). Every figure about another product is copied from
// that product's own page, with the URL and the day it was read, and the page shows
// both. Prices and limits change: re-read the sources and update CHECKED_ON before
// editing a number, never from memory. nabz's own figures come from plans.ts.
//
// Positioning (owner, 2026-11-03): lead with open source and price. Confirming an
// outage from several locations is NOT unique to nabz; the hosted products below do
// it too, so these pages never present it as something they lack.

export const CHECKED_ON = '2026-12-14';

export type CompetitorPlan = { name: string; price: string; facts: string[] };

export type Competitor = {
	slug: string;
	name: string;
	/** The page the plan column was copied from, and what to call it. */
	source: { name: string; url: string };
	/** Replace the standard lead and "Where nabz is different" where they would be
	 *  wrong, as for a product that is itself open source. */
	lead?: string;
	different?: string[];
	plans: CompetitorPlan[];
	/** Where they are ahead, stated plainly: a comparison that hides it is an ad. */
	ahead: string[];
	/** What they say about confirming downtime from several locations, with a source. */
	confirmation?: { text: string; url: string };
};

export const COMPETITORS: Competitor[] = [
	{
		slug: 'uptimerobot',
		name: 'UptimeRobot',
		source: {
			name: 'its pricing page (euro prices, as shown from Europe)',
			url: 'https://uptimerobot.com/pricing/'
		},
		plans: [
			{
				name: 'Free',
				price: '$0',
				facts: ['50 monitors', '5-minute checks', 'Basic status pages', 'Only 5 integrations']
			},
			{
				name: 'Solo',
				price: '€13 a month (€12 billed annually)',
				facts: ['10 monitors', '60-second checks', '3 status pages, own domain']
			},
			{
				name: 'Team',
				price: '€46 a month (€39 billed annually)',
				facts: ['100 monitors', '30-second checks', '3 seats', '100 status pages, white-label']
			}
		],
		ahead: [
			'Its Free plan has 50 monitors; nabz Free has 10.',
			'Status pages on your own domain, from its Solo plan; nabz does not offer that yet.',
			'Checks from more locations than nabz, which runs from two zones today.'
		],
		confirmation: {
			text: 'When a check times out or returns an error, other data centers in the same region, including one on a different provider, check it again before we alert you.',
			url: 'https://uptimerobot.com/pricing/'
		}
	},
	{
		slug: 'better-stack',
		name: 'Better Stack',
		source: { name: 'its pricing page', url: 'https://betterstack.com/pricing' },
		plans: [
			{
				name: 'Free',
				price: '$0, for personal projects',
				facts: ['10 monitors and heartbeats', '1 status page', 'Slack and email alerts']
			},
			{
				name: 'Paid',
				price: 'From $29 per responder a month billed annually ($34 monthly)',
				facts: [
					'Additional 50 monitors: $25 a month ($21 billed annually)',
					'Checks as often as every 30 seconds'
				]
			}
		],
		ahead: [
			'Phone-call and SMS alerts (unlimited for a paid responder), which nabz does not have.',
			'Error tracking in the same product (100,000 exceptions a month free).',
			'Checks from at least 4 locations by default; nabz runs from two zones today.'
		],
		confirmation: {
			text: 'By default, every monitor is checked from at least 4 different locations. To prevent false positives, an incident is created only after a check fails from at least 3 locations.',
			url: 'https://betterstack.com/docs/uptime/locations-and-regions/'
		}
	},
	{
		slug: 'uptime-kuma',
		name: 'Uptime Kuma',
		source: {
			name: 'its repository (README and licence)',
			url: 'https://github.com/louislam/uptime-kuma'
		},
		lead: 'Uptime Kuma and nabz are both open source. Uptime Kuma is a tool you run yourself; nabz can be run yourself or used as a hosted service.',
		different: [
			'You do not have to run it: the hosted version watches your services from outside your own infrastructure.',
			'When a check fails because of a problem in nabz\'s own network, it is marked "not counted" and does not lower your uptime.'
		],
		plans: [
			{
				name: 'Self-hosted',
				price: '$0, on your own server',
				facts: [
					'HTTP, TCP, keyword, JSON query, WebSocket, ping, DNS, push, Steam and Docker monitors',
					'20-second intervals',
					'90+ notification services',
					'Multiple status pages',
					'MIT licence'
				]
			}
		],
		ahead: [
			'WebSocket, Docker container and Steam game server monitors, which nabz does not have.',
			'Far more notification services than nabz.',
			'Status pages on your own domain; nabz does not offer that yet.',
			'Simpler to run: one container. nabz is several services and a database.'
		]
	}
];

export const competitorBySlug = (slug: string) => COMPETITORS.find((c) => c.slug === slug);
