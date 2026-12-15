import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api } from './api'
import Pill from './components/Pill'
import { AddTaskModal, JobModal, ProjectActionModal, ReportModal } from './components/Modals'
import LoopsView from './components/LoopsView'
import ProjectsView from './components/ProjectsView'
import TimeView from './components/TimeView'
import { isCronSchedule, isIntervalSchedule } from './cron'
import { linkedWorkflows, workflowInProject } from './loops'
import type { AgentsData, DaemonInfo, DeferredJob, GraphData, Job, JournalEntry, ProjectInfo, ProjectsData, Run, TimelineData, View } from './types'
import { fmtDur } from './utils'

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
  const pct = daemon.workers ? Math.min(100, (daemon.busy / daemon.workers) * 100) : 0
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
            The scheduler daemon is a background process that checks for due tasks every{' '}
            {daemon.poll_s}s and runs them in parallel, up to the worker limit. If every slot is
            busy, due tasks are <strong>deferred</strong> (never dropped): they stay queued oldest-first
            and start one-by-one as slots free.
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
      <div className="pool-bar daemon-bar" aria-hidden="true">
        <span style={{ width: `${pct}%` }} />
      </div>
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
        <button type="button" className="primary" disabled={saving || !valid || n === daemon.workers} onClick={() => void apply()}>
          {saving ? 'Applying…' : 'Apply limit'}
        </button>
        <span className="dim daemon-form-hint">
          Effective: {daemon.workers}
          {daemon.setting_workers != null ? ' (runtime setting)' : ` (CLI default${daemon.cli_workers != null ? ` ${daemon.cli_workers}` : ''})`}
          {' · '}allowed {min}–{max}. Applies on the next poll; lowering it lets current runs finish.
        </span>
      </div>
      {daemon.daemon_stale && (
        <div className="daemon-warn">
          The running daemon process started before the last scheduler code update, so a saved limit
          will only take effect after the daemon restarts. Restart it when the pool is idle so active
          runs are not interrupted.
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
  const [jobs, setJobs] = useState<Job[]>([])
  const [agents, setAgents] = useState<AgentsData | null>(null)
  const [daemon, setDaemon] = useState<DaemonInfo | null>(null)
  const [graph, setGraph] = useState<GraphData | null>(null)
  const [timeline, setTimeline] = useState<TimelineData | null>(null)
  const [projectsData, setProjectsData] = useState<ProjectsData | null>(null)
  const [selProject, setSelProject] = useState('')
  const [taskSchedule, setTaskSchedule] = useState<'all' | 'once' | 'cron' | 'every'>('all')
  const [taskStatus, setTaskStatus] = useState<'all' | 'running' | 'pending' | 'paused' | 'done' | 'archived'>('all')
  const [taskBackend, setTaskBackend] = useState<'all' | 'opencode' | 'codex'>('all')
  const [taskSort, setTaskSort] = useState<'default' | 'name' | 'status' | 'next' | 'last'>('default')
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
  // Archiving the selected project clears the filter (it leaves the dropdown).
  useEffect(() => {
    if (selProject && projectsData?.projects.find((p) => p.id === selProject)?.archived) {
      setSelProject('')
    }
  }, [projectsData, selProject])

  const [runs, setRuns] = useState<Run[]>([])
  const [journal, setJournal] = useState<JournalEntry[]>([])
  const [modal, setModal] = useState<ModalState>(null)
  const [toastMsg, setToastMsg] = useState('')
  // Time-only from the start (matches the 1s tick below) so the header
  // clock doesn't change width/layout after the first second.
  const [clock, setClock] = useState(() => new Date().toLocaleTimeString())
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const viewRef = useRef(view)
  viewRef.current = view

  const toast = useCallback((m: string) => {
    setToastMsg(m)
    if (toastTimer.current) clearTimeout(toastTimer.current)
    toastTimer.current = setTimeout(() => setToastMsg(''), 2600)
  }, [])

  const loadRuns = useCallback(async () => {
    try {
      const d = await api.runs()
      setRuns(d.runs)
    } catch {}
  }, [])

  const loadJournal = useCallback(async () => {
    try {
      const d = await api.journal()
      setJournal(d.entries)
    } catch {}
  }, [])

  const loadAgents = useCallback(async () => {
    try {
      setAgents(await api.agents())
    } catch {}
  }, [])

  // Mirrors refresh() in webui.py: jobs + agents badge every 3s.
  const refresh = useCallback(async () => {
    try {
      const d = await api.jobs()
      setJobs(d.jobs)
    } catch {}
    try {
      const a = await api.agents()
      setAgents(a)
    } catch {}
    try {
      setGraph(await api.graph())
    } catch {}
    try {
      setTimeline(await api.timeline())
    } catch {}
    try {
      setProjectsData(await api.projects())
    } catch {}
    try {
      setDaemon(await api.daemon())
    } catch {}
  }, [])

  useEffect(() => {
    refresh()
    loadAgents()
    const t = setInterval(refresh, 3000)
    const c = setInterval(() => setClock(new Date().toLocaleTimeString()), 1000)
    return () => {
      clearInterval(t)
      clearInterval(c)
    }
  }, [refresh, loadAgents])

  useEffect(() => {
    if (view === 'runs') loadRuns()
    if (view === 'journal') loadJournal()
    if (view === 'agents') loadAgents()
  }, [view, loadRuns, loadJournal, loadAgents])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setModal(null)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [])

  async function act(name: string, a: 'enable' | 'disable' | 'run-now' | 'remove') {
    const r = await api.act(name, a)
    return r
  }

  function delJob(n: string) {
    if (!confirm(`Delete task "${n}"?`)) return
    void act(n, 'remove').then((r) => {
      toast(r.out || 'Deleted')
      refresh()
    })
  }

  function archiveJob(n: string) {
    if (!confirm(`Archive task "${n}"? It leaves Tasks (history kept) and can be unarchived from the Archived filter.`)) return
    void api.jobAction(n, 'hide').then((r) => {
      toast(r.ok ? `Archived ${n}` : r.error || 'Archive failed')
      refresh()
    })
  }

  function unarchiveJob(n: string) {
    void api.jobAction(n, 'unhide').then((r) => {
      toast(r.ok ? `Unarchived ${n}` : r.error || 'Unarchive failed')
      refresh()
    })
  }

  function showRuns(_jobId: number) {
    // Original webui.py clicked nav index 1 (Agents) by mistake; go to Runs here.
    setView('runs')
    loadRuns()
  }

  // Loops nodes: prefer the rich job from /api/jobs, fall back to graph data
  // (archived/done jobs are hidden from the main jobs list).
  function openGraphJob(id: number) {
    const j = jobs.find((x) => x.id === id)
    if (j) {
      setModal({ type: 'job', job: j })
      return
    }
    const g = graph?.jobs.find((x) => x.id === id)
    if (g) setModal({ type: 'job', job: { ...g, running: g.status === 'running' } as unknown as Job })
  }

  // Archived jobs are hidden from Tasks (Paused is a separate, visible state).
  // A selected project further narrows every view to that project's jobs.
  const visibleJobs = jobs.filter(
    (j) => !j.archived && j.status !== 'done' && (!selProject || assignmentMap.get(j.id) === selProject),
  )
  const taskStatusOf = (j: Job) =>
    j.running ? 'running' : j.status === 'done' ? 'done' : j.enabled ? 'pending' : 'paused'
  const STATUS_RANK: Record<string, number> = { running: 0, pending: 1, paused: 2, done: 3 }
  // Pool depends on the status filter: archived/done jobs only enter the
  // list when explicitly selected (payload is ?all=1, so they are present).
  const taskPool = jobs.filter((j) => {
    if (selProject && assignmentMap.get(j.id) !== selProject) return false
    if (taskStatus === 'archived') return !!j.archived
    if (j.archived) return false
    if (taskStatus === 'done') return j.status === 'done'
    return j.status !== 'done'
  })
  const filteredJobs = taskPool
    .filter((j) => {
      if (taskSchedule === 'once' && j.schedule !== '@once') return false
      if (taskSchedule === 'cron' && !isCronSchedule(j.schedule)) return false
      if (taskSchedule === 'every' && !isIntervalSchedule(j.schedule)) return false
      if (
        taskStatus !== 'all' &&
        taskStatus !== 'archived' &&
        taskStatus !== 'done' &&
        taskStatusOf(j) !== taskStatus
      )
        return false
      if (taskBackend !== 'all' && j.backend !== taskBackend) return false
      return true
    })
    .sort((a, b) => {
      if (taskSort === 'name') return a.name.localeCompare(b.name)
      if (taskSort === 'status')
        return STATUS_RANK[taskStatusOf(a)] - STATUS_RANK[taskStatusOf(b)] || a.name.localeCompare(b.name)
      if (taskSort === 'next')
        return (a.next_run_at ?? Infinity) - (b.next_run_at ?? Infinity) || a.name.localeCompare(b.name)
      if (taskSort === 'last')
        return (b.last_run_at ?? 0) - (a.last_run_at ?? 0) || a.name.localeCompare(b.name)
      return 0
    })
  const on = visibleJobs.filter((j) => j.enabled)
  const running = visibleJobs.filter((j) => j.running)
  const failed = visibleJobs.filter(
    (j) => j.last_result && j.last_result.exit_code !== 0 && j.last_result.exit_code !== null,
  )
  const allWorkflows = graph ? linkedWorkflows(graph) : []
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
  // Single worker-pool source of truth: /api/daemon (busy = DB running jobs).
  const deferredJobs: DeferredJob[] = daemon?.deferred ?? []
  const deferredByName = new Map(deferredJobs.map((d) => [d.name, d]))
  const totalRunning = jobs.filter((j) => j.running || j.status === 'running').length
  const poolWorkers = daemon?.workers ?? 0
  const poolBusy = daemon?.busy ?? totalRunning
  const poolFree = daemon?.free ?? Math.max(0, poolWorkers - poolBusy)
  const shownRuns = selProject ? runs.filter((r) => assignmentMap.get(r.job_id) === selProject) : runs
  const shownJournal = selProject
    ? journal.filter((e) => {
        if (typeof e.job !== 'string') return false
        const job = jobs.find((j) => j.name === e.job)
        return job ? assignmentMap.get(job.id) === selProject : false
      })
    : journal

  return (
    <>
      <header>
        <div className="logo">SC</div>
        <h1>Scheduler Console</h1>
        <div className="sub">
          <span>
            <span className="dot" /> live
          </span>
          <span className="mono dim">{clock}</span>
          <button className="primary" onClick={() => setModal({ type: 'add' })}>
            + New Task
          </button>
        </div>
      </header>

      <main>
        <div className="project-bar">
          <label htmlFor="project-select">Project</label>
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
            <>
              <span className="pw-dot" style={{ background: selInfo.color }} />
              <span className="dim mono">
                {selInfo.jobs_count} jobs · {selInfo.enabled_count} enabled · {selInfo.running_count} running
              </span>
              {selInfo.enabled_count > 0 && (
                <button
                  className="danger-btn"
                  onClick={() => setModal({ type: 'project-action', action: 'shutdown', project: selInfo })}
                >
                  Shutdown {selInfo.label}
                </button>
              )}
            </>
          )}
        </div>
        <div className="nav">
          <button className={view === 'jobs' ? 'on' : ''} onClick={() => setView('jobs')}>
            Tasks
          </button>
          <button className={view === 'loops' ? 'on' : ''} onClick={() => setView('loops')}>
            Loops <span className="pill run" style={{ marginLeft: 4 }}>{chainCount}</span>
          </button>
          <button className={view === 'time' ? 'on' : ''} onClick={() => setView('time')}>
            Time <span className="pill run" style={{ marginLeft: 4 }}>{cronCount}</span>
          </button>
          <button className={view === 'projects' ? 'on' : ''} onClick={() => setView('projects')}>
            Configure{' '}
            <span className="pill run" style={{ marginLeft: 4 }}>
              {projectsData?.projects.filter((p) => !p.archived).length ?? 0}
            </span>
          </button>
          <button className={view === 'agents' ? 'on' : ''} onClick={() => setView('agents')}>
            Live Agents <span className="pill run" style={{ marginLeft: 4 }}>{agentCount}</span>
          </button>
          <button className={view === 'runs' ? 'on' : ''} onClick={() => setView('runs')}>
            Run History
          </button>
          <button className={view === 'journal' ? 'on' : ''} onClick={() => setView('journal')}>
            Activity
          </button>
        </div>

        {view === 'jobs' && (
          <section className="view on">
            <div className="stats">
              {(
                [
                  ['Tasks', visibleJobs.length],
                  ['Active', on.length],
                  ['Running now', totalRunning],
                  ['Deferred', deferredJobs.length],
                  ['Last failures', failed.length],
                ] as [string, number][]
              ).map(([l, n]) => (
                <div className="stat" key={l}>
                  <div className="n">{n}</div>
                  <div className="l">{l}</div>
                </div>
              ))}
            </div>
            <div className="pool-strip" role="status">
              <div className="pool-strip-main">
                <span className="pool-strip-label">Worker pool</span>
                <span className="mono">
                  <strong>{poolBusy}</strong> / {poolWorkers || '?'} slots busy
                </span>
                <span className="pool-strip-sep">·</span>
                <span className="mono">{poolFree} free</span>
                <span className="pool-strip-sep">·</span>
                <span className={`mono ${deferredJobs.length ? 'warn-text' : ''}`}>
                  {deferredJobs.length} deferred
                </span>
                {daemon && (
                  <>
                    <span className="pool-strip-sep">·</span>
                    <span className="dim mono">poll {daemon.poll_s}s</span>
                  </>
                )}
              </div>
              <div className="pool-strip-bar" aria-hidden="true">
                <span
                  style={{
                    width: `${poolWorkers ? Math.min(100, (poolBusy / poolWorkers) * 100) : 0}%`,
                  }}
                />
              </div>
              <span className="dim pool-strip-hint">
                {poolBusy} running of {totalRunning} live task{totalRunning === 1 ? '' : 's'} · max{' '}
                {poolWorkers} concurrent · change limit in{' '}
                <button type="button" className="linklike" onClick={() => setView('agents')}>
                  Live Agents
                </button>
              </span>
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
                  tasks are not lost: they stay due and are queued oldest-first. As soon as a slot frees,
                  the oldest deferred task starts (at most one deferred task per scheduler poll, so a
                  backlog does not fire all at once).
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
                        — {d.reason_text} · waiting {fmtDur(d.waiting_s)}
                        {idx === 0 ? ' · next up' : ` · queue #${idx + 1}`}
                      </span>
                    </li>
                  ))}
                </ol>
                <div className="dim defer-banner-foot">
                  Increase the worker limit in{' '}
                  <button type="button" className="linklike" onClick={() => setView('agents')}>
                    Live Agents
                  </button>{' '}
                  to drain the queue faster, or pause low-priority tasks.
                </div>
              </div>
            )}
            <div className="task-tools">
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
              <span className="dim mono task-count">
                {filteredJobs.length} of {taskPool.length} {taskStatus === 'archived' ? 'archived' : 'tasks'}
              </span>
              {(taskSchedule !== 'all' ||
                taskStatus !== 'all' ||
                taskBackend !== 'all' ||
                taskSort !== 'default') && (
                <button
                  type="button"
                  className="rowact"
                  onClick={() => {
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
              <table>
                <thead>
                  <tr>
                    <th>Task</th>
                    <th>Schedule</th>
                    <th>Status</th>
                    <th>Last Run</th>
                    <th>Next Run</th>
                    <th>Last Result</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {filteredJobs.length ? (
                    filteredJobs.map((j) => {
                      const lr = j.last_result
                      const proj = projectsData?.projects.find(
                        (p) => p.id === assignmentMap.get(j.id),
                      )
                      return (
                        <tr key={j.id}>
                          <td>
                            <div className="name" onClick={() => setModal({ type: 'job', job: j })}>
                              {j.name}
                            </div>
                            <div className="dim mono" style={{ fontSize: 11 }}>
                              #{j.id} · {j.backend === 'codex' ? 'Codex' : 'OpenCode'}
                              {j.model ? ` · ${String(j.model).split('/').pop()}` : ''}
                              {proj && (
                                <>
                                  {' · '}
                                  <span
                                    className="pw-dot"
                                    style={{ background: proj.color, marginRight: 4 }}
                                  />
                                  {proj.label}
                                </>
                              )}
                            </div>
                          </td>
                          <td className="mono">{j.schedule}</td>
                          <td>
                            {j.running ? (
                              <Pill status="running" />
                            ) : deferredByName.has(j.name) ? (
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
                            {j.last_ago ? (
                              <span className="mono">{j.last_ago} ago</span>
                            ) : (
                              <span className="dim">never</span>
                            )}
                          </td>
                          <td>
                            {j.enabled ? (
                              <>
                                <span className="mono">{j.next_in || '—'}</span>
                                {deferredByName.has(j.name) && (
                                  <div className="defer-cell">
                                    {deferredByName.get(j.name)!.reason_text} · waiting{' '}
                                    {fmtDur(deferredByName.get(j.name)!.waiting_s)}
                                  </div>
                                )}
                              </>
                            ) : (
                              <span className="dim">paused</span>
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
                                  <span className="dim mono"> {Math.round(lr.duration_s)}s</span>
                                ) : null}
                              </>
                            ) : (
                              <span className="dim">—</span>
                            )}
                          </td>
                          <td className="rowbtns" style={{ whiteSpace: 'nowrap' }}>
                            {j.archived ? (
                              <>
                                <button onClick={() => unarchiveJob(j.name)}>Unarchive</button>
                                <button className="danger" onClick={() => delJob(j.name)}>
                                  Delete
                                </button>
                              </>
                            ) : (
                              <>
                                <button
                                  onClick={() =>
                                    void act(j.name, 'run-now').then((r) => {
                                      toast(r.out || 'Triggered')
                                      refresh()
                                    })
                                  }
                                >
                                  Run now
                                </button>
                                <button
                                  onClick={() =>
                                    void act(j.name, j.enabled ? 'disable' : 'enable').then(refresh)
                                  }
                                >
                                  {j.enabled ? 'Pause' : 'Resume'}
                                </button>
                                {!j.running && <button onClick={() => archiveJob(j.name)}>Archive</button>}
                                <button className="danger" onClick={() => delJob(j.name)}>
                                  Delete
                                </button>
                              </>
                            )}
                          </td>
                        </tr>
                      )
                    })
                  ) : (
                    <tr>
                      <td colSpan={7} className="dim empty">
                        {taskPool.length ? 'No tasks match these filters' : 'No tasks yet'}
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </section>
        )}

        {view === 'loops' && (
          <LoopsView
            graph={graph}
            onOpenJobId={openGraphJob}
            projectId={selProject || undefined}
            assignment={assignmentMap}
            onChanged={refresh}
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
            onChanged={refresh}
            onToast={toast}
            onProjectAction={(action, project) => setModal({ type: 'project-action', action, project })}
            onViewProject={(id) => {
              setSelProject(id)
              setView('jobs')
            }}
            onOpenJobId={openGraphJob}
          />
        )}

        {view === 'agents' && (
          <section className="view on">
            <DaemonPanel
              daemon={daemon}
              onChanged={refresh}
              onToast={toast}
            />
            <div className="stats">
              {(
                [
                  ['Deployed now', agentCount],
                  ['Main tasks', agents?.counts?.main || 0],
                  ['Verifiers', agents?.counts?.check || 0],
                  ['Reporters', agents?.counts?.report || 0],
                  ['Daemon', agents?.daemon ? `pid ${agents.daemon.pid}` : 'DOWN'],
                ] as [string, string | number][]
              ).map(([l, v]) => (
                <div className="stat" key={l}>
                  <div className="n">{v}</div>
                  <div className="l">{l}</div>
                </div>
              ))}
            </div>
            <div className="card">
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
                      const log = g.log_path ? g.log_path.split('/').pop() : '—'
                      const job = jobs.find((j) => j.name === g.job)
                      return (
                        <tr key={i}>
                          <td>
                            <div
                              className="name"
                              onClick={() => job && setModal({ type: 'job', job })}
                            >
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
                          <td className="mono">{g.pcpu ? `${g.pcpu}%` : '—'}</td>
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
                      <td colSpan={9} className="dim empty">
                        No agents deployed — nothing is running
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </section>
        )}

        {view === 'runs' && (
          <section className="view on">
            <div className="card">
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
                      <tr key={r.id}>
                        <td className="mono dim">{r.id}</td>
                        <td className="name" onClick={() => setModal({ type: 'report', id: r.id })}>
                          {r.job_name}
                        </td>
                        <td className="mono">{new Date(r.started_at * 1000).toLocaleString()}</td>
                        <td className="mono">
                          {r.duration_s != null ? (
                            `${Math.round(r.duration_s)}s`
                          ) : (
                            <span className="dim">…</span>
                          )}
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
                            <span className="dim">—</span>
                          ) : r.check_passed ? (
                            <span className="pill okp">pass</span>
                          ) : (
                            <span className="pill errp">fail</span>
                          )}
                        </td>
                        <td className="mono">{r.report_score ?? <span className="dim">—</span>}</td>
                        <td>
                          <button onClick={() => setModal({ type: 'report', id: r.id })}>View</button>
                        </td>
                      </tr>
                    ))
                  ) : (
                    <tr>
                      <td colSpan={8} className="dim empty">
                        No runs recorded
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </section>
        )}

        {view === 'journal' && (
          <section className="view on">
            <div className="card">
              {shownJournal.length ? (
                shownJournal.map((e, i) => (
                  <div className="jl" key={i}>
                    <span className="dim">{String(e.time ?? '')}</span>
                    <span className="ev" style={{ color: JOURNAL_COLORS[e.event] || 'var(--txt)' }}>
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
                <div className="dim" style={{ padding: 30, textAlign: 'center' }}>
                  No activity
                </div>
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
            refresh()
          }}
        />
      )}
      {modal?.type === 'add' && (
        <AddTaskModal
          onClose={() => setModal(null)}
          onCreated={refresh}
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
          onChanged={refresh}
          projectLabel={projectFor(modal.job.id)?.label}
          projectOverride={projectsData?.overrides[modal.job.name] ?? null}
          projects={projectsData?.projects}
          deferred={deferredByName.get(modal.job.name)}
        />
      )}
      {modal?.type === 'report' && <ReportModal id={modal.id} onClose={() => setModal(null)} />}

      <div className={`toast${toastMsg ? ' open' : ''}`}>{toastMsg}</div>
    </>
  )
}
