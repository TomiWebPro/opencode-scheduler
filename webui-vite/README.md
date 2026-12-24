# Scheduler WebUI — Vite port

Vite + React + TypeScript port of the existing scheduler web UI
(`../webui.py`, the `PAGE` string served on `127.0.0.1:8788`).

## Isolation (production core untouched)

- This app is **frontend-only**. It never reads or writes `scheduler.db`,
  never imports `scheduler.py`, and does not modify `webui.py`,
  `scheduler_console.py`, or `console_assets/`.
- In dev it proxies `/api/*` to the already-running production backend
  (`http://127.0.0.1:8788`, see `vite.config.ts`). All scheduler mutations
  still go through the existing `webui.py` endpoints
  (`POST /api/add`, `POST /api/jobs/<name>/<enable|disable|run-now|remove>`).
- The production daemon (`scheduler.py daemon`), `webui.py` (8788), and the
  Tailscale console (`scheduler_console.py`, 8789) keep running unchanged.
  This Vite app is not wired into any systemd unit.

## Run

```bash
cd ~/opencode-scheduler/webui-vite
npm install
npm run dev        # http://127.0.0.1:5174  (5173 is taken by qwen-portal)
npm run build      # typecheck + production build into dist/
npm run preview    # serve dist/ on 5174 with the same /api proxy
```

Requires the production `webui.py` to be up for data (it already is via
`opencode-scheduler-webui.service`); the proxy targets it.

## Parity with webui.py PAGE

Views: Tasks, Live Agents, Run History, Activity. Modals: New Task
(cron/interval/one-shot, backend-aware auto-approve label), job detail
(prompt/verifier/last runs), run report. Polling: jobs + agents every 3s,
clock every 1s — same cadence and dark theme as the original.

One intentional fix vs. the original: `showRuns()` in `webui.py` clicked
nav index 1 (Agents) by mistake; the Vite port switches to Run History.

## Golden (visual regression) tests

`scripts/golden.mjs` screenshots every view and modal in headless Chrome
against deterministic fixtures (mocked `/api/*`, frozen clock, fixed
1280×900 viewport, `Europe/Berlin`) and pixel-diffs them against
`goldens/*.png` (pixelmatch, threshold 0.1, max 0.5% differing pixels):

```bash
npm run test:golden              # compare (CI); diffs land in goldens/.actual/
npm run test:golden -- --update  # bless current rendering as new goldens
```

Fixtures deliberately include long job names, unbroken tokens, unicode
and empty/failed states so text wrapping/overflow regressions are caught.

Text rendering: Inter + JetBrains Mono are bundled via `@fontsource/*`
(no CDN); figures use `tabular-nums`; `pre`/names wrap long tokens;
schedules/datetimes and table headers stay on one line; the header clock
is time-only with a stable width. Design pass v2 (2026-12-14) evolves the
palette to lifted panels (`#121826`/`#1a2236`) with brighter text
(`--txt #f3f6fc`, secondary `#c6cede`, dim `#a9b4c9` ≈ 8.5:1 on panels),
vivid status accents, `color-scheme: dark`, and a refined Inter type
scale (tighter heading tracking, larger stat numerals).

## Tailscale deployment

Live at **https://automation.tail7a6374.ts.net:8444/** (Tailscale Serve,
tailnet-only — not Funnel), fronting the Vite preview build:

- systemd user unit `opencode-scheduler-webui-vite.service` serves
  `dist/` on `127.0.0.1:5174` (loopback; same `/api` → 8788 proxy).
- `tailscale serve --https=8444 http://127.0.0.1:5174` (8443 remains the
  existing `scheduler_console.py` console; both are untouched).
- `vite.config.ts` allows exactly the tailnet hostname in
  `preview.allowedHosts` / `server.allowedHosts`.

After code changes: `npm run build && systemctl --user restart opencode-scheduler-webui-vite.service`.

Security note: unlike the 8443 console (owner-hash check), the 8788
`webui.py` backend has no app-level auth, so anyone on the tailnet who
can reach :8444 can create/run/delete jobs through this UI. Keep the
tailnet membership tight, or put auth in front of :8444 if that changes.

## Loops view + graph sidecar

Improved from the Codex-built console version (Dec 11 session:
`scheduler-console-preview.html` + `scheduler_console.py`/`console_assets`
Loops view, which linearizes cycles as a step flow / canvas graph). The
Vite version covers **all** workflows and draws true circular relay-loop
rings with curved, status-colored SVG arrows (SUCCESS/FAILURE/ALWAYS),
simple chains as step flows, and branching graphs as layered SVG — with
state badges (Running/Due/Scheduled/Paused/Waiting/Done/Archived),
running/next-eligible summaries, edge-condition lists, and click-through
to the job detail modal.

`webui.py` (8788) exposes no link data, so a tiny read-only sidecar
(`graph-api.py`, systemd user unit `opencode-scheduler-webui-graph`)
serves `GET /api/graph` (jobs + `job_links` + loop groups) from
`scheduler.db` opened `mode=ro` on `127.0.0.1:8790`. Vite proxies
`/api/graph` there (regex route ahead of the generic `/api` → 8788);
nothing writes to the DB and the daemon/core is untouched.

Agent output panes segment the cleaned text by shape: markdown prose
(GFM tables, bold/italic, links; strong heading hierarchy — ruled H1/H2,
accent eyebrow H3s — via `react-markdown` + remark-gfm, raw HTML escaped)
reflows as prose, while numbered-source dumps (`35: code`), grep dumps
(path header with dim dir / bright basename + `Line N:` entries), diff
hunks, and fenced blocks render as small mono code blocks with muted
number gutters, horizontal scrolling, and per-line syntax coloring
(keywords/strings/numbers/types/comments). Inline file paths render as
accent path chips. Copy output still copies the full cleaned text.

Each loop header/rail item shows its power state — **ON** (a node is
running or every node is enabled), **OFF** (no node enabled), or
**PARTIAL** (some enabled) — with the enabled-node count. The **Time**
page is the time portal: a live clock with the next cron firing, a
24-hour Gantt timeline of runs (bars span start→finish per job, colored
OK/failed/running, click through to the report; fed by the sidecar's
read-only `/api/timeline`), merged upcoming firings for both proper cron jobs and every-interval
jobs (`@every 2h` etc., stepped on the backend `next_run_at` grid), and
the schedule table with backend next-run plus next-5 occurrences computed
client-side with scheduler-identical semantics (`src/cron.ts`). Paused
jobs are listed (greyed) but never appear as upcoming firings.

Loop power (Turn on/off in the Loops header) goes through the sidecar's
`/api/loops/power`: turning on parks non-root `@once` nodes
(`next_run_at = now + 315360000`, the scheduler's own creation horizon),
enables every member via the CLI, and fires only the root(s) — the chain
then hands off via `trigger_dependents`. Turning off disables every
member and flips done nodes to pending (still disabled) so the trigger
cannot re-arm them; a running node finishes its current run first.

Model is always visible (job-detail header row; short name in Tasks rows)
and selectable as a provider-grouped dropdown in New Task and in the job
**Configure** form (backend/model/timeout/prompt — the fields
`scheduler.py configure` supports), backed by the sidecar's `/api/models`
(opencode catalog + configured default + in-use models, cached) and
`/api/configure` (validated `configure` / `models --default` CLI calls;
unknown models, archived jobs, and running jobs are refused).

**Projects** are a backend concept in the sidecar registry
(`projects.json`: ordered prefix rules + per-job overrides; unclassified
names fall back to a derived first-segment project). Every job is
assigned exactly one project by the backend (`GET /api/projects`); the
header toolbar filters all views to one project, and the **Projects**
page groups every job by project with a per-job project dropdown
(Auto = name rule, otherwise a manual override saved immediately via
`POST /api/projects/assign`) and per-project Shutdown/Enable buttons
(bulk `disable`/`enable` through the scheduler CLI, with a confirm
modal; done one-shots are skipped on enable). The **Configure** page is
project administration only (registry table with prefixes/counts, a
New-project form via `POST /api/projects/create`, View-tasks jump, bulk
Shutdown, plus derived-bucket and override queues with per-job
Enable/Disable/ArchiveUnarchive buttons) — there is deliberately no bulk
enable in the UI; everyday per-task actions stay in Tasks, whose rows now
show each job's project label. Projects themselves can be archived and
unarchived (Configure → Archive/Unarchive, `POST /api/projects/archive`);
archiving is organizational only — the project leaves the filter and
dropdowns, its jobs keep their filing and state — and is refused (409)
while the project still has enabled jobs: shutdown first, then archive. The job modal's last-10-runs is a clickable table
(Started/Result/Duration/Check). Tasks hide archived jobs — Paused and
Archived are distinct states (archived jobs stay visible, dimmed, in loop
diagrams where they are structural).

## Daemon worker pool + deferral visibility

The **Live Agents** page now exposes a **Daemon worker pool** panel and the
Tasks page shows a live worker-pool strip (busy/total slots, free slots,
deferred count, poll interval). `/api/daemon` (sidecar, loopback 8790) reports
the daemon process, CLI worker limit, persisted runtime override
(`scheduler.py set-workers N` → `settings.daemon_workers`), busy count, and the
deferred queue; `POST /api/daemon/workers` validates `1–100`, persists the
setting via the scheduler CLI, and the daemon applies it on its next poll
without a restart. If more jobs are due than there are free slots, each due job
gets `deferred_since` / `deferred_reason=all_workers_busy` and stays due (not
dropped), queued oldest-first; the Tasks page explains the reason per row and
in a banner, the job modal shows the note, and the daemon starts at most one
deferred job per poll as slots free. While an older daemon build is still
running, `/api/daemon` infers the near-future bumped queue so deferrals are
still visible, and flags `daemon_stale` when the running process predates the
latest `scheduler.py` update.
