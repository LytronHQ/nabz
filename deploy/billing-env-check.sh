#!/usr/bin/env bash
#
# billing-env-check.sh — Stripe billing (#681) is configured all or none.
#
# The web reads four STRIPE_* values. With none, billing is off and nothing about
# the deployment changes. With all four, it is on. With some, the web would run
# with billing silently off, or worse, take a payment it cannot confirm (a key
# without the webhook secret): so a deploy with some of them fails here, before
# anything is deployed. Reads the values from the environment and prints names
# only, never a value.
#
#   STRIPE_SECRET_KEY=… STRIPE_WEBHOOK_SECRET=… … deploy/billing-env-check.sh
#
# Exit 0: all set or none set (prints which). Exit 1: some set.
set -euo pipefail

VARS=(STRIPE_SECRET_KEY STRIPE_WEBHOOK_SECRET STRIPE_PRICE_ID_PRO_MONTHLY STRIPE_PRICE_ID_PRO_YEARLY)
set_=(); unset_=()
for v in "${VARS[@]}"; do
  if [ -n "${!v:-}" ]; then set_+=("$v"); else unset_+=("$v"); fi
done

if [ "${#set_[@]}" -eq 0 ]; then
  echo "billing: off (no STRIPE_* values set)"
  exit 0
fi
if [ "${#unset_[@]}" -gt 0 ]; then
  echo "billing: PARTLY configured. Set: ${set_[*]}. Missing: ${unset_[*]}." >&2
  echo "Set all four (docs/stripe-setup.md) or none." >&2
  exit 1
fi

# A live key in an environment that is not production, or the reverse, is a
# mistake worth stopping on. Only the prefix is read.
case "${STRIPE_SECRET_KEY}" in
  sk_live_*|rk_live_*) mode=live ;;
  sk_test_*|rk_test_*) mode=test ;;
  *) echo "billing: STRIPE_SECRET_KEY does not look like a Stripe key (sk_/rk_, test or live)." >&2; exit 1 ;;
esac
case "${STRIPE_WEBHOOK_SECRET}" in
  whsec_*) ;;
  *) echo "billing: STRIPE_WEBHOOK_SECRET does not look like a webhook signing secret (whsec_…)." >&2; exit 1 ;;
esac
for v in STRIPE_PRICE_ID_PRO_MONTHLY STRIPE_PRICE_ID_PRO_YEARLY; do
  case "${!v}" in
    price_*) ;;
    *) echo "billing: $v does not look like a Price ID (price_…)." >&2; exit 1 ;;
  esac
done
echo "billing: on ($mode mode)"
