# Productivity Audit — 2026-11-25

Point-in-time, read-only audit of the six requested product repositories plus
`opencode-scheduler`. This audit changed no product code, scheduler state, or
service configuration; no builds or full test suites were run; nothing was
pushed. Concurrent scheduled workers did advance some repository heads and are
noted below.

Scope mapping: `/home/tomi/redfish` does not exist. Scheduler job metadata and the
prior audit identify `/home/tomi/redfishopenbmc` as the intended product, so that
was the only redfish repository inspected. `/home/tomi/redfish-wt` was not
modified. Cognithorin evidence uses local `main` through `git show main:path`, not
the stale `build/frontend` checkout.

This report is saved at `/home/tomi/PRODUCTIVITY-AUDIT.md`, a symlink to
`/home/tomi/opencode-scheduler/PRODUCTIVITY-AUDIT.md`. Only that report file is
committed in `opencode-scheduler`.

## Ranked findings

| Rank | Repository | Value / effort | Risk of fix |
|---:|---|---|---|
| 1 | `opencode-scheduler` + Cognithor/Cognithorin | Critical / medium | Medium |
| 2 | `opencode-scheduler` + `video-scout` | Very high / small | Low |
| 3 | `studio-platform` | Critical / small–medium | Medium |
| 4 | `Cognithor` | Very high / extra small | Low |
| 5 | `video-scout` | Very high / extra small | Low |

---

### 1. Scheduler checks are not authoritative: failed verifiers become green runs

**Repositories:** `/home/tomi/opencode-scheduler`, `/home/tomi/Cognithor`, and
`/home/tomi/Cognithorin`.

**Evidence**

- In the live `scheduler.py`, `check_passed` is populated only when a job has a
  native `check_prompt` (`scheduler.py:738-768`). Otherwise
  `_run_final_status()` treats agent process exit 0 as `SUCCESS`
  (`scheduler.py:933-944`), even when the agent's own report says verification
  failed. The stale-check quarantine at `scheduler.py:729-747` can also turn
  three failed checks into a successful run.
- `cog-ui-check#14443` is recorded as `SUCCESS`, `exit_code=0`, and
  `check_passed=null`, while `scheduler.py report 14443` lists five failing
  Settings tests. `cog-ui-gate#14444` nevertheless merged `b203a87` into
  Cognithorin `main`; its report explicitly notes the verifier failures.
- The same defect strands useful work in the other direction:
  `cog-test-check#14465` is also `SUCCESS/exit=0/check_passed=null`, while
  `scheduler.py report 14465` ends `ALL_PASS false` and `Verifier exited 1`.
  `cog-test-gate#14467` correctly blocked the merge, leaving 11 commits on
  `build/test`, including runner, diagnose, JSON-repair, and alarm fixes.
- The Cognithor test lane has a contract contradiction: the `cog-test-build`
  prompt says “Never flip issue Status,” while `cog-test-check` fails when
  production edits lack an issue transitioned `open` → `done`. The latest
  check failed exactly that condition. `COORDINATION.md:8-20` still has no
  `test` department row for this active lane.

Reproduce:

```bash
python3 ~/opencode-scheduler/scheduler.py state cog-ui-check --json
python3 ~/opencode-scheduler/scheduler.py report 14443
python3 ~/opencode-scheduler/scheduler.py report 14444
python3 ~/opencode-scheduler/scheduler.py state cog-test-check --json
python3 ~/opencode-scheduler/scheduler.py report 14465
python3 ~/opencode-scheduler/scheduler.py report 14467
git -C ~/Cognithor rev-list --left-right --count main...build/test
git -C ~/Cognithor log --oneline main..build/test
python3 ~/opencode-scheduler/scheduler.py state cog-test-build --json --full
```

**Concrete fix**

1. Make verification a strict scheduler contract: use native
   `--check-prompt`/`CHECK: PASS|FAIL` for check jobs, store `check_passed`, and
   require `SUCCESS + exit_code=0 + check_passed=1` before any gate merge. Do
   not infer verifier success from prose or from the outer agent exit code.
2. Remove automatic stale-check quarantine, or require an explicit reviewed
   acknowledgement before a failed check can be bypassed.
3. Align the Cognithor policy: either permit the builder to close the issue it
   fixes, or stop requiring issue closure in the read-only verifier. Register
   the `test` department in `COORDINATION.md`.
4. Add focused scheduler tests for failed/missing verifier markers, quarantine,
   and `SUCCESS`-only chain propagation.

**Risk:** Medium. This changes merge-gate semantics and can temporarily block
automation that currently relies on false greens. Land it with a dry-run and a
red/green chain test; keep the audit trail rather than deleting failed runs.

---

### 2. video-scout multiplies scheduled work, and “nightly” can succeed before its suite finishes

**Repositories:** `/home/tomi/opencode-scheduler` and
`/home/tomi/video-scout`.

**Evidence**

- `video-scout/AGENTS.md:24-29` defines one cadence per role: plan every 4h,
  build every 2h, gate every 6h, nightly daily. `scheduler.py graph` additionally
  links `ps-plan → ps-build → ps-gate → ps-nightly`, while all four jobs retain
  their cron schedules. The chain therefore adds runs on top of the documented
  cadence.
- `scheduler.py runs ps-nightly --limit 20 --all` shows many runs per day, not
  one: for example 00:09, 00:27, 00:46, 02:27, 03:15, 04:08, and 04:27 on
  2026-11-25. Earlier progress entries record concurrent nightlies writing the
  same `/tmp/opencode/nightly_suite.log`.
- The latest completed nightly run `#14469` is `SUCCESS/exit=0` after only
  **172.2s**, while its report says the full suite is still “running once in the
  background.” A live `pgrep` then found `python3 -m pytest tests/ -q` (PID
  384565) still running and the shared log at 2%. Earlier runs `#14355` (51.1s),
  `#14291` (42.0s), and `#14196` (51.8s) show the same pattern; at the earlier
  snapshot the shared log had stopped at 13% with no video-scout pytest process.
- The suite also has a known isolation defect: tracked
  `tests/test_iss0275_title_variant_echo.py:318-320` replaces `DATABASE_URL` with
  a path inside `TemporaryDirectory`; `tests/conftest.py:47-55` resets tables but
  never restores the environment variable. `PROGRESS.md:79-85` records 286
  failures / 2,323 passes / 68 errors, with all 68 setup errors caused by the
  deleted `iss0275.db` path. `issues/ISS-0056.md:81` already marks this
  “REOPEN-WORTHY,” but the issue remains `done`.
- The loop has no idle stop. Working-tree `PLAN.md:23-25` says M0–M9 are done
  and `current: none`; `PROGRESS.md:1-8` records a journal-only “no actionable
  work” build. A later gate filed ISS-0347–0351, so the moving snapshot also
  shows why a blind permanent shutdown would be wrong: new defects do appear.

Reproduce:

```bash
python3 ~/opencode-scheduler/scheduler.py graph ps-nightly
python3 ~/opencode-scheduler/scheduler.py runs ps-nightly --limit 20 --all
python3 ~/opencode-scheduler/scheduler.py report 14355
python3 ~/opencode-scheduler/scheduler.py report 14291
python3 ~/opencode-scheduler/scheduler.py report 14469
python3 ~/opencode-scheduler/scheduler.py state ps-nightly --json --full
nl -ba ~/video-scout/tests/test_iss0275_title_variant_echo.py | sed -n '314,324p'
nl -ba ~/video-scout/tests/conftest.py | sed -n '27,58p'
nl -ba ~/video-scout/PROGRESS.md | sed -n '79,86p'
nl -ba ~/video-scout/PLAN.md | sed -n '20,40p'
nl -ba ~/video-scout/PROGRESS.md | sed -n '1,10p'
ls -l --time-style=long-iso /tmp/opencode/nightly_suite.log
tail -5 /tmp/opencode/nightly_suite.log
pgrep -af '[p]ytest tests/ -q' || true
```

**Concrete fix**

1. Choose one trigger per role. To match `AGENTS.md`, keep the cron schedules
   and unlink `ps-build` after `ps-plan`, `ps-gate` after `ps-build`, and
   `ps-nightly` after `ps-gate`. If event-driven operation is preferred, remove
   the crons instead—never use both.
2. Replace the background-shell nightly prompt with a small foreground wrapper
   that creates a unique per-run log, waits for pytest, captures its exit code,
   and emits a strict `CHECK: PASS|FAIL`. Add a native scheduler verifier that
   fails if the completion marker is missing.
3. Reopen ISS-0056 and restore the canonical `DATABASE_URL` in the autouse
   fixture's `finally` block. Add a fast two-test regression proving that a
   deliberate mid-test mutation cannot affect the next test, then run one full
   suite on a quiet host.
4. Make no-work runs true no-ops: no journal-only commit. After the currently
   filed issues are triaged, pause plan/build until a new issue or milestone
   exists, or add an explicit idle-stop policy; retain gate/nightly history.

**Risk:** Low. The main trade-off is less frequent QA and temporary alert noise
when the currently red suite becomes visible. Do not delete run history.

---

### 3. [DONE] studio-platform's CI-size fix is stranded on a side branch while `main` regrows past GitHub's limit

**Status:** Done (2026-11-25). Landed on canonical `main` in commit
`e7b3401fd2e11dc049a84e81686364a6cb32d6e4` (also the tip of
`build/ci-productivity`).

**Resolution evidence**

- Reapplied the extraction on current `main`: `.github/workflows/ci.yml` fell
  from **1,388,965 bytes / 22,675 lines** to **5,458 bytes / 158 lines**.
- The complete current inline smoke body, including the newer workspace weekday
  checks, was moved verbatim to `backend/scripts/live_smoke.py`. The extracted
  body matches the pre-fix heredoc byte-for-byte (SHA-256
  `a30a20bfad4eba78602d5148684ab3259f09544526689b6862652449a95ad203`).
- Removed the standalone frontend and backend `Test` steps; their coverage
  commands remain the single execution of each suite.
- Added `backend/scripts/check_workflow_sizes.py`, six workflow-hygiene
  regression tests, and binding `studio-ci` instructions in
  `docs/AGENT_WORKFLOW.md` forbidding new inline smoke heredocs. No scheduler
  state, model/provider configuration, packages, or system settings changed.
- Verification: `actionlint` passed; the workflow-size guard passed;
  `python3 -m pytest -q tests/test_workflow_sizes.py` reported **6 passed**;
  the extracted script passed a local in-memory ASGI smoke with **2,233
  successful checks**. Existing unrelated working-tree changes were preserved.

**Repository:** `/home/tomi/studio-platform`.

**Evidence**

- Current `main` `.github/workflows/ci.yml` is **1,388,965 bytes / 22,675 lines**
  and again contains the inline Python heredoc at lines 113-118. GitHub's
  documented per-workflow-file limit is 500 KB, so this workflow cannot start.
- The prior audit's fix commit `5b7581b` exists only on `build/ci`. That branch
  has a 5,551-byte workflow plus `backend/scripts/live_smoke.py`,
  `check_workflow_sizes.py`, and regression tests; none of those script/test
  paths exists on `main`.
- `5b7581b` is not an ancestor of `main`. `main` has six newer commits
  (`194fd4d`, `09c503b`, `cb1aa01`, `bead1c6`, `15a5e5e`, `244efb9`), including
  new smoke coverage, backend work, and screens work, so blindly merging the
  old side branch would lose or conflict with current work.
- The active studio relay's `studio-ci` role edits `main`, which is how the
  inline heredoc returned after the side-branch fix.
- The same workflow runs each suite twice: frontend `npm test` and then
  `npm run test:coverage` (`.github/workflows/ci.yml:46-49`), and backend plain
  pytest followed by the same suite with coverage (`:73-76`). The coverage
  commands already execute the tests.

Reproduce:

```bash
wc -c ~/studio-platform/.github/workflows/ci.yml
wc -l ~/studio-platform/.github/workflows/ci.yml
git -C ~/studio-platform show build/ci:.github/workflows/ci.yml | wc -c
git -C ~/studio-platform merge-base --is-ancestor 5b7581b main; echo $?
git -C ~/studio-platform log --oneline build/ci..main
git -C ~/studio-platform ls-tree -r --name-only main -- \
  backend/scripts/live_smoke.py backend/scripts/check_workflow_sizes.py \
  backend/tests/test_workflow_sizes.py
```

GitHub limit reference:
<https://docs.github.com/en/actions/reference/limits>

**Concrete fix**

1. Pause or constrain `studio-ci` until the workflow is repaired; do not let it
   keep appending inline smoke code on `main`.
2. Reapply `5b7581b` on top of current `main` (rebase/cherry-pick, then resolve
   deliberately), re-extract the **current** heredoc—including the newer
   weekday checks—into `backend/scripts/live_smoke.py`, and retain the size
   guard and its tests. In the same CI cleanup, remove the standalone frontend
   and backend `Test` steps and keep the coverage commands as the single test
   execution for each suite.
3. Verify byte-for-byte behavior against the pre-extraction script, run
   `actionlint`, the workflow-size tests, and the smoke script once against a
   local API before merging through the normal branch workflow.

**Risk:** Medium. Extraction must preserve working directory, indentation,
inputs, and exit behavior. The current `main` has advanced, so this is not a
blind cherry-pick or a side-branch merge.

---

### 4. Cognithor's clean install cannot run PDF tests or provide `pdf_reader`

**Repository:** `/home/tomi/Cognithor`.

**Evidence**

- `apps/pdf_reader/handler.py:14-17` imports `pypdf`; lines 149-150 disable PDF
  reading when it is missing. `tests/test_apps_pdf_reader.py:48-77` requires
  successful real extraction.
- `requirements.txt:1-48` contains neither `pypdf` nor `pytest`, and there is no
  tracked `requirements-dev.txt`. `tests/test_core_alarm_staggered_tick.py:19`
  imports pytest. Locally installed packages mask the undeclared dependencies.
- Untracked issue `issues/352-pypdf-missing-requirement-p2.md` already owns the
  `pypdf` portion; this fix should close it rather than duplicate it.

Reproduce:

```bash
git -C ~/Cognithor show HEAD:requirements.txt | grep -nE '^(pypdf|pytest)' || true
git -C ~/Cognithor ls-tree -r --name-only HEAD -- requirements-dev.txt
git -C ~/Cognithor show HEAD:apps/pdf_reader/handler.py | nl -ba | sed -n '10,20p;145,155p'
git -C ~/Cognithor show HEAD:tests/test_apps_pdf_reader.py | nl -ba | sed -n '44,80p'
```

**Concrete one-commit fix**

Add `pypdf==6.20.0` to `requirements.txt`, add
`requirements-dev.txt` with `pytest==9.1.1`, document the combined install and
targeted test command in `README.md`, and close issue #352.

**Risk:** Low. `pdf_reader` already handles a missing dependency gracefully;
the change makes the declared environment match the tested one.

**Verify:** create a fresh virtual environment, install both requirement files,
then run `python -m pytest -q tests/test_apps_pdf_reader.py`.

---

### 5. video-scout's committed UI imports three untracked modules

**Repository:** `/home/tomi/video-scout`.

**Evidence**

- `ui/src/components/DigestPanel.vue:4,6` imports `DigestItem.vue` and
  `../digest`; `ui/src/components/IdeaDrawer.vue:4` imports
  `ResearchBrief.vue`.
- `git ls-tree -r --name-only HEAD` for those five paths returns only the two
  importers. The three dependencies are untracked in the working tree:
  `ui/src/components/DigestItem.vue`, `ui/src/components/ResearchBrief.vue`,
  and `ui/src/digest.js`.
- A clean checkout of `HEAD` therefore cannot build the UI. Local builds work
  only because the untracked files are present, so clone-based verification,
  static deployment, and any future CI are unreliable.

Reproduce:

```bash
git -C ~/video-scout ls-tree -r --name-only HEAD -- \
  ui/src/components/DigestPanel.vue ui/src/components/DigestItem.vue \
  ui/src/digest.js ui/src/components/IdeaDrawer.vue \
  ui/src/components/ResearchBrief.vue
git -C ~/video-scout status --short -- \
  ui/src/components/DigestItem.vue ui/src/components/ResearchBrief.vue \
  ui/src/digest.js
tmp=$(mktemp -d)
git -C ~/video-scout archive HEAD | tar -x -C "$tmp"
cd "$tmp/ui" && npm ci && npm run build
```

**Concrete one-commit fix**

Review and explicitly commit only the three required modules, plus a small
regression check that every relative `ui/src` import resolves to a tracked
file. Do not sweep unrelated untracked files or overwrite concurrent work.

**Risk:** Low. The committed components already depend on these files; the main
risk is committing unfinished concurrent changes, so review the three paths
and stage them explicitly.

**Verify:** repeat the `git archive HEAD` build in a clean temporary directory;
it must pass without borrowing files from the working tree.

---

## Scope and method

- Audit window: 2026-11-25 approximately 18:32–19:06 CET. Active workers changed
  repository heads during the audit, so this is a moving snapshot.
- Read each repository's README and VISION/product-goal material. Cognithorin
  used local `main` via `git show`/`git ls-tree`; no temporary worktree was
  needed. goodideas and studio-platform use roadmap/backlog/vision documents.
  redfish uses `documentations/project_goal/goal.md`.
- Scheduler inspection used `list --all`, `graph`, `overview`, `health`,
  `state --json`, `runs`, and `report`; no raw SQL was used. At 18:46 CET:
  33 active jobs, 8 running, 55 chains, 94 hidden/archived jobs. No enabled job
  was observably past its timeout. The productivity problem is false-green,
  duplicate, or no-op work—not a dead daemon.
- The `prod-audit → prod-fix → prod-check` relay was active and had produced a
  real studio-platform fix, so it was not classified as idle. Archived jobs are
  retained history, not deletion candidates.
- No substantive duplicated product implementation was found across the six
  products. Cognithor/Cognithorin are an intentional backend/frontend split.
  The duplication is operational: double scheduler triggers, stale trackers,
  and side-branch fixes that never reach the canonical branch.
- Existing dirty trees and active scheduled workers were treated as user work
  and left untouched. No full builds, test suites, package/device checks, or
  live-service mutations were run. Test results quoted from scheduler reports
  and repository logs are recorded evidence, not independently rerun results.

## Changes during the audit

- Cognithorin `0559572` (lazy Settings tabs) landed on `main` as `0985a09` while
  the audit was running; it is therefore not reported as open work.
- studio-platform's earlier workflow-size fix was stranded on `build/ci` during
  the audit; finding 3 is now Done after reapplying it on current `main` in
  `e7b3401fd2e11dc049a84e81686364a6cb32d6e4`.
- video-scout's gate filed ISS-0347–0351 near the end of the audit. Finding 2
  recommends fixing the trigger/nightly contract first, not permanently
  disabling useful defect discovery.

## Repository snapshots

| Repository | Ref inspected | State |
|---|---|---|
| Cognithor | `main` `a63fb6b` | pre-existing dirty/untracked issue work |
| Cognithorin | local `main` `0985a09` | canonical ref via Git; stale checkout untouched |
| goodideas | `main` `74fa4ef2` | pre-existing WIP; active refactor/fixer produced new commits |
| studio-platform | `main` `244efb9` | pre-existing WIP; `build/ci` at `5b7581b` |
| redfish (`redfishopenbmc`) | `main` `9543221` | active automation; worktrees untouched |
| video-scout | `master` `16c01ad` | pre-existing WIP plus newly filed gate issues |
| opencode-scheduler | `master` `b6ecf5f` | pre-existing dirty/untracked files; only this report committed |
