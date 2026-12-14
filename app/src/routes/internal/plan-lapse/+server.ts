import { error, type RequestHandler } from '@sveltejs/kit';
import { HEALTH_DEBUG_TOKEN } from '$app/env/private';
import { applyLapses } from '#lib/server/billing/apply.js';
import { pocketbaseStore } from '#lib/server/billing/index.js';
import { hostedPlans } from '#lib/server/plan.js';
import { serviceClient } from '#lib/server/service-pb.js';

// Slows the monitors of accounts whose paid plan ended more than GRACE_DAYS ago
// (#681). Called hourly by the evaluator (evaluator/webbeat.go), never by the
// Worker's Cron Trigger: Cloudflare ran that up to 102 minutes late (#656), and a
// deadline the terms promise must not hang on it. Idempotent, so a missed or
// doubled call changes nothing. The numbers stay in plans.ts, which is why this
// runs here rather than in Go.
export const POST: RequestHandler = async ({ request }) => {
	// Same gate as /internal/liveness: unset is off, a wrong token is a 404.
	const expected = HEALTH_DEBUG_TOKEN;
	if (!expected) throw error(503, 'not configured');
	if (request.headers.get('authorization') !== `Bearer ${expected}`) throw error(404, 'Not found');
	// A self-hosted install has no plans, so nothing ever lapses.
	if (!hostedPlans()) return Response.json({ ok: true, skipped: 'self-hosted' });
	const result = await applyLapses(pocketbaseStore(await serviceClient()));
	if (result.lapsed > 0)
		console.log(`plan lapse: ${result.lapsed} accounts, ${result.slowed} monitors slowed`);
	return Response.json({ ok: true, ...result });
};
