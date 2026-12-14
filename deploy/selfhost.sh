#!/usr/bin/env bash
#
# selfhost.sh — run nabz on ONE Linux host with Docker, as an ordinary user in
# the docker group (#734). No root, no apt, no systemd.
#
#   deploy/selfhost.sh up              # first run: generate secrets, build, seed, start
#   deploy/selfhost.sh verify <email>  # mark an account's email verified (no SMTP needed)
#   deploy/selfhost.sh down            # stop everything; the data volume stays
#   deploy/selfhost.sh compose <args>  # docker compose on this stack (ps, logs -f, ...)
#   deploy/selfhost.sh env             # only write the env file
#
# First run, optionally:  ORIGIN=https://status.example.com WEB_PORT=3000 \
#                         ADMIN_EMAILS=you@example.com deploy/selfhost.sh up
#
# Before this, the public README's "minimum install" said bringing up
# deploy/pocketbase.yml imports the schema and seeds the service accounts. It does
# neither: that is deploy/setup-pocketbase.sh, a root bootstrap for a bare
# Ubuntu host of the hosted fleet (apt, ufw, fstab, a systemd timer). A stranger
# following the README got an empty PocketBase that no role could log in to.
#
# The secrets live in deploy/selfhost.env (0600, gitignored), generated on the
# first run and NEVER regenerated: a second run reads them back, adds only keys
# that are missing, and re-applies the same seed, so it is safe to repeat after a
# `git pull`. There are no default passwords anywhere: the demo users with a
# password written in this repo reached production once (#667).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ENV_FILE="${SELFHOST_ENV_FILE:-$ROOT/deploy/selfhost.env}"
COMPOSE_FILE="$ROOT/deploy/selfhost.yml"

die() { echo "selfhost: $*" >&2; exit 1; }

# 48 hex characters from the kernel's CSPRNG. od, not `tr </dev/urandom | head`:
# under pipefail that pipe fails at random on SIGPIPE.
rand() { od -An -tx1 -N24 /dev/urandom | tr -d ' \n'; }

# env_get KEY — the literal value from the env file (last one wins). The file is
# read as data, never sourced, so a value is never run as shell code.
env_get() { sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1; }

# --- the env file ------------------------------------------------------------
# env_add KEY VALUE — append KEY only if the file does not have it yet.
env_add() { grep -q "^$1=" "$ENV_FILE" || printf '%s=%s\n' "$1" "$2" >>"$ENV_FILE"; }

init_env() {
  local fresh=0
  if [ ! -f "$ENV_FILE" ]; then
    fresh=1
    ( umask 077; cat >"$ENV_FILE" <<'HEAD'
# nabz single-host install — written by deploy/selfhost.sh. Keep it private.
# Values are literal (no quotes, no spaces around =). Edit, then re-run
# `deploy/selfhost.sh up`; the secrets below are never regenerated.
# Optional, add here: SMTP_HOST/SMTP_PORT/SMTP_USERNAME/SMTP_PASSWORD/SMTP_FROM
# (alert email, plus PocketBase's verification and reset mail),
# ALLOW_PRIVATE_TARGETS=true (check hosts on your own network),
# OAUTH_GITHUB_CLIENT_ID/_SECRET, OAUTH_GOOGLE_CLIENT_ID/_SECRET,
# OPS_WEBHOOK_URL (told when a zone stops reporting; a private address also
# needs ALLOW_PRIVATE_TARGETS=true).
HEAD
    )
  fi
  chmod 600 "$ENV_FILE"

  local web_port origin
  web_port="$(env_get WEB_PORT)"; web_port="${web_port:-${WEB_PORT:-3000}}"
  origin="$(env_get ORIGIN)"; origin="${origin:-${ORIGIN:-http://localhost:$web_port}}"
  origin="${origin%/}"

  local key
  for key in ORIGIN WEB_PORT PB_PORT; do
    if [ -n "${!key:-}" ] && [ -n "$(env_get "$key")" ] && [ "${!key}" != "$(env_get "$key")" ]; then
      echo "   note: $key=${!key} from the command line is ignored: $ENV_FILE has $(env_get "$key"). Edit that file, then run up again." >&2
    fi
  done

  env_add COMPOSE_PROJECT_NAME "${COMPOSE_PROJECT_NAME:-nabz}"
  # The URL people open. Sign-in POSTs from any other origin fail SvelteKit's
  # CSRF check, so put the real one here (behind TLS: https://your.host).
  env_add ORIGIN "$origin"
  env_add WEB_PORT "$web_port"
  env_add WEB_BIND "${WEB_BIND:-0.0.0.0}"
  env_add PB_PORT "${PB_PORT:-8090}"
  env_add REGION_NAME "${REGION_NAME:-local}"
  env_add ADMIN_EMAILS "${ADMIN_EMAILS:-}"
  env_add PB_VERSION "$(sed -n 's/^PB_VERSION=//p' "$ROOT/deploy/environments/example.vars" | tr -d "\"' ")"
  env_add PB_SUPERUSER_EMAIL admin@nabz.local
  env_add PB_SUPERUSER_PASSWORD "$(rand)"
  env_add WORKER_PB_USERNAME worker@nabz.local
  env_add WORKER_PB_PASSWORD "$(rand)"
  env_add EVALUATOR_PB_USERNAME evaluator@nabz.local
  env_add EVALUATOR_PB_PASSWORD "$(rand)"
  env_add PKCE_FLOW_ENCRYPTION_KEY "$(rand)"
  env_add HEALTH_DEBUG_TOKEN "$(rand)"
  # Web Push. Minted once: a new pair orphans every subscribed device (#602).
  if ! grep -q '^VAPID_PUBLIC_KEY=' "$ENV_FILE"; then
    if command -v openssl >/dev/null 2>&1; then
      "$ROOT/deploy/vapid-keys.sh" >>"$ENV_FILE"
    else
      echo "   no openssl: push notifications stay off (add VAPID keys later with deploy/vapid-keys.sh)"
    fi
  fi

  local k
  for k in PB_SUPERUSER_PASSWORD WORKER_PB_PASSWORD EVALUATOR_PB_PASSWORD PKCE_FLOW_ENCRYPTION_KEY ORIGIN; do
    [ -n "$(env_get "$k")" ] || die "$k is empty in $ENV_FILE"
  done
  if [ "$fresh" = 1 ]; then echo "==> wrote $ENV_FILE (new secrets, mode 600)"
  else echo "==> using $ENV_FILE (existing secrets kept)"; fi
}

# Every KEY=VALUE of the file into this process's environment, literally. Compose
# lets the shell environment win over --env-file, so exporting the file is what
# makes the file the one source: a stray ORIGIN in the caller's shell must not
# build a web that rejects every sign-in.
load_env() {
  local k v
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in '' | '#'*) continue ;; esac
    k="${line%%=*}" v="${line#*=}"
    [[ "$k" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || continue
    export "$k=$v"
  done <"$ENV_FILE"
  # Derived on every run, never stored: kept from the first run it outlived a
  # changed ORIGIN, and sign-in over the new http address failed silently (#734).
  export COOKIE_SECURE=false
  case "${ORIGIN:-}" in https://*) COOKIE_SECURE=true ;; esac
  export BUILD_VERSION BUILD_COMMIT PB_ARCH
  BUILD_VERSION="$(tr -d ' \n' <"$ROOT/VERSION" 2>/dev/null || echo dev)"
  BUILD_COMMIT="$(git -C "$ROOT" rev-parse --short HEAD 2>/dev/null || echo unknown)"
  case "$(uname -m)" in
    x86_64 | amd64) PB_ARCH=amd64 ;;
    aarch64 | arm64) PB_ARCH=arm64 ;;
    *) die "no PocketBase build for $(uname -m)" ;;
  esac
}

dc() { docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" "$@"; }

need() {
  local c
  for c in docker curl jq; do command -v "$c" >/dev/null 2>&1 || die "$c is required"; done
  docker compose version >/dev/null 2>&1 || die "the Docker Compose plugin (docker compose) is required"
  docker info >/dev/null 2>&1 || die "cannot talk to Docker: is it running, and are you in the docker group?"
}

wait_http() { # url label tries
  local _
  printf '   waiting for %s ' "$2"
  for _ in $(seq 1 "$3"); do
    if curl -fsS -o /dev/null --max-time 5 "$1" 2>/dev/null; then echo ok; return 0; fi
    printf .; sleep 2
  done
  echo " timed out"; return 1
}

# --- PocketBase seed -----------------------------------------------------------
# What setup-pocketbase.sh does for the hosted fleet, minus the host work (apt,
# ufw, volumes, systemd). The steps that touch the database files are the shared
# deploy/pb-db-steps.sh; the mail templates and OAuth are pb-mail.sh/pb-oauth.sh.

# pb_call METHOD PATH [BODY-ON-STDIN] — prints "<http code> <body file>".
pb_call() {
  local out code
  out="$(mktemp)"
  code="$(curl -sS -o "$out" -w '%{http_code}' "$PB_BASE$2" -X "$1" \
    -H "Authorization: $TOKEN" -H 'Content-Type: application/json' --data-binary @-)"
  echo "$code $out"
}

seed_service_account() { # email password role
  local res code out
  # The password reaches jq through its environment, never argv (ps shows argv).
  res="$(SA_PASS="$2" jq -nc --arg e "$1" --arg r "$3" \
    '{email:$e,password:$ENV.SA_PASS,passwordConfirm:$ENV.SA_PASS,role:$r,verified:true,emailVisibility:false}' \
    | pb_call POST /api/collections/service_accounts/records)"
  code="${res%% *}" out="${res#* }"
  # A 400 is "already exists" only when the email is what PocketBase refuses;
  # any other 400 is a bad request and must stop the run, not read as success.
  if [ "$code" = 200 ]; then
    echo "   created the $3 service account ($1)"
  elif [ "$code" = 400 ] && [ "$(jq -r '.data.email.code // empty' "$out")" = validation_not_unique ]; then
    echo "   the $3 service account exists ($1)"
  else
    die "creating the $3 service account got HTTP $code: $(cat "$out")"
  fi
  rm -f "$out"
  # Exists is not enough: the role logs in with the password in the env file.
  curl -fsS -o /dev/null "$PB_BASE/api/collections/service_accounts/auth-with-password" \
    -H 'Content-Type: application/json' --data-binary @- \
    <<<"$(SA_PASS="$2" jq -nc --arg i "$1" '{identity:$i,password:$ENV.SA_PASS}')" \
    || die "the $3 service account ($1) does not accept the password in $ENV_FILE"
}

seed_pocketbase() {
  PB_BASE="http://127.0.0.1:${PB_PORT}"
  pb_exec() { docker exec "$(dc ps -q pocketbase)" "$@"; }
  pb_stop() { dc stop pocketbase >/dev/null; }
  pb_start() {
    dc start pocketbase >/dev/null
    wait_http "$PB_BASE/api/health" "PocketBase" 60 || die "PocketBase did not come back"
  }
  pb_run_offline() { # entry args… (-T and </dev/null: never swallow our stdin, #586)
    local entry="$1"; shift
    dc run -T --rm --no-deps --entrypoint "$entry" pocketbase "$@" </dev/null
  }
  # shellcheck source=pb-db-steps.sh
  . "$ROOT/deploy/pb-db-steps.sh"
  pb_ensure_superuser || die "could not set the PocketBase superuser"

  TOKEN="$(curl -fsS "$PB_BASE/api/collections/_superusers/auth-with-password" \
    -H 'Content-Type: application/json' --data-binary @- \
    <<<"$(jq -nc --arg i "$PB_SUPERUSER_EMAIL" '{identity:$i,password:$ENV.PB_SUPERUSER_PASSWORD}')" | jq -r '.token // empty')"
  [ -n "$TOKEN" ] || die "superuser login failed"

  local res code out
  echo "==> importing infrastructure/pb_schema.json (additive)"
  res="$(jq -c '{deleteMissing:false, collections:.}' "$ROOT/infrastructure/pb_schema.json" \
    | pb_call PUT /api/collections/import)"
  code="${res%% *}" out="${res#* }"
  [ "$code" = 204 ] || [ "$code" = 200 ] || die "schema import got HTTP $code: $(cat "$out")"
  rm -f "$out"

  echo "==> service accounts"
  seed_service_account "$WORKER_PB_USERNAME" "$WORKER_PB_PASSWORD" worker
  seed_service_account "$EVALUATOR_PB_USERNAME" "$EVALUATOR_PB_PASSWORD" evaluator

  # users is PocketBase's built-in collection, outside pb_schema.json: the rule
  # that lets the web's service account count users (/admin/usage, #246).
  echo "==> users.listRule"
  res="$(jq -nc '{listRule:"id = @request.auth.id || @request.auth.collectionName = \"service_accounts\""}' \
    | pb_call PATCH /api/collections/users)"
  code="${res%% *}" out="${res#* }"
  [ "$code" = 200 ] || die "users.listRule got HTTP $code: $(cat "$out")"
  rm -f "$out"

  # appURL is what the account emails link to; logs at warn, or the request log
  # outgrows the data (#331). PocketBase's SMTP only when SMTP_HOST is set.
  echo "==> settings (app URL, log level$([ -n "${SMTP_HOST:-}" ] && echo ', SMTP'))"
  res="$(jq -nc --arg url "$ORIGIN" --arg host "${SMTP_HOST:-}" --arg port "${SMTP_PORT:-587}" \
    --arg user "${SMTP_USERNAME:-}" --arg from "${SMTP_FROM:-}" '
      {meta: ({appName:"nabz", appURL:$url, senderName:"nabz"}
              + (if $from == "" then {} else {senderAddress:$from} end)),
       logs: {minLevel: 4}}
      + (if $host == "" then {} else
          {smtp: {enabled:true, host:$host, port:($port|tonumber), username:$user,
                  password:($ENV.SMTP_PASSWORD // ""), authMethod:"PLAIN", tls:($port == "465")}} end)' \
    | pb_call PATCH /api/settings)"
  code="${res%% *}" out="${res#* }"
  [ "$code" = 200 ] || die "settings got HTTP $code: $(cat "$out")"
  rm -f "$out"

  # A label for the one zone this host checks from (#311); the zone itself comes
  # from the worker's heartbeats.
  echo "==> zone label ($REGION_NAME)"
  local found
  found="$(curl -fsS -G "$PB_BASE/api/collections/zones/records" -H "Authorization: $TOKEN" \
    --data-urlencode "filter=code=\"$REGION_NAME\"" --data 'perPage=1&skipTotal=true' | jq -r '.items[0].id // empty')"
  if [ -n "$found" ]; then
    echo "   present"
  else
    res="$(jq -nc --arg c "$REGION_NAME" \
      '{code:$c, group_code:$c, group_name:"This server", display_name:($c|ascii_upcase[0:1] + $c[1:]), enabled:true, sort_order:10}' \
      | pb_call POST /api/collections/zones/records)"
    code="${res%% *}" out="${res#* }"
    [ "$code" = 200 ] || die "zone label got HTTP $code: $(cat "$out")"
    rm -f "$out"
    echo "   added"
  fi

  echo "==> users mail templates"
  # shellcheck source=pb-mail.sh
  . "$ROOT/deploy/pb-mail.sh"
  pb_apply_users_mail "$PB_BASE" "$TOKEN"
  echo "==> users.oauth2"
  # shellcheck source=pb-oauth.sh
  . "$ROOT/deploy/pb-oauth.sh"
  pb_apply_oauth2 "$PB_BASE" "$TOKEN"
}

superuser_token() {
  curl -fsS "http://127.0.0.1:${PB_PORT}/api/collections/_superusers/auth-with-password" \
    -H 'Content-Type: application/json' --data-binary @- \
    <<<"$(jq -nc --arg i "$PB_SUPERUSER_EMAIL" '{identity:$i,password:$ENV.PB_SUPERUSER_PASSWORD}')" | jq -r '.token // empty'
}

mail_note() {
  if [ -n "${SMTP_HOST:-}" ]; then
    echo "(A verification email goes to the address you sign up with.)"
  else
    echo "(No SMTP set, so no verification email is sent; the account works
              unverified. To mark it verified: deploy/selfhost.sh verify <email>)"
  fi
}

# --- commands -------------------------------------------------------------------
cmd_up() {
  need
  init_env
  load_env
  echo "==> PocketBase $PB_VERSION (project $COMPOSE_PROJECT_NAME)"
  # The env file keeps the version of the first run: a `git pull` must not upgrade
  # a database unasked. Say so, or the install stays behind without a word.
  local pinned
  pinned="$(sed -n 's/^PB_VERSION=//p' "$ROOT/deploy/environments/example.vars" | tr -d "\"' ")"
  [ "$pinned" = "$PB_VERSION" ] || echo "   note: this release is tested with PocketBase $pinned; to move to it, back up, set PB_VERSION in $ENV_FILE and run up again"
  dc up -d --build pocketbase
  wait_http "http://127.0.0.1:${PB_PORT}/api/health" "PocketBase on 127.0.0.1:${PB_PORT}" 60 \
    || die "PocketBase did not answer; see: deploy/selfhost.sh compose logs pocketbase"
  seed_pocketbase
  echo "==> building and starting the worker, evaluator and web"
  dc up -d --build
  wait_http "http://127.0.0.1:${WEB_PORT}/signin" "the web on port ${WEB_PORT}" 90 \
    || die "the web did not answer; see: deploy/selfhost.sh compose logs web"
  cat <<EOF

nabz is running.
  Open        $ORIGIN/signup and create your account, then add a monitor.
              $(mail_note)
  Admin page  /admin/usage for verified addresses in ADMIN_EMAILS ($ENV_FILE).
  PocketBase  admin UI on 127.0.0.1:${PB_PORT}/_/ (from elsewhere:
              ssh -L ${PB_PORT}:127.0.0.1:${PB_PORT} <this host>); superuser
              ${PB_SUPERUSER_EMAIL}, password PB_SUPERUSER_PASSWORD in the env file.
  Status      deploy/selfhost.sh compose ps
EOF
}

cmd_verify() {
  local email="${1:-}" id code
  [ -n "$email" ] || die "usage: $0 verify <email>"
  need
  [ -f "$ENV_FILE" ] || die "no $ENV_FILE yet: run '$0 up' first"
  load_env
  TOKEN="$(superuser_token)"
  [ -n "$TOKEN" ] || die "superuser login failed: is the stack up?"
  id="$(curl -fsS -G "http://127.0.0.1:${PB_PORT}/api/collections/users/records" -H "Authorization: $TOKEN" \
    --data-urlencode "filter=email=\"$email\"" --data 'perPage=1&skipTotal=true' | jq -r '.items[0].id // empty')"
  [ -n "$id" ] || die "no account with the email $email"
  code="$(curl -sS -o /dev/null -w '%{http_code}' "http://127.0.0.1:${PB_PORT}/api/collections/users/records/$id" \
    -X PATCH -H "Authorization: $TOKEN" -H 'Content-Type: application/json' --data '{"verified":true}')"
  [ "$code" = 200 ] || die "marking $email verified got HTTP $code"
  echo "$email is verified"
}

case "${1:-up}" in
  up) cmd_up ;;
  verify) shift; cmd_verify "$@" ;;
  down) need; [ -f "$ENV_FILE" ] || die "no $ENV_FILE"; load_env; dc down ;;
  compose) shift; [ -f "$ENV_FILE" ] || die "no $ENV_FILE"; load_env; dc "$@" ;;
  env) init_env ;;
  *) echo "usage: $0 [up | verify <email> | down | compose <args> | env]" >&2; exit 2 ;;
esac
