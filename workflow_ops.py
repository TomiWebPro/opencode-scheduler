#!/usr/bin/env python3
"""Recovery, merge gates, and model changes for configured scheduler workflows."""
import argparse
import fcntl
import json
import os
import re
import sqlite3
import subprocess
import tempfile
import time
from contextlib import closing
from pathlib import Path

import scheduler

CONFIG = Path(os.environ.get('XDG_CONFIG_HOME', Path.home() / '.config')) / 'opencode-scheduler/workflows.json'
STATE = Path(os.environ.get('XDG_STATE_HOME', Path.home() / '.local/state')) / 'opencode-scheduler/recovery'


def connect(path, write=False):
    mode = 'rw' if write else 'ro'
    connection = sqlite3.connect(f'{path.resolve().as_uri()}?mode={mode}', uri=True, timeout=5)
    connection.row_factory = sqlite3.Row
    return connection


def run_git(directory, *args):
    return subprocess.run(['git', '-C', str(directory), *args], check=True, text=True,
                          stdout=subprocess.PIPE, timeout=90).stdout.strip()


def guard_reason(guards):
    for value in guards.get('files', []):
        path = Path(value).expanduser()
        if path.exists():
            return f'guard file exists: {path}'
    processes = guards.get('processes')
    if not processes:
        return None
    root = Path(processes['directory']).expanduser().resolve()
    commands = set(processes.get('commands', []))
    arguments = [re.compile(pattern) for pattern in processes.get('argument_patterns', [])]
    for proc in Path('/proc').iterdir():
        if not proc.name.isdecimal():
            continue
        try:
            name = (proc / 'comm').read_text().strip()
            if name not in commands and not arguments:
                continue
            cwd = (proc / 'cwd').resolve(strict=True)
            if not cwd.is_relative_to(root):
                continue
            if name in commands:
                return f'{name} in {root} (pid {proc.name})'
            argv = (proc / 'cmdline').read_bytes().decode(errors='replace').replace('\0', ' ')
            if any(pattern.search(argv) for pattern in arguments):
                return f'{name} in {root} (pid {proc.name})'
        except (OSError, RuntimeError):
            continue
    return None


def recovery_target(profile):
    for rule in profile.get('resume_rules', []):
        ref = rule['git_ahead']
        directory = Path(ref['directory']).expanduser()
        refs = [run_git(directory, 'rev-parse', '--verify', '--end-of-options', branch + '^{commit}')
                for branch in (ref['base'], ref['head'])]
        if int(run_git(directory, 'rev-list', '--count', f'{refs[0]}..{refs[1]}')) > 0:
            return rule['job']
    return profile['entry']


def recover(database, profile, apply=False):
    names = profile['members']
    if len(set(names)) != len(names) or len(names) < 2 or profile['entry'] not in names:
        raise ValueError('Specify unique relay members and an entry job inside the relay')
    reason = guard_reason(profile.get('guards', {}))
    if reason:
        return f'blocked · {reason}'
    now = time.time()
    placeholders = ','.join('?' for _ in names)
    with closing(connect(database, apply)) as db, db:
        db.execute('BEGIN IMMEDIATE' if apply else 'BEGIN')
        jobs = {row['name']: row for row in db.execute(
            f'SELECT id,name,schedule,status,enabled,archived,next_run_at FROM jobs WHERE name IN ({placeholders})', names)}
        if set(jobs) != set(names):
            return 'blocked · missing jobs: ' + ', '.join(sorted(set(names) - set(jobs)))
        if any(job['archived'] or job['schedule'] != '@once' for job in jobs.values()):
            return 'blocked · all members must be unarchived one-shot jobs'
        ids = tuple(job['id'] for job in jobs.values())
        links = {(row['parent_id'], row['child_id'], row['on_status']) for row in db.execute(
            f'SELECT parent_id,child_id,on_status FROM job_links '
            f'WHERE parent_id IN ({placeholders}) AND child_id IN ({placeholders})', (*ids, *ids))}
        want = {(jobs[name]['id'], jobs[names[(index + 1) % len(names)]]['id'], 'ALWAYS')
                for index, name in enumerate(names)}
        if links != want:
            return 'blocked · relay wiring differs from the configured ALWAYS cycle'
        running = any(job['status'] == 'running' for job in jobs.values()) or db.execute(
            f"SELECT 1 FROM runs WHERE job_id IN ({placeholders}) AND status='running' "
            'AND finished_at IS NULL LIMIT 1', ids).fetchone()
        if running:
            return 'running · a member owns the handoff'
        if any(job['enabled'] and job['status'] == 'pending' and job['next_run_at'] <= now + 120
               for job in jobs.values()):
            return 'queued · a continuation already exists'
        if not profile.get('resume_disabled') and any(not job['enabled'] and job['status'] != 'done' for job in jobs.values()):
            return 'paused · one or more members were disabled'
        last = db.execute(
            f'SELECT MAX(COALESCE(finished_at, started_at)) FROM runs WHERE job_id IN ({placeholders})', ids).fetchone()[0]
        if last is None and not profile.get('start_if_new'):
            return 'waiting · the relay has no previous run'
        if last is not None and now - last < profile.get('idle_seconds', 2700):
            return 'waiting · the idle threshold has not elapsed'
        target = recovery_target(profile)
        if target not in jobs:
            raise ValueError('Recovery rule selects a job outside the relay')
        if not apply:
            return f'would resume · {target}'
        reason = guard_reason(profile.get('guards', {}))
        if reason:
            return f'blocked · {reason}'
        db.execute(f"UPDATE jobs SET status='done',enabled=0 WHERE id IN ({placeholders})", ids)
        db.execute("UPDATE jobs SET status='pending',enabled=1,next_run_at=? WHERE id=?", (now, jobs[target]['id']))
    if database.resolve() == scheduler.DB_PATH.resolve():
        scheduler.log_event('workflow_recovered', job=target, members=names)
    return f'resumed · {target}'


def store_decision(name, profile, decision):
    if not re.fullmatch(r'[A-Za-z0-9_-]+', name):
        return
    STATE.mkdir(parents=True, exist_ok=True, mode=0o700)
    with tempfile.NamedTemporaryFile(mode='w', dir=STATE, delete=False) as output:
        pending = Path(output.name)
        json.dump({'name': name, 'members': profile['members'], 'decision': decision,
                   'observed_at': time.time()}, output)
    pending.replace(STATE / f'{name}.json')


def gate(profile, branch, message):
    checkout = Path(profile['checkout']).expanduser().resolve(strict=True)
    target = profile['target']
    lock_path = Path(profile['lock']).expanduser()
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    with lock_path.open('a') as lock:
        deadline = time.monotonic() + profile.get('lock_timeout', 1800)
        while True:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    raise TimeoutError('Merge gate is busy')
                time.sleep(1)
        if run_git(checkout, 'branch', '--show-current') != target or run_git(checkout, 'status', '--porcelain'):
            raise ValueError(f'The gate must be clean and checked out on {target}')
        original = run_git(checkout, 'rev-parse', 'HEAD')
        source = run_git(checkout, 'rev-parse', '--verify', '--end-of-options', branch + '^{commit}')
        with tempfile.TemporaryDirectory(prefix='scheduler-gate-', dir=profile.get('worktree_parent')) as temp:
            candidate = Path(temp) / 'candidate'
            run_git(checkout, 'worktree', 'add', '--detach', str(candidate), original)
            try:
                print(run_git(candidate, 'merge', '--no-ff', '-m', message, source), flush=True)
                tested = run_git(candidate, 'rev-parse', 'HEAD')
                for command in profile['checks']:
                    subprocess.run(command, cwd=candidate, check=True, timeout=profile.get('check_timeout', 1800))
                if (run_git(candidate, 'rev-parse', 'HEAD') != tested or
                    run_git(checkout, 'branch', '--show-current') != target or
                    run_git(checkout, 'rev-parse', 'HEAD') != original or run_git(checkout, 'status', '--porcelain')):
                    raise ValueError('A branch or checkout changed while checks were running')
                run_git(checkout, 'merge', '--ff-only', tested)
            finally:
                run_git(checkout, 'worktree', 'remove', '--force', str(candidate))
    print(f'MERGE: OK {tested[:12]} {branch}')


def models(database, match, backend, model, apply):
    with closing(connect(database, apply)) as db, db:
        db.execute('BEGIN IMMEDIATE' if apply else 'BEGIN')
        jobs = db.execute('SELECT id,name,model FROM jobs WHERE name GLOB ? AND backend=? ORDER BY name',
                          (match, backend)).fetchall()
        if apply:
            db.executemany('UPDATE jobs SET model=? WHERE id=?', ((model, job['id']) for job in jobs))
    print('Updated' if apply else 'Would update', len(jobs), 'job(s)')
    for job in jobs:
        print(f"{job['name']}: {job['model'] or 'backend default'} → {model or 'backend default'}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config', type=Path, default=CONFIG)
    parser.add_argument('--db', type=Path, default=scheduler.DB_PATH)
    commands = parser.add_subparsers(dest='command', required=True)
    recovery = commands.add_parser('recover')
    recovery.add_argument('profile')
    recovery.add_argument('--apply', action='store_true')
    merge = commands.add_parser('merge')
    merge.add_argument('profile')
    merge.add_argument('branch')
    merge.add_argument('message')
    model = commands.add_parser('models')
    model.add_argument('--match', required=True, help='Exact name or shell glob')
    model.add_argument('--backend', choices=scheduler.BACKENDS, default='opencode')
    value = model.add_mutually_exclusive_group(required=True)
    value.add_argument('--model')
    value.add_argument('--default', action='store_true')
    model.add_argument('--apply', action='store_true')
    args = parser.parse_args()
    try:
        if args.command == 'models':
            models(args.db, args.match, args.backend, args.model or None, args.apply)
            return
        config = json.loads(args.config.read_text())
        if args.command == 'recover':
            profile = config['relays'][args.profile]
            decision = recover(args.db, profile, args.apply)
            print(decision)
            if args.apply and args.db.resolve() == scheduler.DB_PATH.resolve():
                store_decision(args.profile, profile, decision)
        else:
            gate(config['gates'][args.profile], args.branch, args.message)
    except (OSError, KeyError, ValueError, sqlite3.Error, subprocess.SubprocessError) as error:
        if args.command == 'merge':
            print(f'MERGE: BLOCKED · {error}', flush=True)
        parser.exit(1, f'{error}\n')


if __name__ == '__main__':
    main()
