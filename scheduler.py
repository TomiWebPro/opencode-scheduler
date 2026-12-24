#!/usr/bin/env python3
"""opencode task scheduler.

Schedules prompts to be run headlessly via OpenCode, Codex or Antigravity
(agy), records results (session id, output, exit code) in SQLite, optionally
runs a verifier task and always generates an agent quality report after
each run. Everything is journalled to logs/activity.jsonl.
"""

import argparse
import collections
import json
import os
import re
import shutil
import signal
import sqlite3
import subprocess
import sys
import threading
import time
import traceback
from datetime import datetime, timedelta
from pathlib import Path

from email_notifier import send_email, format_run_email, load_config, format_user_result_email
from mail_inbox import get_mail_db, get_email_link_for_job, mark_email_result_sent

BASE_DIR = Path(__file__).resolve().parent
DB_PATH = BASE_DIR / "scheduler.db"
LOG_DIR = BASE_DIR / "logs"
ACTIVITY_LOG = LOG_DIR / "activity.jsonl"
JOURNAL_MD = LOG_DIR / "journal.md"

# When more jobs are due than the worker pool can run at once, overflow jobs are
# pushed back by this many seconds (instead of all firing on the same poll) so
# at most `workers` tasks run simultaneously and the rest are spread out.
STAGGER_SECONDS = 30

SCHEMA = """
CREATE TABLE IF NOT EXISTS jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT UNIQUE NOT NULL,
    prompt TEXT NOT NULL,
    dir TEXT NOT NULL DEFAULT '.',
    schedule TEXT NOT NULL,
    agent TEXT,
    model TEXT,
    backend TEXT NOT NULL DEFAULT 'opencode',
    auto_approve INTEGER NOT NULL DEFAULT 0,
    check_prompt TEXT,
    report_enabled INTEGER NOT NULL DEFAULT 1,
    enabled INTEGER NOT NULL DEFAULT 1,
    last_run_at REAL,
    next_run_at REAL NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id INTEGER NOT NULL REFERENCES jobs(id),
    started_at REAL NOT NULL,
    finished_at REAL,
    duration_s REAL,
    exit_code INTEGER,
    session_id TEXT,
    output_text TEXT,
    log_path TEXT,
    check_session_id TEXT,
    check_output TEXT,
    check_passed INTEGER,
    report_session_id TEXT,
    report_text TEXT,
    report_score INTEGER,
    status TEXT NOT NULL DEFAULT 'running'
);
-- Chain links: child auto-starts after parent finishes (one-to-many).
-- on_status: SUCCESS (parent final SUCCESS), FAILURE (FAILURE/TIMEOUT/QUOTA/ABORTED),
--   ALWAYS (any final status).
CREATE TABLE IF NOT EXISTS job_links (
    child_id INTEGER NOT NULL REFERENCES jobs(id),
    parent_id INTEGER NOT NULL REFERENCES jobs(id),
    on_status TEXT NOT NULL DEFAULT 'SUCCESS',
    created_at REAL NOT NULL,
    PRIMARY KEY (child_id, parent_id)
);
CREATE INDEX IF NOT EXISTS idx_job_links_parent ON job_links(parent_id);
CREATE INDEX IF NOT EXISTS idx_job_links_child ON job_links(child_id);
-- Small key/value store for runtime daemon settings (e.g. daemon_workers).
CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
"""


def db():
    conn = sqlite3.connect(DB_PATH, timeout=30)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout=30000")
    conn.execute("PRAGMA journal_mode=WAL")
    return conn


def ensure_schema():
    """Create tables if needed and migrate existing DB (add columns)."""
    conn = db()
    conn.executescript(SCHEMA)
    # migration: add timeout_s if missing
    try:
        conn.execute("SELECT timeout_s FROM jobs LIMIT 1")
    except sqlite3.OperationalError:
        conn.execute("ALTER TABLE jobs ADD COLUMN timeout_s INTEGER NOT NULL DEFAULT 10800")
    # migration: add check_note (e.g. quarantine reason) if missing
    try:
        conn.execute("SELECT check_note FROM runs LIMIT 1")
    except sqlite3.OperationalError:
        conn.execute("ALTER TABLE runs ADD COLUMN check_note TEXT")
    # migration: add archived (hide past/degraded jobs from default views) if missing
    try:
        conn.execute("SELECT archived FROM jobs LIMIT 1")
    except sqlite3.OperationalError:
        conn.execute("ALTER TABLE jobs ADD COLUMN archived INTEGER NOT NULL DEFAULT 0")
    # Serialize the backend migration across CLI and daemon startups.
    conn.execute("BEGIN IMMEDIATE")
    job_cols = {row["name"] for row in conn.execute("PRAGMA table_info(jobs)")}
    if "backend" not in job_cols:
        conn.execute("ALTER TABLE jobs ADD COLUMN backend TEXT NOT NULL DEFAULT 'opencode'")
    # Deferral audit fields: set when a due job is skipped because every
    # worker slot is busy, cleared when it is dispatched/paused/reset.
    for col, decl in (
        ("deferred_since", "REAL"),
        ("deferred_reason", "TEXT"),
        ("deferred_workers", "INTEGER"),
        ("deferred_busy", "INTEGER"),
    ):
        if col not in job_cols:
            conn.execute(f"ALTER TABLE jobs ADD COLUMN {col} {decl}")
    conn.commit()
    conn.close()


MIN_WORKERS = 1
MAX_WORKERS = 100
DAEMON_WORKERS_KEY = "daemon_workers"


def get_setting(conn, key, default=None):
    try:
        row = conn.execute("SELECT value FROM settings WHERE key=?", (key,)).fetchone()
    except sqlite3.OperationalError:
        return default
    return row["value"] if row else default


def set_setting(conn, key, value):
    conn.execute(
        "INSERT INTO settings(key, value) VALUES(?, ?) "
        "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        (key, str(value)),
    )


def get_daemon_workers_setting(conn):
    """Runtime worker-limit override, or None when unset/invalid."""
    raw = get_setting(conn, DAEMON_WORKERS_KEY)
    try:
        n = int(raw)
    except (TypeError, ValueError):
        return None
    return n if MIN_WORKERS <= n <= MAX_WORKERS else None


BACKENDS = ("opencode", "codex", "agy")
LINK_ON = ("SUCCESS", "FAILURE", "ALWAYS")
# run finals that count as FAILURE for chain links (SUCCESS is exact match)
LINK_FAILURE_FINALS = ("FAILURE", "TIMEOUT", "QUOTA", "ABORTED")


def _resolve_jobs(conn, spec):
    """Resolve a comma-separated 'name-or-id' spec to job rows. Raises SystemExit."""
    out = []
    for ident in (spec or "").split(","):
        ident = ident.strip()
        if not ident:
            continue
        j = get_job(conn, ident)
        if not j:
            sys.exit(f"error: no such job: {ident}")
        out.append(j)
    return out


def _would_cycle(conn, child_id, parent_id):
    """True if linking child<-parent would create a dependency cycle."""
    seen, stack = set(), [parent_id]
    while stack:
        cur = stack.pop()
        if cur == child_id:
            return True
        if cur in seen:
            continue
        seen.add(cur)
        for r in conn.execute("SELECT parent_id FROM job_links WHERE child_id=?", (cur,)):
            stack.append(r[0])
    return False


def add_link(conn, child_id, parent_id, on_status="SUCCESS", allow_cycle=False):
    on_status = (on_status or "SUCCESS").upper()
    if on_status not in LINK_ON:
        sys.exit(f"error: --on must be one of {', '.join(LINK_ON)}")
    if child_id == parent_id:
        sys.exit("error: a job cannot depend on itself")
    # Cycles are off by default. A deliberately closed loop (A->B->C->A) is a
    # valid self-continuing relay when each job is @once and links are ALWAYS:
    # trigger_dependents() re-arms the next job on completion, so no cron fire
    # is needed. Opt in with --allow-cycle.
    if not allow_cycle and _would_cycle(conn, child_id, parent_id):
        sys.exit("error: link would create a dependency cycle (use --allow-cycle for a relay loop)")
    conn.execute(
        "INSERT OR REPLACE INTO job_links (child_id, parent_id, on_status, created_at)"
        " VALUES (?, ?, ?, ?)",
        (child_id, parent_id, on_status, time.time()),
    )


def _link_fires(on_status, final):
    if on_status == "ALWAYS":
        return True
    if on_status == "SUCCESS":
        return final == "SUCCESS"
    return final in LINK_FAILURE_FINALS  # FAILURE


def trigger_dependents(conn, parent_job, final):
    """Enqueue children whose link condition matches the parent's final status."""
    now = time.time()
    fired = []
    links = conn.execute(
        "SELECT child_id, on_status FROM job_links WHERE parent_id=?", (parent_job["id"],)
    ).fetchall()
    for lk in links:
        if not _link_fires(lk["on_status"], final):
            continue
        child = conn.execute("SELECT * FROM jobs WHERE id=?", (lk["child_id"],)).fetchone()
        if not child:
            continue
        if child["archived"]:
            log_event("chain_skipped", parent=parent_job["name"], child=child["name"],
                      reason="archived")
            continue
        if not child["enabled"] and child["status"] != "done":
            log_event("chain_skipped", parent=parent_job["name"], child=child["name"],
                      reason="disabled")
            continue
        if child["status"] == "running":
            log_event("chain_skipped", parent=parent_job["name"], child=child["name"],
                      reason="already running")
            continue
        # Re-arm one-shot/done children so chains are reusable.
        conn.execute(
            "UPDATE jobs SET status='pending', next_run_at=?, enabled=1, "
            "deferred_since=NULL, deferred_reason=NULL, deferred_workers=NULL, "
            "deferred_busy=NULL WHERE id=?",
            (now, child["id"]),
        )
        fired.append(child["name"])
        log_event("chain_triggered", parent=parent_job["name"], child=child["name"],
                  on=lk["on_status"], final=final)
    if fired:
        conn.commit()
    return fired


def log_event(event, **data):
    """Append one JSONL line to the activity log and mirror it into journal.md."""
    LOG_DIR.mkdir(exist_ok=True)
    entry = {"ts": time.time(), "time": datetime.now().isoformat(timespec="seconds"),
             "event": event, **data}
    with open(ACTIVITY_LOG, "a") as f:
        f.write(json.dumps(entry, ensure_ascii=False) + "\n")
    with open(JOURNAL_MD, "a") as f:
        f.write(f"- `{entry['time']}` **{event}** " +
                " ".join(f"{k}={_short(v)}" for k, v in data.items() if v is not None) + "\n")


def _short(v):
    s = str(v).replace("\n", "\\n")
    return s if len(s) <= 120 else s[:117] + "..."


# ---------------- cron parsing (5-field) ----------------

FIELD_SPECS = [("minute", 0, 59), ("hour", 0, 23), ("dom", 1, 31),
               ("month", 1, 12), ("dow", 0, 6)]  # dow: 0=Sunday

ALIASES = {
    "@hourly": "0 * * * *", "@daily": "0 0 * * *", "@midnight": "0 0 * * *",
    "@weekly": "0 0 * * 0", "@monthly": "0 0 1 * *",
    "@yearly": "0 0 1 1 *", "@annually": "0 0 1 1 *",
}


def parse_field(expr, lo, hi):
    values = set()
    for part in expr.split(","):
        part = part.strip()
        step = 1
        if "/" in part:
            part, step_s = part.split("/", 1)
            step = int(step_s)
        if part == "*" or part == "":
            start, end = lo, hi
        elif "-" in part:
            a, b = part.split("-", 1)
            start, end = int(a), int(b)
        else:
            start = end = int(part)
            if "/" in expr:
                end = hi
        for v in range(start, end + 1, step):
            values.add(v)
    if not values or min(values) < lo or max(values) > hi:
        raise ValueError(f"field out of range [{lo}-{hi}]: {expr}")
    return values


def parse_schedule(schedule):
    """Return ('interval', seconds) or ('cron', field-dict) or ('once', None)."""
    schedule = schedule.strip()
    if schedule == "@once":
        return ("once", None)
    m = re.match(r"(?:@every|every)\s+(\d+)\s*([smhd])$", schedule)
    if m:
        n, unit = int(m.group(1)), m.group(2)
        if n < 1:
            raise ValueError("interval must be >= 1")
        return ("interval", n * {"s": 1, "m": 60, "h": 3600, "d": 86400}[unit])
    if schedule.startswith("@every") or schedule.startswith("every"):
        raise ValueError(f"bad interval (use like '@every 30m'): {schedule}")
    if schedule in ALIASES:
        schedule = ALIASES[schedule]
    parts = schedule.split()
    if len(parts) != 5:
        raise ValueError(f"schedule must be cron 'm h dom mon dow', '@every N<unit>' or '@once': {schedule}")
    fields = {}
    for (name, lo, hi), expr in zip(FIELD_SPECS, parts):
        vals = parse_field(expr, lo, hi)
        if name == "dow" and 7 in vals:
            vals |= {0}
        fields[name] = vals
    return ("cron", fields)


def next_cron_time(fields, after=None):
    candidate = (after or datetime.now()).replace(second=0, microsecond=0) + timedelta(minutes=1)
    # python weekday(): Monday=0..Sunday=6 ; our dow: Sunday=0..Saturday=6 -> py = (dow+6)%7
    for _ in range(366 * 24 * 60):
        py_dow = (candidate.weekday() + 1) % 7
        if (
            candidate.minute in fields["minute"]
            and candidate.hour in fields["hour"]
            and candidate.day in fields["dom"]
            and candidate.month in fields["month"]
            and py_dow in fields["dow"]
        ):
            return candidate.timestamp()
        candidate += timedelta(minutes=1)
    raise ValueError("no matching time within a year")


def compute_next_run(job_row):
    kind, data = parse_schedule(job_row["schedule"])
    base = max(job_row["last_run_at"] or 0, time.time())
    if kind == "once":
        return None  # never again; caller decides what to do
    if kind == "interval":
        ref = job_row["last_run_at"] or time.time()
        t = ref + data
        while t < time.time():
            t += data
        return t
    t = next_cron_time(data, datetime.fromtimestamp(base))
    while t <= base:
        t = next_cron_time(data, datetime.fromtimestamp(t))
    return t


# ---------------- agent execution ----------------

def build_cmd(message, job, title):
    if job["backend"] == "codex":
        sandbox = "workspace-write" if job["auto_approve"] else "read-only"
        # Model may carry a reasoning-effort suffix, e.g.
        # "gpt-6.2-sol:medium" or "gpt-6.2-sol:xhigh". Split it into
        # --model + -c model_reasoning_effort=<effort>.
        raw_model = (job["model"] or "").strip()
        effort = None
        model = raw_model
        if ":" in raw_model:
            model, _, effort = raw_model.partition(":")
            model, effort = model.strip(), effort.strip().lower()
        cmd = ["codex"]
        if effort:
            cmd += ["-c", f"model_reasoning_effort={effort}"]
        cmd += ["--ask-for-approval", "never", "exec", "--json",
                "--sandbox", sandbox, "--skip-git-repo-check"]
        if job["auto_approve"]:
            # YOLO: let the Codex agent run anything (commands + writes).
            cmd += ["--dangerously-bypass-approvals-and-sandbox"]
        if model:
            cmd += ["--model", model]
        return [*cmd, "--", message]
    if job["backend"] == "agy":
        # Antigravity CLI headless mode. The prompt MUST use the attached
        # --print=<msg> form: a separate argument after --print would itself
        # become the prompt and the real prompt would be silently ignored
        # (verified against agy 1.6.1). --no-server runs an embedded language
        # server per invocation, so the scheduler's process-group kill on
        # timeout actually stops the turn (a shared server would keep the
        # turn running unsupervised, like the old opencode client problem).
        # --output-format json emits one JSON object per run:
        # {conversation_id, status, response, error, ...} — parsed in
        # run_agent. The working directory is the subprocess cwd (run_agent
        # passes cwd=job dir); --add-dir names it explicitly too.
        # Models are agy IDs (see `agy models`), e.g. gemini-helium-high;
        # an unrecognized model exits 1 with status=ERROR.
        cmd = ["agy", "--no-server", "--output-format", "json"]
        if job["auto_approve"]:
            # YOLO: auto-approve all tool permission requests.
            cmd += ["--dangerously-skip-permissions"]
        if job["model"]:
            cmd += ["--model", job["model"]]
        run_dir = job["dir"] if (job["dir"] and job["dir"] != ".") else None
        if run_dir:
            cmd += ["--add-dir", run_dir]
        cmd += [f"--print={message}"]
        return cmd
    # opencode run (v2.x) has NO --dir flag. The working directory is selected
    # with a LEADING POSITIONAL:  `opencode run [flags] [<dir>] <message>`
    #   - no dir   -> the single positional is the message
    #   - with dir -> the first positional is the directory, the rest the message
    # (Verified empirically: a lone positional is the message; with a directory
    # the directory must come first. opencode otherwise defaults to $HOME and
    # ignores the subprocess cwd.)
    cmd = ["opencode", "run", "--title", title, "--format", "json"]
    if job["model"]:
        cmd += ["-m", job["model"]]
    if job["auto_approve"]:
        cmd += ["--auto"]
    run_dir = job["dir"] if (job["dir"] and job["dir"] != ".") else None
    if run_dir:
        cmd.append(run_dir)
    cmd.append(message)
    return cmd


def compose_message(job):
    """Build the final user message for a job's MAIN task.

    Custom agents (`.opencode/agents/<name>.md`) are not reliably resolved by
    name from a non-interactive daemon (the `Agent not found: "<name>"` failure
    — name lookup depends on the interactive session's project context). So we
    run the DEFAULT agent and have it read + follow the named agent's protocol
    file, keeping that file the single source of truth.
    """
    prompt = job["prompt"]
    agent = job["agent"]
    if not agent:
        return prompt
    base = job["dir"] if (job["dir"] and job["dir"] != ".") else "."
    agent_path = f"{base}/.opencode/agents/{agent}.md"
    return (
        f"You are operating as the '{agent}' agent for this run.\n"
        f"FIRST read and follow the protocol in {agent_path} exactly.\n\n"
        f"{prompt}"
    )


UUID_RE = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
SES_RE = re.compile(r"ses_[A-Za-z0-9]+")


def _tail_text(path, max_chars=6000):
    """Read the tail of a log file (plain-text prefixes + embedded JSON)."""
    try:
        size = os.path.getsize(path)
    except OSError:
        return ""
    with open(path, errors="replace") as f:
        if size > max_chars * 2:
            f.seek(max(0, size - max_chars * 2))
            f.read(1)  # resync past a partial line (harmless either way)
        data = f.read()[-max_chars:]
    return data


def _is_transient_failure(log_path):
    """True if the log tail shows a transient provider error worth retrying.

    Quota exhaustion (FreeUsageLimit) is NOT transient — retrying can't help.
    """
    tail = _tail_text(log_path)
    if "FreeUsageLimit" in tail or "Free usage limit" in tail:
        return False
    return any(rx.search(tail) for rx in TRANSIENT_RES)


def _with_resume_session(cmd, session_id):
    """Resume an opencode session in place: insert '--session <id>' after 'run'."""
    if not session_id or "--session" in cmd:
        return cmd
    cmd = list(cmd)
    try:
        i = cmd.index("run")
    except ValueError:
        return cmd
    cmd[i + 1:i + 1] = ["--session", session_id]
    return cmd


def _is_quota_failure(log_path):
    """True if the run died on provider quota (free-tier 429 FreeUsageLimit)."""
    tail = _tail_text(log_path)
    return "FreeUsageLimit" in tail or "Free usage limit" in tail


# Transient provider failures worth ONE retry (same run, same log file): the
# run's work is usually salvageable and the next attempt typically succeeds
# (observed: ~2/3 of FAILED runs today ended on these mid-stream). Quota
# exhaustion (FreeUsageLimit) is deliberately NOT here — retrying can't help.
TRANSIENT_RES = [
    re.compile(r"response stream was interrupted", re.I),
    re.compile(r"ECONNRESET|connection reset|socket hang up", re.I),
    re.compile(r"temporarily unavailable", re.I),
    re.compile(r"Invalid .*stream event", re.I),
    re.compile(r"concurrent requests|concurrency.*limit|too many requests", re.I),
    re.compile(r"\b429\b", re.I),
]
RETRY_DELAY_S = 90
MAX_ATTEMPTS = 2  # 1 initial attempt + 1 retry

# Run-log retention: *.log files older than this are pruned at daemon startup
# and once a day (journals activity.jsonl/journal.md are never touched).
LOG_RETENTION_DAYS = 14


def opencode_exe():
    """Path to the opencode CLI (used for server-side session control)."""
    return shutil.which("opencode") or os.path.expanduser("~/.opencode/bin/opencode")


def interrupt_session(session_id, timeout=30):
    """Best-effort abort of a server-side agent session via `opencode api`.

    Killing the `opencode run` client does NOT stop the agent: the session
    keeps executing inside `opencode serve`. Returns True if the server
    confirms it interrupted a live execution.
    """
    if not session_id:
        return False
    try:
        p = subprocess.run(
            [opencode_exe(), "api", "session.interrupt", "--param", f"sessionID={session_id}"],
            capture_output=True, text=True, timeout=timeout)
        if p.returncode != 0:
            return False
        try:
            return bool(json.loads(p.stdout.strip()).get("interrupted"))
        except Exception:
            return False
    except Exception:
        return False


def run_agent(cmd, log_path, timeout=None, cwd=None, append=False):
    """Run an agent headlessly. Returns (exit_code, session_id|None, text_output).

    cwd: directory the opencode process is launched in. The directory opencode
    actually operates in is selected by the leading directory positional that
    build_cmd emits (opencode run has no --dir flag); cwd is passed too, for
    consistency and config discovery.
    """
    if timeout is None:
        timeout = 10800  # default 3h
    codex = cmd[0] == "codex"
    agy = cmd[0] == "agy"
    env = None
    if codex:
        env = {**os.environ, "SCHEDULER_CODEX_TITLE": Path(log_path).stem}
    elif agy:
        # Same trick as Codex: agy has no --title flag, so carry the run
        # title in the environment for `agents`/`heal` process detection
        # (see _agent_title). The title is the log-file stem, e.g.
        # "<job>-<ts>" / "<job>-<ts>-check" / "-report".
        env = {**os.environ, "SCHEDULER_AGY_TITLE": Path(log_path).stem}
    mode = "a" if append else "w"
    with open(log_path, mode) as logf:
        logf.write(f"$ {' '.join(cmd)}\n\n")
        logf.flush()
        try:
            proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=logf, text=True, cwd=cwd,
                                      start_new_session=True, env=env,
                                      stdin=subprocess.DEVNULL if (codex or agy) else None)
            # Drain stdout on a reader thread so the live session ID is known
            # BEFORE the run ends — it is needed to abort the server-side
            # session on timeout (below). `communicate()` only yields output
            # at the very end, which is too late for a run that must be killed.
            chunks = []
            live = {}

            def _drain():
                try:
                    for line in iter(proc.stdout.readline, ""):
                        chunks.append(line)
                        if not codex and not agy and "sid" not in live:
                            m = SES_RE.search(line)
                            if m:
                                live["sid"] = m.group(0)
                except Exception:
                    pass

            drainer = threading.Thread(target=_drain, daemon=True)
            drainer.start()
            keep_partial = True
            try:
                proc.wait(timeout=timeout)
                exit_code = proc.returncode
            except subprocess.TimeoutExpired:
                # Kill the whole process GROUP (not just the wrapper): timed-out
                # `opencode run` wrappers otherwise leave orphaned children with
                # no DB run tracking them.
                # CRITICAL: that only kills the CLIENT. The agent session keeps
                # running server-side inside `opencode serve`, so abort it via
                # the API too — otherwise the "timed out" job keeps working
                # unsupervised for hours (observed 2026-10-11: timed-out runs
                # still active 1-4h after their timeout).
                try:
                    os.killpg(proc.pid, signal.SIGTERM)
                except Exception:
                    pass
                sid = live.get("sid")
                if sid:
                    ok = interrupt_session(sid)
                    logf.write(f"\n[timeout] server-side session interrupt {sid}: {'ok' if ok else 'FAILED'}\n")
                    logf.flush()
                try:
                    proc.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    try:
                        os.killpg(proc.pid, signal.SIGKILL)
                    except Exception:
                        pass
                    try:
                        proc.wait(timeout=10)
                    except Exception:
                        pass
                exit_code = -1
            except Exception:
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except Exception:
                    try:
                        proc.kill()
                    except Exception:
                        pass
                if live.get("sid"):
                    interrupt_session(live["sid"])
                keep_partial = False
                stdout = ""
                exit_code = -2
            drainer.join(timeout=10)
            if not drainer.is_alive():
                proc.stdout.close()
            if keep_partial:
                stdout = "".join(chunks)
        except Exception as e:
            logf.write(f"\n[launch error] {e}\n")
            stdout = ""
            exit_code = -2
    session_id = None
    # The run's "Agent output" is the agent's FINAL assistant message, not the
    # whole working transcript. opencode/codex emit intermediate assistant
    # commentary plus every tool result; concatenating those made the UI show
    # whichever progress update happened to fall in the first 8000 chars.
    assistant_msgs = []  # [(message_id, [text, ...])]
    tool_outputs = []
    plain_parts = []
    for line in stdout.splitlines():
        line = line.strip()
        if not line.startswith("{"):
            # plain (non-JSON) stdout is still real output — keep it
            if line:
                plain_parts.append(line)
            continue
        try:
            ev = json.loads(line)
        except Exception:
            continue
        if codex:
            event_type = ev.get("type")
            if event_type == "thread.started":
                session_id = ev.get("thread_id")
            elif event_type == "item.completed":
                item = ev.get("item", {})
                if item.get("type") == "agent_message" and item.get("text"):
                    assistant_msgs.append((str(item.get("id") or len(assistant_msgs)), [item["text"].strip()]))
            elif event_type == "turn.failed" and exit_code == 0:
                exit_code = 1
            continue
        if agy:
            # One JSON object per run: conversation_id/status/response/error.
            # The process itself also exits non-zero on hard errors (e.g. an
            # unrecognized --model), but mirror the codex turn.failed guard
            # so a status=ERROR with exit 0 can never read as success.
            if ev.get("conversation_id"):
                session_id = ev["conversation_id"]
            if isinstance(ev.get("response"), str) and ev["response"].strip():
                assistant_msgs.append(
                    (str(ev.get("conversation_id") or len(assistant_msgs)),
                     [ev["response"].strip()]))
            if ev.get("error"):
                plain_parts.append(str(ev["error"]).strip())
                if exit_code == 0:
                    exit_code = 1
            status = str(ev.get("status") or "").upper()
            if status and status != "SUCCESS" and exit_code == 0:
                exit_code = 1
            continue
        props = ev.get("properties", {})
        sid = ev.get("sessionID") or props.get("sessionID")
        if not sid and isinstance(props.get("info"), dict):
            sid = props["info"].get("id") or props["info"].get("sessionID")
        if sid:
            session_id = sid
        part = props.get("part") or ev.get("part") or {}
        if isinstance(part, dict) and part.get("type") == "text" and part.get("text", "").strip():
            text = part["text"].strip()
            key = str(part.get("messageID") or part.get("id") or len(assistant_msgs))
            if assistant_msgs and assistant_msgs[-1][0] == key:
                assistant_msgs[-1][1].append(text)
            else:
                assistant_msgs.append((key, [text]))
        # Tool results are kept only as a fallback for runs where the agent
        # never produced a final text reply.
        if isinstance(part, dict) and part.get("type") == "tool":
            out = part.get("state", {}).get("output") or part.get("output")
            if isinstance(out, str) and out.strip():
                tool_outputs.append(out.strip())

    if assistant_msgs:
        text = "\n\n".join(assistant_msgs[-1][1]).strip()
    elif tool_outputs:
        text = tool_outputs[-1].strip()
    else:
        text = "\n".join(plain_parts).strip() or stdout.strip()

    if not codex and not agy and not session_id:
        m = UUID_RE.search(stdout)
        if m:
            session_id = m.group(0)
    with open(log_path, "a") as logf:
        logf.write(stdout if append else stdout)
    return exit_code, session_id, text


CHECK_RE = re.compile(r"CHECK:\s*(PASS|FAIL)", re.IGNORECASE)
SCORE_RE = re.compile(r"SCORE:\s*(\d{1,2})(?:\s*/\s*10)?", re.IGNORECASE)

REPORT_TEMPLATE = (
    "You are an automated QA reporter for a scheduled agent system.\n\n"
    "TASK PROMPT:\n{prompt}\n\n"
    "TASK OUTPUT:\n{output}\n\n"
    "{check_section}"
    "Write a concise quality report of what was done, when, and how well:\n"
    "- SUMMARY: 1-3 sentences on what was accomplished.\n"
    "- QUALITY: assessment of correctness/completeness.\n"
    "- ISSUES: anything wrong, missing or risky (say 'none' if clean).\n\n"
    "End with exactly two machine-readable lines:\n"
    "SCORE: <0-10>/10 overall quality\n"
    "VERDICT: SUCCESS | PARTIAL | FAILURE"
)

VERDICT_RE = re.compile(r"VERDICT:\s*(SUCCESS|PARTIAL|FAILURE)", re.IGNORECASE)


def generate_report(conn, job, run_row, ts):
    """Post-run call: agent reviews the finished task and scores it."""
    check_section = ""
    if run_row["check_passed"] is not None:
        check_section = (
            f"A verifier already judged it: {'PASS' if run_row['check_passed'] else 'FAIL'}.\n"
            f"VERIFIER OUTPUT:\n{run_row['check_output']}\n\n"
        )
    prompt = REPORT_TEMPLATE.format(
        prompt=job["prompt"], output=run_row["output_text"] or "(no output)",
        check_section=check_section,
    )
    fake_job = job  # same agent/model/dir settings
    run_cwd = job["dir"] if (job["dir"] and job["dir"] != ".") else None
    log_path = str(LOG_DIR / f"{job['name']}-{ts}-report.log")
    report_timeout = max(job["timeout_s"], 120)  # at least 2 min for QA
    code, session_id, text = run_agent(
        build_cmd(prompt, fake_job, f"{job['name']}-{ts}-report"), log_path,
        timeout=report_timeout, cwd=run_cwd
    )
    score_m = SCORE_RE.search(text or "")
    verdict_m = VERDICT_RE.search(text or "")
    score = int(score_m.group(1)) if score_m else None
    verdict = verdict_m.group(1).upper() if verdict_m else None
    conn.execute(
        "UPDATE runs SET report_session_id=?, report_text=?, report_score=?, status=? WHERE id=?",
        (session_id, text[-30000:], score, verdict or "UNKNOWN", run_row["id"]),
    )
    conn.commit()
    return score, verdict, text


# ---------------- pipeline ----------------

def execute_job(job_id):
    conn = db()
    try:
        _execute_job_inner(conn, job_id)
    except Exception as e:
        log_event("job_error", job_id=job_id, error=str(e))
        traceback.print_exc()
        conn.execute(
            "UPDATE jobs SET status='pending', deferred_since=NULL, deferred_reason=NULL, "
            "deferred_workers=NULL, deferred_busy=NULL WHERE id=?",
            (job_id,),
        )
        conn.commit()
    finally:
        conn.close()


def _execute_job_inner(conn, job_id):
    job = conn.execute("SELECT * FROM jobs WHERE id=?", (job_id,)).fetchone()
    if not job:
        return
    started = time.time()
    cur = conn.execute(
        "INSERT INTO runs (job_id, started_at, status) VALUES (?, ?, 'running')",
        (job_id, started),
    )
    run_id = cur.lastrowid
    # Release the write lock NOW so other jobs are not blocked while the
    # (potentially long) opencode subprocess runs. Without this commit the
    # transaction stays open for the whole subprocess duration and every other
    # job's status write fails with "database is locked".
    conn.commit()
    ts = datetime.now().strftime("%Y%m%d-%H%M%S")
    log_event("run_start", job=job["name"], run=run_id)

    run_cwd = job["dir"] if (job["dir"] and job["dir"] != ".") else None
    log_path = str(LOG_DIR / f"{job['name']}-{ts}.log")
    # --- main task with ONE retry on transient provider errors ---
    # Transient mid-stream failures (interrupted stream, ECONNRESET, 429 rate
    # limits) kill the opencode client but usually leave the work done or
    # near-done. Retrying once resumes in the SAME session (--session flag)
    # when we captured one, so the run continues instead of starting over.
    code, session_id, output = None, None, ""
    # Codex/agy handle transport retries themselves (and _with_resume_session
    # is opencode-only: a retry without it would replay the whole task as a
    # fresh conversation), so a single attempt for those backends.
    attempt_limit = 1 if job["backend"] in ("codex", "agy") else MAX_ATTEMPTS
    total_timeout = job["timeout_s"] or 10800
    deadline = started + total_timeout
    # Codex/agy: single attempt (see attempt_limit above).
    for attempt in range(1, attempt_limit + 1):
        # If self_heal/another process finalized this run while we were
        # between attempts, stop: never overwrite an ABORTED run or re-fire
        # its chain from a stale worker thread.
        cur_run = conn.execute(
            "SELECT status, finished_at FROM runs WHERE id=?", (run_id,)
        ).fetchone()
        if not cur_run or cur_run["status"] != "running" or cur_run["finished_at"] is not None:
            log_event("run_aborted_externally", job=job["name"], run=run_id)
            return
        title = f"{job['name']}-{ts}" + (f"-retry{attempt}" if attempt > 1 else "")
        cmd = build_cmd(compose_message(job), job, title)
        if attempt > 1 and session_id:
            if deadline - time.time() <= RETRY_DELAY_S + 30:
                log_event("run_retry_skipped", job=job["name"], run=run_id,
                          reason="insufficient time budget")
                break
            cmd = _with_resume_session(cmd, session_id)
            with open(log_path, "a") as logf:
                logf.write(f"\n[retry] attempt {attempt}/{MAX_ATTEMPTS} after transient error; "
                           f"resuming session {session_id or 'n/a'} after {RETRY_DELAY_S}s\n")
                logf.flush()
            time.sleep(RETRY_DELAY_S)
            log_event("run_retry", job=job["name"], run=run_id, attempt=attempt,
                      resume_session=bool(session_id))
        # Each attempt shares the ONE job timeout budget: a retry must not
        # restart the clock and outlive timeout_s (which made self_heal mark
        # the run ABORTED while the retry thread kept burning a worker slot).
        attempt_timeout = int(deadline - time.time())
        if attempt_timeout < 5:
            log_event("run_retry_skipped", job=job["name"], run=run_id,
                      reason="time budget exhausted")
            break
        code, session_id, output = run_agent(
            cmd, log_path, timeout=attempt_timeout, cwd=run_cwd, append=(attempt > 1)
        )
        log_event("task_finished", job=job["name"], run=run_id, exit_code=code,
                  session=session_id, duration_s=round(time.time() - started, 1),
                  attempt=attempt)
        if code == 0:
            break
        if attempt >= attempt_limit or not _is_transient_failure(log_path):
            break

    # Guard against finalizing a run that self_heal already aborted.
    cur_run = conn.execute(
        "SELECT status, finished_at FROM runs WHERE id=?", (run_id,)
    ).fetchone()
    if not cur_run or cur_run["status"] != "running" or cur_run["finished_at"] is not None:
        log_event("run_aborted_externally", job=job["name"], run=run_id)
        return

    # --- optional verifier task ---
    # Quarantine: if the last 3 finished runs of this job all failed their
    # check, the check itself is presumed stale (not the work) — skip it and
    # tag the run so the dashboard shows SUCCESS instead of FAILURE.
    # Skipping also saves a wasted verifier run (efficiency).
    # The check re-arms automatically on the next SUCCESS.
    check_session = check_output = None
    check_passed = None
    check_skipped_stale = False
    if job["check_prompt"] and code == 0:
        recent = conn.execute(
            "SELECT check_passed FROM runs WHERE job_id=? AND id!=? "
            "AND check_passed IS NOT NULL ORDER BY id DESC LIMIT 3",
            (job_id, run_id),
        ).fetchall()
        if len(recent) == 3 and all(r[0] == 0 for r in recent):
            check_skipped_stale = True
            log_event("check_quarantined", job=job["name"], run=run_id,
                      reason="last 3 checks failed; check presumed stale")
    if job["check_prompt"] and code == 0 and not check_skipped_stale:
        # Fresh verifier run (no --session resume): resuming a finished
        # session returns empty output and a guaranteed CHECK: FAIL.
        # Keep the verification input small: instructions + task output tail.
        full_prompt = (
            "You are verifying the result of an automated task. "
            "Work in the job directory, inspect files/commands yourself. "
            "End your reply with exactly one line: 'CHECK: PASS' or 'CHECK: FAIL'.\n\n"
            f"VERIFICATION INSTRUCTIONS:\n{job['check_prompt']}\n\n"
            f"TASK OUTPUT (tail):\n{(output or '')[-8000:]}"
        )
        c_log = str(LOG_DIR / f"{job['name']}-{ts}-check.log")
        check_timeout = max(30, min(total_timeout,
                                    int(deadline - time.time())))  # share run budget
        check_cmd = build_cmd(full_prompt, job, f"{job['name']}-{ts}-check")
        _, check_session, check_output = run_agent(
            check_cmd, c_log, timeout=check_timeout, cwd=run_cwd
        )
        m = CHECK_RE.search(check_output or "")
        check_passed = 1 if (m and m.group(1).upper() == "PASS") else 0
        log_event("check_finished", job=job["name"], run=run_id,
                  passed=bool(check_passed))

    finished = time.time()
    # exit_code -3 marks quota exhaustion distinctly from FAILED, so the
    # dashboard/history can filter it and the QA/report path can skip it.
    if code != 0 and job["check_prompt"] is None and _is_quota_failure(log_path):
        code = -3
        log_event("quota_hit", job=job["name"], run=run_id)
    conn.execute(
        """UPDATE runs SET finished_at=?, duration_s=?, exit_code=?, session_id=?,
           output_text=?, log_path=?, check_session_id=?, check_output=?, check_passed=?,
           check_note=? WHERE id=?""",
        (finished, round(finished - started, 1), code, session_id,
         output[-50000:], log_path, check_session,
         (check_output or "")[-20000:] if check_output else None,
         check_passed,
         ("check quarantined: last 3 checks failed; check presumed stale"
          if check_skipped_stale else None),
         run_id),
    )
    conn.commit()

    # --- deliver the REAL result to the user's email thread (ASAP) ---
    # If this job was spawned from an email request, reply directly to that
    # thread with the actual task output (not just a QA report), so the user
    # reliably receives the deliverable without waiting for the QA pass below.
    try:
        email_cfg = load_config()
        if email_cfg and email_cfg.get("enabled"):
            origin_mid = get_email_link_for_job(job["name"])
            if origin_mid:
                user_html = format_user_result_email(
                    job_name=job["name"], run_id=run_id,
                    exit_code=code, duration_s=round(finished - started, 1),
                    output_tail=(output or "").strip(), report_text=None,
                    score=None, verdict=None, check_passed=check_passed,
                )
                user_sent = send_email(
                    "Re: sched", user_html, email_cfg,
                    in_reply_to=origin_mid, references=origin_mid,
                )
                if user_sent:
                    mark_email_result_sent(origin_mid, job["name"])
                log_event("user_email_sent", job=job["name"], run=run_id, ok=user_sent)
    except Exception as e:
        log_event("user_email_error", job=job["name"], run=run_id, error=str(e))

    # --- finalize run + job status NOW (before any QA email) so a slow/hanging
    #     SMTP send can never strand the job in 'running' and trigger the
    #     self_heal re-dispatch loop. ---
    if check_skipped_stale:
        final = "SUCCESS"
    else:
        final = _run_final_status({"exit_code": code, "check_passed": check_passed})
    conn.execute("UPDATE runs SET status=? WHERE id=?", (final, run_id))
    nxt = compute_next_run(dict(job, last_run_at=finished))
    if nxt is None:
        conn.execute(
            "UPDATE jobs SET last_run_at=?, next_run_at=?, enabled=0, status='done', "
            "deferred_since=NULL, deferred_reason=NULL, deferred_workers=NULL, "
            "deferred_busy=NULL WHERE id=?",
            (finished, finished, job_id),
        )
        log_event("job_completed_once", job=job["name"])
    else:
        conn.execute(
            "UPDATE jobs SET last_run_at=?, next_run_at=?, status='pending', "
            "deferred_since=NULL, deferred_reason=NULL, deferred_workers=NULL, "
            "deferred_busy=NULL WHERE id=?",
            (finished, nxt, job_id),
        )
    conn.commit()
    # --- chain dependents: auto-start children whose link condition matches ---
    try:
        fired = trigger_dependents(conn, dict(job, id=job_id), final)
    except Exception as e:
        log_event("chain_error", job=job["name"], run=run_id, error=str(e))
        fired = []
    print(f"[{datetime.now():%H:%M:%S}] '{job['name']}' exit={code} -> "
          f"{'done' if nxt is None else datetime.fromtimestamp(nxt).strftime('%Y-%m-%d %H:%M')}"
          + (f" chain->{','.join(fired)}" if fired else ""))

    # --- QA email + agent report run off the critical path in a detached
    #     thread; they must NOT finalize job/run status (done above). ---
    def _send_mail():
        try:
            email_cfg = load_config()
            if email_cfg and email_cfg.get("enabled"):
                _send_event_email(email_cfg, job, run_id, code, started, finished,
                                  output, check_passed)
        except Exception as e:
            log_event("email_error", job=job["name"], run=run_id, error=str(e))
    threading.Thread(target=_send_mail, daemon=True).start()


def _send_event_email(email_cfg, job, run_id, code, started, finished,
                      output, check_passed):
    """Build and send the operational QA email + agent quality report.

    Runs in a detached thread: must NOT touch the caller's DB connection or
    job/run status (those are finalized by the caller in the main thread).
    Opens its own DB connection for the optional report generation.
    """
    out_tail = (output or "").strip()
    # optional agent quality report (own connection; may take a few minutes)
    score = verdict = None
    report = None
    if job["report_enabled"]:
        try:
            c = db()
            ts = datetime.now().strftime("%Y%m%d-%H%M%S")
            run_row = c.execute("SELECT * FROM runs WHERE id=?", (run_id,)).fetchone()
            score, verdict, report = generate_report(c, job, run_row, ts)
            c.close()
            log_event("report_generated", job=job["name"], run=run_id,
                      score=score, verdict=verdict)
        except Exception as e:
            log_event("report_error", job=job["name"], run=run_id, error=str(e))
    rpt = (report or "") if job["report_enabled"] else None
    if code == 0 and (score is None or score >= 7):
        label = "SUCCESS"
    elif code == -1:
        label = "TIMEOUT"
    elif code == 0:
        label = "DONE"
    else:
        label = "FAILED"
    subject = f"[Scheduler] {job['name']} — {label}"
    if score is not None:
        subject += f" (score {score}/10)"
    html = format_run_email(
        job_name=job["name"], run_id=run_id, exit_code=code,
        duration_s=round(finished - started, 1), score=score,
        verdict=verdict, check_passed=check_passed,
        prompt=job["prompt"], output_tail=out_tail, report_text=rpt,
    )
    try:
        from mail_inbox import send_event_log_reply, ensure_thread_root
        ensure_thread_root(get_mail_db(), email_cfg)
        sent = send_event_log_reply(email_cfg, subject, html)
    except Exception:
        sent = send_email(subject, html, email_cfg)
    log_event("email_sent", job=job["name"], run=run_id, ok=sent)


class Runner:
    def __init__(self, workers):
        self.workers = workers
        self.threads = []
        self.job_threads = {}  # job_id -> live worker thread
        self.submitted_at = {}  # job_id -> timestamp of last submit

    def busy(self):
        self.threads[:] = [t for t in self.threads if t.is_alive()]
        self.job_threads = {jid: t for jid, t in self.job_threads.items()
                            if t.is_alive()}
        return len(self.threads)

    def active_job_ids(self):
        """Jobs with a live worker thread in this daemon."""
        self.busy()
        return set(self.job_threads)

    def submit(self, job_id):
        self.submitted_at[job_id] = time.time()
        # prune entries older than 10 min
        cutoff = time.time() - 600
        for jid in [j for j, ts in self.submitted_at.items() if ts < cutoff]:
            del self.submitted_at[jid]
        t = threading.Thread(target=execute_job, args=(job_id,), daemon=True)
        t.start()
        self.threads.append(t)
        self.job_threads[job_id] = t

    def just_submitted(self, job_id, window_s=120):
        return time.time() - self.submitted_at.get(job_id, 0) < window_s


def _run_final_status(run):
    """Derive a final run status from exit_code / verifier result."""
    if run["check_passed"] is not None:
        return "SUCCESS" if run["check_passed"] else "FAILURE"
    ec = run["exit_code"]
    if ec == -1:
        return "TIMEOUT"
    if ec == -3:
        return "QUOTA"
    if ec == 0:
        return "SUCCESS"
    return "FAILED"


DEAD_PROC_GRACE_S = 180   # let the worker spawn its `opencode run` child first
DEAD_PROC_MAX_AGE_S = 900  # long runs can pause ~90s between transient retries


def _live_job_names():
    """Job names with a live scheduler agent process."""
    names = set()
    try:
        for pid, argv in _iter_proc_cmdlines():
            title = _agent_title(pid, argv)
            if not title or title == "mail-scheduler-agent":
                continue
            m = TITLE_RE.match(title)
            names.add(m.group("job") if m else title)
    except Exception:
        pass
    return names


def _job_in_cycle(conn, job_id):
    """True if following child links from job_id can reach job_id again."""
    seen = {job_id}
    stack = [job_id]
    try:
        limit = conn.execute("SELECT COUNT(*) FROM jobs").fetchone()[0] + 1
    except Exception:
        limit = 1000
    while stack and len(seen) < limit:
        for lk in conn.execute(
            "SELECT child_id FROM job_links WHERE parent_id=?", (stack.pop(),)
        ).fetchall():
            child = lk["child_id"]
            if child == job_id:
                return True
            if child not in seen:
                seen.add(child)
                stack.append(child)
    return False


def self_heal(conn, now, just_submitted=None, active_jobs=None):
    """Repair run/job records stranded by daemon crashes or mid-run kills.

    - runs that logged a finish (finished_at set) but are still status='running'
      get a real final status.
    - runs that never finished are marked ABORTED when their worker process is
      gone (after a short grace) or when they pass (timeout_s + grace). For
      relay loops this also fires ALWAYS-linked dependents, so an orphaned run
      can never drop the baton and kill the loop.
    - jobs stranded in 'running' with no in-progress run are reset to 'pending'
      (or 'done' for @once jobs that already completed), so the daemon can pick
      them up again. Relay nodes whose baton was passed on stay done: their
      successor re-arms them when the cycle comes back around.
    - just_submitted(job_id) -> True skips jobs dispatched moments ago whose
      worker thread has not inserted its run row yet (prevents double-fire).
    """
    repairs = []
    # 1. finished-but-still-running runs -> real final status
    for r in conn.execute(
        "SELECT id, exit_code, check_passed FROM runs "
        "WHERE status='running' AND finished_at IS NOT NULL"
    ).fetchall():
        st = _run_final_status(r)
        conn.execute("UPDATE runs SET status=? WHERE id=?", (st, r["id"]))
        repairs.append(f"run#{r['id']} finish->{st}")
    # 2. orphan runs: the worker process is gone, or the run is past timeout.
    #    Fire ALWAYS-linked dependents here: a relay loop must keep running
    #    even when one of its nodes dies before reporting a normal finish.
    orphan_fired = {}  # job_id -> children re-armed by this heal
    live_jobs = _live_job_names()
    for j in conn.execute("SELECT id, name, timeout_s FROM jobs").fetchall():
        if active_jobs and j["id"] in active_jobs:
            # The daemon still has a live worker thread for this job (e.g. a
            # retry attempt is running), so it is not an orphan. Never abort
            # a run out from under a live worker: the old thread keeps its
            # worker slot while the DB says the run is gone, leaking capacity.
            continue
        grace = (j["timeout_s"] or 10800) + 180
        for r in conn.execute(
            "SELECT id, started_at FROM runs "
            "WHERE job_id=? AND status='running' AND finished_at IS NULL",
            (j["id"],),
        ).fetchall():
            age = now - (r["started_at"] or now)
            # A retry sleeps ~90s with no child process, hence the grace
            # window; beyond that a missing process means the run was killed
            # (daemon restart, OOM, manual kill) regardless of run age. Older
            # code capped this at 900s, which left 30m+ runs stuck 'running'
            # for hours after a daemon restart instead of recovering them.
            dead_proc = DEAD_PROC_GRACE_S < age and j["name"] not in live_jobs
            timed_out = age > grace
            if not (dead_proc or timed_out):
                continue
            conn.execute(
                "UPDATE runs SET status='ABORTED', finished_at=? "
                "WHERE id=? AND status='running' AND finished_at IS NULL",
                (now, r["id"]),
            )
            repairs.append(f"run#{r['id']} orphan->ABORTED")
            job_row = conn.execute("SELECT * FROM jobs WHERE id=?", (j["id"],)).fetchone()
            fired = trigger_dependents(conn, job_row, "ABORTED")
            if fired:
                orphan_fired[j["id"]] = fired
                log_event("relay_recovered", job=j["name"], run=r["id"],
                          reason="dead-process" if dead_proc else "timeout",
                          children=fired)
    # 3. jobs stranded in 'running' with no live run -> reset
    for j in conn.execute(
        "SELECT id, name, schedule, timeout_s FROM jobs WHERE status='running' AND name NOT LIKE 'calc-%'"
    ).fetchall():
        if just_submitted and just_submitted(j["id"]):
            continue  # dispatched moments ago; worker thread still starting
        grace = (j["timeout_s"] or 10800) + 180
        live = conn.execute(
            "SELECT 1 FROM runs WHERE job_id=? AND status='running' "
            "AND finished_at IS NULL AND (? - started_at) <= ? LIMIT 1",
            (j["id"], now, grace),
        ).fetchone()
        if live:
            continue
        fired = orphan_fired.get(j["id"], [])
        if fired and _job_in_cycle(conn, j["id"]):
            # Relay node: the baton was handed to its successor. Leaving this
            # node pending too would start a second worker on the same repo;
            # the cycle re-arms it when it comes back around.
            conn.execute("UPDATE jobs SET status='done', enabled=0 WHERE id=?", (j["id"],))
            repairs.append(f"job#{j['id']} {j['name']} -> done (relay passed on)")
            continue
        if parse_schedule(j["schedule"])[0] == "once":
            done = conn.execute(
                "SELECT 1 FROM runs WHERE job_id=? AND status IN "
                "('SUCCESS','DONE','TIMEOUT','FAILURE') LIMIT 1",
                (j["id"],),
            ).fetchone()
            if done:
                conn.execute("UPDATE jobs SET status='done', enabled=0 WHERE id=?", (j["id"],))
                repairs.append(f"job#{j['id']} {j['name']} -> done")
                continue
        # Recurring or first-run @once job: re-arm it now. @once jobs with a
        # parent are parked at creation (next_run far in the future), so the
        # next_run_at reset is essential or they never actually retry.
        conn.execute(
            "UPDATE jobs SET status='pending', next_run_at=?, enabled=1, "
            "deferred_since=NULL, deferred_reason=NULL, deferred_workers=NULL, "
            "deferred_busy=NULL WHERE id=?",
            (now, j["id"]),
        )
        repairs.append(f"job#{j['id']} {j['name']} -> pending")
    if repairs:
        conn.commit()
        log_event("self_heal", repairs=repairs)
    return repairs


def prune_logs(max_age_days=LOG_RETENTION_DAYS, keep_min=50):
    """Delete run *.log files older than max_age_days; keep newest keep_min.

    Never touches journals (activity.jsonl/journal.md), check/report logs of
    retained runs are pruned together with the main log by age. Backups of
    scheduler.db/scheduler.py (*.bak-*) are kept (small, safety-critical).
    """
    try:
        logs = [p for p in LOG_DIR.glob("*.log")
                if not p.name.startswith(("activity", "journal"))]
        logs.sort(key=lambda p: p.stat().st_mtime)
        cutoff = time.time() - max_age_days * 86400
        doomed = [p for p in logs if p.stat().st_mtime < cutoff]
        # always keep the newest keep_min regardless of age
        keep = set(logs[-keep_min:] if keep_min and len(logs) > keep_min else logs[-keep_min:] if keep_min else [])
        freed = 0
        for p in doomed:
            if p in keep:
                continue
            try:
                freed += p.stat().st_size
                p.unlink()
            except OSError:
                pass
        if doomed:
            log_event("logs_pruned", removed=sum(1 for p in doomed if p not in keep),
                      freed_mb=round(freed / 1e6, 1))
    except Exception as e:
        print(f"log prune error: {e}", file=sys.stderr)


def daemon_loop(poll, workers):
    LOG_DIR.mkdir(exist_ok=True)
    prune_logs()  # startup prune
    _last_prune_day = datetime.now().date()
    # A runtime setting (set from the WebUI / `set-workers`) overrides the
    # CLI --workers value and takes effect on the next loop without a restart.
    conn = db()
    override = get_daemon_workers_setting(conn)
    conn.close()
    effective_workers = override or workers
    runner = Runner(effective_workers)
    log_event("daemon_started", poll=poll, workers=effective_workers,
              cli_workers=workers, runtime_override=override)
    print(f"scheduler daemon started (poll={poll}s, workers={effective_workers}) db={DB_PATH}")
    # self-heal at startup (catches leftovers from a previous crashed instance).
    try:
        c = db()
        self_heal(c, time.time())
        c.close()
    except Exception as e:
        print(f"self-heal error: {e}", file=sys.stderr)
    while True:
        try:
            runner.threads[:] = [t for t in runner.threads if t.is_alive()]
            conn = db()
            # Pick up live worker-limit changes from the settings table.
            new_override = get_daemon_workers_setting(conn)
            new_workers = new_override or workers
            if new_workers != effective_workers:
                old_workers = effective_workers
                effective_workers = new_workers
                runner.workers = effective_workers
                log_event("daemon_workers_changed", old=old_workers,
                          workers=effective_workers, source="runtime_setting")
                print(f"[{datetime.now():%H:%M:%S}] worker limit changed "
                      f"{old_workers} -> {effective_workers}")
            # heal FIRST so a job dispatched below is never reaped in the same
            # iteration before its worker thread inserts the run row.
            try:
                self_heal(conn, time.time(), runner.just_submitted,
                          active_jobs=runner.active_job_ids())
            except Exception as e:
                print(f"self-heal error: {e}", file=sys.stderr)
            # If the worker limit was lowered below the number already running,
            # existing runs are left alone and new ones wait until busy < limit.
            busy = runner.busy()
            # FIFO fairness: earliest due time first, oldest id breaks ties.
            # Deferred jobs stay due (next_run_at is not bumped into the
            # future) so they are first in line when a slot frees.
            due = conn.execute(
                "SELECT id, name, deferred_since, next_run_at FROM jobs "
                "WHERE enabled=1 AND status='pending' AND next_run_at<=? "
                "AND name NOT LIKE 'calc-%' "
                "ORDER BY next_run_at ASC, id ASC",
                (time.time(),),
            ).fetchall()
            dispatched_deferred = False
            for row in due:
                if dispatched_deferred:
                    # Never burst a backlog of deferred jobs: start only the
                    # oldest one per poll; remaining ones stay queued.
                    break
                busy = runner.busy()
                if busy >= effective_workers:
                    # Every worker slot is occupied: defer this due job instead
                    # of starting it. It remains due and is re-checked each poll.
                    now = time.time()
                    conn.execute(
                        "UPDATE jobs SET deferred_since=COALESCE(deferred_since, ?), "
                        "deferred_reason='all_workers_busy', deferred_workers=?, "
                        "deferred_busy=? WHERE id=? AND status='pending'",
                        (now, effective_workers, busy, row["id"]),
                    )
                    conn.commit()
                    if row["deferred_since"] is None:
                        log_event("job_deferred", job=row["name"],
                                  reason="all_workers_busy", workers=effective_workers,
                                  busy=busy, retry_s=poll)
                    continue
                was_deferred = row["deferred_since"] is not None
                cur = conn.execute(
                    "UPDATE jobs SET status='running', deferred_since=NULL, "
                    "deferred_reason=NULL, deferred_workers=NULL, deferred_busy=NULL "
                    "WHERE id=? AND status='pending'",
                    (row["id"],),
                )
                conn.commit()
                if cur.rowcount:
                    runner.submit(row["id"])
                    if was_deferred:
                        log_event("job_deferred_dispatched", job=row["name"],
                                  waited_s=round(max(0, time.time() - row["deferred_since"]), 1),
                                  queue_remaining=max(0, len(due) - 1))
                        dispatched_deferred = True
            conn.close()
        except Exception as e:
            print(f"loop error: {e}", file=sys.stderr)
        if datetime.now().date() != _last_prune_day:
            _last_prune_day = datetime.now().date()
            prune_logs()
        time.sleep(poll)


# ---------------- CLI ----------------

def get_job(conn, ident):
    return conn.execute("SELECT * FROM jobs WHERE id=? OR name=?", (ident, ident)).fetchone()


def cmd_add(args):
    if args.once:
        schedule = "@once"
    elif args.every:
        schedule = f"@every {args.every}"
    elif args.schedule:
        schedule = args.schedule
    else:
        sys.exit("error: need --schedule, --every or --once")
    parse_schedule(schedule)  # validate early
    after_on = (getattr(args, "after_on", None) or "SUCCESS").upper()
    if after_on not in LINK_ON:
        sys.exit(f"error: --after-on must be one of {', '.join(LINK_ON)}")
    # A @once job that has a parent must not self-fire at creation: it waits
    # for the parent to finish (trigger_dependents re-arms it). The root job of
    # a relay loop has no parent and therefore starts immediately.
    nr = time.time() + (315360000 if schedule == "@once" and getattr(args, "after", None) else 5)
    conn = db()
    try:
        cur = conn.execute(
            """INSERT INTO jobs (name, prompt, dir, schedule, agent, model, auto_approve,
               check_prompt, report_enabled, timeout_s, next_run_at, created_at, backend)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)""",
            (args.name, args.prompt, args.dir, schedule, args.agent, args.model,
             1 if args.auto else 0, args.check_prompt,
             0 if args.no_report else 1, args.timeout, nr, time.time(), args.backend),
        )
        new_id = cur.lastrowid
        # chain wiring: --after parents (this job waits for them),
        # --trigger children (existing jobs that wait for this one)
        allow_cycle = getattr(args, "allow_cycle", False)
        for pj in _resolve_jobs(conn, getattr(args, "after", None)):
            add_link(conn, new_id, pj["id"], after_on, allow_cycle=allow_cycle)
        for cj in _resolve_jobs(conn, getattr(args, "trigger", None)):
            add_link(conn, cj["id"], new_id, after_on, allow_cycle=allow_cycle)
        conn.commit()
        log_event("job_added", job=args.name, schedule=schedule,
                  has_check=bool(args.check_prompt), report=not args.no_report,
                  after=getattr(args, "after", None), trigger=getattr(args, "trigger", None))
        print(f"added job #{new_id}: {args.name} [{schedule}]")
    except sqlite3.IntegrityError:
        sys.exit(f"error: job named '{args.name}' already exists")
    finally:
        conn.close()


def _job_visibility_where(args, alias=""):
    """Default views hide archived + done jobs; --all shows everything."""
    show_all = bool(getattr(args, "all", False))
    if show_all:
        return "", []
    p = f"{alias}." if alias else ""
    return f"WHERE {p}archived=0 AND {p}status!='done'", []


def cmd_list(args):
    conn = db()
    where, _ = _job_visibility_where(args)
    rows = conn.execute(f"SELECT * FROM jobs {where} ORDER BY id").fetchall()
    hidden = 0
    if not getattr(args, "all", False):
        hidden = conn.execute(
            "SELECT COUNT(*) FROM jobs WHERE archived=1 OR status='done'").fetchone()[0]
    if getattr(args, "json", False):
        print(json.dumps({"jobs": [dict(r) for r in rows], "hidden": hidden}))
    else:
        if not rows:
            print("no jobs (all hidden)" if hidden else "no jobs")
        for r in rows:
            nxt = (datetime.fromtimestamp(r["next_run_at"]).strftime("%Y-%m-%d %H:%M")
                   if r["next_run_at"] and r["enabled"] else "-")
            arch = " [archived]" if r["archived"] else ""
            print(f"#{r['id']:>3} [{'on ' if r['enabled'] else 'off'}] {r['name']:<24} "
                  f"{r['schedule']:<14} backend={r['backend']} status={r['status']:<8} next={nxt}{arch}")
        if hidden:
            print(f"(+{hidden} hidden archived/done — use `list --all` to see them)")
    conn.close()


def cmd_hide(args, archived=1):
    conn = db()
    j = get_job(conn, args.job)
    if j:
        conn.execute("UPDATE jobs SET archived=? WHERE id=?", (archived, j["id"]))
        conn.commit()
        log_event("job_hidden" if archived else "job_unhidden", job=j["name"])
        print(f"{'hid' if archived else 'unhid'} '{j['name']}'"
              f"{' (excluded from default views)' if archived else ''}")
    else:
        print("no such job")
    conn.close()


def _last_run_summary(conn, job_id):
    return conn.execute(
        "SELECT status, exit_code, report_score, check_passed, started_at FROM runs "
        "WHERE job_id=? AND status!='running' ORDER BY id DESC LIMIT 1",
        (job_id,)).fetchone()


def cmd_overview(args):
    """Tiny state summary for agents: no prompts, no output blobs."""
    conn = db()
    where, _ = _job_visibility_where(args, alias="j")
    jobs = [dict(r) for r in conn.execute(f"SELECT * FROM jobs j {where} ORDER BY id")]
    now = time.time()
    running = [j["name"] for j in jobs if j["status"] == "running"]
    due = sorted(
        [j for j in jobs if j["enabled"] and j["status"] != "running" and j["next_run_at"]],
        key=lambda j: j["next_run_at"])[:3]
    fails = conn.execute(
        """SELECT j.name, r.exit_code, r.status FROM runs r JOIN jobs j ON j.id=r.job_id
           WHERE r.status IN ('FAILURE','TIMEOUT','QUOTA','ABORTED')
           ORDER BY r.id DESC LIMIT 5""").fetchall()
    links = conn.execute("SELECT COUNT(*) FROM job_links").fetchone()[0]
    hidden = conn.execute(
        "SELECT COUNT(*) FROM jobs WHERE archived=1 OR status='done'").fetchone()[0]
    out = {
        "now": datetime.fromtimestamp(now).strftime("%Y-%m-%d %H:%M:%S"),
        "active": len(jobs),
        "running": running,
        "due_next": [{"job": j["name"],
                      "in": max(0, int(j["next_run_at"] - now))} for j in due],
        "last_failures": [dict(f) for f in fails],
        "chains": links,
        "hidden": hidden,
    }
    if getattr(args, "json", False):
        print(json.dumps(out, indent=2))
    else:
        print(f"active={out['active']} running={running or '-'} "
              f"chains={links} hidden={hidden}")
        for d in out["due_next"]:
            print(f"  due: {d['job']} in {d['in']}s")
        for f in out["last_failures"]:
            print(f"  failed: {f['name']} ({f['status']}/exit={f['exit_code']})")
    conn.close()


def cmd_health(args):
    """One line per job. Archived/done hidden unless --all. No prompts."""
    conn = db()
    where, _ = _job_visibility_where(args)
    rows = conn.execute(f"SELECT * FROM jobs {where} ORDER BY id").fetchall()
    now = time.time()
    out = []
    for r in rows:
        lr = _last_run_summary(conn, r["id"])
        if lr:
            last = ("OK" if lr["exit_code"] == 0 else f"exit={lr['exit_code']}")
            if lr["check_passed"] == 0:
                last += "/CHECK-FAIL"
        else:
            last = "never-ran"
        nxt = "-" if not (r["enabled"] and r["next_run_at"]) else (
            "due-now" if r["next_run_at"] <= now else f"in{int(r['next_run_at'] - now)}s")
        out.append({"job": r["name"], "state": r["status"],
                    "enabled": bool(r["enabled"]), "last": last, "next": nxt})
    if getattr(args, "json", False):
        print(json.dumps({"jobs": out}, indent=2))
    else:
        for o in out:
            print(f"{o['job']:<24} {o['state']:<8} "
                  f"{'on' if o['enabled'] else 'off':<3} last={o['last']:<18} next={o['next']}")
    conn.close()


def cmd_state(args):
    """Curated single-job state for weaker models: truncated prompt, last 3 runs."""
    conn = db()
    j = get_job(conn, args.job)
    if not j:
        sys.exit(f"no such job: {args.job}")
    j = dict(j)
    parents = conn.execute(
        """SELECT j.name, l.on_status FROM job_links l JOIN jobs j ON j.id=l.parent_id
           WHERE l.child_id=? ORDER BY j.name""", (j["id"],)).fetchall()
    children = conn.execute(
        """SELECT j.name, l.on_status FROM job_links l JOIN jobs j ON j.id=l.child_id
           WHERE l.parent_id=? ORDER BY j.name""", (j["id"],)).fetchall()
    runs = conn.execute(
        "SELECT id, status, exit_code, check_passed, report_score, started_at, duration_s"
        " FROM runs WHERE job_id=? ORDER BY id DESC LIMIT 3", (j["id"],)).fetchall()
    full = bool(getattr(args, "full", False))
    prompt = j["prompt"] if full else (j["prompt"][:300] + ("…" if len(j["prompt"]) > 300 else ""))
    out = {
        "job": j["name"], "enabled": bool(j["enabled"]), "archived": bool(j["archived"]),
        "status": j["status"], "schedule": j["schedule"], "model": j["model"],
        "timeout_s": j["timeout_s"],
        "waits_for": [dict(p) for p in parents],
        "triggers": [dict(c) for c in children],
        "prompt": prompt,
        "last_runs": [dict(r) for r in runs],
    }
    if getattr(args, "json", False):
        print(json.dumps(out, indent=2, default=str))
    else:
        print(f"{out['job']} enabled={out['enabled']} archived={out['archived']} "
              f"status={out['status']} schedule={out['schedule']} model={out['model']}")
        if parents:
            print("waits_for: " + ", ".join(f"{p['name']}({p['on_status']})" for p in out["waits_for"]))
        if children:
            print("triggers: " + ", ".join(f"{c['name']}({c['on_status']})" for c in out["triggers"]))
        print(f"prompt: {prompt}")
        for r in out["last_runs"]:
            print(f"  run#{r['id']} {r['status']} exit={r['exit_code']} "
                  f"score={r['report_score']}")
    conn.close()


def cmd_link(args):
    conn = db()
    child = get_job(conn, args.child)
    if not child:
        sys.exit(f"error: no such job: {args.child}")
    on = (getattr(args, "on", None) or "SUCCESS").upper()
    for pj in _resolve_jobs(conn, args.after):
        add_link(conn, child["id"], pj["id"], on,
                 allow_cycle=getattr(args, "allow_cycle", False))
    conn.commit()
    log_event("job_linked", job=child["name"], after=args.after, on=on)
    print(f"linked '{child['name']}' after {args.after} (on {on})")
    conn.close()


def cmd_unlink(args):
    conn = db()
    child = get_job(conn, args.child)
    if not child:
        sys.exit(f"error: no such job: {args.child}")
    if getattr(args, "all", False):
        conn.execute("DELETE FROM job_links WHERE child_id=?", (child["id"],))
    else:
        for pj in _resolve_jobs(conn, args.after):
            conn.execute("DELETE FROM job_links WHERE child_id=? AND parent_id=?",
                         (child["id"], pj["id"]))
    conn.commit()
    log_event("job_unlinked", job=child["name"], after=getattr(args, "after", None))
    print(f"unlinked '{child['name']}'")
    conn.close()


def cmd_graph(args):
    conn = db()
    if getattr(args, "job", None):
        j = get_job(conn, args.job)
        if not j:
            sys.exit(f"no such job: {args.job}")
        filt = "WHERE l.child_id=? OR l.parent_id=?"
        params = (j["id"], j["id"])
    else:
        filt, params = "", ()
    links = conn.execute(
        "SELECT p.name AS parent, c.name AS child, l.on_status FROM job_links l "
        "JOIN jobs p ON p.id=l.parent_id JOIN jobs c ON c.id=l.child_id "
        f"{filt} ORDER BY p.name, c.name", params).fetchall()
    if getattr(args, "json", False):
        print(json.dumps({"links": [dict(l) for l in links]}, indent=2))
    else:
        if not links:
            print("no chains")
        for l in links:
            print(f"{l['parent']} --({l['on_status']})--> {l['child']}")
    conn.close()


def cmd_remove(args):
    conn = db()
    j = get_job(conn, args.job)
    if j:
        conn.execute("DELETE FROM job_links WHERE child_id=? OR parent_id=?", (j["id"], j["id"]))
        conn.execute("DELETE FROM runs WHERE job_id=?", (j["id"],))
        conn.execute("DELETE FROM jobs WHERE id=?", (j["id"],))
        conn.commit()
        log_event("job_removed", job=j["name"])
        print(f"removed job #{j['id']} '{j['name']}'")
    else:
        print("no such job")
    conn.close()


def cmd_rename(args):
    """Rename a job in place (keeps id, schedule, runs and chain links)."""
    conn = db()
    j = get_job(conn, args.job)
    if not j:
        sys.exit(f"error: no such job: {args.job}")
    new = args.new_name.strip()
    if not new:
        sys.exit("error: new name cannot be empty")
    clash = conn.execute("SELECT id FROM jobs WHERE name=?", (new,)).fetchone()
    if clash and clash["id"] != j["id"]:
        sys.exit(f"error: job named '{new}' already exists")
    conn.execute("UPDATE jobs SET name=? WHERE id=?", (new, j["id"]))
    conn.commit()
    log_event("job_renamed", job=new, old=j["name"])
    print(f"renamed '{j['name']}' -> '{new}' (id #{j['id']})")
    conn.close()


def cmd_configure(args):
    """Change a job in place without losing its history or chain links."""
    conn = db()
    try:
        j = get_job(conn, args.job)
        if not j:
            sys.exit(f"error: no such job: {args.job}")
        if args.prompt is not None and not args.prompt.strip():
            sys.exit("error: --prompt cannot be empty")
        if args.timeout is not None and args.timeout <= 0:
            sys.exit("error: --timeout must be positive")
        if args.model is not None and not args.model.strip():
            sys.exit("error: --model cannot be empty")
        backend = args.backend or j["backend"]
        model = args.model
        if model is None and backend == j["backend"]:
            model = j["model"]
        conn.execute("UPDATE jobs SET prompt=?, model=?, timeout_s=?, backend=? WHERE id=?",
                     (args.prompt if args.prompt is not None else j["prompt"],
                      model, args.timeout if args.timeout is not None else j["timeout_s"],
                      backend, j["id"]))
        conn.commit()
        log_event("job_configured", job=j["name"], model=model, backend=backend, timeout=args.timeout,
                  prompt_changed=args.prompt is not None)
        print(f"configured '{j['name']}' (id #{j['id']})")
    finally:
        conn.close()


def _related_group(conn, job_id, mode="loop"):
    """Find jobs linked to `job_id`.

    mode='loop': strongly-connected component (relay cycle containing job_id).
    mode='chain': full undirected connected component containing job_id.
    """
    links = conn.execute("SELECT parent_id, child_id FROM job_links").fetchall()
    children = {}
    undir = {}
    for lk in links:
        p, c = lk["parent_id"], lk["child_id"]
        children.setdefault(p, []).append(c)
        children.setdefault(c, [])
        undir.setdefault(p, set()).add(c)
        undir.setdefault(c, set()).add(p)

    def reachable(start, adj):
        seen, stack = set(), [start]
        while stack:
            n = stack.pop()
            if n not in seen:
                seen.add(n)
                stack.extend(adj.get(n, ()))
        return seen

    if mode == "chain":
        ids = reachable(job_id, undir)
    else:
        if job_id not in children:
            return []
        fwd = reachable(job_id, children)
        ids = {n for n in fwd if job_id in reachable(n, children)}
        if len(ids) <= 1:
            return []
    ph = ",".join("?" for _ in ids)
    return conn.execute(
        f"SELECT * FROM jobs WHERE id IN ({ph}) ORDER BY name",
        tuple(sorted(ids)),
    ).fetchall()


def _pause_job_row(conn, j):
    """Pause one job safely so triggers cannot re-arm it.

    - Sets enabled=0.
    - Flips status='done' -> 'pending' (because trigger_dependents() re-arms
      disabled+done @once children on ALWAYS/SUCCESS/FAILURE links!).
    - Preserves status='running' so an in-flight execution finishes cleanly and
      remains visible in Live Agents / pool counts.
    """
    new_status = "running" if j["status"] == "running" else "pending"
    conn.execute(
        "UPDATE jobs SET enabled=0, status=?, deferred_since=NULL, "
        "deferred_reason=NULL, deferred_workers=NULL, deferred_busy=NULL WHERE id=?",
        (new_status, j["id"]),
    )
    return new_status


def cmd_toggle(args, enabled):
    conn = db()
    try:
        j = get_job(conn, args.job)
        if not j:
            print("no such job")
            return
        if enabled:
            new_status = "running" if j["status"] == "running" else "pending"
            conn.execute(
                "UPDATE jobs SET enabled=1, status=?, deferred_since=NULL, "
                "deferred_reason=NULL, deferred_workers=NULL, deferred_busy=NULL WHERE id=?",
                (new_status, j["id"]),
            )
            conn.commit()
            log_event("job_toggled", job=j["name"], enabled=True)
            print(f"enabled '{j['name']}'")
            return
        new_status = _pause_job_row(conn, j)
        conn.commit()
        log_event("job_toggled", job=j["name"], enabled=False, status=new_status)
        extra = " (running now — finishes current run, then stops)" if new_status == "running" else ""
        print(f"disabled '{j['name']}'{extra}")
        # Warn loudly if this job sits inside a relay loop with other active members.
        loop_members = _related_group(conn, j["id"], mode="loop")
        others_live = [m for m in loop_members if m["id"] != j["id"] and (m["enabled"] or m["status"] in ("running", "done"))]
        if others_live:
            names = ", ".join(f"{m['name']}({m['status']}{',on' if m['enabled'] else ',off'})" for m in others_live)
            print(f"WARNING: '{j['name']}' is in a relay loop with active sibling(s): {names}")
            print(f"         To pause the entire loop cleanly: python3 scheduler.py pause {j['name']} --loop")
    finally:
        conn.close()


def cmd_pause(args):
    """Pause a job safely; with --loop or --chain, pause all linked members atomically."""
    conn = db()
    try:
        j = get_job(conn, args.job)
        if not j:
            sys.exit(f"no such job: {args.job}")
        if args.loop and args.chain:
            sys.exit("choose either --loop or --chain, not both")
        if args.loop or args.chain:
            mode = "loop" if args.loop else "chain"
            members = _related_group(conn, j["id"], mode=mode)
            if not members:
                members = [j]
            paused, running_now, already_off, skipped_archived = [], [], [], []
            for m in members:
                if m["archived"]:
                    skipped_archived.append(m["name"])
                    continue
                if m["status"] == "running":
                    running_now.append(m["name"])
                if not m["enabled"] and m["status"] != "done":
                    already_off.append(m["name"])
                    continue
                _pause_job_row(conn, m)
                paused.append(m["name"])
                log_event("job_toggled", job=m["name"], enabled=False,
                          status=("running" if m["status"] == "running" else "pending"),
                          via=f"pause-{mode}")
            conn.commit()
            print(f"paused {mode} for '{j['name']}': "
                  f"paused={len(paused)} [{', '.join(paused) or '-'}]  "
                  f"already_paused={len(already_off)} [{', '.join(already_off) or '-'}]")
            if running_now:
                print(f"running_now (will finish current run, then stop): {', '.join(running_now)}")
            if skipped_archived:
                print(f"skipped_archived: {', '.join(skipped_archived)}")
            return
        # Single-job safe pause (with relay-loop warning).
        new_status = _pause_job_row(conn, j)
        conn.commit()
        log_event("job_toggled", job=j["name"], enabled=False, status=new_status, via="pause")
        extra = " (running now — finishes current run, then stops)" if new_status == "running" else ""
        print(f"paused '{j['name']}'{extra}")
        loop_members = _related_group(conn, j["id"], mode="loop")
        others_live = [m for m in loop_members if m["id"] != j["id"] and (m["enabled"] or m["status"] in ("running", "done"))]
        if others_live:
            names = ", ".join(f"{m['name']}({m['status']}{',on' if m['enabled'] else ',off'})" for m in others_live)
            print(f"WARNING: '{j['name']}' is in a relay loop with active sibling(s): {names}")
            print(f"         To pause the entire loop cleanly: python3 scheduler.py pause {j['name']} --loop")
    finally:
        conn.close()


def cmd_status(args):
    conn = db()
    j = get_job(conn, args.job)
    if not j:
        sys.exit(f"no such job: {args.job}")
    print(f"Job #{j['id']} '{j['name']}' enabled={bool(j['enabled'])} archived={bool(j['archived'])} status={j['status']} "
          f"backend={j['backend']} schedule={j['schedule']} dir={j['dir']} agent={j['agent']} model={j['model']} auto={bool(j['auto_approve'])} timeout={j['timeout_s']}s")
    print(f"prompt: {j['prompt'][:200]}")
    if j["check_prompt"]:
        print(f"check: {j['check_prompt'][:200]}")
    print(f"reports: {'on' if j['report_enabled'] else 'off'}")
    for lk in conn.execute(
        "SELECT p.name AS parent, l.on_status FROM job_links l "
        "JOIN jobs p ON p.id=l.parent_id WHERE l.child_id=? ORDER BY p.name", (j["id"],)):
        print(f"waits_for: {lk['parent']} (on {lk['on_status']})")
    for lk in conn.execute(
        "SELECT c.name AS child, l.on_status FROM job_links l "
        "JOIN jobs c ON c.id=l.child_id WHERE l.parent_id=? ORDER BY c.name", (j["id"],)):
        print(f"triggers: {lk['child']} (on {lk['on_status']})")
    runs = conn.execute("SELECT * FROM runs WHERE job_id=? ORDER BY id DESC LIMIT ?",
                        (j["id"], args.limit)).fetchall()
    for r in runs:
        st = datetime.fromtimestamp(r["started_at"]).strftime("%m-%d %H:%M:%S")
        ck = f" check={'PASS' if r['check_passed'] else 'FAIL'}" if r["check_passed"] is not None else ""
        sc = f" score={r['report_score']}/10 ({r['status']})" if r["report_score"] is not None else ""
        sess = r["session_id"] or "-"
        print(f"  run#{r['id']} @{st} dur={r['duration_s']}s exit={r['exit_code']} session={sess}{ck}{sc}")
        print(f"    log={r['log_path']}")
    conn.close()


def cmd_runs(args):
    conn = db()
    q = ("SELECT r.*, j.name AS jname FROM runs r JOIN jobs j ON j.id=r.job_id ")
    params = []
    conds = []
    if args.job:
        conds.append("r.job_id=(SELECT id FROM jobs WHERE id=? OR name=?)")
        params += [args.job, args.job]
    if not getattr(args, "all", False):
        conds.append("j.archived=0")
    if conds:
        q += "WHERE " + " AND ".join(conds) + " "
    q += "ORDER BY r.id DESC LIMIT ?"
    params.append(args.limit)
    for r in conn.execute(q, params):
        st = datetime.fromtimestamp(r["started_at"]).strftime("%m-%d %H:%M:%S")
        ck = f" check={'P' if r['check_passed'] else 'F'}" if r["check_passed"] is not None else ""
        sc = f" score={r['report_score']}" if r["report_score"] is not None else ""
        print(f"run#{r['id']:>4} {r['jname']:<20} @{st} exit={r['exit_code']}{ck}{sc} {r['status']}")
        if args.verbose and r["report_text"]:
            for line in r["report_text"].strip().splitlines()[:8]:
                print(f"  | {line}")
    conn.close()


def cmd_journal(args):
    if args.clear:
        ACTIVITY_LOG.write_text("")
        JOURNAL_MD.write_text("# Scheduler Journal\n\n")
        print("journal cleared")
        return
    JOURNAL_MD.parent.mkdir(exist_ok=True)
    if not JOURNAL_MD.exists():
        print("(empty)")
        return
    lines = JOURNAL_MD.read_text().splitlines()
    print("\n".join(lines[-args.tail:]))


def cmd_notify(_):
    """Send a test email notification."""
    cfg = load_config()
    if not cfg:
        sys.exit("no email_config.json found")
    if not cfg.get("enabled"):
        sys.exit("email notifications disabled (enabled=false)")
    ok = send_email(
        "OpenCode Scheduler — Test",
        "<h2>Test notification</h2>"
        "<p>If you see this, email notifications are working.</p>"
        "<p>Successful task runs will automatically trigger emails like this.</p>",
        cfg,
    )
    print("sent" if ok else "failed")
    log_event("email_test", ok=ok)


def cmd_report(args):
    conn = db()
    r = conn.execute(
        "SELECT r.*, j.name AS jname FROM runs r JOIN jobs j ON j.id=r.job_id WHERE r.id=?",
        (args.run,),
    ).fetchone()
    if not r:
        sys.exit(f"no such run: {args.run}")
    print(f"=== Run #{r['id']} of '{r['jname']}' ===")
    print(f"started : {datetime.fromtimestamp(r['started_at'])}  duration: {r['duration_s']}s")
    print(f"exit    : {r['exit_code']}   session: {r['session_id']}")
    if r["check_passed"] is not None:
        print(f"check   : {'PASS' if r['check_passed'] else 'FAIL'} (verifier session {r['check_session_id']})")
    print(f"score   : {r['report_score']}/10  verdict: {r['status']}")
    print("--- agent report ---")
    print((r["report_text"] or "(none)").strip())
    print("--- task output tail ---")
    out = (r["output_text"] or "").strip().splitlines()
    print("\n".join(out[-15:]))
    conn.close()


def cmd_clear(args):
    """Remove all jobs and their runs."""
    if not args.yes:
        ans = input("Delete ALL jobs and runs? [y/N] ")
        if ans.lower() != "y":
            print("aborted")
            return
    conn = db()
    n_jobs = conn.execute("SELECT COUNT(*) FROM jobs").fetchone()[0]
    conn.execute("DELETE FROM job_links")
    conn.execute("DELETE FROM runs")
    conn.execute("DELETE FROM jobs")
    conn.commit()
    conn.close()
    log_event("all_jobs_cleared", count=n_jobs)
    print(f"cleared {n_jobs} job(s) and all runs")


def cmd_daemon(args):
    daemon_loop(args.poll, args.workers)


def cmd_set_workers(args):
    """Persist the runtime daemon worker limit (applies on next poll)."""
    n = args.workers
    if not MIN_WORKERS <= n <= MAX_WORKERS:
        sys.exit(f"error: workers must be between {MIN_WORKERS} and {MAX_WORKERS}")
    conn = db()
    try:
        old = get_daemon_workers_setting(conn)
        set_setting(conn, DAEMON_WORKERS_KEY, n)
        conn.commit()
        log_event("daemon_workers_setting", workers=n, previous=old)
        print(f"worker limit set to {n} (previous runtime setting: {old if old is not None else 'none'}; "
              "daemon applies it on its next poll)")
    finally:
        conn.close()


def cmd_heal(args):
    conn = db()
    try:
        repairs = self_heal(conn, time.time())
    finally:
        conn.close()
    if repairs:
        print(f"repaired {len(repairs)} record(s):")
        for r in repairs:
            print(f"  - {r}")
    else:
        print("nothing to repair; all run/job records are consistent")


# ---------------- live agents / TUI ----------------

TITLE_RE = re.compile(
    r"^(?P<job>.+)-(?P<ts>\d{8}-\d{6})(?:-retry\d+)?(?P<phase>-check|-report)?$"
)


def _iter_proc_cmdlines():
    """Yield (pid, argv) for local processes. Linux /proc only, stdlib only."""
    try:
        names = os.listdir("/proc")
    except FileNotFoundError:
        return
    for name in names:
        if not name.isdigit():
            continue
        pid = int(name)
        try:
            with open(f"/proc/{pid}/cmdline", "rb") as f:
                raw = f.read()
        except (FileNotFoundError, PermissionError, ProcessLookupError):
            continue
        if not raw.strip(b"\x00"):
            continue
        argv = [p.decode("utf-8", "replace") for p in raw.rstrip(b"\x00").split(b"\x00")]
        yield pid, argv


def _proc_meta(pid):
    """RSS / state / start-time for one pid. Returns {} on failure."""
    meta = {}
    try:
        st = os.stat(f"/proc/{pid}")
        meta["start_ts"] = st.st_mtime
    except (FileNotFoundError, PermissionError):
        return {}
    try:
        with open(f"/proc/{pid}/status") as f:
            for line in f:
                if line.startswith("VmRSS:"):
                    meta["mem_kb"] = int(line.split()[1])
                elif line.startswith("State:"):
                    meta["state"] = line.split(":")[1].strip().split()[0]
    except (FileNotFoundError, PermissionError, ValueError):
        pass
    return meta


def _ps_enrich(pids):
    """Best-effort ELAPSED/CPU/MEM via `ps`. Returns {pid: {...}}."""
    out = {}
    if not pids:
        return out
    try:
        r = subprocess.run(
            ["ps", "-o", "pid=,etime=,pcpu=,pmem=,args=", "-p", ",".join(map(str, pids))],
            capture_output=True, text=True, timeout=5,
        )
    except (FileNotFoundError, subprocess.SubprocessError):
        return out
    if r.returncode != 0:
        return out
    for line in r.stdout.splitlines():
        parts = line.strip().split(None, 4)
        if len(parts) < 5:
            continue
        try:
            pid = int(parts[0])
        except ValueError:
            continue
        out[pid] = {"etime": parts[1], "pcpu": parts[2], "pmem": parts[3]}
    return out


def _resolve_live_log(job_name, started_at):
    """Running runs have log_path=NULL (written only at finish) — find the
    live log file by name pattern instead."""
    try:
        cands = [p for p in LOG_DIR.glob(f"{job_name}-*.log")
                 if not p.name.endswith(("-check.log", "-report.log"))]
    except OSError:
        return None
    if not cands:
        return None
    if started_at:
        # the run's own log started within seconds of started_at
        cands.sort(key=lambda p: abs(p.stat().st_mtime - started_at))
    else:
        cands.sort(key=lambda p: p.stat().st_mtime, reverse=True)
    return str(cands[0])


def _title_of(argv):
    if "--title" in argv:
        i = argv.index("--title")
        if i + 1 < len(argv):
            return argv[i + 1]
    return None


def _agent_title(pid, argv):
    if not argv:
        return None
    exe = os.path.basename(argv[0])
    if "opencode" in exe and argv[1:2] == ["run"]:
        return _title_of(argv)
    # codex/agy have no --title flag; run_agent carries the run title in an
    # env marker instead (SCHEDULER_CODEX_TITLE / SCHEDULER_AGY_TITLE).
    marker = None
    if exe == "codex" and "exec" in argv:
        marker = b"SCHEDULER_CODEX_TITLE="
    elif exe == "agy":
        marker = b"SCHEDULER_AGY_TITLE="
    if marker:
        try:
            env = Path(f"/proc/{pid}/environ").read_bytes()
        except OSError:
            return None
        for entry in env.split(b"\0"):
            if entry.startswith(marker):
                return entry[len(marker):].decode("utf-8", "replace")
    return None


def live_agent_snapshot(now=None):
    """Combine DB running-runs with live agent OS processes.

    Returns a dict with daemon info, per-agent rows, orphans and counts.
    """
    now = now or time.time()
    conn = db()
    try:
        runtime_workers = get_daemon_workers_setting(conn)
        jobs = {r["id"]: dict(r) for r in conn.execute("SELECT * FROM jobs")}
        running_runs = [
            dict(r) for r in conn.execute(
                """SELECT r.*, j.name AS job_name, j.dir AS job_dir, j.agent AS job_agent,
                          j.model AS job_model, j.timeout_s AS job_timeout
                   FROM runs r JOIN jobs j ON j.id=r.job_id
                   WHERE r.status='running' AND r.finished_at IS NULL
                   ORDER BY r.started_at"""
            )
        ]
    finally:
        conn.close()

    # --- scan OS processes ---
    agent_procs = []  # (pid, argv, title, job_guess, phase, meta)
    daemon = None
    mail_procs = []
    for pid, argv in _iter_proc_cmdlines():
        flat = " ".join(argv)
        if "scheduler.py" in flat and "daemon" in argv:
            workers = None
            poll_s = None
            if "--workers" in argv:
                try:
                    workers = int(argv[argv.index("--workers") + 1])
                except (ValueError, IndexError):
                    pass
            if "--poll" in argv:
                try:
                    poll_s = int(argv[argv.index("--poll") + 1])
                except (ValueError, IndexError):
                    pass
            effective = runtime_workers if runtime_workers is not None else workers
            daemon = {"pid": pid, "workers": effective, "cli_workers": workers,
                      "poll_s": poll_s, "runtime_override": runtime_workers,
                      "argv": argv, **_proc_meta(pid)}
        title = _agent_title(pid, argv)
        if title == "mail-scheduler-agent":
            mail_procs.append((pid, argv))
            continue
        if not title:
            continue
        m = TITLE_RE.match(title)
        if m:
            job_guess, phase = m.group("job"), (m.group("phase") or "-main").lstrip("-")
        else:
            job_guess, phase = title, "main?"
        # keep only real agent runs (title carried a run timestamp or is mail agent)
        agent_procs.append({
            "pid": pid, "argv": argv, "title": title,
            "job_guess": job_guess, "phase": phase,
            **_proc_meta(pid),
        })

    ps_info = _ps_enrich([p["pid"] for p in agent_procs])
    for p in agent_procs:
        p.update(ps_info.get(p["pid"], {}))

    by_job = {}
    for p in agent_procs:
        by_job.setdefault(p["job_guess"], []).append(p)

    agents = []
    matched_pids = set()
    for r in running_runs:
        procs = by_job.get(r["job_name"], [])
        # prefer a main-phase proc; check/report procs belong to the same run window
        main = [p for p in procs if p["phase"] == "main"] or procs
        proc = main[0] if main else None
        if proc:
            matched_pids.add(proc["pid"])
        elapsed = max(0.0, now - (r["started_at"] or now))
        timeout = r["job_timeout"] or 10800
        live_log = r["log_path"] or _resolve_live_log(r["job_name"], r["started_at"])
        agents.append({
            "job": r["job_name"], "run_id": r["id"], "phase": "main",
            "started_at": r["started_at"], "elapsed_s": elapsed,
            "timeout_s": timeout, "remaining_s": max(0.0, timeout - elapsed),
            "pid": proc["pid"] if proc else None,
            "etime": proc.get("etime") if proc else None,
            "pcpu": proc.get("pcpu") if proc else None,
            "mem_kb": proc.get("mem_kb") if proc else None,
            "state": proc.get("state") if proc else None,
            "session_id": r["session_id"],
            "log_path": live_log,
            "dir": r["job_dir"], "agent": r["job_agent"], "model": r["job_model"],
            "live_proc": proc is not None,
        })
        # extra check/report procs for the same job get their own rows
        for p in procs:
            if p["pid"] in matched_pids:
                continue
            matched_pids.add(p["pid"])
            agents.append({
                "job": r["job_name"], "run_id": r["id"], "phase": p["phase"],
                "started_at": r["started_at"], "elapsed_s": elapsed,
                "timeout_s": timeout, "remaining_s": max(0.0, timeout - elapsed),
                "pid": p["pid"], "etime": p.get("etime"), "pcpu": p.get("pcpu"),
                "mem_kb": p.get("mem_kb"), "state": p.get("state"),
                "session_id": r["session_id"], "log_path": live_log,
                "dir": r["job_dir"], "agent": r["job_agent"], "model": r["job_model"],
                "live_proc": True,
            })

    orphans = [p for p in agent_procs if p["pid"] not in matched_pids]

    phases = {"main": 0, "check": 0, "report": 0}
    for a in agents:
        phases[a["phase"]] = phases.get(a["phase"], 0) + 1
    return {
        "now": now, "daemon": daemon,
        "agents": sorted(agents, key=lambda a: a["started_at"] or 0),
        "orphans": orphans,
        "mail_agents": [{"pid": pid, **_proc_meta(pid)} for pid, _ in mail_procs],
        "counts": {"total": len(agents), **phases,
                   "orphan_procs": len(orphans),
                   "mail_agents": len(mail_procs)},
        "jobs_total": len(jobs),
        "jobs_enabled": sum(1 for j in jobs.values() if j["enabled"]),
        "jobs_running": sum(1 for j in jobs.values() if j["status"] == "running"),
    }


def _fmt_dur(sec):
    sec = int(max(0, sec or 0))
    if sec < 90:
        return f"{sec}s"
    if sec < 5400:
        return f"{sec // 60}m{sec % 60:02d}"
    h, rem = divmod(sec, 3600)
    if h < 48:
        return f"{h}h{rem // 60:02d}"
    return f"{sec // 86400}d{h % 24:02d}h"


def format_agents_table(snap, width=0):
    L = []
    now = datetime.fromtimestamp(snap["now"]).strftime("%Y-%m-%d %H:%M:%S")
    d = snap["daemon"]
    if d:
        pool = f"workers={d['workers']}" if d.get("workers") else "workers=?"
        dline = f"daemon pid={d['pid']} {pool}"
    else:
        dline = "daemon NOT FOUND (no `scheduler.py daemon` process)"
    L.append(f"agents deployed: {snap['counts']['total']}  "
             f"(main={snap['counts'].get('main', 0)} "
             f"check={snap['counts'].get('check', 0)} "
             f"report={snap['counts'].get('report', 0)})  "
             f"| jobs {snap['jobs_running']} running / {snap['jobs_enabled']} enabled / "
             f"{snap['jobs_total']} total  |  {dline}  |  {now}")
    if snap["counts"]["orphan_procs"]:
        L.append(f"! {snap['counts']['orphan_procs']} orphan agent proc(s) with no DB run "
                 f"(see bottom)")
    if snap["counts"]["mail_agents"]:
        L.append(f"i mail bridge agents: {snap['counts']['mail_agents']} "
                 f"(pids {', '.join(str(m['pid']) for m in snap['mail_agents'])})")
    L.append("")
    if not snap["agents"]:
        L.append("(no agents deployed — nothing is running)")
    else:
        hdr = (f"{'JOB':<18} {'RUN#':>5} {'PHASE':<6} {'ELAPSED':>7} {'LEFT':>7} "
               f"{'PID':>7} {'CPU%':>6} {'MEM':>7} {'SESSION':<9} {'TASK DETAIL'}")
        L.append(hdr)
        L.append("-" * len(hdr))
        for a in snap["agents"]:
            sess = (a["session_id"] or "-")[:8]
            mem = f"{a['mem_kb'] // 1024}M" if a.get("mem_kb") else "-"
            pid = str(a["pid"]) if a.get("pid") else "no-proc!"
            detail = a["job"]
            bits = []
            if a.get("agent"):
                bits.append(f"agent={a['agent']}")
            if a.get("model"):
                bits.append(str(a["model"]).split("/")[-1][:28])
            if a.get("dir") and a["dir"] != ".":
                bits.append(os.path.basename(a["dir"].rstrip("/")) if a["dir"] else "")
            if bits:
                detail += "  [" + " ".join(b for b in bits if b) + "]"
            L.append(f"{a['job']:<18} #{a['run_id']:>4} {a['phase']:<6} "
                     f"{_fmt_dur(a['elapsed_s']):>7} {_fmt_dur(a['remaining_s']):>7} "
                     f"{pid:>7} {(a.get('pcpu') or '-'):>6} {mem:>7} {sess:<9} {detail}")
            L.append(f"  {'started':<18} {datetime.fromtimestamp(a['started_at']).strftime('%m-%d %H:%M:%S') if a['started_at'] else '-':<14} "
                     f"log={a['log_path'] or '-'}")
    if snap["orphans"]:
        L.append("")
        L.append("orphan agent processes (no matching DB run):")
        for p in snap["orphans"]:
            L.append(f"  pid={p['pid']} title={p['title'][:60]}")
    out = "\n".join(L)
    if width and width > 0:
        out = "\n".join(line[:width] for line in out.splitlines())
    return out


def cmd_agents(args):
    snap = live_agent_snapshot()
    if getattr(args, "json", False):
        print(json.dumps({
            "now": snap["now"], "counts": snap["counts"],
            "daemon": ({k: v for k, v in (snap["daemon"] or {}).items() if k != "argv"}
                       if snap["daemon"] else None),
            "agents": snap["agents"], "orphans": snap["orphans"],
        }, default=str, indent=2))
    else:
        import shutil
        w = shutil.get_terminal_size((120, 40)).columns
        print(format_agents_table(snap, width=w))


def cmd_top(args):
    """Live refreshing TUI: how many agents are deployed, on what task."""
    interval = max(0.5, getattr(args, "interval", 2.0) or 2.0)
    if getattr(args, "once", False):
        return cmd_agents(args)
    import shutil
    try:
        while True:
            snap = live_agent_snapshot()
            w = shutil.get_terminal_size((120, 40)).columns
            # ANSI clear + home (no curses dependency; works over ssh/plain tty)
            sys.stdout.write("\x1b[2J\x1b[H")
            sys.stdout.write(format_agents_table(snap, width=w))
            sys.stdout.write(f"\n\nrefresh {interval:g}s — Ctrl+C / q to quit "
                             f"(`scheduler.py agents` for a one-shot, `--json` for scripts)\n")
            sys.stdout.flush()
            # sleep in small slices so Ctrl+C is responsive even with long intervals
            end = time.time() + interval
            while time.time() < end:
                time.sleep(min(0.2, end - time.time()))
    except KeyboardInterrupt:
        print("\nbye")


def main():
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    ensure_schema()

    p = argparse.ArgumentParser(prog="scheduler.py", description=__doc__)
    sub = p.add_subparsers(dest="cmd", required=True)

    a = sub.add_parser("add", help="add a scheduled job")
    a.add_argument("--name", required=True)
    a.add_argument("--prompt", required=True)
    a.add_argument("--dir", default=".", help="job working directory (default .)")
    a.add_argument("--schedule", help="cron expr, e.g. '*/30 * * * *'")
    a.add_argument("--every", help="interval, e.g. 30m, 2h, 1d")
    a.add_argument("--once", action="store_true", help="run once then disable")
    a.add_argument("--backend", choices=BACKENDS, default="opencode")
    a.add_argument("--agent")
    a.add_argument("--model")
    a.add_argument("--auto", action="store_true", help="auto-approve OpenCode tools, allow Codex workspace writes, or pass --dangerously-skip-permissions to agy")
    a.add_argument("--check-prompt", help="verifier instructions (runs as a second agent task)")
    a.add_argument("--no-report", action="store_true", help="skip the post-run agent quality report")
    a.add_argument("--timeout", type=int, default=10800, help="max seconds per agent run (default 10800 = 3h)")
    a.add_argument("--after", help="comma-separated parent job(s): this job auto-starts after they finish")
    a.add_argument("--after-on", default="SUCCESS", help="chain condition: SUCCESS|FAILURE|ALWAYS (default SUCCESS)")
    a.add_argument("--trigger", help="comma-separated existing job(s): they auto-start after this job finishes")
    a.add_argument("--allow-cycle", action="store_true", help="allow chain links that close a relay loop")
    a.set_defaults(fn=cmd_add)

    l = sub.add_parser("list", help="jobs (hides archived/done unless --all)")
    l.add_argument("--all", action="store_true", help="include archived + done jobs")
    l.add_argument("--json", action="store_true", help="machine-readable output")
    l.set_defaults(fn=cmd_list)
    rm = sub.add_parser("remove"); rm.add_argument("job"); rm.set_defaults(fn=cmd_remove)
    rn = sub.add_parser("rename", help="rename a job in place (keeps runs and links)")
    rn.add_argument("job"); rn.add_argument("new_name"); rn.set_defaults(fn=cmd_rename)
    cf = sub.add_parser("configure", help="change backend/prompt/model/timeout in place (keeps runs and links)")
    cf.add_argument("job")
    cf.add_argument("--prompt")
    cf.add_argument("--backend", choices=BACKENDS, help="switch backend, using its default model unless --model is supplied")
    cf.add_argument("--model")
    cf.add_argument("--timeout", type=int)
    cf.set_defaults(fn=cmd_configure)
    en = sub.add_parser("enable"); en.add_argument("job"); en.set_defaults(fn=lambda x: cmd_toggle(x, True))
    di = sub.add_parser("disable"); di.add_argument("job"); di.set_defaults(fn=lambda x: cmd_toggle(x, False))
    pa = sub.add_parser("pause", help="safely pause a job (use --loop for relay loops, --chain for chains)")
    pa.add_argument("job")
    pa.add_argument("--loop", action="store_true", help="pause every member of the job's relay loop (cycle)")
    pa.add_argument("--chain", action="store_true", help="pause every member of the job's connected chain")
    pa.set_defaults(fn=cmd_pause)
    hd = sub.add_parser("hide", help="hide a job from default views (agents see less noise)")
    hd.add_argument("job"); hd.set_defaults(fn=lambda x: cmd_hide(x, True))
    uh = sub.add_parser("unhide", help="unhide a hidden job")
    uh.add_argument("job"); uh.set_defaults(fn=lambda x: cmd_hide(x, False))
    ar = sub.add_parser("archive", help="alias for hide")
    ar.add_argument("job"); ar.set_defaults(fn=lambda x: cmd_hide(x, True))

    ov = sub.add_parser("overview", help="tiny state summary for agents (no prompts/blobs)")
    ov.add_argument("--all", action="store_true", help="include archived + done jobs")
    ov.add_argument("--json", action="store_true", help="machine-readable output")
    ov.set_defaults(fn=cmd_overview)

    hl = sub.add_parser("health", help="one line per job, no prompts")
    hl.add_argument("--all", action="store_true", help="include archived + done jobs")
    hl.add_argument("--json", action="store_true", help="machine-readable output")
    hl.set_defaults(fn=cmd_health)

    st = sub.add_parser("state", help="curated single-job state for weaker models")
    st.add_argument("job")
    st.add_argument("--json", action="store_true", help="machine-readable output")
    st.add_argument("--full", action="store_true", help="include full prompt (default truncated)")
    st.set_defaults(fn=cmd_state)

    lk = sub.add_parser("link", help="make <child> auto-start after --after parent(s)")
    lk.add_argument("child")
    lk.add_argument("--after", required=True, help="comma-separated parent job(s)")
    lk.add_argument("--on", default="SUCCESS", help="SUCCESS|FAILURE|ALWAYS (default SUCCESS)")
    lk.add_argument("--allow-cycle", action="store_true", help="allow a link that closes a relay loop")
    lk.set_defaults(fn=cmd_link)

    ul = sub.add_parser("unlink", help="remove chain link(s) from a child job")
    ul.add_argument("child")
    ul.add_argument("--after", help="comma-separated parent job(s)")
    ul.add_argument("--all", action="store_true", help="remove all parents of child")
    ul.set_defaults(fn=cmd_unlink)

    gr = sub.add_parser("graph", help="show chain links (parent --on--> child)")
    gr.add_argument("job", nargs="?")
    gr.add_argument("--json", action="store_true", help="machine-readable output")
    gr.set_defaults(fn=cmd_graph)

    s = sub.add_parser("status", help="job details + recent runs")
    s.add_argument("job"); s.add_argument("--limit", type=int, default=5); s.set_defaults(fn=cmd_status)

    r = sub.add_parser("runs", help="run history (hides archived jobs unless --all)")
    r.add_argument("job", nargs="?"); r.add_argument("--limit", type=int, default=20)
    r.add_argument("-v", "--verbose", action="store_true", help="include report excerpts")
    r.add_argument("--all", action="store_true", help="include runs of archived jobs")
    r.set_defaults(fn=cmd_runs)

    rp = sub.add_parser("report", help="full agent report for one run")
    rp.add_argument("run", type=int); rp.set_defaults(fn=cmd_report)

    j = sub.add_parser("journal", help="timeline of everything that happened")
    j.add_argument("--tail", type=int, default=50)
    j.add_argument("--clear", action="store_true")
    j.set_defaults(fn=cmd_journal)

    n = sub.add_parser("notify", help="send a test email notification")
    n.set_defaults(fn=cmd_notify)

    clr = sub.add_parser("clear", help="remove ALL jobs and runs")
    clr.add_argument("-y", "--yes", action="store_true", help="skip confirmation")
    clr.set_defaults(fn=cmd_clear)

    rn = sub.add_parser("run-now", help="trigger a job immediately")
    rn.add_argument("job"); rn.set_defaults(fn=None)

    d = sub.add_parser("daemon", help="start scheduler daemon")
    d.add_argument("--poll", type=int, default=10)
    d.add_argument("--workers", type=int, default=2)
    d.set_defaults(fn=cmd_daemon)

    sw = sub.add_parser("set-workers", help="set the daemon worker limit at runtime (no restart)")
    sw.add_argument("workers", type=int)
    sw.set_defaults(fn=cmd_set_workers)

    h = sub.add_parser("heal", help="repair stranded run/job records now")
    h.set_defaults(fn=cmd_heal)

    ag = sub.add_parser("agents", help="show deployed agents: count + which task each runs")
    ag.add_argument("--json", action="store_true", help="machine-readable output")
    ag.add_argument("--once", action="store_true", help="alias: same as agents (for top --once symmetry)")
    ag.set_defaults(fn=cmd_agents)

    t = sub.add_parser("top", help="live TUI: agents deployed per task, refreshing")
    t.add_argument("-n", "--interval", type=float, default=2.0,
                   help="refresh seconds (default 2)")
    t.add_argument("--once", action="store_true", help="single snapshot, no refresh")
    t.add_argument("--json", action="store_true", help="with --once: machine-readable output")
    t.set_defaults(fn=cmd_top)

    args = p.parse_args()
    if args.cmd == "run-now":
        conn = db()
        jj = get_job(conn, args.job)
        if not jj:
            sys.exit(f"no such job: {args.job}")
        if jj["status"] == "running":
            sys.exit("job already running")
        conn.execute(
            "UPDATE jobs SET status='pending', next_run_at=?, deferred_since=NULL, "
            "deferred_reason=NULL, deferred_workers=NULL, deferred_busy=NULL "
            "WHERE id=? AND status!='running'",
            (time.time(), jj["id"]),
        )
        conn.commit(); conn.close()
        log_event("job_triggered", job=jj["name"])
        print(f"triggered '{jj['name']}'; daemon picks it up within poll interval")
    else:
        args.fn(args)


if __name__ == "__main__":
    main()
