# Productivity Audit — 2026-11-25 (late evening refresh)

Read-only, point-in-time audit of the six requested products plus
`opencode-scheduler`. No product code, scheduler state, service configuration or
working tree was edited; no builds or full test suites were run; nothing was
pushed. Active scheduled workers advanced several repository heads during the
audit, so refs below are a moving snapshot.

Scope mapping: `/home/tomi/redfish` does not exist. Scheduler job metadata and
the prior audit identify `/home/tomi/redfishopenbmc` as the intended product;
that was the only redfish repository inspected. Cognithorin evidence uses local
`main` via `git show`/`git ls-tree`, never the stale `build/frontend` checkout.
`/home/tomi/PRODUCTIVITY-AUDIT.md` is a symlink to the tracked
`/home/tomi/opencode-scheduler/PRODUCTIVITY-AUDIT.md`; only that file is
committed in `opencode-scheduler`.

**Scheduler pulse:** `overview` reports active=48, running=10, chains=53,
hidden=81; `health` shows many enabled jobs with recent TIMEOUT/QUOTA exits.
This is not a dead daemon — the waste is duplicate triggers, no-work loops,
stale trackers and a suite that cannot go green. Archived jobs are retained
history, not deletion candidates. No enabled job was observably past its own
timeout at snapshot time.

## Ranked findings (max 5, by value / effort)

| Rank | Repository | Finding | Value / effort | Fix risk |
|---:|---|---|---|---|
| 1 | `video-scout` | Committed UI imports three untracked modules; clean checkout cannot build | Very high / extra small | Low |
| 2 | `Cognithor` | Clean install cannot run PDF tests (`pypdf`/`pytest` undeclared) | Very high / extra small | Low |
| 3 | `video-scout` | Test mutates `DATABASE_URL` without restore → permanently RED nightly suite | High / small | Low |
| 4 | `opencode-scheduler` + `video-scout` | `ps-*` chain double-triggers cron jobs and builds with no work left | High / small | Low |
| 5 | `Cognithor`, `studio-platform` | Status docs contradict the live catalogs (counts from a dead era) | Medium / extra small | Low |

---

### 1. `video-scout`: committed UI imports three untracked modules

**Repo:** `/home/tomi/video-scout` (`master` `16c01ad`).

**Evidence**

```bash
git -C ~/video-scout ls-tree -r --name-only HEAD -- \
  ui/src/components/DigestPanel.vue ui/src/components/DigestItem.vue \
  ui/src/digest.js ui/src/components/IdeaDrawer.vue \
  ui/src/components/ResearchBrief.vue
# -> only DigestPanel.vue and IdeaDrawer.vue are in HEAD

git -C ~/video-scout status --short -- ui/src
# ?? ui/src/components/DigestItem.vue
# ?? ui/src/components/ResearchBrief.vue
# ?? ui/src/digest.js

head -8 ~/video-scout/ui/src/components/DigestPanel.vue   # imports ./DigestItem.vue, ../digest
head -6 ~/video-scout/ui/src/components/IdeaDrawer.vue    # imports ./ResearchBrief.vue
```

A clone of `HEAD` therefore has dangling imports. Local builds succeed only
because the three dependency files exist untracked in the working tree; clone-
based verification, static deployment and any future UI CI are unreliable.

**Concrete one-commit fix:** review and explicitly stage exactly those three
files, plus a tiny repo-local guard that every relative `ui/src` import resolves
to a tracked file. Do not use `git add -A` — other roles have concurrent work.

**Risk:** Low. The importers already depend on these files; the only real risk
is committing unfinished concurrent content, so stage the named paths only.

**Verify:** `git archive HEAD | tar -x -C "$tmp"`, then `cd "$tmp/ui" && npm ci
&& npm run build` must pass without borrowing files from the working tree.

---

### 2. `Cognithor`: clean install cannot run PDF tests or provide `pdf_reader`

**Repo:** `/home/tomi/Cognithor` (`main` `789e823`).

**Evidence**

```bash
git -C ~/Cognithor show main:requirements.txt | grep -nE '^(pypdf|pytest)' || true
git -C ~/Cognithor ls-tree -r --name-only main -- requirements-dev.txt
git -C ~/Cognithor show main:apps/pdf_reader/handler.py | nl -ba | sed -n '13,17p'
git -C ~/Cognithor show main:tests/test_apps_pdf_reader.py | nl -ba | sed -n '44,80p'
head -12 ~/Cognithor/issues/352-pypdf-missing-requirement-p2.md
python3 -c 'import pypdf, pytest; print(pypdf.__version__, pytest.__version__)'
# 6.20.0 9.1.1  <- locally installed, masking the undeclared dependencies
```

`apps/pdf_reader/handler.py:15` imports `pypdf` (and disables reading when it is
absent); `tests/test_apps_pdf_reader.py` requires real extraction; other tests
import `pytest`. Neither package is declared. Untracked issue #352 already owns
the `pypdf` half — this fix should close it, not duplicate it.

**Concrete one-commit fix:** add `pypdf==6.20.0` to `requirements.txt`, add
`requirements-dev.txt` containing `pytest==9.1.1`, document the combined install
and the targeted test command in `README.md`, and close issue #352.

**Risk:** Low. `pdf_reader` already degrades gracefully when the parser is
missing; this aligns the declared environment with the tested one.

**Verify:** fresh venv, install both requirement files, then
`python -m pytest -q tests/test_apps_pdf_reader.py`.

---

### 3. `video-scout`: test env leak keeps the nightly suite stably RED

**Repo:** `/home/tomi/video-scout` (`master` `16c01ad`).

**Evidence**

```bash
nl -ba ~/video-scout/tests/test_iss0275_title_variant_echo.py | sed -n '316,321p'
nl -ba ~/video-scout/tests/conftest.py | sed -n '27,56p'
sed -n '79,85p' ~/video-scout/PROGRESS.md
grep -n 'REOPEN-WORTHY' ~/video-scout/issues/ISS-0056.md | head -3
grep -n '^- status:' ~/video-scout/issues/ISS-0056.md | head -2
```

`test_iss0275_title_variant_echo.py:318-319` sets
`os.environ["DATABASE_URL"] = sqlite:///<TemporaryDirectory>/iss0275.db` and
never restores it. The autouse fixture in `tests/conftest.py:47-55` drops and
recreates tables but never restores the environment variable, so once the temp
directory is deleted every later test points at a dead path. `PROGRESS.md:79-84`
records a stable **286 failed / 2,323 passed / 68 setup errors / EXIT=1** in
5,457 s, with all 68 setup errors `sqlite3.OperationalError: unable to open
database file` on `iss0275.db`. `ISS-0056.md:81` explicitly marks this
"REOPEN-WORTHY", but the issue is still `done`. Nightly repeats the same ~1.5 h
red run and re-appends the same evidence.

**Concrete one-commit fix:** replace the raw `os.environ[...] =` with
`monkeypatch.setenv("DATABASE_URL", ...)` (pytest restores it automatically) or
a `try/finally` restore; add a two-test regression proving a mid-test mutation
cannot affect the next test; reopen ISS-0056. Test-only change, one commit.

**Risk:** Low. No product code changes. Full-suite verification is slow (~1.5 h),
so verify the regression pair and a focused neighbour set first, then one quiet
full nightly.

---

### 4. `opencode-scheduler` + `video-scout`: `ps-*` double trigger and no-work loop

**Repos:** `/home/tomi/opencode-scheduler`, `/home/tomi/video-scout`.

**Evidence**

```bash
sed -n '22,30p' ~/video-scout/AGENTS.md        # one cadence per role: 4h/2h/6h/daily
python3 ~/opencode-scheduler/scheduler.py graph ps-nightly
# ps-gate --(ALWAYS)--> ps-nightly  (plus ps-plan-->ps-build-->ps-gate links)
python3 ~/opencode-scheduler/scheduler.py runs ps-nightly --limit 12 --all
# 12 SUCCESS runs on 11-25 between 04:27 and 18:47, not one daily run
grep -n 'current:' ~/video-scout/PLAN.md
# current: none (M0–M9 done, maintenance)
sed -n '79,86p' ~/video-scout/PROGRESS.md      # M8/M9 exhausted; no M10
python3 ~/opencode-scheduler/scheduler.py runs ps-build --limit 4 --all
# 20:55 TIMEOUT, 18:28 SUCCESS, 16:25 ABORTED, 16:06 SUCCESS
```

`AGENTS.md` documents cron cadences, but the scheduler also links
`ps-plan → ps-build → ps-gate → ps-nightly` while all four keep their crons, so
each role fires twice. Both `PLAN.md` and the latest `PROGRESS.md` say M0–M9 are
done with no next milestone, and the build journal already contains a
"no-work" entry — yet `ps-build` still runs every 2 h and `ps-nightly` ~12×/day.
Note that blindly shutting everything down would be wrong: `ps-gate` filed real
new defects ISS-0347–0351 at 18:46, so defect discovery still has value.

**Concrete fix (scheduler state, no git commit):** choose one trigger per role —
keep the documented crons and unlink `ps-plan→ps-build`, `ps-build→ps-gate`,
`ps-gate→ps-nightly`; add an explicit idle-stop so `ps-build` makes a true no-op
(no journal-only commit) when no issue is open and `current: none`; pause
plan/build until a new issue or milestone exists, retaining gate/nightly history.

**Risk:** Low. Trade-off is less frequent QA, which the idle-stop makes
intentional. Do not delete run history or disable all roles.

---

### 5. `Cognithor` + `studio-platform`: status docs contradict the live catalogs

**Repos:** `/home/tomi/Cognithor` (`main` `789e823`), `/home/tomi/studio-platform`
(`main` `8c90264`).

**Evidence**

```bash
sed -n '14p' ~/Cognithor/agent.md                 # "129 apps live"
grep -c '^| .* | `.*`' ~/Cognithor/README.md      # 82 catalog rows
find ~/Cognithor/apps -mindepth 2 -maxdepth 2 -name manifest.py | wc -l   # 74
head -12 ~/Cognithor/issues/351-documentation-app-counts-stale-p2.md
sed -n '15p' ~/studio-platform/README.md         # "frontend tests (46) and backend tests (148)"
find ~/studio-platform/frontend/src -name '*.test.*' | wc -l   # 379
find ~/studio-platform/backend -name 'test_*.py' | wc -l       # 201
python3 ~/opencode-scheduler/scheduler.py report 14470 | grep -E '5,818|tests passed'
```

Open issue #351 already documents the Cognithor mismatch (README lists deleted
apps and omits `run_diagnose`; `BATCH-QUEUE.md` has 86 checked capabilities vs
74 live manifests). Studio's README still quotes the phase-1b counts while the
suite has grown to 379 frontend test files (a worker reported 5,818 passing
tests) and 201 backend test files. Stale counts cause builders and review agents
to plan against a product that no longer exists and to misread CI health.

**Concrete fix:** one small doc-only commit per repo, deriving counts from the
source of truth (registered manifests and the test runners, not prose): fix
`agent.md:14` and the README catalog in Cognithor and close #351; replace the
studio README test counts with the current runner output. Do not touch
concurrent WIP such as `docs/AUTONOMOUS_BACKLOG.md`.

**Risk:** Low (documentation only). Keep the edits mechanical and verifiable so
the next consolidation does not reintroduce the drift.

---

## Deferred / not ranked (found, but not one low-risk commit)

- **Scheduler verifiers are not authoritative** (highest value, medium risk —
  prior audit's rank 1, still open). `scheduler.py:736-768` only sets
  `check_passed` for jobs with a native `check_prompt`; otherwise
  `_run_final_status()` (`scheduler.py:933-944`) calls agent exit 0 `SUCCESS`,
  and the stale-check quarantine (`scheduler.py:729-747`) can green a run after
  three failed checks. Reproduce:
  `scheduler.py state cog-ui-check --json`, `scheduler.py report 14443` (SUCCESS
  with five failing Settings tests; `cog-ui-gate#14444` still merged `b203a87`
  into Cognithorin `main`), and `scheduler.py report 14465` (`ALL_PASS false`
  while the run is SUCCESS; `cog-test-gate` correctly blocked it, leaving 11
  commits stranded on Cognithor `build/test`). Needs a strict `check_passed=1`
  merge contract plus red/green chain tests — deliberately not bundled with the
  low-risk fixes above.
- **Watchdogs burn quota and time out.** `prod-watchdog` TIMEOUT on 3 of its last
  6 runs (1200 s), `studio-relay-watchdog` on 4 of 6 (600 s),
  `cog-test-watchdog` on 2 of 6, all at `@every 30m`. `studio-relay-watchdog`
  succeeds in 9.8 s when its prompt merely runs `relay_watchdog.py`; copying that
  pattern or raising timeouts is a cheap follow-up.
- **QUOTA-only enabled jobs.** `sk-fixer#13558` and `sk-daily-push#14527` last
  ran `QUOTA/exit=-3` on `opencode/deepseek-v4.1-flash-free`; they target
  `/home/tomi/StudyKing`, outside the six audited products, so they are noted
  only as scheduler noise.
- **Unbounded append-only trackers.** `video-scout/PROGRESS.md` 3.3 MB,
  `goodideas/docs/loop-log.md` 1.9 MB, `redfishopenbmc/automation-tracking.md`
  2.9 MB, `studio-platform/docs/AUTONOMOUS_BACKLOG.md` 1.5 MB. Every agent
  re-reads these; rotation needs a script and coordination with live workers, so
  it is more than one low-risk commit.
- **`redfishopenbmc` push workflow is broken.** `main` is 73 commits ahead of
  `origin/main`; `automation-tracking.md` has 16 `PUSH FAILED` entries, all
  citing a stale credential. Local commits are intact. No push was attempted in
  this job; a sanctioned Basic-header push with a valid token is a separate,
  human-reviewed task. The same doc's header is stale too (says every 5 h /
  `deepseek-v4.1-flash-free`; scheduler says `@every 30m` /
  `opencode-go/hy4-flash-free`), but that file is actively appended by a running
  worker.
- **`mock-showcase#14490` TIMEOUT** (1800 s) is a one-off among otherwise
  successful 4 h runs; not enough signal to rank.

No substantive duplicated product implementation was found across the six
products: Cognithor/Cognithorin are an intentional backend/frontend split.
The duplication is operational — double triggers, stale trackers and repeated
no-work journaling.

## Scope and method

- Read each repository's `README` and `VISION`/goal material; Cognithorin from
  canonical `main` via Git. goodideas and studio-platform use their backlog and
  product-vision docs; redfish uses `README.md`/`DEVELOPMENT.md` and its
  automation runbook references.
- Scheduler inspection used only `list --all`, `graph`, `overview`, `health`,
  `state --json`/`--full`, `runs` and `report` — no raw SQL.
- Prior audit status: studio-platform's CI-size finding is **Done** (workflow is
  5,458 bytes on `main`, with the size guard and regression tests); the
  Cognithor dependency, video-scout checkout, nightly and scheduler-verifier
  findings remain open and are refreshed above.
- Existing dirty trees and active scheduled workers were treated as user work
  and left untouched. Quoted test results are recorded evidence from scheduler
  reports and repository logs, not independently rerun here.

## Repository snapshots

| Repository | Ref inspected | State |
|---|---|---|
| Cognithor | `main` `789e823` | pre-existing dirty/untracked issue work |
| Cognithorin | local `main` `0985a09` | canonical ref via Git; stale checkout untouched |
| goodideas | `main` `cc935fde` | pre-existing WIP; active auditor/fixer/refactor |
| studio-platform | `main` `8c90264` | pre-existing WIP; CI fix landed |
| redfish (`redfishopenbmc`) | `main` `f02370c` | active automation; 73 commits unpushed |
| video-scout | `master` `16c01ad` | pre-existing WIP; new gate issues ISS-0347–0351 |
| opencode-scheduler | `master` `296afd2` | pre-existing dirty tree; only this report committed |
