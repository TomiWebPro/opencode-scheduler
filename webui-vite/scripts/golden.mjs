#!/usr/bin/env node
/**
 * Visual golden (screenshot) tests for the scheduler WebUI Vite port.
 *
 * Renders the app in headless Chrome against deterministic fixture data
 * (mocked /api/* responses, frozen clock, fixed TZ/viewport), screenshots
 * every view + modal, and pixel-diffs against goldens/*.png (pixelmatch).
 *
 *   npm run test:golden            # compare against goldens/ (CI mode)
 *   npm run test:golden -- --update  # bless current rendering as new goldens
 *
 * Failures write goldens/.actual/<name>.png and <name>.diff.png.
 * Env: GOLDEN_BASE (default http://127.0.0.1:5174), MAX_DIFF_PCT (default 0.5).
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'
import pixelmatch from 'pixelmatch'
import { PNG } from 'pngjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const GOLDENS = path.join(ROOT, 'goldens')
const ACTUAL = path.join(GOLDENS, '.actual')
const BASE = process.env.GOLDEN_BASE || 'http://127.0.0.1:5174'
const MAX_DIFF_PCT = Number(process.env.MAX_DIFF_PCT || 0.5)
const UPDATE = process.argv.includes('--update')
const CHROME =
  process.env.CHROME_PATH ||
  (existsSync('/usr/bin/google-chrome') ? '/usr/bin/google-chrome' : '/opt/google/chrome/chrome')

// 2026-12-14 12:34:56 Europe/Berlin (= 11:34:56 UTC)
const FIXED_MS = Date.UTC(2026, 11, 14, 11, 34, 56)
const LONG_NAME = 'very-long-job-name-that-keeps-going-and-going-0123456789'
const LONG_TOKEN = 'x'.repeat(180)

const FIXTURES = {
  jobs: {
    now: FIXED_MS / 1000,
    jobs: [
      {
        id: 1, name: 'nightly-tests', schedule: '0 21 * * *', backend: 'opencode',
        model: null, auto_approve: 1, timeout_s: 10800, enabled: 1, archived: 0,
        status: 'pending', running: false, next_run_at: FIXED_MS / 1000,
        next_in: 'due now', last_run_at: FIXED_MS / 1000 - 7200, last_ago: '2h',
        deferred_since: FIXED_MS / 1000 - 90, deferred_reason: 'all_workers_busy',
        deferred_workers: 1, deferred_busy: 1,
        prompt: 'Run the test suite in this repo and fix trivial failures. Ünïcode — “quoted” · ✓.',
        check_prompt: 'Confirm the test suite passes; run it yourself to be sure.',
        last_result: { status: 'done', exit_code: 0, duration_s: 754, finished_at: FIXED_MS / 1000 - 6446 },
      },
      {
        id: 2, name: LONG_NAME, schedule: 'every 30m', backend: 'codex',
        model: null, auto_approve: 0, timeout_s: 5400, enabled: 1, archived: 0,
        status: 'running', running: true, next_run_at: FIXED_MS / 1000,
        next_in: 'due now', last_run_at: FIXED_MS / 1000 - 3725, last_ago: '1h',
        prompt: 'Long running task prompt. ' + LONG_TOKEN,
        check_prompt: null,
        last_result: null,
      },
      {
        id: 3, name: 'cleanup', schedule: '@once', backend: 'opencode',
        model: 'llamacpp/qwen3.8-27b', auto_approve: 0, timeout_s: 600, enabled: 0, archived: 0,
        status: 'done', running: false, next_run_at: null,
        next_in: null, last_run_at: FIXED_MS / 1000 - 90000, last_ago: '1d',
        prompt: 'Clean up stale files.', check_prompt: null,
        last_result: { status: 'failed', exit_code: 2, duration_s: 65, finished_at: FIXED_MS / 1000 - 89935 },
      },
      {
        id: 4, name: 'old-archived-job', schedule: '@once', backend: 'opencode',
        model: null, auto_approve: 0, timeout_s: 600, enabled: 0, archived: 1,
        status: 'pending', running: false, next_run_at: null,
        next_in: null, last_run_at: FIXED_MS / 1000 - 900000, last_ago: '10d',
        prompt: 'Archived long ago.', check_prompt: null,
        last_result: { status: 'done', exit_code: 0, duration_s: 42, finished_at: FIXED_MS / 1000 - 899958 },
      },
      {
        id: 5, name: 'nightly-cron-paused', schedule: '*/30 * * * *', backend: 'opencode',
        model: null, auto_approve: 0, timeout_s: 600, enabled: 0, archived: 0,
        status: 'pending', running: false, next_run_at: FIXED_MS / 1000 + 3600,
        next_in: 'in 1h', last_run_at: FIXED_MS / 1000 - 1800, last_ago: '30m',
        prompt: 'Paused cron job.', check_prompt: null,
        last_result: { status: 'done', exit_code: 0, duration_s: 12, finished_at: FIXED_MS / 1000 - 1788 },
      },
    ],
  },
  agents: {
    counts: { total: 1, main: 1, check: 0, report: 0 },
    daemon: { pid: 999 },
    agents: [
      {
        job: LONG_NAME, run_id: 4242, phase: 'main', elapsed_s: 3725, remaining_s: 1675,
        pid: 12345, pcpu: '12.5', mem_kb: 262144,
        log_path: `/home/tomi/opencode-scheduler/logs/${LONG_NAME}-20261214-113000.log`,
        agent: 'build', model: 'llamacpp/qwen3.8-27b',
      },
    ],
  },
  runs: [
    {
      id: 9002, job_id: 2, job_name: LONG_NAME, started_at: FIXED_MS / 1000 - 3725,
      finished_at: null, duration_s: null, exit_code: null, status: 'running',
      check_passed: null, report_score: null, output_text: 'still running…', report_text: null,
    },
    {
      id: 9004, job_id: 1, job_name: 'nightly-tests', started_at: FIXED_MS / 1000 - 3600,
      finished_at: FIXED_MS / 1000 - 3599, duration_s: 1, exit_code: -3, status: 'failed',
      check_passed: 0, report_score: null, output_text: 'killed (signal 3)', report_text: null,
    },
    {
      id: 9003, job_id: 1, job_name: 'nightly-tests', started_at: FIXED_MS / 1000 - 7200,
      finished_at: FIXED_MS / 1000 - 6446, duration_s: 754, exit_code: 0, status: 'done',
      check_passed: 1, report_score: 9, output_text: 'ok', report_text: 'SCORE: 9/10',
    },
    {
      id: 9001, job_id: 1, job_name: 'nightly-tests', started_at: FIXED_MS / 1000 - 86400,
      finished_at: FIXED_MS / 1000 - 85646, duration_s: 754, exit_code: 0, status: 'done',
      check_passed: 1, report_score: 9,
      output_text:
        '# Nightly test report\n\n\x1b[32mPASS\x1b[0m\tverify   \nTest suite: 214 passed, 0 failed (12m34s). Coverage 87%. Ünïcode fixture — “smart quotes” · ✓.\nSome *italic* and _also italic_ and ***bold italic*** text.\n' +
        LONG_TOKEN +
        '\n\n_topics_tab.dart, lines 35-38\n35:   }\n36: \n37:   Future<void> load() async {\n38:     setState(() => _loading = true);\n\n/home/tomi/StudyKing/lib/example_tool.dart:\n  Line 91:     final studentId = service.getStudentId().data ?? \'\';\n  Line 92:     _logger.fine(studentId);\n\n\nFound 2 matches\n@@ -12,3 +12,4 @@\n+added line\n-removed line\n### Findings\n\nSee `/home/tomi/StudyKing/lib/example_tool.dart:91` for details.\n\n- first point\n- second point\n\n```dart\nfinal studentId = service.getStudentId();\n```\n\n\n| Area | State |\n| --- | --- |\n| api | **ok** |\n| ui | *pending* |\n\n**Done.** Recommended: keep the nightly gate. [docs](https://example.com)',
      report_text: 'SCORE: 9/10\nVERDICT: SUCCESS\n\nQuality is high; no regressions observed in this run. Möre téxt to exercise wrapping in the report pane.',
    },
  ],
  journal: {
    entries: [
      { time: '2026-12-14 11:32:31', ts: FIXED_MS / 1000 - 100, event: 'start', job: LONG_NAME, run_id: 4242 },
      { time: '2026-12-14 10:58:00', ts: FIXED_MS / 1000 - 2200, event: 'finish_fail', job: 'cleanup', detail: LONG_TOKEN },
      { time: '2026-12-14 10:20:00', ts: FIXED_MS / 1000 - 4500, event: 'email_sent', job: 'nightly-tests', score: 9 },
    ],
  },
}

const GRAPH_FIXTURE = {
  now: FIXED_MS / 1000,
  jobs: FIXTURES.jobs.jobs,
  links: [
    { parent_id: 1, child_id: 2, on_status: 'ALWAYS' },
    { parent_id: 2, child_id: 3, on_status: 'ALWAYS' },
    { parent_id: 3, child_id: 1, on_status: 'ALWAYS' },
  ],
  loops: [[1, 2, 3]],
}

const PROJECTS_FIXTURE = {
  projects: [
    { id: 'nightly', label: 'Nightly', color: '#6ea8ff', prefixes: ['nightly-'], derived: false, jobs_count: 3, enabled_count: 2, running_count: 1, archived_count: 0 },
    { id: 'cleanup', label: 'Cleanup', color: '#77839c', prefixes: [], derived: false, jobs_count: 2, enabled_count: 0, running_count: 0, archived_count: 1 },
    { id: 'oldproj', label: 'OldProj', color: '#77839c', prefixes: ['old-'], derived: false, archived: true, jobs_count: 2, enabled_count: 0, running_count: 0, archived_count: 2 },
  ],
  assignment: { '1': 'nightly', '2': 'nightly', '3': 'cleanup', '4': 'cleanup', '5': 'nightly' },
  overrides: {},
}

const TIMELINE_FIXTURE = {
  now: FIXED_MS / 1000,
  runs: [
    { id: 9101, job_id: 2, job_name: LONG_NAME, started_at: FIXED_MS / 1000 - 10800, finished_at: null, duration_s: null, exit_code: null, status: 'running', check_passed: null, report_score: null },
    { id: 9102, job_id: 1, job_name: 'nightly-tests', started_at: FIXED_MS / 1000 - 1800, finished_at: FIXED_MS / 1000 - 1799, duration_s: 1, exit_code: -3, status: 'failed', check_passed: 0, report_score: null },
    { id: 9103, job_id: 1, job_name: 'nightly-tests', started_at: FIXED_MS / 1000 - 7200, finished_at: FIXED_MS / 1000 - 6446, duration_s: 754, exit_code: 0, status: 'done', check_passed: 1, report_score: 9 },
    { id: 9104, job_id: 3, job_name: 'cleanup', started_at: FIXED_MS / 1000 - 18000, finished_at: FIXED_MS / 1000 - 17935, duration_s: 65, exit_code: 2, status: 'failed', check_passed: null, report_score: null },
    { id: 9105, job_id: 1, job_name: 'nightly-tests', started_at: FIXED_MS / 1000 - 93600, finished_at: FIXED_MS / 1000 - 92846, duration_s: 754, exit_code: 0, status: 'done', check_passed: 1, report_score: 9 },
  ],
}

const DAEMON_FIXTURE = {
  now: FIXED_MS / 1000,
  running: true,
  pid: 999,
  poll_s: 10,
  cli_workers: 1,
  setting_workers: null,
  workers: 1,
  busy: 1,
  free: 0,
  deferred_count: 1,
  deferred: [
    {
      id: 1, name: 'nightly-tests', deferred_since: FIXED_MS / 1000 - 90, waiting_s: 90,
      reason: 'all_workers_busy', reason_text: 'All 1 worker slots are busy (1 running)',
      workers: 1, busy: 1, next_run_at: FIXED_MS / 1000,
    },
  ],
  stagger_s: 30, min_workers: 1, max_workers: 100, daemon_stale: false,
}

function jsonFor(url) {
  const u = new URL(url)
  const p = u.pathname
  if (p === '/api/projects') return PROJECTS_FIXTURE
  if (p === '/api/projects/create')
    return { ok: true, project: { id: 'newproj', label: 'NewProj', color: '#35d99a', prefixes: [] } }
  if (p === '/api/jobs/action') return { ok: true }
  if (p.startsWith('/api/projects/'))
    return { ok: true, project: 'nightly', changed: [], already: 0, skipped_done: 0, running_now: [], failed: [] }
  if (p === '/api/loops/power')
    return { ok: true, enabled: [], disabled: [], parked: [], started: [], running_now: [], skipped_archived: [], failed: [] }
  if (p === '/api/graph') return GRAPH_FIXTURE
  if (p === '/api/models')
    return { models: ['anthropic/claude-sonnet-4-5', 'llamacpp/qwen3.8-27b', 'openai/gpt-5.5'], default_opencode: 'llamacpp/qwen3.8-27b', count: 3 }
  if (p === '/api/configure') return { ok: true, out: 'configured' }
  if (p === '/api/timeline') return TIMELINE_FIXTURE
  if (p === '/api/daemon') return DAEMON_FIXTURE
  if (p === '/api/daemon/workers') return { ...DAEMON_FIXTURE, ok: true, out: 'worker limit set' }
  if (p === '/api/jobs') return FIXTURES.jobs
  if (p === '/api/agents') return FIXTURES.agents
  if (p === '/api/runs') {
    const jobId = u.searchParams.get('job_id')
    const runs = jobId ? FIXTURES.runs.filter((r) => r.job_id === Number(jobId)) : FIXTURES.runs
    return { runs }
  }
  if (p === '/api/report') {
    const id = Number(u.searchParams.get('id') || 9001)
    return { ...(FIXTURES.runs.find((r) => r.id === 9001) ?? FIXTURES.runs[0]), id }
  }
  if (p === '/api/journal') return FIXTURES.journal
  return {}
}

const FREEZE_DATE = `
const FIXED_MS = ${FIXED_MS};
const RealDate = window.Date;
class FrozenDate extends RealDate {
  constructor(...args) { if (args.length === 0) super(FIXED_MS); else super(...args); }
  static now() { return FIXED_MS; }
}
FrozenDate.parse = RealDate.parse;
FrozenDate.UTC = RealDate.UTC;
window.Date = FrozenDate;
`

async function clickText(page, text) {
  const ok = await page.evaluate((t) => {
    const els = [...document.querySelectorAll('button, .name')]
    const el = els.find((e) => e.textContent.trim().includes(t))
    if (el) { el.click(); return true }
    return false
  }, text)
  if (!ok) throw new Error(`click target not found: ${text}`)
}

async function waitText(page, text) {
  // textContent, not innerText: CSS text-transform (e.g. uppercase stat
  // labels) changes innerText casing and would never match.
  await page.waitForFunction((t) => document.body.textContent.includes(t), { timeout: 15000 }, text)
}

const SHOTS = ['tasks', 'project', 'loops', 'time', 'projects', 'agents', 'runs', 'journal', 'job-modal', 'report-modal', 'add-modal']

async function main() {
  await mkdir(GOLDENS, { recursive: true })
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: true,
    env: { ...process.env, TZ: 'Europe/Berlin', LANG: 'en_US.UTF-8' },
    args: ['--no-sandbox', '--disable-gpu', '--hide-scrollbars', '--force-device-scale-factor=1'],
  })
  const page = await browser.newPage()
  await page.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 })
  await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }])
  await page.evaluateOnNewDocument(FREEZE_DATE)
  await page.setRequestInterception(true)
  page.on('request', (req) => {
    const url = req.url()
    if (url.startsWith(BASE) && new URL(url).pathname.startsWith('/api/')) {
      req.respond({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(jsonFor(url)),
      })
    } else {
      req.continue()
    }
  })
  page.on('console', (m) => {
    if (m.type() === 'error') console.error('[page]', m.text())
  })

  await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 30000 })
  await waitText(page, 'nightly-tests')
  const shots = {}
  shots.tasks = await page.screenshot()

  await page.waitForFunction(() => document.querySelector('#project-select option[value="nightly"]'), { timeout: 15000 })
  await page.select('#project-select', 'nightly')
  await new Promise((r) => setTimeout(r, 500))
  shots.project = await page.screenshot()
  await page.select('#project-select', '')
  await new Promise((r) => setTimeout(r, 300))

  await clickText(page, 'Loops')
  await waitText(page, 'jobs · Relay')
  await new Promise((r) => setTimeout(r, 600)) // let ring stage measure/settle
  shots.loops = await page.screenshot()

  await clickText(page, 'Time')
  await waitText(page, 'Runs timeline')
  await new Promise((r) => setTimeout(r, 300))
  shots.time = await page.screenshot()

  await clickText(page, 'Configure')
  await waitText(page, 'Project settings')
  await new Promise((r) => setTimeout(r, 300))
  await page.evaluate(() => {
    ;[...document.querySelectorAll('button')]
      .find((e) => e.textContent.trim().startsWith('＋ New project'))
      ?.click()
  })
  await page.waitForFunction(() => document.querySelector('input[aria-label="New project label"]'))
  await page.type('input[aria-label="New project label"]', 'NewProj')
  await new Promise((r) => setTimeout(r, 300))
  shots.projects = await page.screenshot()

  await clickText(page, 'Live Agents')
  await waitText(page, 'Deployed now')
  shots.agents = await page.screenshot()

  await clickText(page, 'Run History')
  await waitText(page, '9002')
  shots.runs = await page.screenshot()

  await clickText(page, 'Activity')
  await waitText(page, 'finish_fail')
  shots.journal = await page.screenshot()

  await clickText(page, 'Tasks')
  await waitText(page, 'nightly-tests')
  await clickText(page, 'nightly-tests')
  await waitText(page, 'Last 10 runs')
  shots['job-modal'] = await page.screenshot()
  await page.keyboard.press('Escape')
  await new Promise((r) => setTimeout(r, 300))

  await clickText(page, 'Run History')
  await waitText(page, '9001')
  await clickText(page, 'View')
  await waitText(page, 'Agent output')
  shots['report-modal'] = await page.screenshot()
  await page.keyboard.press('Escape')
  await new Promise((r) => setTimeout(r, 300))

  await clickText(page, '+ New Task')
  await waitText(page, 'Cron expression')
  shots['add-modal'] = await page.screenshot()

  await browser.close()

  let failed = 0
  for (const name of SHOTS) {
    const goldenPath = path.join(GOLDENS, `${name}.png`)
    const actual = PNG.sync.read(Buffer.from(shots[name]))
    if (UPDATE || !existsSync(goldenPath)) {
      await writeFile(goldenPath, shots[name])
      console.log(`UPDATED ${name}.png`)
      continue
    }
    const golden = PNG.sync.read(await readFile(goldenPath))
    if (golden.width !== actual.width || golden.height !== actual.height) {
      console.log(`FAIL ${name}: size ${actual.width}x${actual.height} != golden ${golden.width}x${golden.height}`)
      failed++
      continue
    }
    const diff = new PNG({ width: golden.width, height: golden.height })
    const mismatched = pixelmatch(golden.data, actual.data, diff.data, golden.width, golden.height, {
      threshold: 0.1,
    })
    const pct = (mismatched / (golden.width * golden.height)) * 100
    const pass = pct <= MAX_DIFF_PCT
    console.log(`${pass ? 'PASS' : 'FAIL'} ${name}: ${mismatched} px (${pct.toFixed(3)}%, max ${MAX_DIFF_PCT}%)`)
    if (!pass) {
      failed++
      await mkdir(ACTUAL, { recursive: true })
      await writeFile(path.join(ACTUAL, `${name}.png`), shots[name])
      await writeFile(path.join(ACTUAL, `${name}.diff.png`), PNG.sync.write(diff))
    }
  }
  if (failed) {
    console.error(`\n${failed} golden(s) failed. Diffs in goldens/.actual/. Bless with: npm run test:golden -- --update`)
    process.exit(1)
  }
  console.log(UPDATE ? '\nGoldens updated.' : '\nAll goldens match.')
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
