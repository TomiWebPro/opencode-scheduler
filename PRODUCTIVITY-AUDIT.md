# Productivity Audit — 2026-11-25

Point-in-time audit of the six requested repositories plus `opencode-scheduler`.
No product code was edited, no tests/builds that write repository artifacts were
run, and nothing was pushed.

## Ranked findings

| Rank | Repository | Value / effort | Risk of fix |
|---:|---|---|---|
| 1 | Cognithorin (`main`) | Very high / very small | Low–medium |
| 2 | goodideas + scheduler | Very high / small | Medium |
| 3 | opencode-scheduler | High / very small | Low |
| 4 | video-scout | High / small | Medium |
| 5 | studio-platform | Medium–high / very small | Low |

### 1. Packaged Cognithorin clients cannot reach the backend

**Repository:** `/home/tomi/Cognithorin`, canonical `main` at `7509435` (not the
stale `build/frontend` checkout).

**Status:** Done (2026-11-25) — commit
`d19d48525356398700ea3c228cf9c44665a4d348` on `build/packaged-network`
(`fe-network: restore packaged client backend access`).

**Evidence**

- `android/app/src/main/AndroidManifest.xml:1-2` declares only `CAMERA`.
  `INTERNET` exists only in the debug and profile manifests
  (`android/app/src/debug/AndroidManifest.xml:6`,
  `android/app/src/profile/AndroidManifest.xml:6`), so it is absent from release
  builds.
- The app makes real HTTP calls in
  `lib/services/backend_service.dart:349-353` and
  `lib/services/api_service/api_client.dart:288-292`; the default URL is cleartext
  HTTP (`lib/main.dart:44`).
- `ios/Runner/Info.plist:4-71` and `macos/Runner/Info.plist:4-31` have no ATS
  exception, so default cleartext LAN connections are blocked.
- `macos/Runner/Release.entitlements:4-7` grants only the app sandbox;
  `macos/Runner/DebugProfile.entitlements:5-10` grants `network.server`, not
  `network.client`. The macOS plist also lacks `NSCameraUsageDescription` even
  though QR connection is a core flow.

Reproduce from the canonical ref without trusting the working checkout:

```bash
git -C /home/tomi/Cognithorin show main:android/app/src/main/AndroidManifest.xml
git -C /home/tomi/Cognithorin show main:android/app/src/debug/AndroidManifest.xml
git -C /home/tomi/Cognithorin show main:ios/Runner/Info.plist
git -C /home/tomi/Cognithorin show main:macos/Runner/Release.entitlements
git -C /home/tomi/Cognithorin show main:macos/Runner/DebugProfile.entitlements
```

**Concrete one-commit fix**

Add `INTERNET` to the main Android manifest. Add scoped
`NSAllowsLocalNetworking` to the iOS and macOS plists, add
`com.apple.security.network.client` to both macOS entitlements, and add a
macOS camera usage description. If Android LAN HTTP is intentionally supported,
add a narrowly scoped network-security config rather than enabling arbitrary
cleartext globally. Add a small manifest/plist regression test.

**Risk:** Low technically; medium security-policy impact because local HTTP is
being permitted. Do not use `NSAllowsArbitraryLoads` or a global Android
cleartext opt-out. Verify a release build on Android and a packaged Apple build;
those device/package checks were not run in this read-only audit.

**Resolution and verification**

- Added release `INTERNET`, scoped Apple local-networking ATS, macOS outgoing
  network entitlements, and the macOS camera usage description.
- Android cleartext remains denied by default, with an exception only for
  `localhost` and `127.0.0.1`; no global cleartext or ATS bypass was added.
- Added `tool/check_packaged_network_permissions_test.py`; all 4 XML/plist
  regression tests passed via
  `python3 -m unittest discover -s tool -p '*_test.py' -v`.
- `flutter analyze` reported no issues; `flutter test` passed all 1,094 tests;
  `git diff --check main..HEAD` passed and the build worktree was clean.
- Package/device verification remains outstanding: `flutter build bundle --release`
  was attempted but this Linux host has no Android SDK, and Apple packages cannot
  be built here. The regression tests parse the changed XML and plist files
  directly.

---

### 2. goodideas runs two contradictory automation systems, and hybrid cron+chain schedules double-fire work

**Repository:** `/home/tomi/goodideas`, with job configuration in
`/home/tomi/opencode-scheduler`.

**Evidence**

- The repository contract requires one issue per run, Chinese commits, and
  `gi-*` department ownership (`MULTI_DEPT.md:20-31`).
- The still-active legacy fixer requires multiple issues per run, English
  commits, and explicitly overrides repository `AGENTS.md`
  (`/home/tomi/goodideas-loop/prompts/fixer.md:6-32`). Its runner still calls the
  `goodideas-*` jobs the primary driver (`/home/tomi/goodideas-loop/runner.sh:3-5`).
- `scheduler.py list --all` shows both systems enabled: legacy `#189`
  `goodideas-auditor`, `#190` `goodideas-fixer`, `#192` `goodideas-refactor`, and
  newer `#260/#261/#263/#264/#267` `gi-*` jobs.
- The same jobs also have both cron schedules and chain parents. For example,
  `goodideas-fixer` is scheduled every six hours **and** triggered by
  `goodideas-auditor`; `goodideas-refactor` is scheduled every six hours **and**
  triggered by `goodideas-fixer`. `gi-gate` is scheduled every two hours and
  triggered by both checks. Scheduler semantics confirm that a parent finish
  re-arms a child (`README.md:61-68`).
- In the 24 hours ending 2026-11-25 17:36 UTC, activity logs record 3 auditor,
  7 fixer, 10 refactor, and **37 `gi-gate` starts**. Representative outputs show
  the waste: run `#14262` fixed nothing because every candidate collided, run
  `#14375` invented another “never exhausted” translation review after the queue
  was complete, and run `#14393` was a gate NO-OP.

Reproduce:

```bash
python3 ~/opencode-scheduler/scheduler.py list --all
python3 ~/opencode-scheduler/scheduler.py graph
python3 ~/opencode-scheduler/scheduler.py runs goodideas-fixer --all --limit 12
python3 ~/opencode-scheduler/scheduler.py runs goodideas-refactor --all --limit 12
python3 ~/opencode-scheduler/scheduler.py runs gi-gate --all --limit 15
python3 ~/opencode-scheduler/scheduler.py report 14262
python3 ~/opencode-scheduler/scheduler.py report 14375
python3 ~/opencode-scheduler/scheduler.py report 14393
```

**Concrete one-commit fix plus operational cleanup**

Make `gi-*` the sole documented system: update `MULTI_DEPT.md` to mark the legacy
loop retired and state which rules win. Disable/hide `#189/#190/#192`. For each
remaining chain, keep either the completion link or the cron fallback, not both:
prefer `@once` children for audit → build → check → gate, with one explicit
recovery timer. Bound “never exhausted” work so an empty queue stops instead of
creating low-value reviews.

**Risk:** Medium. Removing the wrong half of a hybrid schedule can stall useful
work. Apply the scheduler changes after the documentation commit and verify one
complete audit → fix → check → gate cycle before hiding the legacy jobs.

---

### 3. The studio relay watchdog performs 45 LLM runs per day while watching no relay

**Repository:** `/home/tomi/opencode-scheduler`.

**Evidence**

- Job `#259` `studio-relay-watchdog` is enabled every 30 minutes. Its prompt runs
  `python3 /home/tomi/opencode-scheduler/relay_watchdog.py .`.
- `relay_watchdog.py:58` treats every argument as a job-name seed. No job named
  `.` exists, so `resolve_members()` returns empty and line 68 prints
  `watchdog: no watched relay members found - nothing to do`.
- Run `#14418` reports exactly that result. The 24-hour activity log contains
  **45 starts** for this job.
- The studio relay members are currently done/disabled, so the intended studio
  relay is not active either.

Reproduce:

```bash
python3 ~/opencode-scheduler/scheduler.py state studio-relay-watchdog --json
python3 ~/opencode-scheduler/scheduler.py report 14418
python3 ~/opencode-scheduler/relay_watchdog.py .
python3 ~/opencode-scheduler/scheduler.py graph
```

**Concrete low-risk fix**

Disable/hide `#259` while the studio relay is complete. If another relay needs
watching, invoke `relay_watchdog.py <real-root-job>` directly from a systemd timer
or cron rather than spending an LLM run on a shell command. Add a regression test
that a missing seed is an error, not a successful no-op.

**Risk:** Low. Confirm no active relay depends on this job before disabling it.
The scheduler daemon already performs `self_heal()`; this misconfigured job is
not providing the relay stall detection its prompt claims.

---

### 4. A clean video-scout checkout cannot build the UI

**Repository:** `/home/tomi/video-scout` at `da70727`.

**Evidence**

- Tracked `ui/src/components/DigestPanel.vue:4,6` imports `DigestItem.vue` and
  `../digest`.
- Tracked `ui/src/components/IdeaDrawer.vue:4` imports `ResearchBrief.vue`.
- All three imported files exist only as untracked working-tree files. These
  checks fail against `HEAD`:

```bash
git -C /home/tomi/video-scout cat-file -e HEAD:ui/src/components/DigestItem.vue
git -C /home/tomi/video-scout cat-file -e HEAD:ui/src/components/ResearchBrief.vue
git -C /home/tomi/video-scout cat-file -e HEAD:ui/src/digest.js
```

A fresh clone therefore lacks required modules, even though the current dirty
working tree can hide the problem. There is also no CI clean-clone build to catch
it.

**Concrete one-commit fix**

Review the three existing untracked source files, confirm they are intended and
complete, then commit only those explicit paths. In the same reproducibility
commit, add a minimal clean-clone check that runs `npm ci && npm run build` in
`ui/`. Do not sweep the unrelated backup files or other WIP.

**Risk:** Medium until the untracked files are reviewed: they may be unfinished
user work. Build in the current tree first, then verify from a temporary clean
worktree. No UI build was run during this audit because it writes `ui/dist`.

---

### 5. studio-platform CI executes both full test suites twice

**Repository:** `/home/tomi/studio-platform`.

**Evidence**

- Frontend CI runs `npm test` and then `npm run test:coverage`
  (`.github/workflows/ci.yml:46-49`). Both scripts are full Vitest runs:
  `frontend/package.json:10-11`.
- Backend CI runs plain pytest and then the entire suite again under coverage
  (`.github/workflows/ci.yml:73-76`).
- The coverage commands already fail when tests fail, so the plain runs add no
  gate coverage.

**Concrete one-commit fix**

Delete the two plain test steps and rename the coverage steps to “Test with
coverage.” Keep the existing coverage thresholds unchanged.

**Risk:** Low. Confirm locally that `vitest run --coverage` and
`pytest --cov-fail-under=90` return nonzero on a failing test; both are standard
fail-on-test-failure modes. This saves two complete suite executions per CI run
without reducing coverage.

---

## Scope and method

- Audit time: 2026-11-25 17:36:58 +01:00.
- Read each repository's README and VISION/vision material. Cognithorin has no
  VISION file; `UX-REVIEW.md` is its de facto tracker. redfish has no VISION file;
  `documentations/project_goal/goal.md` supplies the long-term vision.
- `/home/tomi/redfish` does not exist. `/home/tomi/redfishopenbmc` was treated as
  canonical because its README, automation runbook, and scheduler prompt all
  identify that checkout. Related `redfish-wt/*` directories are linked
  worktrees, not separate products.
- Cognithorin was inspected from a detached temporary worktree at canonical
  `main` (`7509435`). The stale `build/frontend` checkout was not used for product
  evidence.
- Scheduler inspection used `list --all`, `graph`, `overview`, `health`,
  `state --json`, `runs`, `report`, and activity-log parsing. No raw SQL was used.
- No product files were modified. Existing dirty working trees were treated as
  user/scheduler work and left untouched. Scheduled workers were active during
  the audit, so repository heads and job state are a snapshot rather than a
  stable quiescent baseline.

## Repository snapshots

| Repository | Ref inspected | State |
|---|---|---|
| Cognithor | `main` `2def120` | clean |
| Cognithorin | `main` `7509435` | canonical worktree clean; stale checkout left untouched |
| goodideas | `main` `f02a213e` | 23 pre-existing dirty paths |
| studio-platform | `main` `56a69e7` | active scheduled workers; dirty count changed during audit |
| redfishopenbmc | `main` `5e7eac0` | clean |
| video-scout | `master` `da70727` | 18 dirty/untracked paths |
| opencode-scheduler | `master` `e775a86` | 41 pre-existing dirty/untracked paths; only this report is committed |

## Verification limits

Static inspection and read-only commands were used. Full Python, Flutter, JVM,
Node, live-service, GPU, and packaged-device checks were not run because they can
write caches/build artifacts or interfere with active scheduled workers. Claims
above are tied to file evidence, scheduler records, or commands that were
actually executed.
