#!/usr/bin/env bash
# Tests deploy/billing-env-check.sh: Stripe billing is configured all or none
# (#681), and the check never prints a value.
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
CHECK="$HERE/billing-env-check.sh"
fail=0; ran=0

run() { # expected-exit description env...
  local want="$1" what="$2"; shift 2
  local out code
  out="$(env -i PATH="$PATH" "$@" bash "$CHECK" 2>&1)"; code=$?
  ran=$((ran+1))
  if [ "$code" != "$want" ]; then
    echo "FAIL: $what: exit $code, want $want"; echo "$out" | sed 's/^/    /'; fail=1; return
  fi
  for secret in sk_test_SECRETVALUE rk_live_SECRETVALUE whsec_SECRETVALUE; do
    if grep -q "$secret" <<<"$out"; then echo "FAIL: $what: printed a value"; fail=1; return; fi
  done
  echo "ok: $what"
  LAST="$out"
}

ALL=(STRIPE_SECRET_KEY=sk_test_SECRETVALUE STRIPE_WEBHOOK_SECRET=whsec_SECRETVALUE
     STRIPE_PRICE_ID_PRO_MONTHLY=price_m STRIPE_PRICE_ID_PRO_YEARLY=price_y)

run 0 "none set is off" ; grep -q "billing: off" <<<"$LAST" || { echo "FAIL: off not said"; fail=1; }
run 0 "empty values count as unset" STRIPE_SECRET_KEY= STRIPE_WEBHOOK_SECRET=
run 0 "all set is on, in test mode" "${ALL[@]}"; grep -q "on (test mode)" <<<"$LAST" || { echo "FAIL: mode not said"; fail=1; }
run 0 "a live restricted key is live mode" "${ALL[@]}" STRIPE_SECRET_KEY=rk_live_SECRETVALUE
grep -q "on (live mode)" <<<"$LAST" || { echo "FAIL: live not said"; fail=1; }
run 1 "only the key is partial" STRIPE_SECRET_KEY=sk_test_SECRETVALUE
run 1 "three of four is partial" STRIPE_SECRET_KEY=sk_test_SECRETVALUE STRIPE_WEBHOOK_SECRET=whsec_SECRETVALUE STRIPE_PRICE_ID_PRO_MONTHLY=price_m
run 1 "a publishable key is refused" "${ALL[@]}" STRIPE_SECRET_KEY=pk_test_SECRETVALUE
run 1 "a webhook secret that is not whsec_ is refused" "${ALL[@]}" STRIPE_WEBHOOK_SECRET=sk_test_SECRETVALUE
run 1 "a product id instead of a price id is refused" "${ALL[@]}" STRIPE_PRICE_ID_PRO_YEARLY=prod_x

[ "$ran" -eq 9 ] || { echo "FAIL: ran $ran of 9 cases"; fail=1; }
[ "$fail" = 0 ] && echo "billing_env_check_test: all $ran passed" || { echo "billing_env_check_test: FAILED"; exit 1; }
