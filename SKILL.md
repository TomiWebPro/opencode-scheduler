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

7. **Successful runs auto-email TomiWebPro@gmail.com** with a quality report.
   Check `scheduler.py journal` for `email_sent` events.

8. **Prompts should be concise but complete.** The agent running the task
   has no memory of prior context.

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
