# nabz — multi-zone uptime monitoring

Know when your site or service is down, checked from as many places as you run it
in, and give your users a status page. Open source under the [AGPL-3.0](LICENSE):
run it yourself with no plan limits, or use the hosted [nabz.sh](https://nabz.sh)
(free for 10 monitors checked every 5 minutes; Pro, at $9 a month, is
not on sale yet, see [pricing](https://nabz.sh/pricing)). More in [License & hosting](#license--hosting).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/dashboard-dark.png">
  <img alt="The nabz dashboard: four monitors up, with 24-hour uptime, latency and recent response times" src="docs/screenshots/dashboard-light.png">
</picture>

## What you get

- **Monitors** for websites, ping, TCP ports, DNS records, and cron jobs or other heartbeats.
- **Alerts** by email, webhook, Slack, Discord, Telegram, PagerDuty or push notification, with escalation when nobody reacts.
- **Warnings before a certificate or domain expires.**
- **Status pages** to share with your users, with 30 days of history and recent incidents.
- **Incident history** for each monitor, and for websites the response time by phase (DNS, connect, TLS, first byte).
- **Several zones**: put workers in different places and a monitor is marked down when the zones agree. A zone that goes silent shows in the health endpoint and can call a public webhook of yours (`OPS_WEBHOOK_URL`).

| One monitor | A public status page |
|---|---|
| ![A monitor page: uptime, response time, certificate expiry and response time by phase](docs/screenshots/monitor.png) | ![A public status page with four services and 30 days of uptime bars](docs/screenshots/status-page.png) |

The screenshots show a one-zone install with demo data.

## Architecture

```mermaid
graph LR
  UI[SvelteKit UI · Cloudflare Workers] --> PB[(PocketBase)]
  W[worker · per zone] --> PB
  EV[evaluator · central] --> PB
```

- **worker** (one or more per zone, on any hosts): keeps its share of the zone's schedule in memory, runs each check as it falls due, writes a `checks` row, reschedules. Workers in a zone split the monitors between them by a roster derived from their own heartbeats in PocketBase — no queue, no coordinator, no state on the box. One of them publishes `zone_stats` (queue depth, schedule lag, heartbeat).
- **evaluator** (exactly one, central, independent of the zones): reads recent `checks`, runs N-of-M **consensus** → writes `monitors.status`, opens/resolves `incidents`, sends **alerts**, runs the **dead-man's switch**, builds **rollups**, and purges old `checks`.
- **PocketBase** holds everything (monitors, checks, rollups, incidents, alert_channels, zone_stats, users, scoped service accounts). The worker/evaluator authenticate as **least-privilege service accounts**, not superusers.

See [`docs/architecture-decisions.md`](docs/architecture-decisions.md) for why the system is shaped the way it is.

## Tech stack

| Layer | Tech |
|---|---|
| UI | SvelteKit (Cloudflare Workers) |
| Backend | Go — `worker`, `evaluator`, shared `corelib` |
| Data / auth | PocketBase (v0.23+) |
| Scheduling | In-process, per worker (no queue) |

## Running locally

Local VMs, per-role compose, node hardening: [`deploy/README.md`](deploy/README.md).
For a real install see **Running it yourself** below. The PocketBase schema
([`infrastructure/pb_schema.json`](infrastructure/pb_schema.json)) is imported by
`deploy/selfhost.sh` or `deploy/setup-pocketbase.sh`; tightening a constraint in it is a data migration
([`docs/schema-constraints.md`](docs/schema-constraints.md)).

### Repo layout

- `worker/` — per-zone checker (in-process scheduling → writes `checks`)
- `evaluator/` — central consensus/status, incidents, alerts, rollups + retention
- `corelib/` — shared Go (PocketBase client, health surface, models)
- `app/` — SvelteKit UI
- `deploy/` — per-role compose + setup/orchestration scripts
- `infrastructure/pb_schema.json` — PocketBase collections
- `benchmarks/pbbench/` — load-test tool behind the capacity numbers
- `docs/` — [architecture decisions](docs/architecture-decisions.md), the
  [design system](docs/design-system.md), [scaling](docs/scaling.md),
  [schema constraints](docs/schema-constraints.md), and the measured
  [capacity](docs/pocketbase-capacity.md) / [storage](docs/pocketbase-storage.md) ceilings

## Running it yourself

### On one host

All four roles on one Linux machine with Docker. You need Docker with the Compose
plugin, `git`, `curl` and `jq` (and `openssl` for push notifications), and a user
that can run `docker` without sudo. The first run builds the images, which takes
a few minutes.

```bash
git clone https://github.com/LytronHQ/nabz.git
cd nabz
deploy/selfhost.sh up
```

Then open http://localhost:3000/signup, create your account and add a monitor.
It is checked within its interval, and its status changes from pending to up.

[`deploy/selfhost.sh`](deploy/selfhost.sh) does the whole bootstrap: on the first
run it writes random secrets (the PocketBase superuser, a service account for the
worker and one for the evaluator, the web's keys) to `deploy/selfhost.env`
(mode 600, ignored by git), then starts PocketBase, imports
[`infrastructure/pb_schema.json`](infrastructure/pb_schema.json), creates the
superuser and the service accounts, applies PocketBase's settings, and starts the
evaluator, one worker and the web from [`deploy/selfhost.yml`](deploy/selfhost.yml).
There are no default passwords and no plan limits. Re-running it, for example
after a `git pull`, keeps the secrets and the data and rebuilds what changed.
PocketBase stays on the version of the first run; `up` tells you when the release
expects a newer one.

- **Who can sign up.** Sign-up is open: anyone who can reach the web can create an
  account. Keep it on a private network, or put your own access control in front,
  if that is not what you want.

- **Another address.** The web only accepts sign-ins from the URL it was built
  for. To serve it from somewhere other than http://localhost:3000, set it on the
  first run: `ORIGIN=https://status.example.com deploy/selfhost.sh up`. To change
  it later, edit `ORIGIN` in `deploy/selfhost.env` and run `up` again (a value on
  the command line does not override the file). Over https put a TLS terminator
  (Caddy, nginx) in front of port 3000. A plain-http address other than localhost
  also works.
- **Other ports, or a second stack.** `WEB_PORT`, `PB_PORT` and
  `COMPOSE_PROJECT_NAME`, set on the first run like `ORIGIN`, are kept in the
  env file.
- **Email.** Without SMTP no mail is sent: accounts work unverified, and
  `deploy/selfhost.sh verify you@example.com` marks one verified. Add `SMTP_HOST`,
  `SMTP_PORT`, `SMTP_USERNAME`, `SMTP_PASSWORD` and `SMTP_FROM` to the env file
  for alert email and account mail. `SMTP_PORT` is 587 (STARTTLS) unless set; 465
  (TLS from the start) works too. The admin page `/admin/usage` is for verified
  addresses listed in `ADMIN_EMAILS`.
- **Your own network.** Checks of private and loopback addresses are refused
  unless the env file has `ALLOW_PRIVATE_TARGETS=true`.
- **Day to day.** `deploy/selfhost.sh compose ps` (or `logs -f`, any compose
  command) on this stack; `deploy/selfhost.sh down` stops it and keeps the data.
  The PocketBase admin UI listens on 127.0.0.1:8090 only; reach it with
  `ssh -L 8090:127.0.0.1:8090 <host>`.

One zone cannot confirm an outage from a second place: a failed check from it
counts on its own. Zones are workers with different `REGION_NAME` values, see
below.

### Across several hosts

Four roles, each a compose file in [`deploy/`](deploy/). They can share a host or
sit on separate ones; the only hard requirement is that the workers and the
evaluator can reach PocketBase.

| Role | Compose file | What it is |
|---|---|---|
| **pocketbase** | [`deploy/pocketbase.yml`](deploy/pocketbase.yml) | The datastore, and the only stateful piece. Holds monitors, checks, incidents, rollups. |
| **worker** | [`deploy/worker.yml`](deploy/worker.yml) | One or more per zone — they split that zone's monitors between them, scheduling in-process. Stateless. |
| **evaluator** | [`deploy/central.yml`](deploy/central.yml) | Exactly one. Consensus and status, incidents, alerting, rollups, retention. |
| **web** | [`deploy/web.yml`](deploy/web.yml) | The SvelteKit UI and API. |

Each role reads an env file. Copy the matching `*.env.example`, fill it in, and
point compose at it:

```bash
cp deploy/worker.env.example /etc/monitors/worker.env
$EDITOR /etc/monitors/worker.env
docker compose --env-file /etc/monitors/worker.env -f deploy/worker.yml up -d --build
```

Bringing up `deploy/pocketbase.yml` starts an empty PocketBase: it does not import
the schema or create any account. On a fresh Ubuntu or Debian host,
[`deploy/setup-pocketbase.sh`](deploy/setup-pocketbase.sh) (as root) installs
Docker, starts PocketBase and does the seeding from `pocketbase.env`: the
superuser, the schema import, the service accounts and the settings. The
[`deploy/setup-*.sh`](deploy/) scripts bootstrap a bare host — Docker, the code,
the env file, hardening — and then hand off to compose.

### What each role needs

Every role authenticates to PocketBase with a **scoped service account**, not a
superuser: `PB_URL`, `PB_AUTH_COLLECTION` (`service_accounts`), `PB_ADMIN_USERNAME`,
`PB_ADMIN_PASSWORD`. The PocketBase bootstrap creates those accounts.

- **pocketbase** ([`pocketbase.env.example`](deploy/pocketbase.env.example)) — the
  superuser to seed with, the pinned `PB_VERSION`, where `pb_data` lives
  (`PB_DATA_DEVICE` / `PB_DATA_MOUNT`), optional SMTP for verification and reset
  mail, and optional S3-compatible backups (`PB_BACKUP_S3_*`, `PB_BACKUP_CRON`).
  `PB_LOGS_MIN_LEVEL` matters more than it looks: at the default, PocketBase writes
  a row per API request and the log database outgrows the real data.
- **worker** ([`worker.env.example`](deploy/worker.env.example)) — `REGION_NAME` is
  the zone this worker checks for, and it is the shard key written to every check
  row, so treat it as immutable. `WORKER_CONCURRENCY` is how many checks one worker
  runs at once (default 8) — the cheapest way to add capacity. A zone may also hold
  several workers, on this host (`WORKER_REPLICAS`) or others; they split its
  monitors between them, and `WORKER_ID` must be stable and unique because it
  decides which share each one takes.
- **evaluator** ([`evaluator.env.example`](deploy/evaluator.env.example)) — SMTP for
  alert email, an optional `OPS_WEBHOOK_URL`, `DEADMAN_SECONDS` (how long a zone may
  be silent before it is treated as dead) and `CERT_EXPIRY_WARN_DAYS`.
- **web** ([`web.env.example`](deploy/web.env.example)) — `ORIGIN` must match the URL
  you serve from, `PKCE_FLOW_ENCRYPTION_KEY` is a random secret, and `ADMIN_EMAILS`
  is the allowlist that gates the admin usage page.

`HEALTH_DEBUG_TOKEN` is shared by every role. Without it the health endpoints
return a minimal public body; with it they return scrubbed per-item detail. See
**Health endpoints** in [`deploy/README.md`](deploy/README.md).

Two zones is where the design starts paying off — a single zone cannot form
consensus, so every blip looks like an outage. Zones are just workers with
different `REGION_NAME` values.

### Scaling and hardening

- Capacity for a busy zone, and how several workers split one zone between them:
  [`docs/scaling.md`](docs/scaling.md).
- Node hardening (firewall, key-only SSH, unattended upgrades) is in
  `deploy/.ops/server.sh harden`, applied by the setup scripts.
- Backups, WAL checkpointing and bounded vacuuming:
  [`deploy/pocketbase/README.md`](deploy/pocketbase/README.md).
- Measured limits before you plan capacity:
  [capacity](docs/pocketbase-capacity.md) and [storage](docs/pocketbase-storage.md).

### Deploying to cloud hosts

[`deploy/`](deploy/) also carries the scripts behind the hosted deployment —
provisioning, a private network, a tunnel so the datastore has no public port, and
per-role setup over SSH. They are opinionated about one particular stack and are
included because they are the real thing rather than an illustration; nothing in
the product requires them. `deploy/README.md` describes what they do.

## Testing & coverage

- **App** (SvelteKit): `vitest` unit tests — `cd app && npm test` (or `npm run test:unit` for units only).
- **Go** (`corelib` / `worker` / `evaluator`): `go test ./...` in each module.

**CI** ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) runs both suites with coverage on every PR, and on every push to `main` whose exact tree a PR run has not already passed — a failing test fails the build, and the per-suite coverage lands in the run's job summary. Print the same numbers locally with `./scripts/coverage.sh`.

Coverage is reported per module by that workflow; the app figure is unit-test coverage of `src/`, and is honest-over-aspirational — most server/route + SSR paths are exercised by integration and manual dev verification rather than vitest units, so the headline is deliberately low rather than inflated.

## License & hosting

**Open source under the [GNU AGPL-3.0](LICENSE).** Run it yourself, read it, change
it, deploy it for your own use — the whole system is here, including the
provisioning that stands a fleet up from nothing.

AGPL rather than MIT for one specific reason: this is software people run *as a
service*. Under AGPL section 13, anyone who offers a modified version to users over
a network has to offer those users its source. That keeps improvements to a hosted
fork available to the people using it, which a permissive licence does not.

Practically, for the common cases:

- **Self-hosting for yourself or your company** — no obligation beyond keeping the
  licence and notices. You are a user, not a distributor.
- **Modifying it and offering it to others as a service** — your modifications have
  to be offered to those users under the AGPL too.
- **Vendoring parts of it into a proprietary product** — AGPL is copyleft, so this
  is the case it deliberately does not allow.

**Hosted at [nabz.sh](https://nabz.sh)** for people who would rather not run it: the
same software, operated for you, on a Free plan, with a paid Pro plan not on sale yet
([pricing](https://nabz.sh/pricing)). Running it yourself costs nothing and has no
plan limits — the hosted offering sells the operating, not the features.
