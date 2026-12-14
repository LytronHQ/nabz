#!/usr/bin/env bash
# selfhost_test.sh — the public README's single-host install (#734).
#
#   bash deploy/selfhost_test.sh
#
# The README told a stranger that bringing up deploy/pocketbase.yml imports the
# schema and seeds the service accounts (it does neither), and to start the worker
# with `--profile local-cache`, a profile no compose file has. Nobody had followed
# it from a clean clone. This checks the steps it now gives, without Docker
# builds: the README's commands exist, the env file deploy/selfhost.sh writes holds
# real random secrets, a re-run never regenerates them, and the compose file
# resolves from it with no hosted-plan limits.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# Internal keeps the public README in snapshot/; the public tree has it as README.md.
README="$ROOT/snapshot/README.md"
[ -f "$README" ] || README="$ROOT/README.md"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
ran=0

# 1. every compose profile a README names exists in a deploy compose file
profiles="$(cat "$README" "$ROOT/README.md" "$ROOT/deploy/README.md" | grep -oE -- '--profile [A-Za-z0-9_-]+' | awk '{print $2}' | sort -u || true)"
for p in $profiles; do
  grep -qE "profiles: *\[[^]]*['\"]${p}['\"]" "$ROOT"/deploy/*.yml \
    || fail "a README starts compose with --profile $p, which no deploy/*.yml defines"
done
ran=$((ran + 1))

# 2. the README's single-host commands exist
grep -q '^deploy/selfhost.sh up$' "$README" || fail "the public README does not give 'deploy/selfhost.sh up'"
[ -x "$ROOT/deploy/selfhost.sh" ] || fail "deploy/selfhost.sh is missing or not executable"
[ -f "$ROOT/deploy/selfhost.yml" ] || fail "deploy/selfhost.yml is missing"
for cmd in verify compose down; do
  grep -q "deploy/selfhost.sh $cmd" "$README" || continue
  grep -qE "^  $cmd\)" "$ROOT/deploy/selfhost.sh" || fail "the README uses 'selfhost.sh $cmd', which the script lacks"
done
grep -qx 'deploy/selfhost.env' "$ROOT/.gitignore" || fail "deploy/selfhost.env is not gitignored"
ran=$((ran + 1))

# 3. the env file: mode 600, random distinct secrets, no known default
ENVF="$WORK/selfhost.env"
SELFHOST_ENV_FILE="$ENVF" ORIGIN=http://192.0.2.10:3000 "$ROOT/deploy/selfhost.sh" env >/dev/null
[ "$(stat -c %a "$ENVF")" = 600 ] || fail "the env file is mode $(stat -c %a "$ENVF"), not 600"
val() { sed -n "s/^$1=//p" "$ENVF"; }
secrets=(PB_SUPERUSER_PASSWORD WORKER_PB_PASSWORD EVALUATOR_PB_PASSWORD PKCE_FLOW_ENCRYPTION_KEY HEALTH_DEBUG_TOKEN)
seen=""
for k in "${secrets[@]}"; do
  v="$(val "$k")"
  [ "${#v}" -ge 32 ] || fail "$k is ${#v} characters, expected a random 32+"
  case " $seen " in *" $v "*) fail "$k repeats another secret";; esac
  seen="$seen $v"
done
if grep -qiE '=(demo1234|change-me.*|.*not-a-secret|password|secret)$' "$ENVF"; then
  fail "the env file holds a known default value"
fi
[ "$(val ORIGIN)" = http://192.0.2.10:3000 ] || fail "ORIGIN is '$(val ORIGIN)'"
[ "$(val PB_VERSION)" = "$(sed -n 's/^PB_VERSION=//p' "$ROOT/deploy/environments/example.vars")" ] \
  || fail "PB_VERSION is not example.vars'"
ran=$((ran + 1))

# 4. a re-run keeps every value, even with other values in the environment, and
#    adds only what is missing
cp "$ENVF" "$WORK/first"
SELFHOST_ENV_FILE="$ENVF" ORIGIN=https://other.example "$ROOT/deploy/selfhost.sh" env >/dev/null
cmp -s "$ENVF" "$WORK/first" || { diff "$WORK/first" "$ENVF" >&2 || true; fail "a second run changed the env file"; }
grep -v '^HEALTH_DEBUG_TOKEN=' "$WORK/first" >"$ENVF"
SELFHOST_ENV_FILE="$ENVF" "$ROOT/deploy/selfhost.sh" env >/dev/null
[ -n "$(val HEALTH_DEBUG_TOKEN)" ] || fail "a missing key was not added on re-run"
[ "$(grep -v '^HEALTH_DEBUG_TOKEN=' "$ENVF")" = "$(grep -v '^HEALTH_DEBUG_TOKEN=' "$WORK/first")" ] \
  || fail "adding a missing key changed the others"
ran=$((ran + 1))

# 5. the seed sets the same users.listRule as every real environment
# shellcheck disable=SC1003 # a literal backslash, deleted by tr
rule() { grep -m1 -oE 'id = @request.auth.id \|\| @request.auth.collectionName = \\?"service_accounts\\?"' "$1" | tr -d '\\'; }
[ -n "$(rule "$ROOT/deploy/setup-pocketbase.sh")" ] || fail "no users.listRule found in setup-pocketbase.sh"
[ "$(rule "$ROOT/deploy/selfhost.sh")" = "$(rule "$ROOT/deploy/setup-pocketbase.sh")" ] \
  || fail "selfhost.sh sets a different users.listRule than setup-pocketbase.sh"
ran=$((ran + 1))

# 6. the compose file: no hosted plans, refuses to run without the env file,
#    resolves with it
grep -qE '^\s+HOSTED_PLANS:' "$ROOT/deploy/selfhost.yml" && fail "selfhost.yml sets HOSTED_PLANS (#694 limits)"
if ! docker compose version >/dev/null 2>&1; then
  echo "selfhost_test: docker compose is not installed; the compose checks did not run" >&2
  exit 2
fi
( cd "$WORK" && env -i PATH="$PATH" HOME="$HOME" docker compose -f "$ROOT/deploy/selfhost.yml" config >/dev/null 2>&1 ) \
  && fail "selfhost.yml resolves without an env file (empty credentials)"
cfg="$(cd "$WORK" && env -i PATH="$PATH" HOME="$HOME" docker compose --env-file "$ENVF" -f "$ROOT/deploy/selfhost.yml" config --format json)" \
  || fail "selfhost.yml does not resolve with the generated env file"
for s in pocketbase worker evaluator web; do
  jq -e --arg s "$s" '.services[$s]' >/dev/null <<<"$cfg" || fail "selfhost.yml has no $s service"
done
[ "$(jq -r '.services.web.build.args.ORIGIN' <<<"$cfg")" = http://192.0.2.10:3000 ] || fail "the web is not built for ORIGIN"
[ "$(jq -r '.services.worker.environment.PB_ADMIN_PASSWORD' <<<"$cfg")" = "$(val WORKER_PB_PASSWORD)" ] \
  || fail "the worker does not log in with the generated password"
[ "$(jq -r '.services.pocketbase.ports[0].host_ip' <<<"$cfg")" = 127.0.0.1 ] || fail "PocketBase is published beyond loopback"
ran=$((ran + 1))

# 7. what the web and evaluator get follows the env file as it is NOW: the README
#    says to change ORIGIN there, and COOKIE_SECURE stayed at the first run's value
#    (sign-in over the new http address then failed without a word)
resolved() { SELFHOST_ENV_FILE="$1" env -u ORIGIN -u COOKIE_SECURE "$ROOT/deploy/selfhost.sh" compose config --format json; }
cookie() { resolved "$1" | jq -r '.services.web.environment.COOKIE_SECURE'; }
[ "$(cookie "$ENVF")" = false ] || fail "plain-http ORIGIN, but the web gets COOKIE_SECURE=$(cookie "$ENVF")"
sed 's|^ORIGIN=.*|ORIGIN=https://status.example|' "$ENVF" >"$WORK/changed.env"
[ "$(cookie "$WORK/changed.env")" = true ] || fail "ORIGIN changed to https in the env file, but COOKIE_SECURE is not true"
sed 's|^ORIGIN=.*|ORIGIN=http://192.0.2.10:3000|' "$WORK/changed.env" >"$WORK/back.env"
[ "$(cookie "$WORK/back.env")" = false ] || fail "ORIGIN changed back to http, but COOKIE_SECURE is not false"
[ "$(resolved "$ENVF" | jq -r '.services.evaluator.environment.SMTP_PORT')" = 587 ] || fail "SMTP_HOST alone leaves the evaluator without a port"
# The only word an operator gets about a silent zone (#749).
echo 'OPS_WEBHOOK_URL=https://ops.example/hook' | cat "$ENVF" - >"$WORK/ops.env"
[ "$(resolved "$WORK/ops.env" | jq -r '.services.evaluator.environment.OPS_WEBHOOK_URL')" = https://ops.example/hook ] \
  || fail "OPS_WEBHOOK_URL in the env file does not reach the evaluator"
ran=$((ran + 1))

# 8. a value on the command line does not change an existing install: say so
out="$(SELFHOST_ENV_FILE="$ENVF" ORIGIN=https://other.example "$ROOT/deploy/selfhost.sh" env 2>&1)"
grep -q 'ignored' <<<"$out" || fail "a different ORIGIN on the command line was dropped without a word"
ran=$((ran + 1))

# 9. the closing message does not claim there is no SMTP when there is
note="$(sed -n '/^mail_note() {/,/^}/p' "$ROOT/deploy/selfhost.sh")"
[ -n "$note" ] || fail "mail_note not found in selfhost.sh"
grep -q 'No SMTP set' <<<"$(SMTP_HOST='' bash -c "$note; mail_note")" || fail "without SMTP the message does not say so"
grep -q 'No SMTP set' <<<"$(SMTP_HOST=mail.example bash -c "$note; mail_note")" && fail "with SMTP the message says there is none"
ran=$((ran + 1))

# 10. the several-hosts scripts fetch the ops scripts before using them: on a
#     fresh clone deploy/.ops/ is empty and hardening was skipped with exit 0
checked=0
for f in "$ROOT"/deploy/setup-*.sh; do
  use="$(grep -nE '^[^#]*deploy/\.ops/' "$f" | head -1 | cut -d: -f1)"
  [ -n "$use" ] || continue
  fetch="$(grep -nE '^bash "\$APP_DIR/deploy/ops-fetch\.sh"' "$f" | head -1 | cut -d: -f1)"
  [ -n "$fetch" ] && [ "$fetch" -lt "$use" ] || fail "${f##*/} uses deploy/.ops/ without fetching it first"
  checked=$((checked + 1))
done
[ "$checked" -ge 4 ] || fail "only $checked setup scripts checked"
ran=$((ran + 1))

[ "$ran" = 10 ] || fail "only $ran of 10 checks ran"
echo "selfhost_test: ok ($ran checks)"
