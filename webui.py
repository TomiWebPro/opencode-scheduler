#!/usr/bin/env python3
"""Web UI for the opencode scheduler. Stdlib only.

Run:  python3 ~/opencode-scheduler/webui.py [port]     (default 8788)
"""
import gzip
import hashlib
import json
import os
import sqlite3
import subprocess
import sys
import threading
import time
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

BASE = os.path.dirname(os.path.abspath(__file__))
DB_PATH = os.path.join(BASE, "scheduler.db")
SCHED = os.path.join(BASE, "scheduler.py")
ACTIVITY_LOG = os.path.join(BASE, "logs", "activity.jsonl")
PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8788

LITE_JOB_COLS = (
    "id,name,dir,schedule,agent,model,auto_approve,timeout_s,enabled,"
    "archived,status,last_run_at,next_run_at,backend,"
    "deferred_since,deferred_reason,deferred_workers,deferred_busy"
)

# ---------------- Fast read-only caches (zero DB writes) ----------------

_LR_LOCK = threading.Lock()
_LR_STATE = {
    "initialized": False,
    "max_id": 0,
    "last_result": {},      # job_id -> {id, status, exit_code, duration_s, finished_at}
    "running_ids": set(),   # run ids currently status='running'
}

_AGENTS_LOCK = threading.Lock()
_AGENTS_STATE = {
    "data": None,
    "at": 0.0,
    "last_req": 0.0,
    "thread_started": False,
}


def db():
    conn = sqlite3.connect(f"file:{DB_PATH}?mode=ro", uri=True, timeout=10)
    conn.row_factory = sqlite3.Row
    return conn


def _update_last_results(conn):
    """Incrementally maintain last non-running run per job_id.

    Avoids the 417x N+1 full-table scan across an 867 MB runs table.
    Exact: tracks all currently-running run IDs and re-checks them until
    they finish, plus scans only newly appended rows (id > max_id).
    """
    with _LR_LOCK:
        if not _LR_STATE["initialized"]:
            rows = conn.execute(
                "SELECT id, job_id, status, exit_code, duration_s, finished_at "
                "FROM runs ORDER BY id DESC"
            ).fetchall()
            lr = {}
            running = set()
            max_id = 0
            for r in rows:
                rid = r[0]
                if rid > max_id:
                    max_id = rid
                if r[2] == "running":
                    running.add(rid)
                elif r[1] not in lr:
                    lr[r[1]] = {
                        "id": rid,
                        "status": r[2],
                        "exit_code": r[3],
                        "duration_s": r[4],
                        "finished_at": r[5],
                    }
            _LR_STATE["max_id"] = max_id
            _LR_STATE["last_result"] = lr
            _LR_STATE["running_ids"] = running
            _LR_STATE["initialized"] = True
            return dict(lr)

        prev_max = _LR_STATE["max_id"]
        lr = _LR_STATE["last_result"]
        running = _LR_STATE["running_ids"]

        # 1) Check any newly created runs (PK index scan, < 1 ms).
        new_rows = conn.execute(
            "SELECT id, job_id, status, exit_code, duration_s, finished_at "
            "FROM runs WHERE id > ? ORDER BY id ASC",
            (prev_max,),
        ).fetchall()
        for r in new_rows:
            rid, jid, status = r[0], r[1], r[2]
            if rid > _LR_STATE["max_id"]:
                _LR_STATE["max_id"] = rid
            if status == "running":
                running.add(rid)
            else:
                running.discard(rid)
                prev = lr.get(jid)
                if prev is None or rid >= prev["id"]:
                    lr[jid] = {
                        "id": rid,
                        "status": status,
                        "exit_code": r[3],
                        "duration_s": r[4],
                        "finished_at": r[5],
                    }

        # 2) Re-check previously running runs to detect completion.
        if running:
            ids = list(running)
            ph = ",".join("?" for _ in ids)
            rrows = conn.execute(
                f"SELECT id, job_id, status, exit_code, duration_s, finished_at "
                f"FROM runs WHERE id IN ({ph})",
                ids,
            ).fetchall()
            seen_ids = set()
            for r in rrows:
                rid, jid, status = r[0], r[1], r[2]
                seen_ids.add(rid)
                if status != "running":
                    running.discard(rid)
                    prev = lr.get(jid)
                    if prev is None or rid >= prev["id"]:
                        lr[jid] = {
                            "id": rid,
                            "status": status,
                            "exit_code": r[3],
                            "duration_s": r[4],
                            "finished_at": r[5],
                        }
            # Drop deleted run IDs if any were purged.
            running.intersection_update(seen_ids)

        return dict(lr)


def _compute_agents_snapshot():
    """Call scheduler.live_agent_snapshot() in-process to avoid Python spawn overhead."""
    try:
        if BASE not in sys.path:
            sys.path.insert(0, BASE)
        import scheduler  # noqa: PLC0415
        snap = scheduler.live_agent_snapshot()
        return {
            "now": snap["now"],
            "counts": snap["counts"],
            "daemon": ({k: v for k, v in (snap["daemon"] or {}).items() if k != "argv"}
                       if snap["daemon"] else None),
            "agents": snap["agents"],
            "orphans": snap["orphans"],
        }
    except Exception:
        r = subprocess.run([sys.executable, SCHED, "agents", "--json"],
                           capture_output=True, text=True, timeout=30)
        try:
            return json.loads(r.stdout or "{}")
        except json.JSONDecodeError:
            return {"error": (r.stdout or "") + (r.stderr or ""), "counts": {"total": 0},
                    "agents": [], "daemon": None}


def _agents_refresher():
    """Background loop that keeps the agent snapshot fresh while the UI is active."""
    while True:
        now = time.time()
        with _AGENTS_LOCK:
            active = (now - _AGENTS_STATE["last_req"]) < 30.0
        if active:
            snap = _compute_agents_snapshot()
            with _AGENTS_LOCK:
                _AGENTS_STATE["data"] = snap
                _AGENTS_STATE["at"] = time.time()
            time.sleep(2.0)
        else:
            time.sleep(1.0)


def _ensure_background_workers():
    with _AGENTS_LOCK:
        if not _AGENTS_STATE["thread_started"]:
            _AGENTS_STATE["thread_started"] = True
            t = threading.Thread(target=_agents_refresher, name="agents-cache", daemon=True)
            t.start()

    def _warm_lr():
        try:
            conn = db()
            try:
                _update_last_results(conn)
            finally:
                conn.close()
        except Exception:
            pass

    threading.Thread(target=_warm_lr, name="lr-warm", daemon=True).start()


def sched(*args):
    r = subprocess.run([sys.executable, SCHED, *args],
                       capture_output=True, text=True, timeout=120)
    return {"ok": r.returncode == 0, "out": (r.stdout or "") + (r.stderr or "")}


# ----------------------------- API -----------------------------

def api_jobs(show_all=False, lite=False):
    conn = db()
    try:
        cols = LITE_JOB_COLS if lite else "*"
        # Fallback cleanly if optional deferred_* columns don't exist in an older DB.
        try:
            q = f"SELECT {cols} FROM jobs"
            if not show_all:
                q += " WHERE archived=0 AND status!='done'"
            q += " ORDER BY enabled DESC, next_run_at"
            jobs = [dict(r) for r in conn.execute(q)]
        except sqlite3.OperationalError:
            q = "SELECT * FROM jobs"
            if not show_all:
                q += " WHERE archived=0 AND status!='done'"
            q += " ORDER BY enabled DESC, next_run_at"
            jobs = [dict(r) for r in conn.execute(q)]
            if lite:
                for j in jobs:
                    j.pop("prompt", None)
                    j.pop("check_prompt", None)
        last_results = _update_last_results(conn)
    finally:
        conn.close()
    now = time.time()
    for j in jobs:
        j["running"] = j["status"] == "running"
        if j["enabled"] and j["next_run_at"]:
            d = j["next_run_at"] - now
            j["next_in"] = "due now" if d <= 0 else f"in {fmt_delta(d)}"
        else:
            j["next_in"] = None
        j["last_ago"] = fmt_delta(now - j["last_run_at"]) if j["last_run_at"] else None
        lr = last_results.get(j["id"])
        j["last_result"] = (
            {
                "status": lr["status"],
                "exit_code": lr["exit_code"],
                "duration_s": lr["duration_s"],
                "finished_at": lr["finished_at"],
            }
            if lr
            else None
        )
    return {"jobs": jobs, "now": now}


def api_job(job_id):
    conn = db()
    try:
        row = conn.execute("SELECT * FROM jobs WHERE id=?", (job_id,)).fetchone()
        if not row:
            return {"error": "not found"}
        j = dict(row)
        j["running"] = j["status"] == "running"
        last_results = _update_last_results(conn)
        lr = last_results.get(j["id"])
        j["last_result"] = (
            {
                "status": lr["status"],
                "exit_code": lr["exit_code"],
                "duration_s": lr["duration_s"],
                "finished_at": lr["finished_at"],
            }
            if lr
            else None
        )
    finally:
        conn.close()
    now = time.time()
    if j["enabled"] and j["next_run_at"]:
        d = j["next_run_at"] - now
        j["next_in"] = "due now" if d <= 0 else f"in {fmt_delta(d)}"
    else:
        j["next_in"] = None
    j["last_ago"] = fmt_delta(now - j["last_run_at"]) if j["last_run_at"] else None
    return j


def api_runs(job_id=None, limit=100):
    conn = db()
    try:
        q = (
            "SELECT r.id, r.job_id, r.started_at, r.finished_at, r.duration_s, "
            "r.exit_code, r.status, r.check_passed, r.report_score, "
            "j.name AS job_name FROM runs r JOIN jobs j ON j.id=r.job_id "
        )
        args = []
        if job_id:
            if isinstance(job_id, (list, tuple)):
                job_id = job_id[0]
            q += "WHERE r.job_id=? "
            args.append(job_id)
        q += "ORDER BY r.id DESC LIMIT ?"
        args.append(limit)
        runs = [dict(r) for r in conn.execute(q, args)]
    finally:
        conn.close()
    return {"runs": runs}


def api_agents():
    """Live deployed agents: served from an in-process background cache."""
    now = time.time()
    with _AGENTS_LOCK:
        _AGENTS_STATE["last_req"] = now
        cached = _AGENTS_STATE["data"]
        age = now - _AGENTS_STATE["at"]
    if cached is not None and age < 10.0:
        return cached
    snap = _compute_agents_snapshot()
    with _AGENTS_LOCK:
        _AGENTS_STATE["data"] = snap
        _AGENTS_STATE["at"] = time.time()
    return snap


def _final_agent_message(log_path):
    """Extract the last assistant message from an opencode/codex JSON log.

    Older runs stored the whole working transcript (intermediate commentary +
    tool results) in output_text; the UI should show only the final reply.
    """
    if not log_path:
        return None
    try:
        with open(log_path, errors="replace") as f:
            lines = f.read().splitlines()
    except OSError:
        return None
    assistant = []  # [(message_id, [text, ...])]
    tool_outputs = []
    for line in lines:
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            ev = json.loads(line)
        except Exception:
            continue
        # codex --json events
        if ev.get("type") == "item.completed":
            item = ev.get("item") or {}
            if item.get("type") == "agent_message" and item.get("text"):
                assistant.append((str(item.get("id") or len(assistant)), [item["text"].strip()]))
            continue
        props = ev.get("properties") or {}
        part = props.get("part") or ev.get("part") or {}
        if not isinstance(part, dict):
            continue
        if part.get("type") == "text" and str(part.get("text") or "").strip():
            text = part["text"].strip()
            key = str(part.get("messageID") or part.get("id") or len(assistant))
            if assistant and assistant[-1][0] == key:
                assistant[-1][1].append(text)
            else:
                assistant.append((key, [text]))
        elif part.get("type") == "tool":
            out = (part.get("state") or {}).get("output") or part.get("output")
            if isinstance(out, str) and out.strip():
                tool_outputs.append(out.strip())
    if assistant:
        return "\n\n".join(assistant[-1][1]).strip()
    if tool_outputs:
        return tool_outputs[-1].strip()
    return None


def api_report(run_id):
    conn = db()
    try:
        r = conn.execute(
            "SELECT r.*, j.name AS job_name, j.backend AS job_backend, j.model AS job_model "
            "FROM runs r LEFT JOIN jobs j ON j.id=r.job_id WHERE r.id=?",
            (run_id,),
        ).fetchone()
    finally:
        conn.close()
    if not r:
        return {"error": "not found"}
    d = dict(r)
    final = _final_agent_message(d.get("log_path"))
    if final:
        d["output_text"] = final
    return d


def _tail_lines(path, limit=200):
    """Read the last `limit` lines by seeking from EOF (avoids reading 28 MB)."""
    chunk = 131072  # 128 KB
    with open(path, "rb") as f:
        f.seek(0, os.SEEK_END)
        pos = f.tell()
        if pos == 0:
            return []
        buf = b""
        while pos > 0 and buf.count(b"\n") <= limit:
            read_size = min(chunk, pos)
            pos -= read_size
            f.seek(pos)
            buf = f.read(read_size) + buf
            chunk = min(chunk * 2, 1048576)
        lines = buf.splitlines()
        if pos > 0 and lines:
            lines = lines[1:]  # drop partial first line
        return [l.decode("utf-8", "replace") for l in lines[-limit:]]


def api_journal(limit=200):
    entries = []
    try:
        lines = _tail_lines(ACTIVITY_LOG, limit)
        for line in reversed(lines):
            try:
                entries.append(json.loads(line))
            except json.JSONDecodeError:
                pass
    except FileNotFoundError:
        pass
    return {"entries": entries}


def api_add(body):
    args = ["add", "--name", body["name"], "--prompt", body["prompt"]]
    for field in ("backend", "dir", "model"):
        if body.get(field):
            args.append(f"--{field}={body[field]}")
    kind = body.get("kind", "interval")
    if kind == "cron":
        args += ["--schedule", body["schedule"]]
    elif kind == "once":
        args += ["--schedule", body["schedule"], "--once"]
    else:
        args += ["--every", body.get("every", "30m")]
    if body.get("auto"):
        args.append("--auto")
    if body.get("timeout"):
        args += ["--timeout", str(int(body["timeout"]))]
    if body.get("check_prompt", "").strip():
        args += ["--check-prompt", body["check_prompt"]]
    res = sched(*args)
    return res


def fmt_delta(sec):
    sec = int(sec)
    sign = "-" if sec < 0 else ""
    sec = abs(sec)
    if sec < 90: return f"{sign}{sec}s"
    if sec < 5400: return f"{sign}{sec // 60}m"
    if sec < 172800: return f"{sign}{sec // 3600}h"
    return f"{sign}{sec // 86400}d"


def ts(iso_or_real):
    try:
        v = float(iso_or_real)
        return datetime.fromtimestamp(v).strftime("%Y-%m-%d %H:%M:%S") if v > 0 else "-"
    except (TypeError, ValueError):
        return str(iso_or_real or "-")


ROUTES_GET = {
    "jobs": lambda q: api_jobs(
        show_all=q.get("all", [""])[0] == "1",
        lite=q.get("lite", [""])[0] == "1",
    ),
    "job": lambda q: api_job(int(q["id"][0])),
    "runs": lambda q: api_runs(q.get("job_id")),
    "report": lambda q: api_report(int(q["id"][0])),
    "journal": lambda q: api_journal(),
    "agents": lambda q: api_agents(),
}
ACTIONS = {"enable", "disable", "remove", "run-now"}


def _etag_view(name, obj, q):
    """Strip volatile wall-clock fields so unchanged polls return 304 Not Modified."""
    if not isinstance(obj, dict):
        return obj
    if name == "jobs" and q.get("lite", [""])[0] == "1":
        return [
            {k: v for k, v in j.items() if k not in ("next_in", "last_ago")}
            for j in obj.get("jobs", [])
        ]
    if name == "agents":
        return {
            "c": obj.get("counts"),
            "d": (obj.get("daemon") or {}).get("pid"),
            "a": [
                (a.get("job"), a.get("run_id"), a.get("phase"), a.get("pid"), a.get("pcpu"), a.get("mem_kb"))
                for a in obj.get("agents", [])
            ],
        }
    return obj


class Handler(BaseHTTPRequestHandler):
    def _json(self, obj, code=200, etag_obj=None):
        data = json.dumps(obj, default=ts, separators=(",", ":")).encode()
        etag = None
        if code == 200 and self.command == "GET":
            src = data if etag_obj is None else json.dumps(etag_obj, default=ts, separators=(",", ":")).encode()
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
        p = urlparse(self.path)
        if p.path.startswith("/api/"):
            name = p.path[5:]
            fn = ROUTES_GET.get(name)
            if not fn:
                return self._json({"error": "unknown"}, 404)
            try:
                q = parse_qs(p.query)
                obj = fn(q)
                ev = _etag_view(name, obj, q) if name in ("jobs", "agents", "runs", "journal", "job") else None
                return self._json(obj, etag_obj=ev)
            except Exception as e:
                return self._json({"error": str(e)}, 500)
        body = PAGE.encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        p = urlparse(self.path)
        parts = p.path.strip("/").split("/")
        n = int(self.headers.get("Content-Length") or 0)
        body = {}
        if n:
            try:
                body = json.loads(self.rfile.read(n))
            except json.JSONDecodeError:
                return self._json({"error": "bad json"}, 400)
        try:
            if p.path == "/api/add":
                return self._json(api_add(body))
            if len(parts) == 4 and parts[1] == "jobs" and parts[3] in ACTIONS:
                ident = body.get("name") or parts[2]
                cmd = {"enable": "enable", "disable": "disable",
                       "run-now": "run-now", "remove": "remove"}[parts[3]]
                return self._json(sched(cmd, str(ident)))
        except Exception as e:
            return self._json({"error": str(e)}, 500)
        return self._json({"error": "unknown"}, 404)

    def log_message(self, *_a):
        pass


# ---------------------------- Frontend ----------------------------

PAGE = r"""<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Scheduler Console</title>
<style>
:root{
  --bg:#0b0e14;--panel:#11151f;--panel2:#161b28;--line:#232a3b;
  --txt:#e6eaf2;--dim:#8b94a7;--acc:#5b8cff;--acc2:#7c5bff;
  --ok:#34d399;--warn:#fbbf24;--err:#f87171;--run:#38bdf8;
  --rad:12px;--mono:'SF Mono',ui-monospace,Menlo,monospace;
}
*{box-sizing:border-box;margin:0}
body{background:var(--bg);color:var(--txt);font:14px/1.5 Inter,-apple-system,'Segoe UI',sans-serif;
  background-image:radial-gradient(1200px 600px at 80% -10%,rgba(91,140,255,.08),transparent),
  radial-gradient(900px 500px at -10% 110%,rgba(124,91,255,.06),transparent);}
header{display:flex;align-items:center;gap:14px;padding:16px 26px;border-bottom:1px solid var(--line);
  position:sticky;top:0;background:rgba(11,14,20,.85);backdrop-filter:blur(10px);z-index:50}
.logo{width:32px;height:32px;border-radius:9px;background:linear-gradient(135deg,var(--acc),var(--acc2));
  display:flex;align-items:center;justify-content:center;font-weight:800;font-size:15px}
h1{font-size:16px;font-weight:650;letter-spacing:.2px}
.sub{color:var(--dim);font-size:12px;margin-left:auto;display:flex;gap:18px;align-items:center}
.dot{width:8px;height:8px;border-radius:50%;background:var(--ok);display:inline-block;
  box-shadow:0 0 8px var(--ok);animation:pulse 2s infinite}
@keyframes pulse{50%{opacity:.4}}
main{max-width:1280px;margin:0 auto;padding:24px 26px 80px}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:14px;margin-bottom:22px}
.stat{background:var(--panel);border:1px solid var(--line);border-radius:var(--rad);padding:14px 18px}
.stat .n{font-size:24px;font-weight:700;font-family:var(--mono)}
.stat .l{color:var(--dim);font-size:11.5px;text-transform:uppercase;letter-spacing:.8px}
.toolbar{display:flex;gap:10px;margin-bottom:16px;align-items:center}
button,.btn{background:var(--panel2);border:1px solid var(--line);color:var(--txt);padding:8px 15px;
  border-radius:9px;font:inherit;font-size:13px;cursor:pointer;transition:.15s;display:inline-flex;gap:7px;align-items:center}
button:hover{border-color:var(--acc);background:#1b2334}
.primary{background:linear-gradient(135deg,var(--acc),var(--acc2));border:none;font-weight:600}
.primary:hover{filter:brightness(1.12)}
.danger:hover{border-color:var(--err);color:var(--err)}
input,select,textarea{background:#0d1119;border:1px solid var(--line);border-radius:8px;color:var(--txt);
  padding:8px 12px;font:inherit;width:100%}
input:focus,textarea:focus{outline:none;border-color:var(--acc)}
.tabs{display:flex;gap:4px;background:#0d1119;padding:4px;border-radius:10px;border:1px solid var(--line);width:max-content}
.tabs button{border:none;background:transparent;padding:6px 14px;border-radius:7px;font-size:12.5px}
.tabs button.on{background:var(--panel2);color:var(--acc)}
table{width:100%;border-collapse:collapse}
.card{background:var(--panel);border:1px solid var(--line);border-radius:var(--rad);overflow:hidden}
th{font-size:11px;text-transform:uppercase;letter-spacing:.8px;color:var(--dim);text-align:left;
  padding:11px 16px;border-bottom:1px solid var(--line);background:var(--panel2)}
td{padding:12px 16px;border-bottom:1px solid rgba(35,42,59,.55);vertical-align:middle}
tr:last-child td{border-bottom:none}
tbody tr:hover{background:rgba(91,140,255,.04)}
.pill{display:inline-flex;align-items:center;gap:6px;padding:3px 10px;border-radius:99px;font-size:11.5px;font-weight:600}
.pill::before{content:'';width:6px;height:6px;border-radius:50%}
.run{background:rgba(56,189,248,.12);color:var(--run)}.run::before{background:var(--run)}
.okp{background:rgba(52,211,153,.1);color:var(--ok)}.okp::before{background:var(--ok)}
.off{background:rgba(139,148,167,.1);color:var(--dim)}.off::before{background:var(--dim)}
.errp{background:rgba(248,113,113,.1);color:var(--err)}.errp::before{background:var(--err)}
.warnp{background:rgba(251,191,36,.1);color:var(--warn)}.warnp::before{background:var(--warn)}
.mono{font-family:var(--mono);font-size:12.5px}
.dim{color:var(--dim)}
.name{font-weight:600;cursor:pointer}.name:hover{color:var(--acc)}
.rowbtns button{padding:4px 9px;font-size:11.5px}
.modal-bg{position:fixed;inset:0;background:rgba(5,7,12,.7);backdrop-filter:blur(4px);
  display:none;align-items:flex-start;justify-content:center;z-index:100;padding-top:8vh}
.modal-bg.open{display:flex}
.modal{background:var(--panel);border:1px solid var(--line);border-radius:16px;width:640px;max-width:94vw;
  max-height:82vh;overflow:auto;padding:26px;box-shadow:0 30px 80px rgba(0,0,0,.6)}
.modal h2{font-size:17px;margin-bottom:18px;display:flex;justify-content:space-between;align-items:center}
label{display:block;font-size:12px;color:var(--dim);margin:14px 0 5px;font-weight:600;letter-spacing:.3px}
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:12px}
.footer-actions{display:flex;gap:10px;justify-content:flex-end;margin-top:22px}
pre{background:#0d1119;border:1px solid var(--line);border-radius:10px;padding:14px;overflow:auto;
  font-family:var(--mono);font-size:12px;white-space:pre-wrap;max-height:420px;line-height:1.55}
.jl{padding:7px 16px;border-bottom:1px solid rgba(35,42,59,.4);font-family:var(--mono);font-size:12px;display:flex;gap:10px}
.jl .ev{min-width:130px;font-weight:600}
.view{display:none}.view.on{display:block}
.nav{display:flex;gap:2px;margin-bottom:20px;border-bottom:1px solid var(--line)}
.nav button{border:none;background:none;border-radius:0;border-bottom:2px solid transparent;color:var(--dim)}
.nav button.on{color:var(--txt);border-bottom-color:var(--acc)}
.toast{position:fixed;bottom:24px;right:24px;background:var(--panel2);border:1px solid var(--line);
  padding:12px 18px;border-radius:10px;font-size:13px;display:none;z-index:200;box-shadow:0 10px 40px rgba(0,0,0,.5)}
.x{cursor:pointer;color:var(--dim);font-size:20px;line-height:1}.x:hover{color:var(--err)}
</style></head><body>
<header><div class="logo">SC</div><h1>Scheduler Console</h1>
<div class="sub"><span><span class="dot"></span> live</span><span id="clock" class="mono dim"></span>
<button class="primary" onclick="openAdd()">+ New Task</button></div></header>
<main>
<div class="nav">
<button class="on" data-v="jobs" onclick="setView(this,'jobs')">Tasks</button>
<button data-v="agents" onclick="setView(this,'agents')">Live Agents <span id="agentCount" class="pill run" style="margin-left:4px">0</span></button>
<button data-v="runs" onclick="setView(this,'runs')">Run History</button>
<button data-v="journal" onclick="setView(this,'journal')">Activity</button>
</div>

<section id="v-jobs" class="view on">
<div class="stats" id="stats"></div>
<div class="card"><table><thead><tr>
<th>Task</th><th>Schedule</th><th>Status</th><th>Last Run</th><th>Next Run</th><th>Last Result</th><th></th>
</tr></thead><tbody id="jobsBody"></tbody></table></div>
</section>

<section id="v-agents" class="view">
<div class="stats" id="agentStats"></div>
<div class="card"><table><thead><tr>
<th>Task</th><th>Run</th><th>Phase</th><th>Elapsed</th><th>Time left</th><th>PID</th><th>CPU</th><th>Mem</th><th>Log</th>
</tr></thead><tbody id="agentsBody"></tbody></table></div>
</section>

<section id="v-runs" class="view">
<div class="card"><table><thead><tr>
<th>#</th><th>Task</th><th>Started</th><th>Duration</th><th>Exit</th><th>Check</th><th>Score</th><th>Report</th>
</tr></thead><tbody id="runsBody"></tbody></table></div>
</section>

<section id="v-journal" class="view">
<div class="card" id="journalBox"></div>
</section>
</main>

<div class="modal-bg" id="mbg" onclick="if(event.target===this)this.classList.remove('open')">
<div class="modal" id="modal"></div></div>
<div class="toast" id="toast"></div>

<script>
let jobs=[],cur=null,timer=null,kind='cron';
const $=s=>document.querySelector(s);
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function toast(m){const t=$('#toast');t.textContent=m;t.style.display='block';clearTimeout(t._x);t._x=setTimeout(()=>t.style.display='none',2600)}
async function api(p,opt){const r=await fetch('/api/'+p,opt);return r.json()}
function act(name,a){return api('jobs/'+encodeURIComponent(name)+'/'+a,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name})})}

function setView(btn,v){
 document.querySelectorAll('.nav button').forEach(b=>b.classList.toggle('on',b===btn));
 document.querySelectorAll('.view').forEach(x=>x.classList.toggle('on',x.id==='v-'+v));
 if(v==='runs')loadRuns();if(v==='journal')loadJournal();if(v==='agents')loadAgents();
}

function pill(status){
 const m={running:['run','Running'],done:['okp','Done'],pending:['warnp','Pending'],
   error:['errp','Error'],failed:['errp','Failed'],disabled:['off','Paused']};
 const[c,l]=m[status]||['off',status];return `<span class="pill ${c}">${l}</span>`;
}

function render(){
 const on=jobs.filter(j=>j.enabled),running=jobs.filter(j=>j.running);
 const failed=jobs.filter(j=>j.last_result&&j.last_result.exit_code!==0&&j.last_result.exit_code!==null);
 $('#stats').innerHTML=[
  ['Tasks',jobs.length],['Active',on.length],['Running now',running.length],['Last failures',failed.length]
 ].map(([l,n])=>`<div class="stat"><div class="n">${n}</div><div class="l">${l}</div></div>`).join('');

 $('#jobsBody').innerHTML=jobs.map(j=>{
  const lr=j.last_result;
  const res=lr?(lr.exit_code===0||lr.exit_code===null?'<span class="pill okp">OK</span>'
    :`<span class="pill errp">exit ${lr.exit_code}</span>`)
    +(lr.duration_s!=null?` <span class="dim mono">${Math.round(lr.duration_s)}s</span>`:''):'<span class="dim">—</span>';
  return `<tr>
   <td><div class="name" onclick="showJob(${j.id})">${esc(j.name)}</div>
       <div class="dim mono" style="font-size:11px">#${j.id} · ${j.backend==='codex'?'Codex':j.backend==='agy'?'agy':'OpenCode'}</div></td>
   <td class="mono">${esc(j.schedule)}</td>
    <td>${j.running?pill('running'):j.status==='done'?pill('done'):j.enabled?pill('pending'):pill('disabled')}</td>
   <td>${j.last_ago?`<span class="mono">${esc(j.last_ago)} ago</span>`:'<span class="dim">never</span>'}</td>
    <td>${j.enabled?`<span class="mono">${j.next_in?esc(j.next_in):'—'}</span>`
       :'<span class="dim">paused</span>'}</td>
   <td>${res}</td>
   <td class="rowbtns" style="white-space:nowrap">
     <button onclick="act('${esc(j.name)}','run-now').then(r=>toast(r.out||'Triggered'));refresh()">Run now</button>
     <button onclick="act('${esc(j.name)}','${j.enabled?'disable':'enable'}').then(refresh)">${j.enabled?'Pause':'Resume'}</button>
     <button class="danger" onclick="delJob('${esc(j.name)}')">Delete</button>
   </td></tr>`;
 }).join('')||'<tr><td colspan="7" class="dim" style="text-align:center;padding:40px">No tasks yet</td></tr>';
}

async function refresh(){
 const d=await api('jobs');jobs=d.jobs;render();
 // keep the live-agent badge fresh even on the Tasks tab
 try{const a=await api('agents');
  const n=a.counts?a.counts.total:0;
  $('#agentCount').textContent=n;
  if(document.querySelector('#v-agents.on'))renderAgents(a);
 }catch(e){}
}
async function loadAgents(){renderAgents(await api('agents'))}
function fmtDur(s){s=Math.max(0,Math.round(s||0));
 if(s<90)return s+'s';if(s<5400)return Math.floor(s/60)+'m'+String(s%60).padStart(2,'0');
 const h=Math.floor(s/3600);if(h<48)return h+'h'+String(Math.floor(s%3600/60)).padStart(2,'0');
 return Math.floor(s/86400)+'d'+String(h%24).padStart(2,'0')+'h'}
function renderAgents(a){
 const n=a.counts?a.counts.total:0;
 $('#agentCount').textContent=n;
 const c=a.counts||{};
 $('#agentStats').innerHTML=[
  ['Deployed now',n],['Main tasks',c.main||0],['Verifiers',c.check||0],
  ['Reporters',c.report||0],
  ['Daemon',a.daemon?('pid '+a.daemon.pid):'DOWN']
 ].map(([l,v])=>`<div class="stat"><div class="n">${v}</div><div class="l">${l}</div></div>`).join('');
 $('#agentsBody').innerHTML=(a.agents||[]).map(g=>{
  const mem=g.mem_kb?Math.round(g.mem_kb/1024)+'M':'—';
  const log=g.log_path?esc(g.log_path.split('/').pop()):'—';
  return `<tr>
   <td><div class="name" onclick="showJob(${jobs.find(j=>j.name===g.job)?.id||''})">${esc(g.job)}</div>
       <div class="dim mono" style="font-size:11px">${g.agent?esc('agent='+g.agent)+' ':''}${g.model?esc(String(g.model).split('/').pop()):''}</div></td>
   <td class="mono">#${g.run_id}</td>
   <td>${g.phase==='main'?pill('running'):`<span class="pill warnp">${esc(g.phase)}</span>`}</td>
   <td class="mono">${fmtDur(g.elapsed_s)}</td>
   <td class="mono dim">${fmtDur(g.remaining_s)}</td>
   <td class="mono">${g.pid||'<span class="dim">no-proc!</span>'}</td>
   <td class="mono">${g.pcpu?g.pcpu+'%':'—'}</td>
   <td class="mono">${mem}</td>
   <td class="mono dim" style="font-size:11px">${log}</td></tr>`;
 }).join('')||'<tr><td colspan="9" class="dim" style="text-align:center;padding:40px">No agents deployed — nothing is running</td></tr>';
}
function delJob(n){if(!confirm('Delete task "'+n+'"?'))return;act(n,'remove').then(r=>{toast(r.out||'Deleted');refresh()})}

function openModal(html){$('#modal').innerHTML=html;$('#mbg').classList.add('open')}
function closeModal(){$('#mbg').classList.remove('open')}

function openAdd(){
 openModal(`<h2>New Task <span class="x" onclick="closeModal()">×</span></h2>
 <label>Name</label><input id="f-name" placeholder="my-task">
 <div class="grid2">
  <div><label for="f-backend">Backend</label>
   <select id="f-backend" onchange="updateBackend()"><option value="opencode">OpenCode</option><option value="codex">Codex</option><option value="agy">Antigravity (agy)</option></select></div>
  <div><label for="f-model">Model (optional)</label><input id="f-model" placeholder="Backend default"></div>
 </div>
 <label for="f-dir">Working directory (optional)</label><input id="f-dir" placeholder=".">
 <label>Prompt <span class="dim">(self-contained — the agent has no prior context)</span></label>
 <textarea id="f-prompt" rows="5"></textarea>
 <div class="tabs" style="margin-top:14px">
  <button id="k-cron" class="on" onclick="setKind('cron')">Cron</button>
  <button id="k-every" onclick="setKind('every')">Interval</button>
  <button id="k-once" onclick="setKind('once')">One-shot</button>
 </div>
 <div class="grid2" style="margin-top:12px">
  <div id="w-cron"><label>Cron expression <span class="dim">(min hour dom month dow)</span></label>
    <input id="f-cron" placeholder="0 21 * * *" value="0 * * * *"></div>
  <div id="w-once" style="display:none"><label>Date &amp; time</label>
    <input id="f-at" type="datetime-local"></div>
  <div id="w-every" style="display:none"><label>Every</label>
    <input id="f-every" placeholder="30m / 2h / 1d" value="30m"></div>
 </div>
 <div class="grid2">
  <div><label>Timeout (seconds)</label><input id="f-timeout" type="number" value="10800"></div>
  <div><label>&nbsp;</label><label style="display:flex;gap:8px;align-items:center;color:var(--txt)">
   <input type="checkbox" id="f-auto" checked style="width:auto"> <span id="f-auto-label">Auto-approve OpenCode tools</span></label></div>
 </div>
 <label>Verifier prompt <span class="dim">(optional)</span></label>
 <input id="f-check" placeholder="Verify that ...">
 <div class="footer-actions"><button onclick="closeModal()">Cancel</button>
 <button class="primary" onclick="createJob()">Create Task</button></div>`);
 setKind(kind);
 const at=$('#f-at');const d=new Date(Date.now()+3600000);at.value=d.toISOString().slice(0,16);
}
function setKind(k){kind=k;for(const x of['cron','every','once']){$('#k-'+x)?.classList.toggle('on',x===k);$('#w-'+x)&&($('#w-'+x).style.display=x===k?'':'none')}}
function updateBackend(){
 const b=$('#f-backend').value;
 const codex=b==='codex';
 $('#f-auto').checked=!codex;
 $('#f-auto-label').textContent=codex?'Allow workspace writes':b==='agy'?'Auto-approve agy tools (--dangerously-skip-permissions)':'Auto-approve OpenCode tools';
 $('#f-model').placeholder=b==='agy'?'agy model id, e.g. gemini-helium-low (`agy models`)':'Backend default';
}
async function createJob(){
 const name=$('#f-name').value.trim(),prompt=$('#f-prompt').value.trim();
 if(!name||!prompt)return toast('Name and prompt are required');
 let b={name,prompt,kind,auto:$('#f-auto').checked,timeout:+$('#f-timeout').value||10800,
        check_prompt:$('#f-check').value,backend:$('#f-backend').value,
        dir:$('#f-dir').value.trim(),model:$('#f-model').value.trim()};
 if(kind==='cron')b.schedule=$('#f-cron').value.trim();
 else if(kind==='every')b.every=$('#f-every').value.trim();
  else{
   const v=$('#f-at').value;if(!v)return toast('Pick a date/time');
   const d=new Date(v);
   b.kind='cron';b.schedule=`${d.getMinutes()} ${d.getHours()} ${d.getDate()} ${d.getMonth()+1} *`;
  }
 const r=await api('add',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(b)});
 toast(r.ok?'Task created':(r.out||'Failed'));
 if(r.ok){closeModal();refresh()}else alert(r.out);
}
async function showJob(id){
 const j=jobs.find(x=>x.id===id);if(!j)return;
 const runs=(await api('runs?job_id='+id)).runs.slice(0,10);
 openModal(`<h2>${esc(j.name)} <span class="x" onclick="closeModal()">×</span></h2>
 <div class="mono dim" style="margin-bottom:14px">#${j.id} · ${esc(j.schedule)} · ${j.backend==='codex'?'Codex':j.backend==='agy'?'agy':'OpenCode'} · ${j.backend==='codex'?(j.auto_approve?'workspace write':'read-only'):(j.auto_approve?'auto':'manual')} · timeout ${j.timeout_s}s</div>
 <label>Prompt</label><pre>${esc(j.prompt)}</pre>
 ${j.check_prompt?`<label>Verifier</label><pre>${esc(j.check_prompt)}</pre>`:''}
 <label>Last 10 runs</label><pre>${runs.map(r=>`${new Date(r.started_at*1000).toLocaleString()}  exit=${r.exit_code??'-'}  ${r.duration_s?Math.round(r.duration_s)+'s':''} ${r.check_passed===0?'CHECK FAILED':''}`).join('\n')||'no runs yet'}</pre>
 <div class="footer-actions">
  <button onclick="closeModal();showRuns(${id})">All runs</button>
  <button onclick="closeModal()">Close</button></div>`);
}
async function showRuns(jobId){
 document.querySelectorAll('.nav button')[1].click();
 await loadRuns();
}
async function loadRuns(){
 const d=await api('runs');
 $('#runsBody').innerHTML=d.runs.map(r=>`<tr>
  <td class="mono dim">${r.id}</td>
  <td class="name" onclick="showReport(${r.id})">${esc(r.job_name)}</td>
  <td class="mono">${new Date(r.started_at*1000).toLocaleString()}</td>
  <td class="mono">${r.duration_s!=null?Math.round(r.duration_s)+'s':'<span class="dim">…'}</span></td>
  <td>${r.status==='running'?pill('running'):r.exit_code===0?'<span class="pill okp">OK</span>':'<span class="pill errp">exit '+(r.exit_code??'?')+'</span>'}</td>
  <td>${r.check_passed===null||r.check_passed===undefined?'<span class="dim">—</span>':r.check_passed?'<span class="pill okp">pass</span>':'<span class="pill errp">fail</span>'}</td>
  <td class="mono">${r.report_score??'<span class="dim">—</span>'}</td>
  <td><button onclick="showReport(${r.id})">View</button></td></tr>`).join('')
  ||'<tr><td colspan="8" class="dim" style="text-align:center;padding:40px">No runs recorded</td></tr>';
}
async function showReport(id){
 const r=await api('report?id='+id);
 openModal(`<h2>Run #${r.id} — ${esc(r.status)} <span class="x" onclick="closeModal()">×</span></h2>
 <div class="mono dim" style="margin-bottom:12px">started ${new Date(r.started_at*1000).toLocaleString()}
  · exit ${r.exit_code??'-'} · score ${r.report_score??'-'}</div>
 <label>Agent output</label><pre>${esc((r.output_text||'(none)').slice(0,8000))}</pre>
 ${r.report_text?`<label>Report</label><pre>${esc(r.report_text.slice(0,8000))}</pre>`:''}`);
}
async function loadJournal(){
 const d=await api('journal');
 $('#journalBox').innerHTML=d.entries.map(e=>{
  const col={start:'var(--run)',finish_ok:'var(--ok)',finish_fail:'var(--err)',email_sent:'var(--acc)'};
  return `<div class="jl"><span class="dim">${esc(e.time)}</span>
   <span class="ev" style="color:${col[e.event]||'var(--txt)'}">${esc(e.event)}</span>
   <span class="dim">${esc(Object.entries(e).filter(([k])=>!['ts','time','event'].includes(k))
     .map(([k,v])=>k+'='+v).join('  '))}</span></div>`;
 }).join('')||'<div class="dim" style="padding:30px;text-align:center">No activity</div>';
}
$('#clock').textContent=new Date().toLocaleString();
setInterval(()=>$('#clock').textContent=new Date().toLocaleTimeString(),1000);
refresh();timer=setInterval(refresh,3000);
document.addEventListener('keydown',e=>{if(e.key==='Escape')closeModal()});
</script></body></html>"""

if __name__ == "__main__":
    host = os.environ.get("WEBUI_HOST", "0.0.0.0")
    _ensure_background_workers()
    print(f"Scheduler console → http://{host}:{PORT}")
    ThreadingHTTPServer((host, PORT), Handler).serve_forever()
