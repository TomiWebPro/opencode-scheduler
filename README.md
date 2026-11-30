# opencode Scheduler

Schedule prompts as headless opencode tasks, with automatic **agent quality reports**
after every run and a full journal of what was done, when, and how well.

## How tasks run

Each execution spawns (with a per-job `--timeout` in seconds, default 10800 = 3h):

```
opencode run "<prompt>" --title "<job>-<timestamp>" [--dir D] [--agent A] [-m M] [--auto] --format json
```

After the task finishes, the scheduler may run up to two more opencode calls:

1. **Verifier** (only if `--check-prompt` given): an agent inspects the result
   (can run commands itself) and answers `CHECK: PASS` or `CHECK: FAIL`.
   Verification gets at least 120 seconds regardless of the job's timeout.
2. **Reporter** (on by default): an agent writes a quality report — summary,
   quality assessment, issues — ending with `SCORE: n/10` and
   `VERDICT: SUCCESS|PARTIAL|FAILURE`. Disable per job with `--no-report`.
   Report generation gets at least 120 seconds.

## Files

| path | purpose |
|---|---|
| `scheduler.py` | CLI + daemon |
| `scheduler.db` | SQLite store (jobs + runs) |
| `mail_inbox.py` | Email-to-task bridge (IMAP poller + agent) |
| `mail_inbox.db` | IMAP cursor + request tracking |
| `email_notifier.py` | Gmail SMTP sender |
| `email_config.json` | SMTP/IMAP credentials (gitignore this) |
| `use-local-llm.sh` | switch all `vs-*` jobs to a local endpoint (see Model selection) |
| `logs/activity.jsonl` | machine-readable event log (every event, timestamped) |
| `logs/journal.md` | human-readable timeline (`scheduler.py journal`) |
| `logs/<name>-<ts>.log` | raw stdout/stderr of each run (+ `-check.log`, `-report.log`) |

## Schedules

- cron: `--schedule "*/30 * * * *"` (min hour dom mon dow)
- interval: `--every 30m` / `2h` / `1d`
- once: `--once` (runs once then disables itself)

## Chains (auto-start after another job finishes)

One-to-many DAG stored in `job_links(child, parent, on_status)`:

```bash
# B auto-starts after A succeeds (default condition SUCCESS)
python3 scheduler.py add --name B --prompt "..." --once --auto --after A
# fan-out: C1 and C2 auto-start after P finishes
python3 scheduler.py add --name P --prompt "..." --schedule "0 6 * * *" --auto --trigger C1,C2
# link/unlink existing jobs; --on SUCCESS|FAILURE|ALWAYS
python3 scheduler.py link B --after A1,A2 --on SUCCESS
python3 scheduler.py unlink B --after A2
python3 scheduler.py graph            # parent --(on)--> child for all chains
python3 scheduler.py graph B         # chains touching one job
```

Semantics: when a parent finishes, children whose condition matches
(`SUCCESS` = final SUCCESS; `FAILURE` = FAILURE/TIMEOUT/QUOTA/ABORTED;
`ALWAYS` = anything) are set `pending` with `next_run_at=now`, so the daemon
picks them up on the next poll. Fan-in waits for ALL listed parents (each
parent fires independently — the child runs once per parent finish unless you
coordinate schedules). Guards: archived/disabled/already-running children are
skipped (logged as `chain_skipped`); done one-shot children are re-armed;
cycles are rejected at link time.

### Relay loops / stall recovery

A self-continuing loop is a cycle of `@once` jobs linked with `--on ALWAYS`
(`--allow-cycle` at link time). The baton is passed by `trigger_dependents()`,
not by a schedule, so a node that dies before reporting a finish used to kill
the whole loop silently. That is now handled in two layers:

- `self_heal()` detects a dead worker (no live `opencode run` process for a
  young run, or a run past `timeout_s + 180s`), marks it ABORTED and fires its
  `ALWAYS` children with final status `ABORTED` (`relay_recovered` journal
  event). Nodes inside a cycle stay `done` so the loop does not get two
  workers; their successor re-arms them on the next lap.
- `relay_watchdog.py` re-runs that heal and kicks a watched relay whose last
  run is older than `RELAY_STALL_S` (default 45m) with no member running:

  ```bash
  python3 relay_watchdog.py                    # watches the studio relay
  python3 relay_watchdog.py other-job          # any relay member
  ```

  Scheduled as `studio-relay-watchdog` (`@every 30m`). Set `RELAY_STALL_S`
  in the environment to tune the threshold.

## Hiding clutter (default views exclude archived + done)

```bash
python3 scheduler.py hide <name>     # or: archive <name>
python3 scheduler.py unhide <name>
python3 scheduler.py list            # hides archived + done (+count hint)
python3 scheduler.py list --all      # everything
python3 scheduler.py runs            # hides runs of archived jobs
python3 scheduler.py runs --all
```

## Agent-friendly state (no raw SQL needed)

```bash
python3 scheduler.py overview          # active/running/due-next/last-5-failures/chains/hidden
python3 scheduler.py health            # one line per job, no prompts
python3 scheduler.py state <name>      # curated job: links + last 3 runs, prompt truncated
python3 scheduler.py overview --json   # machine-readable variants (also health/state/list/graph)
python3 scheduler.py state <name> --json --full   # full prompt when really needed
```

Prefer these over direct SQLite. The `sqlite3` CLI is not installed on this
machine; raw `python3 -c sqlite3` against `scheduler.db` is an escape hatch
only (risk: WAL locking + context bloat — helpers already truncate).

## Model selection

Precedence for which model a run uses:

1. **Per-job override** — the job's `model` column (set via `add --model ...`).
   When set, `build_cmd()` appends `-m <model>` to the `opencode run` call.
2. **Global OpenCode default** — otherwise `opencode run` falls back to the
   `model` field in `~/.config/opencode/opencode.json`. On this machine that is
   the **local** model `llamacpp/qwen3.8-27b` (llama.cpp server at
   `http://100.67.81.44:8080/v1`), so **jobs with `model = NULL` already run
   locally by default.**

Current state (2026-10-08): all `vs-*` and `ss-*` jobs are **explicitly pinned**
to `model='llamacpp/qwen3.8-27b'` in `scheduler.db` (not relying on the global
default), after the cloud free tier started returning 429s. Verified with
`opencode run "reply with exactly: PONG" -m llamacpp/qwen3.8-27b --format json`
→ clean `PONG`. Note the Qwen3 model spends tokens "thinking" before answering,
so agent runs are slower than on the cloud model — size `timeout_s` generously
(ss-* are at 5400s).

Quick queries (note: the `sqlite3` CLI may be missing — use python3):

```bash
# which model is each job pinned to?
python3 -c "
import sqlite3
c = sqlite3.connect('scheduler.db')
for r in c.execute('select id, name, model from jobs'): print(r)"

# fall back all vs-* jobs to the (local) default
python3 -c "
import sqlite3
c = sqlite3.connect('scheduler.db')
c.execute(\"update jobs set model=null where name like 'vs-%'\"); c.commit()"

# pin one job to a specific model (there is no in-place CLI for this)
python3 -c "
import sqlite3
c = sqlite3.connect('scheduler.db')
c.execute(\"update jobs set model='opencode/muse-spark-1.3-contributor-free' where name='vs-qa'\"); c.commit()"
```

`use-local-llm.sh <baseURL> <model>` is the original helper for switching all
`vs-*` jobs to a local OpenAI-compatible endpoint; `./use-local-llm.sh "" ""`
clears the overrides back to the global default. Known quirk: it writes the
legacy `provider` (singular) key into `opencode.json`, while the current config
uses `providers` (plural) — verify the provider block after running it with
arguments.

## Usage

```bash
# start the daemon (keep alive with systemd/tmux)
python3 scheduler.py daemon --poll 10 --workers 2

# schedule a task every 30 minutes, unattended, with a verifier + report
python3 scheduler.py add \
  --name nightly-tests \
  --prompt "Run the test suite in this repo and fix trivial failures" \
  --dir ~/myproject --every 30m --auto --timeout 900 \
  --check-prompt "Confirm the test suite passes; run it yourself to be sure."

# one-off task
python3 scheduler.py add --name cleanup --prompt "..." --once

# inspect
python3 scheduler.py list
python3 scheduler.py status nightly-tests
oc-log                              # live TUI: agents deployed per task (global shortcut)
oc-log agents                       # one-shot snapshot
python3 scheduler.py runs -v                 # history w/ report excerpts
python3 scheduler.py report <run_id>         # full agent report for a run
python3 scheduler.py journal                 # timeline of everything

# control
python3 scheduler.py run-now nightly-tests
python3 scheduler.py disable nightly-tests   # / enable / remove
```

## For agents (programmatic scheduling)

Everything is a subprocess call. Examples:

```bash
# schedule something
scheduler.py add --name "$NAME" --prompt "$PROMPT" --schedule "$CRON" --auto

# check how well past runs did
scheduler.py runs --limit 10
scheduler.py report 42        # read SCORE/VERDICT from the report text
```

Machine-readable event stream for automation: `logs/activity.jsonl`
(one JSON object per line: `run_start`, `task_finished`, `check_finished`,
`report_generated`, `chain_triggered`, ...). For state, use the helpers
(`overview --json`, `health --json`, `state <job> --json`) — they hide
archived/done jobs and truncate blobs. Direct SQLite reads are a last resort.

## Email Notifications

The scheduler always emails on completion (success **or** failure — a timed-out or
failed job still notifies you, it is never silently dropped). Two emails go out per
job:

1. **Your result** — sent as a reply in *your own* `sched` email thread, leading
   with the **actual task output** (the answer you asked for: a roundtable report,
   research findings, etc.). This is the email you actually read.
2. **Operational QA** — sent to the separate "event log" thread, with the quality
   score/verdict and a condensed view. Secondary; safe to ignore.

### Email-to-Task (mail_inbox.py)

Schedule tasks by emailing yourself with subject exactly **`sched`**.
The bridge polls Gmail (every 120s by default), picks up self-sent `sched` emails,
and hands the body to an opencode agent which delegates the real work to the scheduler.

**This is for human use only — agents should not use this route.**

**How it works:**

1. You email yourself: Subject = `sched`, Body = natural language request
2. Immediate ACK email confirms receipt
3. A thin dispatcher agent schedules the work as a scheduler job whose **output
   is the real deliverable** (e.g. a roundtable is run *foreground* with a generous
   `--timeout`, so its summary becomes the job's output)
4. The job runs headlessly; the moment it finishes, the **actual result is emailed
   back to you in the same `sched` thread** — no manual recheck, nothing rots
5. A queued-confirmation reply also lists the exact job name(s) created

**Key reliability fixes:**
- The dispatcher streams stdout and uses SIGTERM (not SIGKILL) on timeout, so its
  reply is never lost as "(no output)".
- Email→job links are stored in `email_jobs` (shared DB) by snapshotting jobs
  created during the agent run, so the result always finds its way back to your thread.
- Heavy work (roundtables, research) runs **foreground** in the job, not as a
  detached `--bg` session needing a separate recheck — eliminating the "started but
  never delivered" failure mode.

**Agent autonomy rules:**
- Acts freely on programming/code tasks
- NEVER takes real-life actions (notifying third parties, rebooting, etc.)
- If unclear about real-life consequences → sends `RESULT: NEEDS_INPUT` question
- Pending questions expire after 24 hours

**Usage:**

```bash
# start the mail bridge (keep alive with systemd)
python3 mail_inbox.py              # daemon mode (poll every 120s)
python3 mail_inbox.py --once       # poll once
python3 mail_inbox.py --test       # send a test sched email
```

**Example emails:**

```
Subject: sched
Body: run the test suite every 30 minutes

Subject: sched
Body: back up ~/projects daily at 3am

Subject: sched
Body: research the root cause of Apple sourcing aluminium, use a 4-person 3-turn roundtable and tell me the results
```

### Setup

1. Enable 2-Step Verification on your Google account
2. Go to https://myaccount.google.com/apppasswords → generate a password for "Mail"
3. Edit `email_config.json`:

```json
{
  "enabled": true,
  "smtp_host": "smtp.gmail.com",
  "smtp_port": 587,
  "smtp_user": "you@gmail.com",
  "smtp_password": "xxxx xxxx xxxx xxxx",
  "notify_to": "you@gmail.com",
  "imap_host": "imap.gmail.com",
  "mail_inbox": {
    "enabled": true,
    "poll_seconds": 120,
    "allowed_senders": ["you@gmail.com"],
    "subject": "sched",
    "agent_timeout": 330,
    "pending_expiry_hours": 24
  }
}
```

4. Test: `python3 scheduler.py notify`

### CLI

```bash
python3 scheduler.py notify          # send a test email
```

### Programmatic (for agents)

The scheduler automatically emails on successful runs. No extra calls needed.
Check `logs/activity.jsonl` for `email_sent` events.

## Security note

`--auto` auto-approves all permissions — required for unattended runs but
dangerous. Only combine it with prompts you trust.
