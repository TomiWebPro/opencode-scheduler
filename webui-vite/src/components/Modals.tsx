import { useEffect, useState } from 'react'
import { api } from '../api'
import type { DeferredJob, Job, ProjectInfo, Run, ScheduleKind } from '../types'
import { cleanAgentText, fmtDateTime, fmtDur } from '../utils'
import Pill from './Pill'
import { IconX } from './Icons'

function Shell({
  title,
  onClose,
  children,
}: {
  title: React.ReactNode
  onClose: () => void
  children: React.ReactNode
}) {
  return (
    <div
      className="modal-bg open"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div className="modal">
        <h2>
          <span>{title}</span>
          <span className="x" onClick={onClose} role="button" aria-label="Close">
            <IconX size={18} />
          </span>
        </h2>
        {children}
      </div>
    </div>
  )
}

/** agy model IDs (`agy models`); the OpenCode model list does not apply. */
const AGY_MODELS = [
  'gemini-helium-low',
  'gemini-helium-medium',
  'gemini-helium-high',
  'gemini-helium-xhigh',
  'gemini-4-hydrogen-low',
  'gemini-4-hydrogen-medium',
  'gemini-4-hydrogen-high',
  'gemini-4-hydrogen-xhigh',
]

/** Model dropdown: grouped by provider, backend-aware, always includes
 *  "Backend default" (clear override) and the job's current model. */
function ModelSelect({
  value,
  onChange,
  backend,
  models,
  defaultModel,
  currentModel,
}: {
  value: string
  onChange: (v: string) => void
  backend: string
  models: string[]
  defaultModel?: string | null
  currentModel?: string
}) {
  const opts =
    backend === 'agy'
      ? [...AGY_MODELS]
      : models.filter((m) =>
          backend === 'codex' ? m.startsWith('openai/') || m === currentModel : true,
        )
  const groups = new Map<string, string[]>()
  for (const m of opts) {
    const p = m.includes('/') ? m.split('/')[0] : '(other)'
    if (!groups.has(p)) groups.set(p, [])
    groups.get(p)!.push(m)
  }
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)} aria-label="Model">
      <option value="">
        Backend default{backend === 'opencode' && defaultModel ? ` (${defaultModel})` : ''}
      </option>
      {currentModel && !opts.includes(currentModel) && (
        <option value={currentModel}>{currentModel} (current)</option>
      )}
      {[...groups.entries()].map(([p, ms]) => (
        <optgroup key={p} label={p}>
          {ms.map((m) => (
            <option key={m} value={m}>
              {m}
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  )
}

export function AddTaskModal({
  onClose,
  onCreated,
  toast,
  projects,
}: {
  onClose: () => void
  onCreated: () => void
  toast: (m: string) => void
  projects?: ProjectInfo[]
}) {
  const [name, setName] = useState('')
  const [backend, setBackend] = useState('opencode')
  const [model, setModel] = useState('')
  const [modelList, setModelList] = useState<string[]>([])
  const [defaultModel, setDefaultModel] = useState<string | null>(null)
  const [aProject, setAProject] = useState('')
  useEffect(() => {
    api
      .models()
      .then((d) => {
        setModelList(d.models)
        setDefaultModel(d.default_opencode ?? null)
      })
      .catch(() => {})
  }, [])
  const [dir, setDir] = useState('')
  const [prompt, setPrompt] = useState('')
  const [kind, setKind] = useState<ScheduleKind>('cron')
  const [cron, setCron] = useState('0 * * * *')
  const [every, setEvery] = useState('30m')
  const [at, setAt] = useState(() => {
    const d = new Date(Date.now() + 3600000)
    return d.toISOString().slice(0, 16)
  })
  const [timeout, setTimeoutVal] = useState(10800)
  const [auto, setAuto] = useState(true)
  const [checkPrompt, setCheckPrompt] = useState('')
  const [busy, setBusy] = useState(false)

  const codex = backend === 'codex'

  function updateBackend(v: string) {
    setBackend(v)
    setAuto(v !== 'codex')
  }

  async function createJob() {
    if (!name.trim() || !prompt.trim()) return toast('Name and prompt are required')
    const body: Parameters<typeof api.add>[0] = {
      name: name.trim(),
      prompt: prompt.trim(),
      kind,
      auto,
      timeout: timeout || 10800,
      check_prompt: checkPrompt,
      backend,
      dir: dir.trim(),
      model: model.trim(),
    }
    if (kind === 'cron') body.schedule = cron.trim()
    else if (kind === 'every') body.every = every.trim()
    else {
      if (!at) return toast('Pick a date/time')
      const d = new Date(at)
      body.kind = 'cron'
      body.schedule = `${d.getMinutes()} ${d.getHours()} ${d.getDate()} ${d.getMonth() + 1} *`
    }
    setBusy(true)
    try {
      const r = await api.add(body)
      toast(r.ok ? 'Task created' : r.out || 'Failed')
      if (r.ok) {
        if (aProject) {
          try {
            await api.assignProject(name, aProject)
          } catch {}
        }
        onClose()
        onCreated()
      } else {
        alert(r.out)
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <Shell title="New Task" onClose={onClose}>
      <label>Name</label>
      <input value={name} onChange={(e) => setName(e.target.value)} placeholder="my-task" />
      <div className="grid2">
        <div>
          <label htmlFor="f-backend">Backend</label>
          <select id="f-backend" value={backend} onChange={(e) => updateBackend(e.target.value)}>
            <option value="opencode">OpenCode</option>
            <option value="codex">Codex</option>
            <option value="agy">Antigravity (agy)</option>
          </select>
        </div>
        <div>
          <label>Model</label>
          <ModelSelect
            value={model}
            onChange={setModel}
            backend={backend}
            models={modelList}
            defaultModel={defaultModel}
          />
        </div>
      </div>
      <label>Project</label>
      <select value={aProject} onChange={(e) => setAProject(e.target.value)}>
        <option value="">Auto (by name rule)</option>
        {(projects ?? []).filter((p) => !p.derived && !p.archived).map((p) => (
          <option key={p.id} value={p.id}>
            {p.label}
          </option>
        ))}
      </select>
      <label htmlFor="f-dir">Working directory (optional)</label>
      <input id="f-dir" value={dir} onChange={(e) => setDir(e.target.value)} placeholder="." />
      <label>
        Prompt <span className="dim">(self-contained — the agent has no prior context)</span>
      </label>
      <textarea value={prompt} onChange={(e) => setPrompt(e.target.value)} rows={5} />
      <div className="tabs" style={{ marginTop: 14 }}>
        <button className={kind === 'cron' ? 'on' : ''} onClick={() => setKind('cron')}>
          Cron
        </button>
        <button className={kind === 'every' ? 'on' : ''} onClick={() => setKind('every')}>
          Interval
        </button>
        <button className={kind === 'once' ? 'on' : ''} onClick={() => setKind('once')}>
          One-shot
        </button>
      </div>
      <div className="grid2" style={{ marginTop: 12 }}>
        {kind === 'cron' && (
          <div>
            <label>
              Cron expression <span className="dim">(min hour dom month dow)</span>
            </label>
            <input value={cron} onChange={(e) => setCron(e.target.value)} placeholder="0 21 * * *" />
          </div>
        )}
        {kind === 'once' && (
          <div>
            <label>Date &amp; time</label>
            <input type="datetime-local" value={at} onChange={(e) => setAt(e.target.value)} />
          </div>
        )}
        {kind === 'every' && (
          <div>
            <label>Every</label>
            <input value={every} onChange={(e) => setEvery(e.target.value)} placeholder="30m / 2h / 1d" />
          </div>
        )}
      </div>
      <div className="grid2">
        <div>
          <label>Timeout (seconds)</label>
          <input type="number" value={timeout} onChange={(e) => setTimeoutVal(+e.target.value)} />
        </div>
        <div>
          <label>&nbsp;</label>
          <label style={{ display: 'flex', gap: 8, alignItems: 'center', color: 'var(--txt)' }}>
            <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} style={{ width: 'auto' }} />
            <span>{codex ? 'Allow workspace writes' : backend === 'agy' ? 'Auto-approve agy tools (--dangerously-skip-permissions)' : 'Auto-approve OpenCode tools'}</span>
          </label>
        </div>
      </div>
      <label>Verifier prompt <span className="dim">(optional)</span></label>
      <input value={checkPrompt} onChange={(e) => setCheckPrompt(e.target.value)} placeholder="Verify that ..." />
      <div className="footer-actions">
        <button onClick={onClose}>Cancel</button>
        <button className="primary" disabled={busy} onClick={createJob}>
          Create Task
        </button>
      </div>
    </Shell>
  )
}

export function JobModal({
  job,
  onClose,
  onShowRuns,
  onShowReport,
  onChanged,
  projectLabel,
  projectOverride,
  projects,
  deferred,
}: {
  job: Job
  onClose: () => void
  onShowRuns: (jobId: number) => void
  onShowReport?: (runId: number) => void
  onChanged?: () => void
  projectLabel?: string
  projectOverride?: string | null
  projects?: ProjectInfo[]
  deferred?: DeferredJob
}) {
  const [runs, setRuns] = useState<Run[]>([])
  const [current, setCurrent] = useState<Job>(job)
  const [loadingPrompt, setLoadingPrompt] = useState(job.prompt === undefined)
  const [editing, setEditing] = useState(false)
  const [eBackend, setEBackend] = useState(job.backend)
  const [eModel, setEModel] = useState(job.model ?? '')
  const [eProject, setEProject] = useState(projectOverride ?? '')
  const [eTimeout, setETimeout] = useState(job.timeout_s ?? 10800)
  const [ePrompt, setEPrompt] = useState(job.prompt ?? '')
  const [modelList, setModelList] = useState<string[]>([])
  const [defaultModel, setDefaultModel] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    if (!editing) return
    api
      .models()
      .then((d) => {
        setModelList(d.models)
        setDefaultModel(d.default_opencode ?? null)
      })
      .catch(() => {})
  }, [editing])
  function startEdit() {
    setEBackend(current.backend)
    setEModel(current.model ?? '')
    setEProject(projectOverride ?? '')
    setETimeout(current.timeout_s ?? 10800)
    setEPrompt(current.prompt ?? '')
    setEditing(true)
  }
  async function saveEdit() {
    if (!ePrompt.trim()) {
      alert('Prompt cannot be empty')
      return
    }
    setSaving(true)
    try {
      const r = await api.configure({
        name: current.name,
        backend: eBackend,
        model: eModel,
        timeout: eTimeout,
        prompt: ePrompt,
      })
      if (r.ok) {
        setCurrent({ ...current, backend: eBackend, model: eModel || null, timeout_s: eTimeout, prompt: ePrompt })
        setEditing(false)
        if (eProject !== (projectOverride ?? '')) {
          try {
            await api.assignProject(current.name, eProject || null)
          } catch {}
        }
        onChanged?.()
      } else {
        alert(r.out || r.error || 'Save failed')
      }
    } catch {
      alert('Save failed')
    } finally {
      setSaving(false)
    }
  }
  useEffect(() => {
    let alive = true
    if (job.prompt === undefined) {
      setLoadingPrompt(true)
      api
        .job(job.id)
        .then((full) => {
          if (alive && !('error' in full)) {
            setCurrent(full)
            setEPrompt(full.prompt ?? '')
            setEBackend(full.backend)
            setEModel(full.model ?? '')
            setETimeout(full.timeout_s ?? 10800)
          }
        })
        .catch(() => {})
        .finally(() => {
          if (alive) setLoadingPrompt(false)
        })
    } else {
      setLoadingPrompt(false)
    }
    api
      .runs(job.id)
      .then((d) => {
        if (alive) setRuns(d.runs.slice(0, 10))
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [job.id, job.prompt])

  const perm =
    current.backend === 'codex'
      ? current.auto_approve
        ? 'workspace write'
        : 'read-only'
      : current.auto_approve
        ? 'auto'
        : 'manual'

  return (
    <Shell title={current.name} onClose={onClose}>
      <div className="mono dim" style={{ marginBottom: 6 }}>
        #{current.id} · {current.schedule} · {current.backend === 'codex' ? 'Codex' : current.backend === 'agy' ? 'agy' : 'OpenCode'} · {perm} · timeout{' '}
        {current.timeout_s}s
      </div>
      <div className="job-model">
        <span className="dim">Model</span>
        <span className="mono">{current.model ?? 'backend default'}</span>
      </div>
      <div className="job-model">
        <span className="dim">Project</span>
        <span className="mono">{projectLabel ?? '—'}</span>
        {projectOverride && <span className="dim">(set manually)</span>}
      </div>
      {deferred && (
        <div className="defer-note">
          <strong>Deferred</strong> — {deferred.reason_text}. Waiting {fmtDur(deferred.waiting_s)}; it stays
          queued oldest-first and starts automatically when a worker slot frees.
        </div>
      )}
      {editing ? (
        <>
          <label>Backend</label>
          <select value={eBackend} onChange={(e) => setEBackend(e.target.value)}>
            <option value="opencode">OpenCode</option>
            <option value="codex">Codex</option>
            <option value="agy">Antigravity (agy)</option>
          </select>
          <label>Model</label>
          <ModelSelect
            value={eModel}
            onChange={setEModel}
            backend={eBackend}
            models={modelList}
            defaultModel={defaultModel}
            currentModel={current.model ?? undefined}
          />
          <p className="dim model-hint">
            Backend default clears the model override. A chosen model is passed as{' '}
            <span className="mono">-m</span> to the backend run.
          </p>
          <label>Project</label>
          <select value={eProject} onChange={(e) => setEProject(e.target.value)}>
            <option value="">Auto (by name rule)</option>
            {(projects ?? []).filter((p) => !p.derived && !p.archived).map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
              </option>
            ))}
          </select>
          <label>Timeout (seconds)</label>
          <input type="number" value={eTimeout} onChange={(e) => setETimeout(+e.target.value)} />
          <label>Prompt</label>
          <textarea rows={6} value={ePrompt} onChange={(e) => setEPrompt(e.target.value)} />
          {current.status === 'running' && (
            <p className="dim model-hint">This job is running — wait for it to finish before saving.</p>
          )}
        </>
      ) : (
        <>
          <label>Prompt</label>
          <pre>{loadingPrompt ? 'Loading prompt…' : cleanAgentText(current.prompt ?? '')}</pre>
          {current.check_prompt ? (
            <>
              <label>Verifier</label>
              <pre>{cleanAgentText(current.check_prompt)}</pre>
            </>
          ) : null}
        </>
      )}
      <label>Last 10 runs</label>
      {runs.length ? (
        <div className="runs-mini">
          <table className="runs-mini-table">
            <thead>
              <tr>
                <th>Started</th>
                <th>Result</th>
                <th>Duration</th>
                <th>Check</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((r) => (
                <tr
                  key={r.id}
                  className={onShowReport ? 'clickable' : undefined}
                  title={onShowReport ? 'View report' : undefined}
                  onClick={() => onShowReport?.(r.id)}
                >
                  <td className="mono">{fmtDateTime(r.started_at)}</td>
                  <td>
                    {r.status === 'running' ? (
                      <Pill status="running" />
                    ) : r.exit_code === 0 ? (
                      <span className="pill okp">OK</span>
                    ) : r.exit_code != null ? (
                      <span className="pill errp">exit {r.exit_code}</span>
                    ) : (
                      <span className="dim">—</span>
                    )}
                  </td>
                  <td className="mono dim">
                    {r.duration_s != null ? `${Math.round(r.duration_s)}s` : '…'}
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
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <pre>no runs yet</pre>
      )}
      <div className="footer-actions">
        {editing ? (
          <>
            <button onClick={() => setEditing(false)}>Cancel</button>
            <button className="primary" disabled={saving || current.status === 'running'} onClick={saveEdit}>
              {saving ? 'Saving…' : 'Save changes'}
            </button>
          </>
        ) : (
          <>
            {!current.archived && <button onClick={startEdit}>Configure</button>}
            <button
              onClick={() => {
                onClose()
                onShowRuns(current.id)
              }}
            >
              All runs
            </button>
            <button onClick={onClose}>Close</button>
          </>
        )}
      </div>
    </Shell>
  )
}

/** Bulk shutdown/enable for one project, with an explicit confirm step. */
export function ProjectActionModal({
  project,
  action,
  onClose,
  onDone,
}: {
  project: ProjectInfo
  action: 'shutdown' | 'enable'
  onClose: () => void
  onDone: (msg: string) => void
}) {
  const [busy, setBusy] = useState(false)
  const shutdown = action === 'shutdown'
  async function confirm() {
    setBusy(true)
    try {
      const r = await api.projectAction(action, project.id)
      const changed = r.changed?.length ?? 0
      const failedN = r.failed?.length ?? 0
      const msg = shutdown
        ? `Shutdown ${project.label}: disabled ${changed} jobs${r.already ? `, ${r.already} already off` : ''}${failedN ? `, ${failedN} failed` : ''}`
        : `Enable ${project.label}: enabled ${changed} jobs${r.already ? `, ${r.already} already on` : ''}${r.skipped_done ? `, skipped ${r.skipped_done} done` : ''}${failedN ? `, ${failedN} failed` : ''}`
      onDone(msg)
    } catch {
      setBusy(false)
      alert('Project action failed')
    }
  }
  return (
    <Shell title={`${shutdown ? 'Shutdown' : 'Enable'} ${project.label}`} onClose={onClose}>
      {shutdown ? (
        <p>
          Disable <strong>{project.enabled_count}</strong> enabled job(s) in{' '}
          <strong>{project.label}</strong> ({project.jobs_count} total)?{' '}
          {project.running_count > 0
            ? `${project.running_count} currently running will finish their current run, then stop.`
            : 'No jobs are running right now.'}
        </p>
      ) : (
        <p>
          Re-enable disabled, unfinished jobs in <strong>{project.label}</strong>? Done one-shot
          jobs are skipped.
        </p>
      )}
      <div className="footer-actions">
        <button onClick={onClose} disabled={busy}>
          Cancel
        </button>
        <button className={shutdown ? 'danger-btn' : 'primary'} disabled={busy} onClick={confirm}>
          {busy ? 'Working…' : shutdown ? `Shutdown ${project.label}` : `Enable ${project.label}`}
        </button>
      </div>
    </Shell>
  )
}
