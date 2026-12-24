import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api, readSnapshot, writeSnapshot } from './api'
import {
  IconActivity,
  IconAlert,
  IconArchive,
  IconBolt,
  IconCheck,
  IconClock,
  IconCpu,
  IconFolder,
  IconHistory,
  IconHourglass,
  IconLayers,
  IconLoops,
  IconPause,
  IconPlay,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconSliders,
  IconSparkles,
  IconSun,
  IconSunrise,
  IconMoon,
  IconTasks,
  IconTrash,
} from './components/Icons'
import Pill from './components/Pill'
import { AddTaskModal, JobModal, ProjectActionModal } from './components/Modals'
import LoopsView from './components/LoopsView'
import ProjectsView from './components/ProjectsView'
import TimeView from './components/TimeView'
import { isCronSchedule, isIntervalSchedule } from './cron'
import { linkedWorkflows, workflowInProject } from './loops'
import type {
  AgentsData,
  DaemonInfo,
  DeferredJob,
  GraphData,
  Job,
  JournalEntry,
  ProjectInfo,
  ProjectsData,
  Run,
  TimelineData,
  View,
} from './types'
import { fmtDur, fmtLastAgo, fmtNextIn } from './utils'

// Lazy-load the heavy markdown/syntax ReportModal chunk only when opened.
const ReportModal = lazy(() => import('./components/ReportModal'))

type ModalState =
  | { type: 'add' }
  | { type: 'job'; job: Job }
  | { type: 'report'; id: number }
  | { type: 'project-action'; action: 'shutdown' | 'enable'; project: ProjectInfo }
  | null

const JOURNAL_COLORS: Record<string, string> = {
  start: 'var(--run)',
  finish_ok: 'var(--ok)',
  finish_fail: 'var(--err)',
  email_sent: 'var(--acc)',
}

const JOURNAL_BG: Record<string, string> = {
  start: 'var(--run-soft)',
  finish_ok: 'var(--ok-soft)',
  finish_fail: 'var(--err-soft)',
  email_sent: 'var(--acc-soft)',
}

const POLL_MS = 2000

type ThemeId = 'daylight' | 'dawn' | 'night' | 'midnight'

const THEMES: { id: ThemeId; label: string; color: string; Icon: typeof IconSun }[] = [
  { id: 'daylight', label: 'Daylight', color: '#f4f7fb', Icon: IconSun },
  { id: 'dawn', label: 'Dawn', color: '#1b1420', Icon: IconSunrise },
  { id: 'night', label: 'Night', color: '#0b1120', Icon: IconMoon },
  { id: 'midnight', label: 'Midnight', color: '#030407', Icon: IconSparkles },
]

function readInitialTheme(): ThemeId {
  try {
    const saved = localStorage.getItem('sc_theme')
    if (saved === 'daylight' || saved === 'dawn' || saved === 'night' || saved === 'midnight') {
      return saved
    }
  } catch {}
  return 'night'
}

function backendLabel(backend: string): string {
  return backend === 'codex' ? 'Codex' : backend === 'agy' ? 'agy' : 'OpenCode'
}

function SkeletonRows({ cols, rows = 6 }: { cols: number; rows?: number }) {
  return (
    <>
      {Array.from({ length: rows }, (_, ri) => (
        <tr key={ri} className="skel-row">
          {Array.from({ length: cols }, (_, ci) => (
            <td key={ci}>
              <div
                className="skel"
                style={{ width: ci === 0 ? `${52 + ((ri * 17) % 35)}%` : `${45 + ((ri + ci) * 11) % 40}%` }}
              />
            </td>
          ))}
        </tr>
      ))}
    </>
  )
}

function PoolBar({ busy, workers }: { busy: number; workers: number }) {
  const pct = workers ? Math.min(100, (busy / workers) * 100) : 0
  if (workers > 0 && workers <= 32) {
    return (
      <div className="pool-slots" aria-hidden="true">
        {Array.from({ length: workers }, (_, i) => (
          <span key={i} className={`pool-slot${i < busy ? ' busy' : ''}`} />
        ))}
      </div>
    )
  }
  return (
    <div className="pool-strip-bar" aria-hidden="true">
      <span style={{ width: `${pct}%` }} />
    </div>
  )
}

function DaemonPanel({
  daemon,
  onChanged,
  onToast,
}: {
  daemon: DaemonInfo | null
  onChanged: () => void
  onToast: (m: string) => void
}) {
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    if (daemon) setDraft(String(daemon.workers))
  }, [daemon?.workers])
  if (!daemon) {
    return <div className="card daemon-card dim">Loading daemon status…</div>
  }
  const min = daemon.min_workers ?? 1
  const max = daemon.max_workers ?? 100
  const n = Number(draft)
  const valid = Number.isInteger(n) && n >= min && n <= max
  async function apply() {
    if (!valid) {
      onToast(`Worker limit must be between ${min} and ${max}`)
      return
    }
    setSaving(true)
    try {
      const r = await api.setWorkers(n)
      if (r.error) {
        onToast(r.error)
      } else {
        onToast(`Worker limit set to ${r.workers ?? n} — applies on the next daemon poll`)
        onChanged()
      }
    } catch {
      onToast('Failed to update worker limit')
    } finally {
      setSaving(false)
    }
  }
  return (
    <div className="card daemon-card">
      <div className="daemon-card-head">
        <div>
          <h3>Daemon worker pool</h3>
          <p className="dim">
            Checks for due tasks every {daemon.poll_s}s and runs them in parallel up to the worker
            limit. When every slot is busy, due tasks are <strong>deferred</strong> oldest-first and
            start automatically as slots free.
          </p>
        </div>
        <span className={`pill ${daemon.running ? 'okp' : 'errp'}`}>
          {daemon.running ? `daemon pid ${daemon.pid}` : 'daemon down'}
        </span>
      </div>
      <div className="daemon-stats">
        <div>
          <div className="n">
            {daemon.busy}/{daemon.workers}
          </div>
          <div className="l">slots busy</div>
        </div>
        <div>
          <div className="n">{daemon.free}</div>
          <div className="l">free slots</div>
        </div>
        <div>
          <div className={`n ${daemon.deferred_count ? 'warn-text' : ''}`}>{daemon.deferred_count}</div>
          <div className="l">deferred tasks</div>
        </div>
        <div>
          <div className="n">{daemon.poll_s}s</div>
          <div className="l">poll interval</div>
        </div>
      </div>
      <PoolBar busy={daemon.busy} workers={daemon.workers} />
      <div className="daemon-form">
        <label htmlFor="daemon-workers">Max concurrent workers</label>
        <input
          id="daemon-workers"
          type="number"
          min={min}
          max={max}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
        />
        <button
          type="button"
          className="primary"
          disabled={saving || !valid || n === daemon.workers}
          onClick={() => void apply()}
        >
          {saving ? 'Applying…' : 'Apply limit'}
        </button>
        <span className="dim daemon-form-hint">
          Effective: {daemon.workers}
          {daemon.setting_workers != null
            ? ' (runtime setting)'
            : ` (CLI default${daemon.cli_workers != null ? ` ${daemon.cli_workers}` : ''})`}
          {' · '}allowed {min}–{max}. Lowering it lets current runs finish.
        </span>
      </div>
      {daemon.daemon_stale && (
        <div className="daemon-warn">
          The running daemon started before the last scheduler code update — a saved limit takes
          effect after restarting the daemon when idle.
        </div>
      )}
      {daemon.deferred.length > 0 && (
        <div className="daemon-queue">
          <div className="daemon-queue-head">Deferred queue (oldest first)</div>
          <ol className="defer-list">
            {daemon.deferred.map((d, idx) => (
              <li key={d.id}>
                <span className="mono">{d.name}</span>
                <span className="dim">
                  {' '}
                  — {d.reason_text} · waiting {fmtDur(d.waiting_s)}
                  {idx === 0 ? ' · next up' : ` · #${idx + 1}`}
                </span>
              </li>
            ))}
          </ol>
        </div>
      )}
    </div>
  )
}

export default function App() {
  const [view, setView] = useState<View>('jobs')
  // Hydrate immediately from localStorage snapshots for instant first paint.
  const [jobs, setJobs] = useState<Job[]>(() => readSnapshot<Job[]>('jobs') ?? [])
  const [hasLoadedJobs, setHasLoadedJobs] = useState(() => readSnapshot<Job[]>('jobs') !== null)
  const [agents, setAgents] = useState<AgentsData | null>(() => readSnapshot<AgentsData>('agents'))
  const [daemon, setDaemon] = useState<DaemonInfo | null>(() => readSnapshot<DaemonInfo>('daemon'))
  const [graph, setGraph] = useState<GraphData | null>(() => readSnapshot<GraphData>('graph'))
  const [timeline, setTimeline] = useState<TimelineData | null>(() => readSnapshot<TimelineData>('timeline'))
  const [projectsData, setProjectsData] = useState<ProjectsData | null>(() =>
    readSnapshot<ProjectsData>('projects'),
  )
  const [runs, setRuns] = useState<Run[]>([])
  const [journal, setJournal] = useState<JournalEntry[]>([])

  const [selProject, setSelProject] = useState('')
  const [taskQuery, setTaskQuery] = useState('')
  const [runQuery, setRunQuery] = useState('')
  const [journalQuery, setJournalQuery] = useState('')
  const [taskSchedule, setTaskSchedule] = useState<'all' | 'once' | 'cron' | 'every'>('all')
  const [taskStatus, setTaskStatus] = useState<
    'all' | 'running' | 'pending' | 'paused' | 'done' | 'archived' | 'failed'
  >('all')
  const [taskBackend, setTaskBackend] = useState<'all' | 'opencode' | 'codex' | 'agy'>('all')
  const [taskSort, setTaskSort] = useState<'default' | 'name' | 'status' | 'next' | 'last'>('default')

  const [modal, setModal] = useState<ModalState>(null)
  const [toastMsg, setToastMsg] = useState('')
  const [nowMs, setNowMs] = useState(() => Date.now())
  const [theme, setTheme] = useState<ThemeId>(readInitialTheme)
  const [live, setLive] = useState(true)
  const [syncing, setSyncing] = useState(false)
  const [latencyMs, setLatencyMs] = useState<number | null>(null)
  const [lastSyncMs, setLastSyncMs] = useState<number | null>(null)
  const [syncError, setSyncError] = useState(false)

  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const viewRef = useRef(view)
  viewRef.current = view
  const inFlightRef = useRef(false)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const hasGraphRef = useRef(graph !== null)
  hasGraphRef.current = graph !== null
  const hasProjectsRef = useRef(projectsData !== null)
  hasProjectsRef.current = projectsData !== null
  const pollCountRef = useRef(0)

  const nowSec = nowMs / 1000
  const clock = new Date(nowMs).toLocaleTimeString()

  const assignmentMap = useMemo(
    () =>
      new Map(
        (projectsData ? Object.entries(projectsData.assignment) : []).map(([k, v]) => [
          Number(k),
          v,
        ] as const),
      ),
    [projectsData],
  )

  useEffect(() => {
    document.documentElement.dataset.theme = theme
    try {
      localStorage.setItem('sc_theme', theme)
    } catch {}
    const meta = document.querySelector('meta[name="theme-color"]')
    const t = THEMES.find((x) => x.id === theme)
    if (meta && t) meta.setAttribute('content', t.color)
  }, [theme])

  useEffect(() => {
    if (!modal) return
    const prevOverflow = document.body.style.overflow
    const prevPaddingRight = document.body.style.paddingRight
    const sbWidth = window.innerWidth - document.documentElement.clientWidth
    document.body.style.overflow = 'hidden'
    if (sbWidth > 0) document.body.style.paddingRight = `${sbWidth}px`
    return () => {
      document.body.style.overflow = prevOverflow
      document.body.style.paddingRight = prevPaddingRight
    }
  }, [modal !== null])

  useEffect(() => {
    if (selProject && projectsData?.projects.find((p) => p.id === selProject)?.archived) {
      setSelProject('')
    }
  }, [projectsData, selProject])

  const toast = useCallback((m: string) => {
    setToastMsg(m)
    if (toastTimer.current) clearTimeout(toastTimer.current)
    toastTimer.current = setTimeout(() => setToastMsg(''), 2800)
  }, [])

  const loadRuns = useCallback(async () => {
    try {
      const r = await api.runsCached()
      if (r.changed) setRuns(r.data.runs)
    } catch {}
  }, [])

  const loadJournal = useCallback(async () => {
    try {
      const r = await api.journalCached()
      if (r.changed) setJournal(r.data.entries)
    } catch {}
  }, [])

  const loadAgents = useCallback(async () => {
    try {
      const r = await api.agentsCached()
      if (r.changed) {
        setAgents(r.data)
        writeSnapshot('agents', r.data)
      }
    } catch {}
  }, [])

  // Parallel, non-overlapping, ETag-conditional, tab-aware refresh.
  const refresh = useCallback(async (forceAll = false) => {
    if (inFlightRef.current) return
    inFlightRef.current = true
    setSyncing(true)
    const v = viewRef.current
    const tick = pollCountRef.current++
    const t0 = performance.now()
    const tasks: Promise<void>[] = []

    tasks.push(
      api.jobsCached().then((r) => {
        if (r.changed) {
          setJobs(r.data.jobs)
          writeSnapshot('jobs', r.data.jobs)
        }
        setHasLoadedJobs(true)
      }),
    )
    tasks.push(
      api.agentsCached().then((r) => {
        if (r.changed) {
          setAgents(r.data)
          writeSnapshot('agents', r.data)
        }
      }),
    )
    tasks.push(
      api.daemonCached().then((r) => {
        if (r.changed) {
          setDaemon(r.data)
          writeSnapshot('daemon', r.data)
        }
      }),
    )

    if (forceAll || !hasProjectsRef.current || v === 'projects' || tick % 3 === 0) {
      tasks.push(
        api.projectsCached().then((r) => {
          if (r.changed) {
            setProjectsData(r.data)
            writeSnapshot('projects', r.data)
          }
        }),
      )
    }
    if (forceAll || !hasGraphRef.current || v === 'loops' || v === 'projects' || tick % 5 === 0) {
      tasks.push(
        api.graphCached().then((r) => {
          if (r.changed) {
            setGraph(r.data)
            writeSnapshot('graph', r.data)
          }
        }),
      )
    }
    if (forceAll || v === 'time') {
      tasks.push(
        api.timelineCached().then((r) => {
          if (r.changed) {
            setTimeline(r.data)
            writeSnapshot('timeline', r.data)
          }
        }),
      )
    }
    if (v === 'runs') {
      tasks.push(
        api.runsCached().then((r) => {
          if (r.changed) setRuns(r.data.runs)
        }),
      )
    }
    if (v === 'journal') {
      tasks.push(
        api.journalCached().then((r) => {
          if (r.changed) setJournal(r.data.entries)
        }),
      )
    }

    try {
      const results = await Promise.allSettled(tasks)
      const anyOk = results.some((x) => x.status === 'fulfilled')
      const elapsed = Math.round(performance.now() - t0)
      setLatencyMs(elapsed)
      if (anyOk) {
        setLastSyncMs(Date.now())
        setSyncError(false)
      } else {
        setSyncError(true)
      }
    } finally {
      inFlightRef.current = false
      setSyncing(false)
    }
  }, [])

  // Initial load + 1s live clock tick.
  useEffect(() => {
    void refresh(true)
    const c = setInterval(() => setNowMs(Date.now()), 1000)
    return () => clearInterval(c)
  }, [refresh])

  // Adaptive live polling: pauses automatically when the browser tab is hidden.
  useEffect(() => {
    if (!live) return
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') void refresh()
    }, POLL_MS)
    const onVis = () => {
      if (document.visibilityState === 'visible') void refresh()
    }
    document.addEventListener('visibilitychange', onVis)
    return () => {
      clearInterval(t)
      document.removeEventListener('visibilitychange', onVis)
    }
  }, [live, refresh])

  useEffect(() => {
    if (view === 'runs') void loadRuns()
    if (view === 'journal') void loadJournal()
    if (view === 'agents') void loadAgents()
    if (view === 'time') {
      api
        .timelineCached()
        .then((r) => {
          if (r.changed) {
            setTimeline(r.data)
            writeSnapshot('timeline', r.data)
          }
        })
        .catch(() => {})
    }
  }, [view, loadRuns, loadJournal, loadAgents])

  // Keyboard shortcuts: Escape closes modal, `/` focuses search, `r` refreshes.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setModal(null)
        return
      }
      const tag = (e.target as HTMLElement | null)?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
      if (e.key === '/' && viewRef.current === 'jobs') {
        e.preventDefault()
        searchInputRef.current?.focus()
      } else if (e.key === 'r' && !e.metaKey && !e.ctrlKey && !e.altKey && !modal) {
        void refresh(true)
        toast('Refreshed')
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [modal, refresh, toast])

  async function act(name: string, a: 'enable' | 'disable' | 'run-now' | 'remove') {
    return api.act(name, a)
  }

  function delJob(n: string) {
    if (!confirm(`Delete task "${n}"?`)) return
    void act(n, 'remove').then((r) => {
      toast(r.out || 'Deleted')
      void refresh()
    })
  }

  function archiveJob(n: string) {
    if (
      !confirm(
        `Archive task "${n}"? It leaves Tasks (history kept) and can be unarchived from the Archived filter.`,
      )
    )
      return
    void api.jobAction(n, 'hide').then((r) => {
      toast(r.ok ? `Archived ${n}` : r.error || 'Archive failed')
      void refresh()
    })
  }

  function unarchiveJob(n: string) {
    void api.jobAction(n, 'unhide').then((r) => {
      toast(r.ok ? `Unarchived ${n}` : r.error || 'Unarchive failed')
      void refresh()
    })
  }

  function showRuns(_jobId: number) {
    setView('runs')
    void loadRuns()
  }

  function openGraphJob(id: number) {
    const j = jobs.find((x) => x.id === id)
    if (j) {
      setModal({ type: 'job', job: j })
      return
    }
    const g = graph?.jobs.find((x) => x.id === id)
    if (g) setModal({ type: 'job', job: { ...g, running: g.status === 'running' } as unknown as Job })
  }

  const visibleJobs = useMemo(
    () =>
      jobs.filter(
        (j) => !j.archived && j.status !== 'done' && (!selProject || assignmentMap.get(j.id) === selProject),
      ),
    [jobs, selProject, assignmentMap],
  )
  const taskStatusOf = (j: Job) =>
    j.running ? 'running' : j.status === 'done' ? 'done' : j.enabled ? 'pending' : 'paused'
  const isJobFailed = (j: Job) =>
    Boolean(j.last_result && j.last_result.exit_code !== 0 && j.last_result.exit_code !== null)
  const STATUS_RANK: Record<string, number> = { running: 0, pending: 1, paused: 2, done: 3 }

  const deferredJobs: DeferredJob[] = daemon?.deferred ?? []
  const deferredByName = useMemo(
    () => new Map(deferredJobs.map((d) => [d.name, d])),
    [deferredJobs],
  )

  const taskPool = useMemo(
    () =>
      jobs.filter((j) => {
        if (selProject && assignmentMap.get(j.id) !== selProject) return false
        if (taskStatus === 'archived') return !!j.archived
        if (j.archived) return false
        if (taskStatus === 'done') return j.status === 'done'
        return j.status !== 'done'
      }),
    [jobs, selProject, assignmentMap, taskStatus],
  )

  const filteredJobs = useMemo(() => {
    const q = taskQuery.trim().toLowerCase()
    return taskPool
      .filter((j) => {
        if (taskSchedule === 'once' && j.schedule !== '@once') return false
        if (taskSchedule === 'cron' && !isCronSchedule(j.schedule)) return false
        if (taskSchedule === 'every' && !isIntervalSchedule(j.schedule)) return false
        if (taskStatus === 'failed' && !isJobFailed(j)) return false
        if (
          taskStatus !== 'all' &&
          taskStatus !== 'archived' &&
          taskStatus !== 'done' &&
          taskStatus !== 'failed' &&
          taskStatusOf(j) !== taskStatus
        )
          return false
        if (taskBackend !== 'all' && j.backend !== taskBackend) return false
        if (q) {
          const proj = projectsData?.projects.find((p) => p.id === assignmentMap.get(j.id))
          const hay = `${j.name} #${j.id} ${j.backend} ${j.model ?? ''} ${j.schedule} ${proj?.label ?? ''}`.toLowerCase()
          if (!hay.includes(q)) return false
        }
        return true
      })
      .sort((a, b) => {
        if (taskSort === 'name') return a.name.localeCompare(b.name)
        if (taskSort === 'status')
          return (
            STATUS_RANK[taskStatusOf(a)] - STATUS_RANK[taskStatusOf(b)] || a.name.localeCompare(b.name)
          )
        if (taskSort === 'next')
          return (a.next_run_at ?? Infinity) - (b.next_run_at ?? Infinity) || a.name.localeCompare(b.name)
        if (taskSort === 'last')
          return (b.last_run_at ?? 0) - (a.last_run_at ?? 0) || a.name.localeCompare(b.name)
        return 0
      })
  }, [taskPool, taskSchedule, taskStatus, taskBackend, taskQuery, taskSort, projectsData, assignmentMap])

  const on = visibleJobs.filter((j) => j.enabled)
  const failed = visibleJobs.filter(isJobFailed)
  const allWorkflows = useMemo(() => (graph ? linkedWorkflows(graph) : []), [graph])
  const chainCount = selProject
    ? allWorkflows.filter((w) => workflowInProject(w, assignmentMap, selProject)).length
    : allWorkflows.length
  const cronCount = jobs.filter(
    (j) => !j.archived && (isCronSchedule(j.schedule) || isIntervalSchedule(j.schedule)),
  ).length
  const selInfo = selProject ? projectsData?.projects.find((p) => p.id === selProject) : undefined
  const projectFor = (id: number) => {
    const pid = assignmentMap.get(id)
    return pid ? projectsData?.projects.find((p) => p.id === pid) : undefined
  }
  const agentsShown = (agents?.agents ?? []).filter((g) => {
    if (!selProject) return true
    const job = jobs.find((j) => j.name === g.job)
    return job ? assignmentMap.get(job.id) === selProject : false
  })
  const agentCount = selProject ? agentsShown.length : (agents?.counts?.total ?? 0)
  const totalRunning = jobs.filter((j) => j.running || j.status === 'running').length
  const poolWorkers = daemon?.workers ?? 0
  const poolBusy = daemon?.busy ?? totalRunning
  const poolFree = daemon?.free ?? Math.max(0, poolWorkers - poolBusy)

  const shownRuns = useMemo(() => {
    const base = selProject ? runs.filter((r) => assignmentMap.get(r.job_id) === selProject) : runs
    const q = runQuery.trim().toLowerCase()
    if (!q) return base
    return base.filter((r) => `${r.id} ${r.job_name ?? ''} ${r.status}`.toLowerCase().includes(q))
  }, [runs, selProject, assignmentMap, runQuery])

  const shownJournal = useMemo(() => {
    const base = selProject
      ? journal.filter((e) => {
          if (typeof e.job !== 'string') return false
          const job = jobs.find((j) => j.name === e.job)
          return job ? assignmentMap.get(job.id) === selProject : false
        })
      : journal
    const q = journalQuery.trim().toLowerCase()
    if (!q) return base
    return base.filter((e) => JSON.stringify(e).toLowerCase().includes(q))
  }, [journal, selProject, jobs, assignmentMap, journalQuery])

  const hasFilters =
    taskQuery.trim() !== '' ||
    taskSchedule !== 'all' ||
    taskStatus !== 'all' ||
    taskBackend !== 'all' ||
    taskSort !== 'default'

  const lastSyncLabel = lastSyncMs
    ? `synced ${Math.max(0, Math.round((nowMs - lastSyncMs) / 1000))}s ago`
    : 'connecting…'

  const toggleStatFilter = (target: typeof taskStatus) => {
    setTaskStatus((cur) => (cur === target ? 'all' : target))
  }

  return (
    <>
      <header>
        <div className="brand">
          <div className="logo" aria-hidden="true">
            <IconBolt size={18} />
          </div>
          <div className="brand-text">
            <h1>Scheduler Console</h1>
            <span className="brand-sub">Realtime Mission Control</span>
          </div>
        </div>
        <div className="sub">
          <div className="theme-switch" role="group" aria-label="Color theme">
            {THEMES.map(({ id, label, Icon }) => (
              <button
                key={id}
                type="button"
                className={theme === id ? 'on' : ''}
                onClick={() => setTheme(id)}
                title={`${label} theme`}
                aria-label={`${label} theme`}
                aria-pressed={theme === id}
              >
                <Icon size={13} />
                <span className="theme-label">{label}</span>
              </button>
            ))}
          </div>
          <button
            type="button"
            className={`live-chip${!live ? ' paused' : syncError ? ' stale' : ''}`}
            onClick={() => setLive((v) => !v)}
            title={live ? 'Live auto-refresh active (click to pause)' : 'Auto-refresh paused (click to resume)'}
          >
            <span className="live-dot-wrap">
              <span className="dot" />
            </span>
            <span>{!live ? 'PAUSED' : syncError ? 'RETRY' : 'LIVE'}</span>
            {latencyMs !== null && live && <span className="live-latency">{latencyMs}ms</span>}
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={() => void refresh(true)}
            title="Refresh now (shortcut: r)"
            aria-label="Refresh now"
          >
            <IconRefresh size={15} className={syncing ? 'spin' : undefined} />
          </button>
          <span className="header-clock">{clock}</span>
          <button className="primary" onClick={() => setModal({ type: 'add' })}>
            <IconPlus size={15} /> New Task
          </button>
        </div>
      </header>

      <main>
        <div className="workspace-bar">
          <nav className="nav" aria-label="Primary navigation">
            <button className={view === 'jobs' ? 'on' : ''} onClick={() => setView('jobs')}>
              <IconTasks size={15} />
              Tasks
              <span className="nav-count">{visibleJobs.length}</span>
            </button>
            <button className={view === 'loops' ? 'on' : ''} onClick={() => setView('loops')}>
              <IconLoops size={15} />
              Loops
              <span className="nav-count">{chainCount}</span>
            </button>
            <button className={view === 'time' ? 'on' : ''} onClick={() => setView('time')}>
              <IconClock size={15} />
              Time
              <span className="nav-count">{cronCount}</span>
            </button>
            <button className={view === 'projects' ? 'on' : ''} onClick={() => setView('projects')}>
              <IconSliders size={15} />
              Configure
              <span className="nav-count">
                {projectsData?.projects.filter((p) => !p.archived).length ?? 0}
              </span>
            </button>
            <button className={view === 'agents' ? 'on' : ''} onClick={() => setView('agents')}>
              <IconCpu size={15} />
              Live Agents
              <span className={`nav-count${agentCount > 0 ? ' live' : ''}`}>{agentCount}</span>
            </button>
            <button className={view === 'runs' ? 'on' : ''} onClick={() => setView('runs')}>
              <IconHistory size={15} />
              Run History
            </button>
            <button className={view === 'journal' ? 'on' : ''} onClick={() => setView('journal')}>
              <IconActivity size={15} />
              Activity
            </button>
          </nav>

          <div className="project-bar">
            <label htmlFor="project-select" className="project-bar-label">
              <IconFolder size={13} /> Project
            </label>
            <select
              id="project-select"
              value={selProject}
              onChange={(e) => setSelProject(e.target.value)}
            >
              <option value="">All projects</option>
              {(projectsData?.projects ?? [])
                .filter((p) => !p.archived)
                .map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label} ({p.jobs_count})
                  </option>
                ))}
            </select>
            {selInfo && (
              <div className="proj-summary-chips">
                <span className="pw-dot" style={{ background: selInfo.color }} />
                <span className="chip">{selInfo.jobs_count} jobs</span>
                <span className="chip ok">{selInfo.enabled_count} enabled</span>
                {selInfo.running_count > 0 && (
                  <span className="chip run">{selInfo.running_count} running</span>
                )}
                {selInfo.enabled_count > 0 && (
                  <button
                    className="danger-btn"
                    style={{ padding: '4px 10px', fontSize: 12 }}
                    onClick={() =>
                      setModal({ type: 'project-action', action: 'shutdown', project: selInfo })
                    }
                  >
                    Shutdown {selInfo.label}
                  </button>
                )}
              </div>
            )}
            <span className="last-sync">{lastSyncLabel}</span>
          </div>
        </div>

        {view === 'jobs' && (
          <section className="view on">
            <div className="stats">
              <button
                type="button"
                className={`stat clickable tone-acc${taskStatus === 'all' ? ' active' : ''}`}
                onClick={() => setTaskStatus('all')}
              >
                <div className="stat-top">
                  <span className="l">Tasks</span>
                  <span className="stat-icon">
                    <IconLayers size={14} />
                  </span>
                </div>
                <div className="n">{visibleJobs.length}</div>
              </button>
              <button
                type="button"
                className={`stat clickable tone-ok${taskStatus === 'pending' ? ' active' : ''}`}
                onClick={() => toggleStatFilter('pending')}
              >
                <div className="stat-top">
                  <span className="l">Active</span>
                  <span className="stat-icon">
                    <IconCheck size={14} />
                  </span>
                </div>
                <div className="n">{on.length}</div>
              </button>
              <button
                type="button"
                className={`stat clickable tone-run${taskStatus === 'running' ? ' active' : ''}`}
                onClick={() => toggleStatFilter('running')}
              >
                <div className="stat-top">
                  <span className="l">Running now</span>
                  <span className="stat-icon">
                    <IconBolt size={14} />
                  </span>
                </div>
                <div className="n">{totalRunning}</div>
              </button>
              <div className={`stat${deferredJobs.length ? ' tone-warn' : ''}`}>
                <div className="stat-top">
                  <span className="l">Deferred</span>
                  <span className="stat-icon">
                    <IconHourglass size={14} />
                  </span>
                </div>
                <div className="n">{deferredJobs.length}</div>
              </div>
              <button
                type="button"
                className={`stat clickable${failed.length ? ' tone-err' : ''}${taskStatus === 'failed' ? ' active' : ''}`}
                onClick={() => toggleStatFilter('failed')}
              >
                <div className="stat-top">
                  <span className="l">Last failures</span>
                  <span className="stat-icon">
                    <IconAlert size={14} />
                  </span>
                </div>
                <div className="n">{failed.length}</div>
              </button>
            </div>

            <div className="pool-strip" role="status">
              <div className="pool-strip-main">
                <span className="pool-strip-label">Worker pool</span>
                <span className="mono">
                  <strong>{poolBusy}</strong> / {poolWorkers || '?'} slots busy
                </span>
                <span className="pool-strip-sep">·</span>
                <span className="mono" style={{ color: poolFree > 0 ? 'var(--ok)' : 'var(--warn)' }}>
                  {poolFree} free
                </span>
                <span className="pool-strip-sep">·</span>
                <span className={`mono ${deferredJobs.length ? 'warn-text' : 'dim'}`}>
                  {deferredJobs.length} deferred
                </span>
                {daemon && (
                  <>
                    <span className="pool-strip-sep">·</span>
                    <span className="dim mono">poll {daemon.poll_s}s</span>
                  </>
                )}
                <button
                  type="button"
                  className="linklike"
                  style={{ marginLeft: 'auto', fontSize: 12 }}
                  onClick={() => setView('agents')}
                >
                  Manage pool →
                </button>
              </div>
              <PoolBar busy={poolBusy} workers={poolWorkers} />
            </div>

            {deferredJobs.length > 0 && (
              <div className="defer-banner" role="alert">
                <div className="defer-banner-head">
                  <span className="pill warnp">Deferred</span>
                  <strong>
                    {deferredJobs.length} task{deferredJobs.length === 1 ? '' : 's'} waiting for a free
                    worker slot
                  </strong>
                </div>
                <p>
                  All <strong>{poolWorkers}</strong> worker slots are busy ({poolBusy} running). Deferred
                  tasks stay queued oldest-first and launch automatically as slots free.
                </p>
                <ol className="defer-list">
                  {deferredJobs.map((d, idx) => (
                    <li key={d.id}>
                      <button
                        type="button"
                        className="linklike"
                        onClick={() => {
                          const job = jobs.find((j) => j.name === d.name)
                          if (job) setModal({ type: 'job', job })
                        }}
                      >
                        {d.name}
                      </button>
                      <span className="dim">
                        {' '}
                        — {d.reason_text} · waiting{' '}
                        {fmtDur(d.deferred_since ? nowSec - d.deferred_since : d.waiting_s)}
                        {idx === 0 ? ' · next up' : ` · queue #${idx + 1}`}
                      </span>
                    </li>
                  ))}
                </ol>
              </div>
            )}

            <div className="task-tools">
              <div className="search-box">
                <IconSearch size={14} />
                <input
                  ref={searchInputRef}
                  type="search"
                  value={taskQuery}
                  onChange={(e) => setTaskQuery(e.target.value)}
                  placeholder="Search tasks, models, schedules…"
                  aria-label="Search tasks"
                />
                {!taskQuery && <span className="search-kbd">/</span>}
              </div>
              <select
                value={taskSchedule}
                onChange={(e) => setTaskSchedule(e.target.value as typeof taskSchedule)}
                aria-label="Filter by schedule"
              >
                <option value="all">All schedules</option>
                <option value="once">Runs once</option>
                <option value="cron">Cron</option>
                <option value="every">Every interval</option>
              </select>
              <select
                value={taskStatus}
                onChange={(e) => setTaskStatus(e.target.value as typeof taskStatus)}
                aria-label="Filter by status"
              >
                <option value="all">All statuses</option>
                <option value="running">Running</option>
                <option value="pending">Pending (enabled)</option>
                <option value="paused">Paused (disabled)</option>
                <option value="failed">Last failed</option>
                <option value="done">Done</option>
                <option value="archived">Archived</option>
              </select>
              <select
                value={taskBackend}
                onChange={(e) => setTaskBackend(e.target.value as typeof taskBackend)}
                aria-label="Filter by backend"
              >
                <option value="all">All backends</option>
                <option value="opencode">OpenCode</option>
                <option value="codex">Codex</option>
                <option value="agy">agy</option>
              </select>
              <select
                value={taskSort}
                onChange={(e) => setTaskSort(e.target.value as typeof taskSort)}
                aria-label="Sort tasks"
              >
                <option value="default">Sort: default</option>
                <option value="name">Sort: name</option>
                <option value="status">Sort: status</option>
                <option value="next">Sort: next run</option>
                <option value="last">Sort: last run</option>
              </select>
              <span className="mono task-count">
                {filteredJobs.length} / {taskPool.length} {taskStatus === 'archived' ? 'archived' : 'tasks'}
              </span>
              {hasFilters && (
                <button
                  type="button"
                  className="rowact"
                  onClick={() => {
                    setTaskQuery('')
                    setTaskSchedule('all')
                    setTaskStatus('all')
                    setTaskBackend('all')
                    setTaskSort('default')
                  }}
                >
                  Clear
                </button>
              )}
            </div>

            <div className="card">
              <div className="table-scroll">
                <table>
                  <thead>
                    <tr>
                      <th>Task</th>
                      <th>Schedule</th>
                      <th>Status</th>
                      <th>Last Run</th>
                      <th>Next Run</th>
                      <th>Last Result</th>
                      <th style={{ textAlign: 'right' }}>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {!hasLoadedJobs ? (
                      <SkeletonRows cols={7} rows={7} />
                    ) : filteredJobs.length ? (
                      filteredJobs.map((j) => {
                        const lr = j.last_result
                        const proj = projectFor(j.id)
                        const def = deferredByName.get(j.name)
                        const failedRun = isJobFailed(j)
                        const rowCls = j.running
                          ? 'row-running'
                          : def
                            ? 'row-deferred'
                            : j.archived
                              ? 'row-archived'
                              : failedRun
                                ? 'row-failed'
                                : undefined
                        const liveLastAgo = fmtLastAgo(j.last_run_at, nowSec, j.last_ago)
                        const liveNextIn = fmtNextIn(j.next_run_at, nowSec, j.next_in)
                        return (
                          <tr key={j.id} className={rowCls}>
                            <td>
                              <div className="name" onClick={() => setModal({ type: 'job', job: j })}>
                                {j.name}
                              </div>
                              <div className="task-sub">
                                <span className="mono faint">#{j.id}</span>
                                <span className={`chip backend backend-${j.backend || 'opencode'}`}>
                                  {backendLabel(j.backend)}
                                </span>
                                {j.model && (
                                  <span className="mono faint">{String(j.model).split('/').pop()}</span>
                                )}
                                {proj && (
                                  <span className="proj-tag">
                                    <span className="pw-dot" style={{ background: proj.color }} />
                                    {proj.label}
                                  </span>
                                )}
                              </div>
                            </td>
                            <td className="mono">{j.schedule}</td>
                            <td>
                              {j.running ? (
                                <Pill status="running" />
                              ) : def ? (
                                <Pill status="deferred" />
                              ) : j.archived ? (
                                <Pill status="archived" />
                              ) : j.status === 'done' ? (
                                <Pill status="done" />
                              ) : j.enabled ? (
                                <Pill status="pending" />
                              ) : (
                                <Pill status="disabled" />
                              )}
                            </td>
                            <td>
                              {liveLastAgo ? (
                                <span className="mono">{liveLastAgo} ago</span>
                              ) : (
                                <span className="faint">never</span>
                              )}
                            </td>
                            <td>
                              {j.enabled ? (
                                <>
                                  <span className="mono">{liveNextIn || '—'}</span>
                                  {def && (
                                    <div className="defer-cell">
                                      {def.reason_text} · waiting{' '}
                                      {fmtDur(def.deferred_since ? nowSec - def.deferred_since : def.waiting_s)}
                                    </div>
                                  )}
                                </>
                              ) : (
                                <span className="faint">paused</span>
                              )}
                            </td>
                            <td style={{ whiteSpace: 'nowrap' }}>
                              {lr ? (
                                <>
                                  {lr.exit_code === 0 || lr.exit_code === null ? (
                                    <span className="pill okp">OK</span>
                                  ) : (
                                    <span className="pill errp">exit {lr.exit_code}</span>
                                  )}
                                  {lr.duration_s != null ? (
                                    <span className="dim mono"> {fmtDur(lr.duration_s)}</span>
                                  ) : null}
                                </>
                              ) : (
                                <span className="faint">—</span>
                              )}
                            </td>
                            <td>
                              <div className="rowbtns" style={{ whiteSpace: 'nowrap' }}>
                                {j.archived ? (
                                  <>
                                    <button onClick={() => unarchiveJob(j.name)}>Unarchive</button>
                                    <button
                                      className="danger"
                                      onClick={() => delJob(j.name)}
                                      title="Delete task"
                                    >
                                      <IconTrash size={13} />
                                    </button>
                                  </>
                                ) : (
                                  <>
                                    <button
                                      className="run-btn"
                                      onClick={() =>
                                        void act(j.name, 'run-now').then((r) => {
                                          toast(r.out || 'Triggered')
                                          void refresh()
                                        })
                                      }
                                      title="Trigger immediately"
                                    >
                                      <IconPlay size={12} /> Run
                                    </button>
                                    <button
                                      onClick={() =>
                                        void act(j.name, j.enabled ? 'disable' : 'enable').then(() =>
                                          refresh(),
                                        )
                                      }
                                      title={j.enabled ? 'Pause schedule' : 'Resume schedule'}
                                    >
                                      {j.enabled ? <IconPause size={12} /> : <IconPlay size={12} />}
                                      {j.enabled ? 'Pause' : 'Resume'}
                                    </button>
                                    {!j.running && (
                                      <button
                                        onClick={() => archiveJob(j.name)}
                                        title="Archive task"
                                        aria-label={`Archive ${j.name}`}
                                      >
                                        <IconArchive size={13} />
                                      </button>
                                    )}
                                    <button
                                      className="danger"
                                      onClick={() => delJob(j.name)}
                                      title="Delete task"
                                      aria-label={`Delete ${j.name}`}
                                    >
                                      <IconTrash size={13} />
                                    </button>
                                  </>
                                )}
                              </div>
                            </td>
                          </tr>
                        )
                      })
                    ) : (
                      <tr>
                        <td colSpan={7} className="empty">
                          {taskPool.length ? 'No tasks match these filters' : 'No tasks yet'}
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </section>
        )}

        {view === 'loops' && (
          <LoopsView
            graph={graph}
            onOpenJobId={openGraphJob}
            projectId={selProject || undefined}
            assignment={assignmentMap}
            onChanged={() => void refresh(true)}
            onToast={toast}
          />
        )}

        {view === 'time' && (
          <TimeView
            jobs={jobs}
            timeline={timeline}
            onOpenJobId={openGraphJob}
            onOpenReport={(id) => setModal({ type: 'report', id })}
            projectId={selProject || undefined}
            assignment={assignmentMap}
          />
        )}

        {view === 'projects' && (
          <ProjectsView
            graph={graph}
            projectsData={projectsData}
            onChanged={() => void refresh(true)}
            onToast={toast}
            onProjectAction={(action, project) =>
              setModal({ type: 'project-action', action, project })
            }
            onViewProject={(id) => {
              setSelProject(id)
              setView('jobs')
            }}
            onOpenJobId={openGraphJob}
          />
        )}

        {view === 'agents' && (
          <section className="view on">
            <DaemonPanel daemon={daemon} onChanged={() => void refresh(true)} onToast={toast} />
            <div className="stats">
              {(
                [
                  ['Deployed now', agentCount, 'tone-run'],
                  ['Main tasks', agents?.counts?.main || 0, 'tone-acc'],
                  ['Verifiers', agents?.counts?.check || 0, 'tone-warn'],
                  ['Reporters', agents?.counts?.report || 0, 'tone-ok'],
                  ['Daemon', agents?.daemon ? `pid ${agents.daemon.pid}` : 'DOWN', agents?.daemon ? 'tone-ok' : 'tone-err'],
                ] as [string, string | number, string][]
              ).map(([l, v, tone]) => (
                <div className={`stat ${tone}`} key={l}>
                  <div className="l">{l}</div>
                  <div className="n">{v}</div>
                </div>
              ))}
            </div>
            <div className="card">
              <div className="table-scroll">
                <table>
                  <thead>
                    <tr>
                      <th>Task</th>
                      <th>Run</th>
                      <th>Phase</th>
                      <th>Elapsed</th>
                      <th>Time left</th>
                      <th>PID</th>
                      <th>CPU</th>
                      <th>Mem</th>
                      <th>Log</th>
                    </tr>
                  </thead>
                  <tbody>
                    {agentsShown.length ? (
                      agentsShown.map((g, i) => {
                        const mem = g.mem_kb ? Math.round(g.mem_kb / 1024) + 'M' : '—'
                        const cpuNum = Number(g.pcpu) || 0
                        const log = g.log_path ? g.log_path.split('/').pop() : '—'
                        const job = jobs.find((j) => j.name === g.job)
                        return (
                          <tr key={i} className="row-running">
                            <td>
                              <div className="name" onClick={() => job && setModal({ type: 'job', job })}>
                                {g.job}
                              </div>
                              <div className="dim mono" style={{ fontSize: 11 }}>
                                {g.agent ? `agent=${g.agent} ` : ''}
                                {g.model ? String(g.model).split('/').pop() : ''}
                              </div>
                            </td>
                            <td className="mono">#{g.run_id}</td>
                            <td>
                              {g.phase === 'main' ? (
                                <Pill status="running" />
                              ) : (
                                <span className="pill warnp">{g.phase}</span>
                              )}
                            </td>
                            <td className="mono">{fmtDur(g.elapsed_s)}</td>
                            <td className="mono dim">{fmtDur(g.remaining_s)}</td>
                            <td className="mono">{g.pid || <span className="dim">no-proc!</span>}</td>
                            <td className="mono">
                              {g.pcpu ? (
                                <>
                                  {g.pcpu}%
                                  <span className="usage-bar" aria-hidden="true">
                                    <span style={{ width: `${Math.min(100, cpuNum)}%` }} />
                                  </span>
                                </>
                              ) : (
                                '—'
                              )}
                            </td>
                            <td className="mono">{mem}</td>
                            <td
                              className="mono dim"
                              style={{ fontSize: 11, whiteSpace: 'normal', overflowWrap: 'anywhere' }}
                            >
                              {log}
                            </td>
                          </tr>
                        )
                      })
                    ) : (
                      <tr>
                        <td colSpan={9} className="empty">
                          No agents deployed — nothing is running
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </section>
        )}

        {view === 'runs' && (
          <section className="view on">
            <div className="task-tools">
              <div className="search-box">
                <IconSearch size={14} />
                <input
                  type="search"
                  value={runQuery}
                  onChange={(e) => setRunQuery(e.target.value)}
                  placeholder="Filter runs by task, id, or status…"
                  aria-label="Filter runs"
                />
              </div>
              <span className="mono task-count">{shownRuns.length} runs</span>
            </div>
            <div className="card">
              <div className="table-scroll">
                <table>
                  <thead>
                    <tr>
                      <th>#</th>
                      <th>Task</th>
                      <th>Started</th>
                      <th>Duration</th>
                      <th>Exit</th>
                      <th>Check</th>
                      <th>Score</th>
                      <th>Report</th>
                    </tr>
                  </thead>
                  <tbody>
                    {shownRuns.length ? (
                      shownRuns.map((r) => (
                        <tr
                          key={r.id}
                          className={
                            r.status === 'running'
                              ? 'row-running'
                              : r.exit_code !== 0 && r.exit_code != null
                                ? 'row-failed'
                                : undefined
                          }
                        >
                          <td className="mono dim">{r.id}</td>
                          <td className="name" onClick={() => setModal({ type: 'report', id: r.id })}>
                            {r.job_name}
                          </td>
                          <td className="mono">{new Date(r.started_at * 1000).toLocaleString()}</td>
                          <td className="mono">
                            {r.duration_s != null ? fmtDur(r.duration_s) : <span className="dim">…</span>}
                          </td>
                          <td>
                            {r.status === 'running' ? (
                              <Pill status="running" />
                            ) : r.exit_code === 0 ? (
                              <span className="pill okp">OK</span>
                            ) : (
                              <span className="pill errp">exit {r.exit_code ?? '?'}</span>
                            )}
                          </td>
                          <td>
                            {r.check_passed === null || r.check_passed === undefined ? (
                              <span className="faint">—</span>
                            ) : r.check_passed ? (
                              <span className="pill okp">pass</span>
                            ) : (
                              <span className="pill errp">fail</span>
                            )}
                          </td>
                          <td className="mono">{r.report_score ?? <span className="faint">—</span>}</td>
                          <td>
                            <button className="rowact" onClick={() => setModal({ type: 'report', id: r.id })}>
                              View
                            </button>
                          </td>
                        </tr>
                      ))
                    ) : (
                      <tr>
                        <td colSpan={8} className="empty">
                          No runs recorded
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </section>
        )}

        {view === 'journal' && (
          <section className="view on">
            <div className="task-tools">
              <div className="search-box">
                <IconSearch size={14} />
                <input
                  type="search"
                  value={journalQuery}
                  onChange={(e) => setJournalQuery(e.target.value)}
                  placeholder="Filter activity events…"
                  aria-label="Filter activity"
                />
              </div>
              <span className="mono task-count">{shownJournal.length} events</span>
            </div>
            <div className="card">
              {shownJournal.length ? (
                shownJournal.map((e, i) => (
                  <div className="jl" key={i}>
                    <span className="faint">{String(e.time ?? '')}</span>
                    <span
                      className="ev"
                      style={{
                        color: JOURNAL_COLORS[e.event] || 'var(--txt)',
                        background: JOURNAL_BG[e.event] || 'rgba(148,163,184,0.1)',
                      }}
                    >
                      {e.event}
                    </span>
                    <span className="dim">
                      {Object.entries(e)
                        .filter(([k]) => !['ts', 'time', 'event'].includes(k))
                        .map(([k, v]) => `${k}=${String(v)}`)
                        .join('  ')}
                    </span>
                  </div>
                ))
              ) : (
                <div className="empty">No activity</div>
              )}
            </div>
          </section>
        )}
      </main>

      {modal?.type === 'project-action' && (
        <ProjectActionModal
          project={modal.project}
          action={modal.action}
          onClose={() => setModal(null)}
          onDone={(msg) => {
            setModal(null)
            toast(msg)
            void refresh(true)
          }}
        />
      )}
      {modal?.type === 'add' && (
        <AddTaskModal
          onClose={() => setModal(null)}
          onCreated={() => void refresh(true)}
          toast={toast}
          projects={projectsData?.projects}
        />
      )}
      {modal?.type === 'job' && (
        <JobModal
          job={modal.job}
          onClose={() => setModal(null)}
          onShowRuns={showRuns}
          onShowReport={(id) => setModal({ type: 'report', id })}
          onChanged={() => void refresh(true)}
          projectLabel={projectFor(modal.job.id)?.label}
          projectOverride={projectsData?.overrides[modal.job.name] ?? null}
          projects={projectsData?.projects}
          deferred={deferredByName.get(modal.job.name)}
        />
      )}
      {modal?.type === 'report' && (
        <Suspense
          fallback={
            <div className="modal-bg open">
              <div className="modal">
                <h2>Loading report…</h2>
                <pre>Fetching viewer…</pre>
              </div>
            </div>
          }
        >
          <ReportModal
            id={modal.id}
            onClose={() => setModal(null)}
            onOpenJob={(jobId) => openGraphJob(jobId)}
          />
        </Suspense>
      )}

      <div className={`toast${toastMsg ? ' open' : ''}`} role="status">
        {toastMsg}
      </div>
    </>
  )
}
