#!/usr/bin/env python3
"""Keep @once relay loops alive when an agent dies before reporting a finish.

Two layers:
  1. Run the scheduler's (fixed) self_heal: dead worker processes are reaped
     immediately and ALWAYS-linked successors are re-armed, so a dropped baton
     does not kill the loop.
  2. If a watched relay has had no run start for RELAY_STALL_S (default 45m)
     and none of its members is running, re-arm one member to restart it.

Safe to run repeatedly. Usage:

    python3 relay_watchdog.py [member-job ...]

With no arguments it watches the studio relay.
"""
import os
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import scheduler as S  # noqa: E402

STALL_S = int(os.environ.get("RELAY_STALL_S", 45 * 60))
DEFAULT_MEMBERS = (
    "studio-backend-core", "studio-screens", "studio-mocks", "studio-ci",
)


def resolve_members(conn, seeds):
    """All jobs reachable through child links from the seed member(s)."""
    ids, stack = set(), []
    for name in seeds:
        row = conn.execute("SELECT id FROM jobs WHERE name=?", (name,)).fetchone()
        if row:
            stack.append(row["id"])
    while stack:
        cur = stack.pop()
        if cur in ids:
            continue
        ids.add(cur)
        for lk in conn.execute(
            "SELECT child_id FROM job_links WHERE parent_id=?", (cur,)
        ).fetchall():
            if lk["child_id"] not in ids:
                stack.append(lk["child_id"])
    if not ids:
        return []
    rows = conn.execute(
        "SELECT name FROM jobs WHERE id IN (%s)" % ",".join("?" * len(ids)),
        tuple(ids),
    ).fetchall()
    return [r["name"] for r in rows]


def main():
    seeds = sys.argv[1:] or list(DEFAULT_MEMBERS)
    now = time.time()
    conn = S.db()
    try:
        repairs = S.self_heal(conn, now)
        if repairs:
            print("watchdog heal: " + "; ".join(repairs))

        members = resolve_members(conn, seeds)
        if not members:
            print("watchdog: no watched relay members found - nothing to do")
            return 0
        ph = ",".join("?" * len(members))
        running = conn.execute(
            "SELECT COUNT(*) FROM runs WHERE status='running' AND finished_at IS NULL "
            "AND job_id IN (SELECT id FROM jobs WHERE name IN (%s))" % ph,
            tuple(members),
        ).fetchone()[0]
        last = conn.execute(
            "SELECT MAX(started_at) FROM runs WHERE job_id IN "
            "(SELECT id FROM jobs WHERE name IN (%s))" % ph,
            tuple(members),
        ).fetchone()[0]
        age = now - (last or 0)
        print("watchdog relay [%s]: last run %dm ago, %d running" % (
            ", ".join(members), int(age / 60), running))

        if last is None:
            print("watchdog: relay never ran - not kicking automatically")
            return 0
        if running or age <= STALL_S:
            return 0

        # Stalled. Prefer a root node (no parent) so the whole chain replays,
        # otherwise re-arm the first seed; the relay takes it from there.
        kick = None
        for name in list(seeds) + members:
            row = conn.execute("SELECT id, name FROM jobs WHERE name=?", (name,)).fetchone()
            if not row:
                continue
            parents = conn.execute(
                "SELECT COUNT(*) FROM job_links WHERE child_id=?", (row["id"],)
            ).fetchone()[0]
            if parents == 0:
                kick = row["name"]
                break
        kick = kick or (seeds[0] if seeds[0] in members else members[0])
        conn.execute(
            "UPDATE jobs SET enabled=1, status='pending', next_run_at=? "
            "WHERE name=? AND status!='running'",
            (now, kick),
        )
        conn.commit()
        S.log_event("relay_watchdog_kick", relay=members[0], job=kick,
                    idle_min=int(age / 60), threshold_min=int(STALL_S / 60))
        print("watchdog: STALL DETECTED - re-armed %s; relay will self-drive again" % kick)
        return 0
    finally:
        conn.close()


if __name__ == "__main__":
    sys.exit(main())
