# Setup

How qitt is wired on the machine that runs it. Anything with a name, hostname, id, or token lives
under `~/.config/qitt/` and is never committed.

## Project roots

`bin/install-agents` installs the qitt and worker T3 project roots. Register them as T3 projects
once (`qitt`, `qitt workers`) and put the workers project id in `~/.config/qitt/context.md`.

Each root is assembled from the core in `agents/` and the input sources you enable: their charter
sections and the tools they deny. Without `~/.config/qitt/input-sources.txt`, the installer
enables `slack` and `jira`. [input-sources.md](input-sources.md) says how to choose the sources
and add your own. Set `QITT_SLACK_MCP_SERVER` when running it if your Slack MCP server is not
named `slack-cli` (see [input-sources/slack/README.md](../input-sources/slack/README.md)).

Each root holds one `AGENTS.md`, the instruction file coding agents read. The installer writes
`~/.config/qitt/context.md` into it, under **Local context**, so the file is mode 600 and imports
nothing. **Re-run `bin/install-agents` after editing `context.md`**; threads started afterwards
see the new version. `QITT_CONTEXT=<path>` installs another file (for tests). If the file is
missing, the installer warns and leaves the section empty, and the charters fall back: workers
read `~/.config/qitt/context.md` themselves, and qitt stays in shadow mode.

Next to it the installer writes a `CLAUDE.md` that only imports it (`@AGENTS.md`). Claude Code
reads an `AGENTS.md` by itself only when it finds no `CLAUDE.md` in the root or above it, and it
then also loads every `AGENTS.md` above the root. So without that file, an `AGENTS.md` in the
home directory would be added to every thread, and a `CLAUDE.md` above the root (which is what
`~/.claude/CLAUDE.md` is when Claude Code runs with another config directory) would keep the
charter from loading at all. Other agents ignore the file.

The deny lists are under `.claude/`, which only Claude Code reads: see
[architecture.md](architecture.md#what-the-installer-assembles) before running the threads on
another agent.

## The qitt thread

Launch a thread in the qitt project, pin it, and have it create its own intake tasks (a webhook
task binds to the thread that creates it): `schedule_task` with `{"type": "webhook"}`, one per
source, each with its source's prompt: `input-sources/slack/intake.md` and
`input-sources/jira/intake.md`.
Saved-for-later items come from the Slack bridge, in the same Slack batches (see below); there is
no separate task.

The ticket sweep is a fixed-time task, also created by the qitt thread: weekday mornings, prompt
from `input-sources/jira/sweep.md`. It catches playbook tickets the JIRA intake never sees (tickets
assigned to someone else).

Without T3 Connect, `schedule_task` returns no webhook URL. The local route is
`/api/hooks/<url-encoded task id>/<webhook token>`; the token is in T3's state database
(`scheduled_tasks.webhook_token`). Store each URL in `~/.config/qitt/secrets/` (mode 600).

## Intake endpoint

JIRA events reach T3 through a webhook relay you run or subscribe to (anything that can POST JSON
to a URL, ideally signing each delivery with HMAC), and the hook filter on this machine.

- `bin/qitt-filter` keeps `filter/hook-filter.mjs` running on port 3780 (`QITT_FILTER_PORT`);
  call `qitt-filter ensure` from `~/.profile` so it comes back after a restart.
- The filter forwards only `POST|PUT|PATCH /api/hooks/*` to T3 and answers `GET /healthz`;
  everything else is 404. It dedupes deliveries by the delivery id header (or the body's `id`)
  for an hour, since T3 only dedupes deliveries from its own relay.
- When the secret file exists, every delivery must carry the relay's signature: the signature
  header is `sha256=` + hex HMAC-SHA256 of `<timestamp>.<delivery id>.<body>` with that secret,
  and the timestamp (Unix seconds or milliseconds, or an ISO date) must be under
  `maxSkewSeconds` old. Configure the relay to sign with the same secret. Header names and the
  secret file are set in `~/.config/qitt/filter.json` (below). T3's own webhook signature check
  can't be used: it signs the body alone.
- The Slack bridge posts to T3 directly on localhost, not through the filter, so the filter's
  port only serves the relay.

### Exposing the endpoint

Make only the filter's port reachable from the relay, never T3's own port: the filter is what
limits outside callers to `/api/hooks/*`. How depends on the host (a port share, a tunnel, a
reverse proxy). If the external URL changes, update the webhook URLs in `~/.config/qitt/secrets/`
and the relay's subscription.

## Slack bridge

`bin/qitt-bridge` keeps `input-sources/slack/bridge/slack-bridge.mjs` running under a restart
loop; `~/.profile` calls `qitt-bridge ensure`. After an update that moves the bridge's folder,
run `bin/qitt-bridge` (after `npm ci` in the new folder): it stops the bridge started from the
old path and starts the new one. The bridge reads `~/.config/qitt/bridge.json` and the two
Slack tokens in `~/.config/qitt/secrets/`, and posts batches to T3 on localhost (not through
the filter). It also polls the owner's saved-for-later items (needs `search:read` on the user token)
and sends new saves and removals as events in the same batches. Details in
[input-sources/slack/bridge/README.md](../input-sources/slack/bridge/README.md).

## Pausing qitt

Snooze the qitt thread in T3 Code to pause qitt, for a vacation or a quiet week: until a date to
come back on its own, or with no wake time to come back by hand. Needs `pause` in `filter.json`
(below).

- **What pauses.** The hook filter reads the thread from T3 every `pollSeconds` and writes
  `~/.local/state/qitt/pause.json`. While paused, the filter answers deliveries with 202 without
  forwarding them (so the relay does not retry), the Slack bridge does not connect to Slack, and
  the sweep prompt skips its run. Nothing is queued: what arrives during a pause is dropped.
- **What resumes.** The wake time passing, unsnoozing the thread, or writing in it. Removing
  `pause` from `filter.json` and restarting the filter resumes too. After a pause the bridge starts
  fresh from the resume time: search, the reconciler and saved-for-later skip what came in while
  paused, so qitt is not handed the whole pause in one batch.
- **Worker reports.** A worker that finishes during a pause sends its report to qitt, and T3 wakes
  a snoozed thread for that. qitt stays paused anyway (the filter logs it) until you write in the
  thread or snooze and unsnooze it again.
- **Why snooze and not settle.** T3 un-settles a thread on every message, the intake deliveries
  included, and settling unpins it. A snoozed thread keeps its pin and is not woken by scheduled
  tasks.
- **T3 access.** The filter runs `t3 auth session issue --scope orchestration:read` for an
  hour-long token, renews it before it expires, and reads
  `/api/orchestration/threads/<id>/bounded`, T3's internal HTTP API. If that read fails (after a
  T3 update, for example), the pause state stays as it was and the filter logs the error once.
- **Status.** `bin/qitt-filter status` prints the pause state; transitions are in
  `~/.local/state/qitt/logs/hook-filter.log`.
- **Deliveries in flight.** A delivery that arrives before the filter notices the snooze (up to
  `pollSeconds`) still runs a turn. The sweep reads `pause.json` itself, so updating the sweep
  task's prompt from `input-sources/jira/sweep.md` is part of turning this on.

## Configuration

Start from `config/example/`. Nothing here is committed.

| File | What |
| --- | --- |
| `~/.config/qitt/context.md` | Written into both charters by `bin/install-agents` (re-run it after editing): who the owner is (name, first name, timezone, ids), T3 project and thread ids, peer environments, user groups, support channels, systems owned, priority requesters, out-of-scope requests, ticket playbooks, bots, remind-only topics, and a **Workers** section (evidence sources, dashboards, voice rules, sign-in helpers, what needs the laptop). |
| `~/.config/qitt/input-sources.txt` | Optional: the sources `bin/install-agents` enables, one name per line. Without it, `slack` and `jira`. |
| `~/.config/qitt/input-sources/` | Optional: sources of your own, one folder each, found before the ones in the repo. See [input-sources.md](input-sources.md). |
| `~/.config/qitt/bridge.json` | Slack bridge config. Keys in [input-sources/slack/bridge/README.md](../input-sources/slack/bridge/README.md#local-files), including `timezone` and `timezoneLabel`. |
| `~/.config/qitt/filter.json` | Optional hook filter config; every key has a default (below). |
| `~/.config/qitt/secrets/` | Slack tokens, webhook URLs, the relay's HMAC secret, cookie jars (mode 600). |

`filter.json` keys:

- `secretFile` (default `~/.config/qitt/secrets/relay-hmac-secret`): the HMAC secret,
  comma-separated to rotate. With the default, signatures are required only when the file exists;
  a `secretFile` set explicitly must exist, or the filter does not start.
- `signatureHeader` (default `X-Signature`), `timestampHeader` (default `X-Timestamp`),
  `deliveryIdHeader` (default `X-Delivery-Id`): the header names your relay sends.
- `maxSkewSeconds` (default `300`): how old a delivery's timestamp may be.
- `pause` (default off): `{"threadId": "<qitt thread id>"}` turns on [pausing](#pausing-qitt).
  Optional keys: `pollSeconds` (default `120`, at least `30`), `t3Bin` (default
  `~/.t3/runtime/source/active/t3`, the T3 CLI) and `t3BaseDir` (default `~/.t3`).

The timezone appears twice: `timezone` in `bridge.json` sets the times on Slack events, and the
`Timezone` line in `context.md` tells the agents which zone and label to write. Keep them the
same. Both default to the system timezone.

## Body shapes

- **Slack** (bridge): `{"id": "<batch id>", "count": n, "window": "<label>", "events": [...],
  "digest": "<text>"}`. The prompt reads only `digest`, the batch rendered as compact text (see
  [input-sources/slack/bridge/README.md](../input-sources/slack/bridge/README.md#body)).
- **JIRA** (relay): an envelope `{"id", "source", "type", "action", "received_at", "payload"}`,
  where `payload` is the JIRA webhook body. If your relay sends another shape, adapt
  `input-sources/jira/intake.md`.
