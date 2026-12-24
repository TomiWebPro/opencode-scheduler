#!/usr/bin/env python3
"""Read-only graph API for the Vite scheduler WebUI (Loops view).

Standalone stdlib sidecar: reads scheduler.db with SQLite mode=ro (same
pattern as webui.py) and exposes jobs + job_links + relay-loop groups.
Never writes, never imports scheduler.py, binds loopback only (127.0.0.1).
The Vite preview proxies /api/graph here; everything else still goes to
the production webui.py on 8788. The scheduler daemon/core is untouched.

Run: python3 graph-api.py [port]   (default 8790, env GRAPH_PORT overrides)
"""
import gzip
import hashlib
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

BASE = Path(__file__).resolve().parent.parent  # opencode-scheduler/
DB_PATH = BASE / "scheduler.db"
PORT = int(os.environ.get("GRAPH_PORT") or (sys.argv[1] if len(sys.argv) > 1 else 8790))
SCHED = BASE / "scheduler.py"
WORKFLOW_OPS = BASE / "workflow_ops.py"
MIN_WORKERS = 1
MAX_WORKERS = 100
STAGGER_SECONDS = 30
OPENCODE_BIN = shutil.which("opencode") or str(Path.home() / ".opencode/bin/opencode")
JOB_NAME_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,79}\Z")
_MODELS_CACHE = {"at": 0.0, "models": [], "default": None}
PROJECTS_PATH = Path(__file__).resolve().parent / "projects.json"
_REGISTRY_LOCK = threading.Lock()
DEFAULT_PROJECTS = [
    {"id": "studyking", "label": "StudyKing", "color": "#6ea8ff", "prefixes": ["sk-"]},
    {"id": "cognithor", "label": "Cognithor", "color": "#b7a6ff", "prefixes": ["cognithor-", "cog-", "ui-"]},
    {"id": "modernoffice", "label": "ModernOffice", "color": "#4cc9ff", "prefixes": ["mo-"]},
    {"id": "pawn-rl", "label": "Pawn RL", "color": "#35d99a", "prefixes": ["pawn-"]},
    {"id": "studio", "label": "Studio", "color": "#f5a65b", "prefixes": ["studio-"]},
    {"id": "goodideas", "label": "Goodideas", "color": "#ffd479", "prefixes": ["goodideas-", "gi-"]},
    {"id": "ects", "label": "ECTS Tracker", "color": "#7ee2b8", "prefixes": ["ects"]},
    {"id": "redfish", "label": "Redfish", "color": "#ff9c9c", "prefixes": ["rf-", "redfish"]},
    {"id": "networking", "label": "Networking Desk", "color": "#6ec3ff", "prefixes": ["networking-"]},
    {"id": "heilbronn", "label": "Heilbronn", "color": "#e8b4d8", "prefixes": ["heilbronn-"]},
    {"id": "vs", "label": "VS", "color": "#9ece8f", "prefixes": ["vs-"]},
    {"id": "ss", "label": "SS", "color": "#f0a35e", "prefixes": ["ss-"]},
    {"id": "ps", "label": "PS", "color": "#a9b4c9", "prefixes": ["ps-"]},
    {"id": "prod", "label": "Prod", "color": "#ff7d7d", "prefixes": ["prod-"]},
    {"id": "hack", "label": "Hack", "color": "#c4a7ff", "prefixes": ["hack-"]},
]

JOB_FIELDS = (
    "id,name,dir,schedule,backend,model,auto_approve,timeout_s,enabled,"
    "archived,status,last_run_at,next_run_at,prompt,check_prompt"
)
JOB_FIELDS_LITE = (
    "id,name,dir,schedule,backend,model,auto_approve,timeout_s,enabled,"
    "archived,status,last_run_at,next_run_at"
)
RUN_FIELDS = (
    "r.id,r.job_id,r.started_at,r.finished_at,r.duration_s,r.exit_code,r.status,"
    "r.check_passed,r.report_score"
)
_TIMELINE_CACHE = {"at": 0.0, "data": None}
_TIMELINE_LOCK = threading.Lock()
_GRAPH_CACHE = {}  # lite -> (at, data)
_GRAPH_LOCK = threading.Lock()


def loop_groups(links):
    """Keep a cycle together even when it also fans out (from scheduler_console.py)."""
    children = {}
    for link in links:
        children.setdefault(link["parent_id"], []).append(link["child_id"])
        children.setdefault(link["child_id"], [])

    def reachable(node):
        visited, pending = set(), [node]
        while pending:
            current = pending.pop()
            if current not in visited:
                visited.add(current)
                pending.extend(children[current])
        return visited

    reach = {node: reachable(node) for node in children}
    seen, groups = set(), []
    for node in sorted(children):
        if node in seen:
            continue
        members = {child for child in reach[node] if node in reach[child]}
        seen.update(members)
        if len(members) > 1:
            groups.append(sorted(members))
    return groups


def graph(lite=False):
    now = time.time()
    with _GRAPH_LOCK:
        hit = _GRAPH_CACHE.get(lite)
        if hit and now - hit[0] < 1.5:
            return hit[1]
    fields = JOB_FIELDS_LITE if lite else JOB_FIELDS
    conn = sqlite3.connect(f"file:{DB_PATH}?mode=ro", uri=True, timeout=10)
    conn.row_factory = sqlite3.Row
    try:
        jobs = [dict(r) for r in conn.execute(f"SELECT {fields} FROM jobs ORDER BY id")]
        try:
            links = [
                dict(r)
                for r in conn.execute(
                    "SELECT parent_id,child_id,on_status FROM job_links"
                )
            ]
        except sqlite3.OperationalError:
            links = []
    finally:
        conn.close()
    res = {"now": now, "jobs": jobs, "links": links, "loops": loop_groups(links)}
    with _GRAPH_LOCK:
        _GRAPH_CACHE[lite] = (now, res)
    return res


def _run_bucket(r):
    st = r.get("status")
    ec = r.get("exit_code")
    if st == "running":
        return "running"
    if ec == 0 or st == "SUCCESS":
        return "ok"
    if st == "ABORTED" or ec is None:
        return "aborted"
    return "err"


def _coalesce_runs(rows, gap_s=240):
    """Merge back-to-back runs of the same job & outcome within gap_s.

    Keeps full 24h coverage fast and readable (no 5,000 overlapping buttons)
    while preserving running runs and aborted markers individually.
    """
    by_job = {}
    for r in rows:
        by_job.setdefault(r["job_id"], []).append(r)

    merged = []
    for job_runs in by_job.values():
        job_runs.sort(key=lambda r: r["started_at"] or 0)
        cur = None
        cur_bucket = None
        for r in job_runs:
            b = _run_bucket(r)
            s = r["started_at"] or 0
            e = r["finished_at"] or s
            # Never coalesce running runs or aborted/unknown-duration runs.
            if b in ("running", "aborted"):
                if cur is not None:
                    merged.append(cur)
                    cur = None
                    cur_bucket = None
                out = dict(r)
                out["count"] = 1
                merged.append(out)
                continue
            if (
                cur is not None
                and cur_bucket == b
                and s - (cur["finished_at"] or cur["started_at"] or 0) <= gap_s
            ):
                # Keep latest run's id so clicking opens the most recent report.
                cur["id"] = r["id"]
                if e > (cur["finished_at"] or 0):
                    cur["finished_at"] = r["finished_at"]
                cur["duration_s"] = (cur["duration_s"] or 0) + (r["duration_s"] or 0)
                cur["count"] = cur.get("count", 1) + 1
                cur["exit_code"] = r["exit_code"]
                cur["check_passed"] = r["check_passed"]
                cur["report_score"] = r["report_score"]
            else:
                if cur is not None:
                    merged.append(cur)
                cur = dict(r)
                cur["count"] = 1
                cur_bucket = b
        if cur is not None:
            merged.append(cur)

    merged.sort(key=lambda r: r["started_at"] or 0, reverse=True)
    return merged


def timeline(window_s=86400, max_scan=10000):
    """Full 24h runs timeline via PK backward scan + smart coalescing.

    Covers the entire 24h window (instead of truncating at 600 raw rows / ~12h),
    keeps payload tiny (~10-20 KB gzipped), and caches for 2s.
    """
    now = time.time()
    cutoff = now - window_s
    with _TIMELINE_LOCK:
        if _TIMELINE_CACHE["data"] is not None and now - _TIMELINE_CACHE["at"] < 2.0:
            return _TIMELINE_CACHE["data"]
    conn = sqlite3.connect(f"file:{DB_PATH}?mode=ro", uri=True, timeout=10)
    conn.row_factory = sqlite3.Row
    try:
        rows = [
            dict(r)
            for r in conn.execute(
                f"SELECT {RUN_FIELDS}, j.name AS job_name FROM runs r "
                "JOIN jobs j ON j.id=r.job_id ORDER BY r.id DESC LIMIT ?",
                (max_scan,),
            )
        ]
    finally:
        conn.close()
    truncated = len(rows) == max_scan and bool(rows) and (rows[-1]["started_at"] or 0) > cutoff
    in_window = [
        r for r in rows
        if (r["started_at"] or 0) <= now
        and (
            r["status"] == "running"
            or (r["started_at"] or 0) >= cutoff
            or (r["finished_at"] is not None and r["finished_at"] >= cutoff and r["duration_s"] is not None)
        )
    ]
    coalesced = _coalesce_runs(in_window, gap_s=240)
    res = {
        "now": now,
        "window_s": window_s,
        "raw_count": len(in_window),
        "truncated": truncated,
        "runs": coalesced,
    }
    with _TIMELINE_LOCK:
        _TIMELINE_CACHE["at"] = now
        _TIMELINE_CACHE["data"] = res
    return res


def load_registry():
    try:
        data = json.loads(PROJECTS_PATH.read_text())
        if data.get("projects"):
            return {"projects": data["projects"], "overrides": data.get("overrides") or {}}
    except Exception:
        pass
    return {"projects": [dict(p) for p in DEFAULT_PROJECTS], "overrides": {}}


def save_registry(reg):
    tmp = PROJECTS_PATH.with_suffix(".tmp")
    tmp.write_text(json.dumps(reg, indent=2))
    tmp.replace(PROJECTS_PATH)


def resolve_project(name, reg, defs):
    ov = reg["overrides"].get(name)
    if ov and ov in defs:
        return defs[ov]
    for p in reg["projects"]:
        if name in (p.get("names") or []):
            return p
        for pref in p.get("prefixes", []):
            if name.startswith(pref):
                return p
    seg = re.sub(r"[^a-z0-9-]", "-", name.split("-")[0].lower()).strip("-") or "misc"
    return {"id": seg, "label": seg, "color": "#77839c", "derived": True, "prefixes": []}


def _all_jobs():
    conn = sqlite3.connect(f"file:{DB_PATH}?mode=ro", uri=True, timeout=10)
    conn.row_factory = sqlite3.Row
    try:
        return [dict(r) for r in conn.execute("SELECT id,name,enabled,archived,status FROM jobs ORDER BY id")]
    finally:
        conn.close()


def projects_payload():
    reg = load_registry()
    defs = {p["id"]: p for p in reg["projects"]}
    agg = {}
    assignment = {}

    def ensure(p):
        if p["id"] not in agg:
            agg[p["id"]] = {
                **p,
                "derived": bool(p.get("derived")),
                "archived": bool(p.get("archived")),
                "jobs_count": 0,
                "enabled_count": 0,
                "running_count": 0,
                "archived_count": 0,
            }
        return agg[p["id"]]

    for p in reg["projects"]:
        ensure(p)
    for j in _all_jobs():
        p = resolve_project(j["name"], reg, defs)
        assignment[str(j["id"])] = p["id"]
        a = ensure(p)
        a["jobs_count"] += 1
        if j["archived"]:
            a["archived_count"] += 1
        elif j["enabled"]:
            a["enabled_count"] += 1
        if j["status"] == "running":
            a["running_count"] += 1
    return {"projects": list(agg.values()), "assignment": assignment, "overrides": reg["overrides"]}


def project_action(body, action):
    """Bulk disable/enable via scheduler.py CLI (sanctioned path, no DB writes here)."""
    if not isinstance(body, dict):
        return 400, {"error": "expected object"}
    pid = str(body.get("project", ""))
    payload = projects_payload()
    if pid not in {p["id"] for p in payload["projects"]}:
        return 404, {"error": "unknown project"}
    reg = load_registry()
    defs = {p["id"]: p for p in reg["projects"]}
    targets, already, skipped_done, running_now = [], 0, 0, []
    for j in _all_jobs():
        if j["archived"] or resolve_project(j["name"], reg, defs)["id"] != pid:
            continue
        if j["status"] == "running":
            running_now.append(j["name"])
        if action == "shutdown":
            if j["enabled"]:
                targets.append(j["name"])
            else:
                already += 1
        else:
            if j["enabled"]:
                already += 1
            elif j["status"] == "done":
                skipped_done += 1
            else:
                targets.append(j["name"])
    verb = "disable" if action == "shutdown" else "enable"
    changed, failed = [], []
    for name in targets:
        r = subprocess.run(
            [sys.executable, str(SCHED), verb, name],
            capture_output=True, text=True, timeout=30, cwd=str(BASE),
        )
        if r.returncode == 0:
            changed.append(name)
        else:
            failed.append({"name": name, "out": ((r.stdout or "") + (r.stderr or "")).strip()})
    return 200, {
        "ok": not failed,
        "project": pid,
        "action": action,
        "changed": changed,
        "already": already,
        "skipped_done": skipped_done,
        "running_now": running_now,
        "failed": failed,
    }


def assign_project(body):
    if not isinstance(body, dict):
        return 400, {"error": "expected object"}
    name = str(body.get("name", ""))
    if not JOB_NAME_RE.fullmatch(name):
        return 400, {"error": "invalid job name"}
    project = body.get("project")
    if project not in (None, "") and (
        not isinstance(project, str) or not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,39}", project)
    ):
        return 400, {"error": "invalid project id"}
    row = None
    conn = sqlite3.connect(f"file:{DB_PATH}?mode=ro", uri=True, timeout=10)
    try:
        row = conn.execute("SELECT id FROM jobs WHERE name=?", (name,)).fetchone()
    finally:
        conn.close()
    if not row:
        return 404, {"error": "job not found"}
    with _REGISTRY_LOCK:
        reg = load_registry()
        defs = {p["id"]: p for p in reg["projects"]}
        if project:
            if project not in defs:
                label = " ".join(w.capitalize() for w in project.split("-"))
                reg["projects"].append(
                    {"id": project, "label": label, "color": "#77839c", "prefixes": []}
                )
            reg["overrides"][name] = project
        else:
            reg["overrides"].pop(name, None)
        save_registry(reg)
    return 200, {"ok": True, "name": name, "project": project or None}


def create_project(body):
    """Create a project in the registry. Label required; id (slugified from
    the label when omitted), #rrggbb color and name prefixes optional.
    Prefix order matters: rules are first-match, new projects append last."""
    if not isinstance(body, dict):
        return 400, {"error": "expected object"}
    label = str(body.get("label", "")).strip()
    if not label or len(label) > 60 or any(ord(c) < 32 for c in label):
        return 400, {"error": "label required (1-60 chars)"}
    raw_id = body.get("id")
    if raw_id not in (None, ""):
        pid = str(raw_id).strip().lower()
        if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,39}", pid):
            return 400, {"error": "invalid project id"}
    else:
        pid = re.sub(r"-+", "-", re.sub(r"[^a-z0-9]+", "-", label.lower())).strip("-")[:40].strip("-")
        if not pid:
            return 400, {"error": "could not derive project id from label"}
    color = str(body.get("color") or "")
    if color and not re.fullmatch(r"#[0-9a-fA-F]{6}", color):
        return 400, {"error": "invalid color (want #rrggbb)"}
    prefixes = body.get("prefixes") or []
    if not isinstance(prefixes, list) or len(prefixes) > 10:
        return 400, {"error": "prefixes must be a list of at most 10"}
    clean_prefixes = []
    for pref in prefixes:
        p = str(pref).strip().lower()
        if not re.fullmatch(r"[a-z0-9][a-z0-9-]*", p):
            return 400, {"error": f"invalid prefix: {pref!r}"}
        if p not in clean_prefixes:
            clean_prefixes.append(p)
    with _REGISTRY_LOCK:
        reg = load_registry()
        if pid in {p["id"] for p in reg["projects"]}:
            return 409, {"error": f"project id '{pid}' already exists"}
        if not color:
            palette = ["#6ea8ff", "#4cc9ff", "#35d99a", "#ffd479", "#ff9c9c",
                       "#b7a6ff", "#f5a65b", "#7ee0d2", "#e8b4d8"]
            color = palette[len(reg["projects"]) % len(palette)]
        proj = {"id": pid, "label": label, "color": color.lower(), "prefixes": clean_prefixes}
        reg["projects"].append(proj)
        save_registry(reg)
    return 200, {"ok": True, "project": proj}


def set_project_archived(body):
    """Archive/unarchive a registry project.

    If archiving a derived (by-name) bucket that is not yet in projects.json,
    promote it into a real registry entry (recording its current job names)
    and archive it in one step. Jobs keep their state untouched.
    """
    if not isinstance(body, dict):
        return 400, {"error": "expected object"}
    pid = str(body.get("project", ""))
    archived = body.get("archived")
    if not isinstance(archived, bool):
        return 400, {"error": "archived must be boolean"}
    with _REGISTRY_LOCK:
        reg = load_registry()
        defs = {p["id"]: p for p in reg["projects"]}
        all_jobs = _all_jobs()
        proj = defs.get(pid)
        promoted = False
        if not proj:
            if not archived or not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,39}", pid):
                return 404, {"error": "unknown project"}
            bucket_jobs = [
                j for j in all_jobs
                if resolve_project(j["name"], reg, defs)["id"] == pid
            ]
            if not bucket_jobs:
                return 404, {"error": "unknown project"}
            blockers = [j["name"] for j in bucket_jobs if not j["archived"] and j["enabled"]]
            if blockers:
                shown = ", ".join(blockers[:3]) + ("…" if len(blockers) > 3 else "")
                return 409, {"error": f"shutdown the project first ({len(blockers)} enabled: {shown})"}
            proj = {
                "id": pid,
                "label": pid,
                "color": "#77839c",
                "prefixes": [],
                "names": [j["name"] for j in bucket_jobs],
                "archived": True,
            }
            reg["projects"].append(proj)
            save_registry(reg)
            return 200, {"ok": True, "project": pid, "archived": True, "promoted": True}
        if archived:
            blockers = [
                j["name"] for j in all_jobs
                if not j["archived"] and j["enabled"]
                and resolve_project(j["name"], reg, defs)["id"] == pid
            ]
            if blockers:
                shown = ", ".join(blockers[:3]) + ("…" if len(blockers) > 3 else "")
                return 409, {"error": f"shutdown the project first ({len(blockers)} enabled: {shown})"}
        if archived:
            proj["archived"] = True
        else:
            proj.pop("archived", None)
        save_registry(reg)
    return 200, {"ok": True, "project": pid, "archived": archived, "promoted": promoted}


def job_action(body):
    """Per-job enable/disable/hide/unhide via the scheduler CLI (sanctioned)."""
    if not isinstance(body, dict):
        return 400, {"error": "expected object"}
    name = str(body.get("name", ""))
    action = str(body.get("action", ""))
    if not JOB_NAME_RE.fullmatch(name):
        return 400, {"error": "invalid job name"}
    if action not in ("enable", "disable", "hide", "unhide"):
        return 400, {"error": "invalid action"}
    conn = sqlite3.connect(f"file:{DB_PATH}?mode=ro", uri=True, timeout=10)
    try:
        row = conn.execute("SELECT archived FROM jobs WHERE name=?", (name,)).fetchone()
    finally:
        conn.close()
    if not row:
        return 404, {"error": "job not found"}
    if action in ("enable", "disable") and row[0]:
        return 409, {"error": "job is archived; unarchive first"}
    r = subprocess.run(
        [sys.executable, str(SCHED), action, name],
        capture_output=True, text=True, timeout=30, cwd=str(BASE),
    )
    if r.returncode != 0:
        return 502, {"error": ((r.stdout or "") + (r.stderr or "")).strip() or "scheduler CLI failed"}
    return 200, {"ok": True, "name": name, "action": action}


def _num(v):
    try:
        return float(v)
    except (TypeError, ValueError):
        return 0.0


def _daemon_proc():
    """Best-effort lookup of the running `scheduler.py daemon` process."""
    try:
        pids = [n for n in os.listdir("/proc") if n.isdigit()]
    except OSError:
        return None
    for name in pids:
        try:
            raw = Path(f"/proc/{name}/cmdline").read_bytes()
        except OSError:
            continue
        argv = [a.decode("utf-8", "replace") for a in raw.split(b"\0") if a]
        flat = " ".join(argv)
        if "scheduler.py" not in flat or "daemon" not in argv:
            continue
        cli_workers = poll_s = None
        if "--workers" in argv:
            try:
                cli_workers = int(argv[argv.index("--workers") + 1])
            except (ValueError, IndexError):
                pass
        if "--poll" in argv:
            try:
                poll_s = int(argv[argv.index("--poll") + 1])
            except (ValueError, IndexError):
                pass
        try:
            start_ts = os.stat(f"/proc/{name}").st_mtime
        except OSError:
            start_ts = None
        return {
            "pid": int(name),
            "cli_workers": cli_workers,
            "poll_s": poll_s,
            "start_ts": start_ts,
        }
    return None


def daemon_payload():
    """Daemon + worker-pool status for the frontend control panel.

    `workers` is the effective limit (runtime setting override > CLI arg),
    `busy` is the number of jobs currently marked running in the DB.
    """
    now = time.time()
    proc = _daemon_proc()
    conn = sqlite3.connect(f"file:{DB_PATH}?mode=ro", uri=True, timeout=10)
    conn.row_factory = sqlite3.Row
    try:
        setting_workers = None
        try:
            row = conn.execute("SELECT value FROM settings WHERE key='daemon_workers'").fetchone()
            if row:
                n = int(row["value"])
                if MIN_WORKERS <= n <= MAX_WORKERS:
                    setting_workers = n
        except Exception:
            pass
        busy = conn.execute("SELECT COUNT(*) FROM jobs WHERE status='running'").fetchone()[0]
        rows = [dict(r) for r in conn.execute(
            "SELECT * FROM jobs WHERE enabled=1 AND status='pending' AND archived=0 "
            "ORDER BY COALESCE(deferred_since, next_run_at) ASC, next_run_at ASC, id ASC"
        )]
    finally:
        conn.close()
    cli_workers = proc["cli_workers"] if proc else None
    poll_s = proc["poll_s"] if proc else None
    workers = setting_workers if setting_workers is not None else (cli_workers if cli_workers is not None else 10)
    full = busy >= workers
    deferred = []
    for j in rows:
        ds = j.get("deferred_since")
        reason = j.get("deferred_reason")
        dw = j.get("deferred_workers")
        dbusy = j.get("deferred_busy")
        nxt = _num(j.get("next_run_at"))
        inferred = False
        # Compatibility while an older daemon build is still running: it bumps
        # a deferred job's next_run_at to poll_time + STAGGER_SECONDS every
        # cycle. Treat near-future due jobs as deferred while the pool is full.
        if ds is None and full and nxt and (now - 5) <= nxt <= (now + STAGGER_SECONDS + (poll_s or 10) + 5):
            ds = max(0, nxt - STAGGER_SECONDS) or now
            reason = "all_workers_busy"
            dw = workers
            dbusy = busy
            inferred = True
        if ds is None and not reason:
            continue
        if reason == "all_workers_busy":
            reason_text = f"All {dw or workers} worker slots are busy ({dbusy or busy} running)"
        else:
            reason_text = reason or "Deferred by the scheduler"
        deferred.append({
            "id": j["id"],
            "name": j["name"],
            "deferred_since": ds,
            "waiting_s": max(0, now - _num(ds)),
            "reason": reason or "deferred",
            "reason_text": reason_text,
            "workers": dw or workers,
            "busy": dbusy if dbusy is not None else busy,
            "next_run_at": j.get("next_run_at"),
            "inferred": inferred,
        })
    stale = False
    if proc and proc.get("start_ts"):
        try:
            stale = proc["start_ts"] < SCHED.stat().st_mtime
        except OSError:
            stale = False
    return {
        "now": now,
        "running": bool(proc),
        "pid": proc["pid"] if proc else None,
        "poll_s": poll_s if poll_s is not None else 10,
        "cli_workers": cli_workers,
        "setting_workers": setting_workers,
        "workers": workers,
        "busy": busy,
        "free": max(0, workers - busy),
        "deferred_count": len(deferred),
        "deferred": deferred,
        "stagger_s": STAGGER_SECONDS,
        "min_workers": MIN_WORKERS,
        "max_workers": MAX_WORKERS,
        "daemon_stale": stale,
    }


def set_workers(body):
    """Persist a daemon worker-limit change via the scheduler CLI."""
    if not isinstance(body, dict):
        return 400, {"error": "expected object"}
    workers = body.get("workers")
    if not isinstance(workers, int) or isinstance(workers, bool) or not MIN_WORKERS <= workers <= MAX_WORKERS:
        return 400, {"error": f"workers must be an integer between {MIN_WORKERS} and {MAX_WORKERS}"}
    r = subprocess.run(
        [sys.executable, str(SCHED), "set-workers", str(workers)],
        capture_output=True, text=True, timeout=30, cwd=str(BASE),
    )
    if r.returncode != 0:
        return 502, {"error": ((r.stdout or "") + (r.stderr or "")).strip() or "set-workers failed"}
    payload = daemon_payload()
    payload.update({"ok": True, "out": ((r.stdout or "") + (r.stderr or "")).strip()})
    return 200, payload


def models_list():
    """All models from `opencode models` (cached 120s) + configured default."""
    now = time.time()
    if now - _MODELS_CACHE["at"] < 120 and _MODELS_CACHE["models"]:
        return _MODELS_CACHE["models"], _MODELS_CACHE["default"]
    default = None
    try:
        cfg = json.loads((Path.home() / ".config/opencode/opencode.json").read_text())
        default = cfg.get("model")
    except Exception:
        pass
    models = []
    try:
        r = subprocess.run([OPENCODE_BIN, "models"], capture_output=True, text=True, timeout=90)
        for line in (r.stdout or "").splitlines():
            s = line.strip()
            if s and "/" in s and " " not in s:
                models.append(s)
    except Exception:
        pass
    # Merge in the configured default and every model already used by a job
    # (custom/local providers may not appear in `opencode models` output).
    extras = []
    if default:
        extras.append(default)
    try:
        conn = sqlite3.connect(f"file:{DB_PATH}?mode=ro", uri=True, timeout=10)
        try:
            extras += [
                r[0]
                for r in conn.execute(
                    "SELECT DISTINCT model FROM jobs WHERE model IS NOT NULL AND model != '' ORDER BY model"
                )
            ]
        finally:
            conn.close()
    except Exception:
        pass
    for m in extras:
        if m not in models:
            models.append(m)
    _MODELS_CACHE.update(at=now, models=models, default=default)
    return models, default


def configure_job(body):
    """Validate, then apply via the sanctioned CLIs (scheduler.py configure,
    workflow_ops.py models --default to clear). Returns (status, payload)."""
    if not isinstance(body, dict):
        return 400, {"error": "expected object"}
    name = str(body.get("name", ""))
    if not JOB_NAME_RE.fullmatch(name):
        return 400, {"error": "invalid job name"}
    backend = body.get("backend")
    if backend is not None and backend not in ("opencode", "codex", "agy"):
        return 400, {"error": "invalid backend"}
    model_present = "model" in body
    model = body.get("model")
    if model_present and not isinstance(model, str):
        return 400, {"error": "model must be a string"}
    timeout = body.get("timeout")
    if timeout is not None and (
        not isinstance(timeout, int) or isinstance(timeout, bool) or not 0 < timeout <= 86400
    ):
        return 400, {"error": "invalid timeout"}
    prompt = body.get("prompt")
    if prompt is not None and (
        not isinstance(prompt, str) or not prompt.strip() or len(prompt) > 16000
    ):
        return 400, {"error": "invalid prompt"}
    conn = sqlite3.connect(f"file:{DB_PATH}?mode=ro", uri=True, timeout=10)
    conn.row_factory = sqlite3.Row
    try:
        row = conn.execute(
            "SELECT id,backend,model,archived FROM jobs WHERE name=?", (name,)
        ).fetchone()
        if not row:
            return 404, {"error": "job not found"}
        if row["archived"]:
            return 403, {"error": "archived jobs cannot be configured"}
        if conn.execute(
            "SELECT 1 FROM runs WHERE job_id=? AND status='running' LIMIT 1", (row["id"],)
        ).fetchone():
            return 409, {"error": "wait for the current run to finish"}
        current_backend, current_model = row["backend"], row["model"]
    finally:
        conn.close()
    eff_backend = backend or current_backend
    if model_present and model and eff_backend != "agy":
        # agy model IDs (gemini-helium-*, gemini-4-hydrogen-*) are not in the
        # OpenCode model list; agy itself rejects unknown IDs at run time.
        allowed, _ = models_list()
        if model not in allowed and model != current_model:
            return 400, {"error": "unknown model"}
    args = [sys.executable, str(SCHED), "configure", name]
    if backend is not None:
        args += ["--backend", backend]
    if model_present and model:
        args += ["--model", model]
    if timeout is not None:
        args += ["--timeout", str(timeout)]
    if prompt is not None:
        args += ["--prompt", prompt]
    r = subprocess.run(args, capture_output=True, text=True, timeout=60, cwd=str(BASE))
    out = (r.stdout or "") + (r.stderr or "")
    ok = r.returncode == 0
    if ok and model_present and not model and eff_backend == current_backend and current_model:
        r2 = subprocess.run(
            [sys.executable, str(WORKFLOW_OPS), "models", "--match", name,
             "--backend", eff_backend, "--default", "--apply"],
            capture_output=True, text=True, timeout=60, cwd=str(BASE),
        )
        out += (r2.stdout or "") + (r2.stderr or "")
        ok = r2.returncode == 0
    return 200, {"ok": ok, "out": out.strip()}


def loop_power(body):
    """Turn a workflow on/off using scheduler.py's own relay semantics.

    ON: park non-root @once members (next_run_at = now + 315360000, the same
    horizon cmd_add uses), enable every member, then run-now the root(s) —
    the chain then hands off via trigger_dependents. OFF: disable every
    enabled member and flip done members to pending (still disabled) so the
    trigger cannot re-arm them; running members finish their current run.
    """
    if not isinstance(body, dict):
        return 400, {"error": "expected object"}
    state = body.get("state")
    members = body.get("members")
    roots = body.get("roots") or []
    if state not in ("on", "off"):
        return 400, {"error": "state must be on or off"}
    if (
        not isinstance(members, list)
        or not members
        or len(members) > 100
        or any(not isinstance(x, int) or isinstance(x, bool) for x in members)
        or any(not isinstance(x, int) or isinstance(x, bool) for x in roots)
        or not set(roots) <= set(members)
    ):
        return 400, {"error": "invalid members/roots"}
    if state == "on" and not roots:
        return 400, {"error": "roots required to turn on"}
    conn = sqlite3.connect(f"file:{DB_PATH}?mode=ro", uri=True, timeout=10)
    conn.row_factory = sqlite3.Row
    try:
        placeholders = ",".join("?" for _ in members)
        rows = conn.execute(
            f"SELECT id,name,enabled,archived,status,schedule FROM jobs WHERE id IN ({placeholders})",
            members,
        ).fetchall()
    finally:
        conn.close()
    by_id = {r["id"]: r for r in rows}
    missing = [i for i in members if i not in by_id]
    if missing:
        return 404, {"error": f"unknown job ids: {missing}"}
    skipped_archived = [r["name"] for r in rows if r["archived"]]
    targets = [r for r in rows if not r["archived"]]
    running_now = [r["name"] for r in targets if r["status"] == "running"]

    def cli(*args):
        return subprocess.run(
            [sys.executable, str(SCHED), *args],
            capture_output=True, text=True, timeout=30, cwd=str(BASE),
        )

    def fail(name, r):
        failed.append({"name": name, "out": ((r.stdout or "") + (r.stderr or "")).strip()})

    enabled, disabled, parked, started, failed = [], [], [], [], []
    if state == "off":
        for j in targets:
            if j["enabled"]:
                r = cli("disable", j["name"])
                if r.returncode == 0:
                    disabled.append(j["name"])
                else:
                    fail(j["name"], r)
        done_ids = [j["id"] for j in targets if j["status"] == "done"]
        if done_ids:
            conn = sqlite3.connect(f"file:{DB_PATH}?mode=rw", uri=True, timeout=10)
            try:
                conn.execute("BEGIN IMMEDIATE")
                conn.executemany(
                    "UPDATE jobs SET status='pending' WHERE id=? AND status='done'",
                    [(i,) for i in done_ids],
                )
                conn.commit()
            finally:
                conn.close()
    else:
        park = [j for j in targets if j["id"] not in roots and j["schedule"] == "@once"]
        if park:
            conn = sqlite3.connect(f"file:{DB_PATH}?mode=rw", uri=True, timeout=10)
            try:
                conn.execute("BEGIN IMMEDIATE")
                conn.executemany(
                    "UPDATE jobs SET status='pending', next_run_at=? WHERE id=?",
                    [(time.time() + 315360000, j["id"]) for j in park],
                )
                conn.commit()
            finally:
                conn.close()
            parked = [j["name"] for j in park]
        for j in targets:
            if not j["enabled"]:
                r = cli("enable", j["name"])
                if r.returncode == 0:
                    enabled.append(j["name"])
                else:
                    fail(j["name"], r)
        for rid in roots:
            j = by_id[rid]
            if j["archived"] or j["status"] == "running":
                continue
            r = cli("run-now", j["name"])
            if r.returncode == 0:
                started.append(j["name"])
            else:
                fail(j["name"], r)
    return 200, {
        "ok": not failed,
        "state": state,
        "enabled": enabled,
        "disabled": disabled,
        "parked": parked,
        "started": started,
        "running_now": running_now,
        "skipped_archived": skipped_archived,
        "failed": failed,
    }


class Handler(BaseHTTPRequestHandler):
    def _json(self, obj, code=200, etag_obj=None):
        data = json.dumps(obj, default=str, separators=(",", ":")).encode()
        etag = None
        if code == 200 and self.command == "GET":
            src = data if etag_obj is None else json.dumps(etag_obj, default=str, separators=(",", ":")).encode()
            etag = f'"{hashlib.blake2b(src, digest_size=10).hexdigest()}"'
            inm = self.headers.get("If-None-Match")
            if inm and inm.strip() == etag:
                self.send_response(304)
                self.send_header("ETag", etag)
                self.send_header("Cache-Control", "no-cache")
                self.end_headers()
                return
        accept = self.headers.get("Accept-Encoding", "")
        use_gzip = "gzip" in accept and len(data) > 512
        body = gzip.compress(data, compresslevel=5) if use_gzip else data
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        if etag:
            self.send_header("ETag", etag)
        if use_gzip:
            self.send_header("Content-Encoding", "gzip")
            self.send_header("Vary", "Accept-Encoding")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        parts = self.path.split("?", 1)
        path = parts[0]
        query = parts[1] if len(parts) > 1 else ""
        if path not in ("/api/graph", "/api/timeline", "/api/models", "/api/projects", "/api/daemon"):
            return self._json({"error": "unknown"}, 404)
        try:
            if path == "/api/graph":
                lite = "lite=1" in query
                g = graph(lite=lite)
                return self._json(g, etag_obj={"j": g["jobs"], "l": g["links"], "o": g["loops"]})
            if path == "/api/timeline":
                t = timeline()
                return self._json(t, etag_obj=t["runs"])
            if path == "/api/projects":
                return self._json(projects_payload())
            if path == "/api/daemon":
                d = daemon_payload()
                ev = {k: v for k, v in d.items() if k not in ("now", "deferred")}
                ev["deferred_ids"] = [
                    (x.get("id"), x.get("deferred_since"), x.get("reason")) for x in d.get("deferred", [])
                ]
                return self._json(d, etag_obj=ev)
            models, default = models_list()
            return self._json({"models": models, "default_opencode": default, "count": len(models)})
        except Exception as e:  # keep the core untouched on any failure
            return self._json({"error": str(e)}, 500)

    def do_POST(self):
        path = self.path.split("?")[0]
        if path not in ("/api/configure", "/api/projects/shutdown", "/api/projects/enable", "/api/projects/assign", "/api/projects/create", "/api/projects/archive", "/api/jobs/action", "/api/loops/power", "/api/daemon/workers"):
            return self._json({"error": "unknown"}, 404)
        length = int(self.headers.get("Content-Length") or 0)
        if not 0 < length <= 32000:
            return self._json({"error": "invalid request size"}, 413)
        if self.headers.get_content_type() != "application/json":
            return self._json({"error": "expected JSON"}, 400)
        try:
            body = json.loads(self.rfile.read(length))
        except Exception:
            return self._json({"error": "bad json"}, 400)
        try:
            if path == "/api/configure":
                code, payload = configure_job(body)
            elif path == "/api/daemon/workers":
                code, payload = set_workers(body)
            elif path == "/api/projects/shutdown":
                code, payload = project_action(body, "shutdown")
            elif path == "/api/projects/enable":
                code, payload = project_action(body, "enable")
            elif path == "/api/loops/power":
                code, payload = loop_power(body)
            elif path == "/api/projects/create":
                code, payload = create_project(body)
            elif path == "/api/projects/archive":
                code, payload = set_project_archived(body)
            elif path == "/api/jobs/action":
                code, payload = job_action(body)
            else:
                code, payload = assign_project(body)
            return self._json(payload, code)
        except Exception as e:
            return self._json({"error": str(e)}, 500)

    def log_message(self, *_a):
        pass


if __name__ == "__main__":
    print(f"graph-api → http://127.0.0.1:{PORT}/api/graph (db={DB_PATH})")
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
