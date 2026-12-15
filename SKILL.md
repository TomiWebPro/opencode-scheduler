---
name: scheduling
description: Schedule recurring or one-shot tasks via the local opencode scheduler daemon
---

# Task Scheduling

Use `~/opencode-scheduler/scheduler.py` (or `~/bin/ocsched` if on PATH) to schedule,
manage, and inspect automated opencode tasks. This is the single entry point for
all scheduling.

## When to use

Activate this skill when the user asks to:
- Schedule, automate, or repeat a task ("run X every hour", "do Y at 9pm")
- Check on scheduled tasks ("show my scheduled jobs", "how did the last run go")
- Trigger a task immediately ("run nightly-tests now")
- View task history or reports ("show me the last run report")
- Configure jobs into projects, filter by project, or shut down / enable a
  whole project ("put this job in StudyKing", "stop everything in Cognithor")

## Core commands

```bash
# Full path (always works)
SCHEDULER=~/opencode-scheduler/scheduler.py

# Or use the symlink (if ~/bin is in PATH)
SCHEDULER=ocsched

# --- PREFERRED: tiny state views (use these first, not raw SQL) ---
python3 $SCHEDULER overview            # 10-line summary: active/running/due/failures
python3 $SCHEDULER overview --json     # machine-readable version
python3 $SCHEDULER health              # one line per job, no prompts
python3 $SCHEDULER state <name>        # curated job state: links + last 3 runs
python3 $SCHEDULER state <name> --json # machine-readable version

# --- Add a job ---
# cron expression (5 fields: min hour dom month dow)
python3 $SCHEDULER add --name <name> --prompt "<prompt>" --schedule "0 21 * * *" --auto

# interval
python3 $SCHEDULER add --name <name> --prompt "<prompt>" --every 30m --auto

# one-shot (runs once then disables itself)
python3 $SCHEDULER add --name <name> --prompt "<prompt>" --once --auto

# with verifier (optional)
python3 $SCHEDULER add --name <name> --prompt "<prompt>" --every 1h --auto \
  --check-prompt "Verify that <expected outcome>."

# --- Chains: auto-start after another job finishes (one-to-many) ---
# child waits for parent(s); --on SUCCESS (default) | FAILURE | ALWAYS
python3 $SCHEDULER add --name step2 --prompt "..." --once --auto --after step1
python3 $SCHEDULER add --name fanout --prompt "..." --once --auto --trigger worker-a,worker-b
python3 $SCHEDULER link step3 --after step1,step2 --on SUCCESS
python3 $SCHEDULER unlink step3 --after step2   # or: unlink step3 --all
python3 $SCHEDULER graph                        # all chains
python3 $SCHEDULER graph step3                  # chains touching one job

# --- Relay loops (self-continuing workforce) -----------------------------
# Cycles are refused by default. Opt in with --allow-cycle to close a loop.
# Pattern: make each node @once, link A->B->C->A with --on ALWAYS, and give
# only the root job no parent (so it starts immediately). trigger_dependents()
# re-arms the next job the instant the previous one finishes — no cron needed.
python3 $SCHEDULER add --name relay-a --prompt "..." --once --auto
python3 $SCHEDULER add --name relay-b --prompt "..." --once --auto --after relay-a --after-on ALWAYS
python3 $SCHEDULER link relay-a --after relay-b --on ALWAYS --allow-cycle
# @once jobs with a parent are parked at creation (next_run far future), so
# only the root fires on setup; the chain then drives every subsequent run.

# --- Projects (backend registry in the WebUI sidecar, NOT scheduler.db) ---
# Every job belongs to exactly one project, resolved by the backend:
# per-job override > name-prefix rule > derived first name segment.
# scheduler.py has NO --project flag; use the sidecar on loopback:
curl -s http://127.0.0.1:8790/api/projects
# assign / move a job to a project (writes an override, saves immediately):
curl -s -X POST http://127.0.0.1:8790/api/projects/assign \
  -H 'Content-Type: application/json' -d '{"name":"<job>","project":"studyking"}'
# create a brand-new project (label required; id/color/prefixes optional):
curl -s -X POST http://127.0.0.1:8790/api/projects/create \
  -H 'Content-Type: application/json' -d '{"label":"LLM Chess","prefixes":["lmchess-"]}'
# archive/unarchive a project itself (organizational only; jobs untouched;
# archive is refused with 409 while the project has enabled jobs — shutdown first):
curl -s -X POST http://127.0.0.1:8790/api/projects/archive \
  -H 'Content-Type: application/json' -d '{"project":"ps","archived":true}'
# clear the assignment (back to Auto = prefix rule / derived bucket):
curl -s -X POST http://127.0.0.1:8790/api/projects/assign \
  -H 'Content-Type: application/json' -d '{"name":"<job>","project":null}'
# bulk stop / start one project (running jobs finish their current run;
# enable skips done one-shots, archived jobs are never touched):
curl -s -X POST http://127.0.0.1:8790/api/projects/shutdown \
  -H 'Content-Type: application/json' -d '{"project":"studyking"}'
curl -s -X POST http://127.0.0.1:8790/api/projects/enable \
  -H 'Content-Type: application/json' -d '{"project":"studyking"}'

# --- Manage ---
python3 $SCHEDULER list                    # active jobs (archived/done hidden)
python3 $SCHEDULER list --all              # everything including archived/done
python3 $SCHEDULER hide <name>             # hide from default views (less context noise)
python3 $SCHEDULER unhide <name>           # (= archive/unhide)
python3 $SCHEDULER status <name>           # job details + recent runs + chain links
python3 $SCHEDULER run-now <name>          # trigger immediately
python3 $SCHEDULER enable <name>           # re-enable
python3 $SCHEDULER disable <name>          # pause
python3 $SCHEDULER rename <old> <new>      # rename in place (keeps runs + links)
python3 $SCHEDULER remove <name>           # delete one job
python3 $SCHEDULER clear                   # delete ALL jobs (asks confirmation)
python3 $SCHEDULER clear -y                # delete ALL jobs (skip confirmation)

# --- History ---
python3 $SCHEDULER runs                    # recent runs
python3 $SCHEDULER runs -v                 # with report excerpts
python3 $SCHEDULER report <run_id>         # full agent report
python3 $SCHEDULER journal                 # timeline of everything

# --- Live agents (how many are deployed, on what task) ---
oc-log                             # live refreshing TUI (global shortcut)
oc-log agents                      # one-shot snapshot (or: $SCHEDULER agents)
python3 $SCHEDULER agents --json           # machine-readable snapshot
python3 $SCHEDULER top -n 5                # refresh every 5s
```

## Schedules

| User says | Use |
|---|---|
| "every 30 minutes" | `--every 30m` |
| "every 2 hours" | `--every 2h` |
| "once at 9pm today" | `--once` + compute cron `0 21 <day> <month> *` |
| "daily at 9am" | `--schedule "0 9 * * *"` |
| "weekdays at noon" | `--schedule "0 12 * * 1-5"` |

### Computing "at TIME on DATE"

Use the `date` command to figure out the cron fields:

```bash
# get current time components
date "+%H %M %d %m"   # e.g. "14 30 23 08"

# for "at 9pm today" (August 23), if it's currently before 9pm:
#   cron = "0 21 23 8 *"
# if it's already past 9pm, it means tonight (which may be impossible)
# so use tomorrow's date or ask the user.
```

## Projects

Every job is in exactly one project. Projects live in the WebUI sidecar
registry (`~/opencode-scheduler/webui-vite/projects.json`), **not** in
`scheduler.db` — there is no project column and no `--project` flag on
`add` / `configure`. Resolution order (backend, `graph-api.py`):

1. **Override** — per-job pin (`overrides`: job name → project id), set via
   `POST /api/projects/assign` or the WebUI Projects page dropdown.
2. **Prefix rule** — ordered `prefixes` in the registry match the job name.
3. **Derived** — first dash-segment of the name (labelled “(by name)” in the
   UI). Guarantees every job always has exactly one project.

Defined projects (id → prefixes): `studyking` (`sk-`), `cognithor`
(`cognithor-`, `cog-`, `ui-`), `modernoffice` (`mo-`), `pawn-rl` (`pawn-`),
`studio` (`studio-`), `goodideas` (`goodideas-`, `gi-`), `ects` (`ects`),
`redfish` (`rf-`, `redfish`), `networking` (`networking-`), `heilbronn`
(`heilbronn-`), `vs` (`vs-`), `ss` (`ss-`), `ps` (`ps-`), `prod` (`prod-`),
`hack` (`hack-`). Always check the live list first:
`curl -s http://127.0.0.1:8790/api/projects` (returns projects with counts,
the full job→project `assignment`, and current `overrides`).

How to configure a job into a project:

- **Creating a job:** prefer a name that starts with the project's prefix
  (`sk-…`, `mo-…`, `cognithor-…`) so Auto assigns it correctly with no
  extra step. Only POST an assign override afterwards if the name rules
  don't fit (e.g. legacy names) or the user explicitly moves the job.
- **Existing job:** `POST /api/projects/assign` with
  `{"name":"<job>","project":"<id>"}` — saves immediately. For a brand-new
  project use `POST /api/projects/create` `{"label","id?","color?","prefixes?"}`
  (409 if the id exists); assign also auto-creates an unknown id (grey, no
  prefixes) as a fallback — only invent a new project when the user actually
  wants one, never as a filing shortcut. Unknown job → 404, malformed
  name/id → 400, no mutation.
- **Back to Auto:** same endpoint with `"project":null` clears the override.
- **Or not at all:** assignment is optional. If a job clearly belongs to no
  defined project, leave it on Auto (its derived bucket) — do not force-fit
  it into the nearest project and do not invent one. The derived bucket is
  a valid end state.
- **Rename caveat:** overrides are keyed by job *name*, so `rename` does not
  carry an override to the new name (and prefix/derived resolution is
  recomputed from the new name). After renaming a pinned job, re-check
  `GET /api/projects` and re-assign if it landed in the wrong project.
- **Bulk actions:** `POST /api/projects/shutdown` disables every enabled
  job in the project (via the `disable` CLI); `/enable` re-enables them
  except `done` one-shots (skipped). Archived jobs are untouched by both.
  In the UI the same actions need the confirm modal; via curl they run
  immediately — confirm with the user first.
- Humans can do the same in the WebUI (https://automation.tail7a6374.ts.net:8444/,
  Projects page or the header Project filter). Never hand-edit
  `projects.json` while the sidecar runs, and never use SQL for projects.

## Rules

1. **Never query `scheduler.db` with raw SQL.** Use `overview` / `health` /
   `state --json` — they hide archived/done jobs and truncate prompts/blobs so
   small models don't drown in context. Raw SQL is an escape hatch only.
   (`sqlite3` CLI is not installed; `list --all` / `runs --all` reveal hidden items.)

2. **Chains beat polling.** If task B needs task A's result, use
   `--after A` / `link B --after A` instead of scheduling B on a timer or
   rechecking A later. One parent can trigger many children (fan-out); one child
   can wait for many parents (fan-in, waits for ALL of them).

3. **Hide finished clutter.** One-shot jobs that are done (`hide <name>`) stay
   in history but leave default views. Never `remove` a job just to declutter —
   history is valuable.

4. **Prompts must be self-contained.** Conversation context does not survive.
   Include all necessary details in the prompt string itself.

5. **Use `--auto` only with trusted prompts.** It auto-approves all tool
   permissions (bash, edit, etc.). Never use with untrusted user input.

6. **Default timeout is 10800s (3h).** Override with `--timeout N`.
   Verification and report steps get at least 120s each.
   Visual/browser-backed jobs (flutter build + real-browser screenshots) need
   the full `--timeout 10800` — 2400s demonstrably times out on them. Never
   size a visual job below 5400s.

7. **Successful runs auto-email TomiWebPro@gmail.com** with a quality report.
   Check `scheduler.py journal` for `email_sent` events.

8. **Prompts should be concise but complete.** The agent running the task
   has no memory of prior context.

9. **Projects are assigned by name first, override second, or not at all.**
   When creating a job, use the correct project prefix in its name; when
   configuring an existing job, use `POST /api/projects/assign` (see
   Projects above). If no defined project fits, leave Auto — never
   force-fit, never invent a project id as a shortcut, and never touch
   `scheduler.db` / `projects.json` directly for project membership.

## Rechecks (when the user asks to recheck a task at some later time)

If the user wants a result rechecked/reported at a specific later time (e.g.
"check back at 9pm", "recheck the roundtable tomorrow"), there are two valid
approaches. Pick based on whether the dispatcher must stay non-blocking.

### Approach 1 — Schedule a separate recheck task (recommended for email/non-blocking)

Delegate the recheck to its own scheduler job that runs at the requested time.
This keeps the original dispatcher free to reply immediately; the recheck job
inspects the original task's status and the scheduler auto-emails the result on
completion.

```bash
# one-shot, delayed to the requested time
python3 $SCHEDULER add --name <task>-recheck \
  --prompt "Inspect the status of <original task / session>. Report its current
state (or print the full summary if done). Do NOT start a new run. If still
incomplete, say so." \
  --schedule "0 21 23 8 *" --auto --timeout 1200
```

- Use `--once` for a single delayed check, or a cron time matching the user's
  request (compute fields with `date`, see above).
- Because successful runs auto-email, the user gets the recheck result without
  the dispatcher waiting.

### Approach 2 — Delegate the recheck inside the original prompt (inline)

Tell the agent executing the original task to perform the recheck itself at the
end of its own run — e.g. "after it finishes, print/email the summary as your
final output." Best when the runner is already detached from the user (a durable
scheduler worker or background shell), so the user is not blocked synchronously.

```
... run the task, then at the end print the full result and present conclusions
as your final answer.
```

- Single task, single notification, no extra scheduling needed.
- Only use when blocking for the full duration is acceptable for that runner.

**Rule of thumb:** an interactive/email handler (mail_inbox agent) should prefer
**Approach 1** — schedule the recheck and let the scheduler auto-email, so the
handler replies ASAP and never waits. A detached worker that the user isn't
blocking on can use **Approach 2** (inline recheck in the same task).

## Example: "schedule a backup at 3am daily"

```bash
python3 ~/opencode-scheduler/scheduler.py add \
  --name daily-backup \
  --prompt "Back up ~/projects to ~/backups using rsync. Delete backups older than 7 days." \
  --schedule "0 3 * * *" \
  --auto \
  --timeout 3600
```
