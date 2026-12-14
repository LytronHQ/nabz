#!/usr/bin/env bash
# Tests deploy/stripe-audit.mjs (#681) against the e2e fixture's fake Stripe: a
# correct account passes, and each broken piece of the setup fails the audit for
# the right reason. Never talks to the real Stripe.
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
AUDIT="$HERE/stripe-audit.mjs"
WORK="$(mktemp -d)"
fail=0; ran=0

port="$(node -e 'const s=require("net").createServer().listen(0,()=>{console.log(s.address().port);s.close()})')"
PORT="$port" TCP_PORT=0 node "$ROOT/e2e/fixture/server.mjs" >"$WORK/fixture.log" 2>&1 &
FIXTURE_PID=$!
cleanup() { kill "$FIXTURE_PID"; wait "$FIXTURE_PID" 2>/dev/null; rm -rf "$WORK"; }
trap cleanup EXIT
FAKE="http://127.0.0.1:$port/stripe"
for _ in $(seq 1 50); do
  curl -sf -o /dev/null "http://127.0.0.1:$port/status/200" && break
  sleep 0.1
done
curl -sf -o /dev/null "http://127.0.0.1:$port/status/200" || { echo "FAIL: the fixture did not start"; cat "$WORK/fixture.log"; exit 1; }

account() { curl -sf -o /dev/null -X POST "$FAKE/test/account" -d "$1" || { echo "FAIL: /test/account $1"; fail=1; }; }

GOOD=(STRIPE_SECRET_KEY=rk_test_e2e STRIPE_PRICE_ID_PRO_MONTHLY=price_e2e_monthly
      STRIPE_PRICE_ID_PRO_YEARLY=price_e2e_yearly STRIPE_API_BASE="$FAKE")

run() { # expected-exit description must-contain env...
  local want="$1" what="$2" needle="$3"; shift 3
  local out code
  out="$(env -i PATH="$PATH" "$@" node "$AUDIT" 2>&1)"; code=$?
  ran=$((ran+1))
  if [ "$code" != "$want" ] || ! grep -qF -- "$needle" <<<"$out"; then
    echo "FAIL: $what: exit $code (want $want), looked for: $needle"; sed 's/^/    /' <<<"$out"; fail=1; return
  fi
  if grep -q "rk_test_e2e\|sk_test_SECRET\|sk_live_SECRET" <<<"$out"; then
    echo "FAIL: $what: printed the key"; fail=1; return
  fi
  echo "ok: $what"
}

# Cannot audit: exit 2, before any request.
run 2 "nothing set" "STRIPE_SECRET_KEY, STRIPE_PRICE_ID_PRO_MONTHLY, STRIPE_PRICE_ID_PRO_YEARLY not set"
run 2 "a live key is refused" "not a test-mode key" "${GOOD[@]}" STRIPE_SECRET_KEY=sk_live_SECRET
run 2 "a wrong key says so" "answered 401" "${GOOD[@]}" STRIPE_SECRET_KEY=sk_test_SECRET
run 2 "Stripe unreachable" "cannot audit" "${GOOD[@]}" STRIPE_API_BASE="http://127.0.0.1:1"

# A correct account: every check runs and passes. The count proves none was skipped.
run 0 "a correct account passes" "20/20 checks passed" "${GOOD[@]}"

account '{"prices":{"price_e2e_monthly":{"tax_behavior":"exclusive"}}}'
run 1 "a tax-exclusive price fails" "FAIL price price_e2e_monthly includes tax — tax_behavior exclusive" "${GOOD[@]}"
account '{"reset":true,"prices":{"price_e2e_yearly":{"recurring":{"interval":"month","interval_count":1}}}}'
run 1 "a yearly price that recurs monthly fails" "FAIL price price_e2e_yearly recurs every year" "${GOOD[@]}"
account '{"reset":true,"product":{"tax_code":null}}'
run 1 "a product without a tax code fails" "FAIL price price_e2e_monthly's product has a tax code" "${GOOD[@]}"
run 1 "an unknown price fails" "FAIL price price_nope exists" "${GOOD[@]}" STRIPE_PRICE_ID_PRO_YEARLY=price_nope
account '{"reset":true,"managedPayments":false}'
run 1 "a session that reads back without Managed Payments fails" "FAIL the session read back has managed_payments.enabled = true" "${GOOD[@]}"
account '{"reset":true,"webhook":null}'
run 1 "no webhook endpoint fails" "FAIL a webhook endpoint for https://nabz.sh/api/billing/webhook exists" "${GOOD[@]}"
account '{"reset":true,"webhook":{"enabled_events":["checkout.session.completed","invoice.paid"]}}'
run 1 "a webhook missing events names them" "missing customer.subscription.created, customer.subscription.updated, customer.subscription.deleted, invoice.payment_failed, charge.refunded" "${GOOD[@]}"
account '{"reset":true,"webhook":{"enabled_events":["*"]}}'
run 0 "a webhook on every event (*) passes" "20/20 checks passed" "${GOOD[@]}"
account '{"reset":true,"webhook":{"api_version":"2024-06-20"}}'
run 1 "a webhook on a pre-basil API version fails" "FAIL its events use API version 2025-03-31 or later" "${GOOD[@]}"
account '{"reset":true,"webhook":{"status":"disabled"}}'
run 1 "a disabled webhook fails" "FAIL it is enabled" "${GOOD[@]}"
run 1 "a webhook for another URL is not ours" "FAIL a webhook endpoint for https://staging.example/api/billing/webhook exists" "${GOOD[@]}" STRIPE_WEBHOOK_URL=https://staging.example/api/billing/webhook
account '{"reset":true,"portal":{"features":{"invoice_history":{"enabled":true},"subscription_cancel":{"enabled":true,"mode":"immediately"}}}}'
run 1 "a portal that cancels immediately fails" "FAIL the portal lets people cancel at the end of the period" "${GOOD[@]}"
account '{"reset":true}'

# The audit's event list is the app's.
app_events="$(sed -n "/^export const HANDLED_EVENTS = \[/,/\]/p" "$ROOT/app/src/lib/server/billing/apply.ts" | grep -oE "'[a-z_.]+'" | sort)"
audit_events="$(sed -n "/^const HANDLED_EVENTS = \[/,/\]/p" "$AUDIT" | grep -oE "'[a-z_.]+'" | sort)"
ran=$((ran+1))
if [ -n "$app_events" ] && [ "$app_events" = "$audit_events" ]; then echo "ok: the audit checks the events the app handles"
else echo "FAIL: event lists differ"; diff <(echo "$app_events") <(echo "$audit_events"); fail=1; fi
# And its API version is the app's.
ran=$((ran+1))
v_app="$(grep -oE "STRIPE_API_VERSION = '[^']+'" "$ROOT/app/src/lib/server/billing/stripe.ts" | cut -d"'" -f2)"
v_audit="$(grep -oE "^const API_VERSION = '[^']+'" "$AUDIT" | cut -d"'" -f2)"
if [ -n "$v_app" ] && [ "$v_app" = "$v_audit" ]; then echo "ok: the audit uses the app's Stripe API version"
else echo "FAIL: API version $v_audit, app $v_app"; fail=1; fi

[ "$ran" -eq 19 ] || { echo "FAIL: ran $ran checks, expected 19"; fail=1; }
[ "$fail" = 0 ] && echo "all $ran stripe-audit checks passed"
exit "$fail"
