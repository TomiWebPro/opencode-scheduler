# Productivity Audit — 2026-11-25

Point-in-time, read-only audit of the six requested product repositories plus
`opencode-scheduler`. I made no changes to product code or scheduler state, and
ran no builds, test suites, or service mutations. Nothing was pushed.

The requested `/home/tomi/redfish` path does not exist. As in the prior audit,
`/home/tomi/redfishopenbmc` was treated as the canonical redfish product;
`/home/tomi/redfish-wt` contains only its linked worktrees.

This report is saved at `/home/tomi/PRODUCTIVITY-AUDIT.md`, which is a symlink to
`/home/tomi/opencode-scheduler/PRODUCTIVITY-AUDIT.md`. Only that report file is
committed in `opencode-scheduler`.

## Ranked findings

| Rank | Repository | Value / effort | Risk of fix |
|---:|---|---|---|
| 1 | `opencode-scheduler` + Cognithor/Cognithorin | Critical / small–medium | Medium |
| 2 | `studio-platform` | Very high / small | Medium |
| 3 | Cognithorin (`main`) | Very high / small–medium | Medium |
| 4 | `goodideas` | Critical / medium + owner action | High security |
| 5 | `video-scout` | High / very small | Low |

---

### 1. Scheduler gates accept failed checks as green, merge them, and leave the Cognithor test lane stranded

**Repositories:** `/home/tomi/opencode-scheduler`, `/home/tomi/Cognithor`, and
`/home/tomi/Cognithorin`.

**Evidence**

- `cog-ui-check#14423` is recorded as `status=SUCCESS`, `exit_code=0`, and
  `check_passed=null`, but its output says `flutter test: FAIL — 1,090 passed,
  5 failed` and `Verifier exit status: 1`.
- The graph uses `cog-ui-check --(ALWAYS)--> cog-ui-gate`. The gate prompt only
  checks scheduler `SUCCESS + exit 0`; `cog-ui-gate#14428` therefore merged
  `857c646 gate: merge frontend essential fixes` into Cognithorin `main`.
- The defect is systemic: `prod-check#14409` says `ALL_PASS false` and `exited 1`
  while the scheduler also records `SUCCESS/exit=0`.
- At the 18:12 CET snapshot, `cog-ui-check#14443` had reproduced the same five
  Settings timer failures yet was still `SUCCESS/exit=0`; `cog-ui-gate#14444`
  was running again. Immediate containment is warranted.
- Root cause in `scheduler.py`: `check_passed` is populated only when a job has a
  native `check_prompt` (`scheduler.py:729-768`). Otherwise `_run_final_status`
  treats agent process exit 0 as success (`scheduler.py:933-944`), even when the
  agent's report says the embedded verifier failed. `ALWAYS` links fire for
  every terminal state (`scheduler.py:175-180`).
- Cognithor has a second gate-wiring failure: `COORDINATION.md:9-20` does not
  register a `test` department, while `list --all` shows `cognithor-test-check`
  disabled, archived, and unlinked. `main...build/test` is `1 6`; the branch
  contains P0 #250 fix `442993d`, diagnose fix `d4fd1ab`, and alarm race fix
  `739f8ba`, none of which is on `main`. Gate rule 7 (`COORDINATION.md:27-29`)
  cannot merge a lane that has no registered PASS check.

Reproduce:

```bash
python3 ~/opencode-scheduler/scheduler.py list --all
python3 ~/opencode-scheduler/scheduler.py graph cog-ui-gate
python3 ~/opencode-scheduler/scheduler.py state cog-ui-check --json
python3 ~/opencode-scheduler/scheduler.py report 14423
python3 ~/opencode-scheduler/scheduler.py report 14428
python3 ~/opencode-scheduler/scheduler.py report 14443
python3 ~/opencode-scheduler/scheduler.py state cognithor-test-check --json
git -C ~/Cognithor rev-list --left-right --count main...build/test
git -C ~/Cognithor log --oneline main..build/test
```

**Concrete fix**

1. Immediately disable `cog-ui-gate` and unlink it from `cog-ui-check` until the
   verifier contract is repaired. This was **not** done during the audit.
2. Recreate `cog-ui-check` with scheduler-native `--check-prompt` verification
   that independently runs `flutter analyze` and the full `flutter test` suite
   and ends with `CHECK: PASS` or `CHECK: FAIL`.
3. Change check → gate to `SUCCESS`, and require all of: run `SUCCESS`,
   `exit_code=0`, `check_passed=1`, and a fresh gate-side full test pass.
4. Add a scheduler regression test proving that an agent report containing
   `FAIL`/`exited 1` cannot become a green verifier result merely because the
   outer agent process exited 0.
5. Register `build/test` plus `cognithor-test-check` in `COORDINATION.md` and the
   scheduler graph, review the six-commit delta, run the check, then land the
   stranded fixes through the gate.

**Risk:** Medium. Disabling/unlinking is low risk and prevents another bad
merge; rebuilding verifier/gate semantics is medium risk and needs one complete
red/green cycle. The already-landed failing merge should be repaired with
focused follow-up commits, not a blind revert of later work.

---

### 2. studio-platform's current CI workflow is too large for GitHub Actions to start

**Status:** Done — 2026-11-25, commit `5b7581b` on `studio-platform` branch
`build/ci`. The workflow-start blocker is fixed; the pre-existing live-smoke
failures documented below remain a separate follow-up.

**Repository:** `/home/tomi/studio-platform` at `31505d5`.

**Evidence**

- `.github/workflows/ci.yml:113-118` starts an inline Python heredoc that ends at
  `:22394-22398`.
- The tracked workflow is **1,375,704 bytes / 22,439 lines**. GitHub's documented
  per-workflow-file limit is **500 KB**; a larger workflow will not start runs.
- `origin/main` still has a valid 391,149-byte workflow, but local `main` is
  **845 commits ahead**. Remote green runs therefore do not validate the current
  workflow.
- The local validator checks syntax with `actionlint` but has no file-size guard.

**Resolution evidence (2026-11-25)**

- Extracted the inline heredoc body verbatim into
  `backend/scripts/live_smoke.py`: 1,149,824 bytes, SHA-256
  `b7acb650b88571647aed1269b568502240ee2fa78cb8009fa503a837f9b5d906`.
- Replaced the inline step with `python backend/scripts/live_smoke.py` from the
  repository root. `.github/workflows/ci.yml` fell from 1,375,704 to 5,551 bytes,
  below GitHub's 512,000-byte (500 KB) limit.
- Added `backend/scripts/check_workflow_sizes.py`, wired it into the existing
  `validate-workflows` job, and added four boundary/regression tests in
  `backend/tests/test_workflow_sizes.py`.
- Verification: pinned actionlint v1.7.12 clean; workflow-size preflight clean;
  `python3 -m pytest -q tests/test_workflow_sizes.py` passed (4 tests); all new
  Python files compiled.
- Ran the exact extracted smoke script against an isolated local ASGI server on
  a free port (8000 was occupied). It reproduced the HEAD inline baseline
  exactly: exit 1, 1,571 passing probes, and the same 406 pre-existing failure
  labels. This confirms behavioral equivalence, not a green smoke suite. The
  serial full backend suite was also attempted but exceeded a 120-second limit
  at 15%; no product code was changed.

Reproduce:

```bash
wc -c ~/studio-platform/.github/workflows/ci.yml
wc -l ~/studio-platform/.github/workflows/ci.yml
git -C ~/studio-platform show origin/main:.github/workflows/ci.yml | wc -c
git -C ~/studio-platform rev-list --count origin/main..main
```

GitHub limit reference:
<https://docs.github.com/en/actions/reference/limits>

**Concrete one-commit fix**

Extract the heredoc body verbatim into
`backend/scripts/live_smoke.py`, replace the inline step with
`python backend/scripts/live_smoke.py`, and add a workflow-size assertion to the
existing validator. Compare the extracted body byte-for-byte, run `actionlint`,
and execute the smoke script once against a local API before relying on CI.

**Risk:** Medium. The extraction must preserve indentation, working directory,
and exit behavior. Product behavior need not change, but a botched move could
silently weaken the live-mode smoke gate.

---

### 3. Canonical Cognithorin main still blocks packaged clients; the existing fix branch is only partial

**Repository:** `/home/tomi/Cognithorin`, canonical `main` at `920adb0`; the stale
`build/frontend` checkout was not used.

**Evidence**

- `main:android/app/src/main/AndroidManifest.xml:1-2` declares only `CAMERA`.
  `INTERNET` exists only in debug/profile manifests, so release source builds do
  not request it.
- Canonical `main` has no Android network-security configuration, so default
  cleartext HTTP is denied on modern target SDKs.
- `main:ios/Runner/Info.plist:1-71` has no local-network ATS exception.
- `main:macos/Runner/Release.entitlements:5-6` grants only the app sandbox, not
  `com.apple.security.network.client`; the macOS plist also lacks camera usage
  metadata.
- The app's real onboarding tests use LAN URLs such as `192.168.1.10` and
  `10.0.0.9` (`main:test/widget/connect_screen_test.dart:286-317,367-390`).
- `build/packaged-network` commit `d19d485` repairs the missing declarations and
  adds a static regression test, but it is **not an ancestor of `main`**. Its
  Android cleartext exception is loopback-only
  (`build/packaged-network:android/app/src/main/res/xml/network_security_config.xml:5-9`),
  so physical-phone LAN and Android-emulator `10.0.2.2` HTTP remain blocked.
- Cherry-picking `d19d485` is mechanically conflict-free, but it is a baseline
  repair, not closure of the general LAN transport issue.

Reproduce from the canonical ref:

```bash
git -C ~/Cognithorin show main:android/app/src/main/AndroidManifest.xml
git -C ~/Cognithorin show main:ios/Runner/Info.plist
git -C ~/Cognithorin show main:macos/Runner/Release.entitlements
git -C ~/Cognithorin show main:macos/Runner/Info.plist
git -C ~/Cognithorin merge-base --is-ancestor d19d485 main; echo $?
git -C ~/Cognithorin diff --stat main..build/packaged-network
```

**Concrete fix**

Cherry-pick `d19d485` as the baseline permission repair. Then make an explicit
transport-policy decision: prefer HTTPS for LAN backends, or narrowly permit the
actual supported cleartext hosts/emulator path. Add iOS local-network privacy
metadata if required, wire the static permission test into CI, and verify a
signed package/device connection. Do not describe the loopback-only branch as a
complete LAN fix.

**Risk:** Medium. Broad Android cleartext or `NSAllowsArbitraryLoads` would expose
JWTs, credentials, and passkeys to interception. Apple entitlement changes also
require rebuild/re-sign and possibly re-notarization; source merging does not
update installed packages.

---

### 4. goodideas tracks credential-shaped environment data while its blocked issue generates repeated no-op work

**Repository:** `/home/tomi/goodideas` at `16830b0f`, with scheduler job
`goodideas-fixer`.

**Evidence**

- `analysis-service/.env` is tracked (`git ls-files -s` returns a blob), while
  `.gitignore:1-48` has no environment-file ignore rules. The component README
  claims `.env` is ignored.
- Critical issue `issues/open/0516-deployment-drift-committed-secrets.md:12-22`
  documents committed production-shaped credentials and bundles actionable
  nginx/path/service drift with owner-only rotation/history cleanup.
- The issue has **28** `Re-confirmed at:` entries (`:51-78`) and no remediation.
- `goodideas-fixer` has both a six-hour cron and a chain parent, **130 lifetime
  runs**, and **8 starts in the last 24 hours**. Recent completed runs repeatedly
  report 58 skipped issues, one blocked issue, and zero code fixes. Current main
  has 23 pre-existing WIP paths, so collision protection skips the queue.
- Since 2026-11-20, `showcase/SHOWCASE-LOG.md` received **29** commits; the log
  contains many explicit “no source change, append log only” rounds.

Reproduce without printing secret values:

```bash
git -C ~/goodideas ls-files -s analysis-service/.env
git -C ~/goodideas check-ignore -v analysis-service/.env || true
grep -c 'Re-confirmed at:' ~/goodideas/issues/open/0516-deployment-drift-committed-secrets.md
git -C ~/goodideas rev-list --count --since=2026-11-20 HEAD -- showcase/SHOWCASE-LOG.md
python3 ~/opencode-scheduler/scheduler.py state goodideas-fixer --json
```

**Concrete fix**

1. Owner rotates every exposed credential first; untracking alone is not
   remediation.
2. Add environment ignore rules with explicit exceptions, remove
   `analysis-service/.env` from the index while preserving the local file, and
   coordinate history cleanup.
3. Split #0516: keep secret rotation/history purge as an owner-only blocker;
   move nginx/path/service drift into a normal actionable issue.
4. Exclude owner-blocked items from builder queues and make a no-change run a
   true `NO-OP` with no log-only commit. Pause `goodideas-fixer` until the WIP set
   and queue are clean.

**Risk:** High security impact if handled incorrectly. History rewrite and
force-push need coordination; do not mark the secret issue done merely because
the current file is untracked.

---

### 5. video-scout's tracked acceptance test poisons DATABASE_URL, but ISS-0056 is closed and nightly keeps re-observing the failure

**Repository:** `/home/tomi/video-scout` at `da70727`.

**Evidence**

- `tests/test_iss0275_title_variant_echo.py:318-320` assigns `DATABASE_URL` to a
  SQLite file inside `TemporaryDirectory`. When the context exits, the directory
  is deleted but the environment variable remains. The test file is tracked.
- `tests/conftest.py:30-31,47-55` already provides a per-session database and
  resets tables before/after every test; the manual temporary DB is redundant
  and harmful.
- `PROGRESS.md:55-61` records **286 failed / 2,323 passed / 68 errors**, with all
  68 setup errors caused by the deleted `iss0275.db` path and a large downstream
  cascade.
- `issues/ISS-0056.md:3` says `status: done`, while `:81` explicitly says the
  mid-suite mutation was “Not fixed this run.” The working-tree issue history has
  eight 2026-11-25 evidence entries, but the status remains closed.
- The scheduler runs `ps-nightly` daily and also chains it from `ps-gate`
  (`graph`: `ps-gate --(ALWAYS)--> ps-nightly`). `PROGRESS.md` records concurrent
  duplicate nightlies writing the same log, wasting hours of test time.

Reproduce:

```bash
git -C ~/video-scout show HEAD:tests/test_iss0275_title_variant_echo.py | nl -ba | sed -n '309,325p'
git -C ~/video-scout ls-files -s tests/test_iss0275_title_variant_echo.py
sed -n '27,56p' ~/video-scout/tests/conftest.py
sed -n '55,61p' ~/video-scout/PROGRESS.md
sed -n '1,5p;79,83p' ~/video-scout/issues/ISS-0056.md
python3 ~/opencode-scheduler/scheduler.py graph ps-nightly
```

**Concrete one-commit fix**

Reopen ISS-0056, remove the redundant `TemporaryDirectory`/`DATABASE_URL` block,
and use the existing `conftest.py` isolation. Add an assertion that
`DATABASE_URL` is unchanged after the acceptance test. Run the affected test
plus representative following tests, then one full suite when the host is
quiet. Keep only one nightly trigger to avoid concurrent writers.

**Risk:** Low. The autouse fixture already isolates this test. If a separate
engine is genuinely required, use a monkeypatched environment plus an engine
fixture rather than a persistent bare assignment.

---

## Scope and method

- Audit window: 2026-11-25 approximately 17:36–18:12 CET.
- Read each repository's root README and VISION/vision material. Cognithorin had
  no VISION at the initial `857c646` snapshot; `VISION.md` was added on `main`
  during the audit and was read at the final ref. goodideas and studio-platform
  use their roadmap, vision, backlog, and coordination documents instead of a
  root VISION file. redfish uses `documentations/project_goal/goal.md`.
- Cognithorin product evidence came from `git show main:...`,
  `git ls-tree ... main`, and `git grep ... main`; the stale `build/frontend`
  checkout was not treated as canonical.
- Scheduler inspection used `list --all`, `graph`, `overview`, `state --json`,
  `runs`, and `report`. No raw SQL was used. Snapshot: 33 active jobs, 7 running,
  55 chains, 94 hidden/archived jobs.
- Exact cross-repository blob comparison found no substantive duplicated product
  implementation. The duplication is operational: overlapping automation
  policies, copied documentation, and repeated gate/log work.
- Existing dirty trees and active scheduled workers were treated as user work
  and left untouched. Heads and scheduler state moved during the audit, so this
  is a moving snapshot rather than a quiescent baseline.
- Full builds, test suites, package/device checks, and live-service mutations
  were not run. Test results quoted from repository logs are recorded evidence,
  not independently rerun results.

## Repository snapshots

| Repository | Ref inspected | State |
|---|---|---|
| Cognithor | `main` `8ab9ad3` | 22 pre-existing dirty/untracked paths |
| Cognithorin | `main` `920adb0` | canonical ref via Git; stale checkout left untouched |
| goodideas | `main` `16830b0f` | 23 pre-existing dirty/untracked paths |
| studio-platform | `main` `31505d5` | 2 dirty paths from concurrent work |
| redfish (`redfishopenbmc`) | `main` `636f165` | clean |
| video-scout | `master` `da70727` | 18 dirty/untracked paths |
| opencode-scheduler | `master` `cf51ba2` | 41 pre-existing dirty/untracked paths; only this report is committed |

## Verification limits

The highest-risk runtime claims still need targeted verification after the fixes:
Cognithorin signed-package connectivity, studio-platform's extracted smoke script
in real CI, goodideas credential rotation/history cleanup, and one clean
video-scout suite run. None of those actions was performed in this read-only job.
