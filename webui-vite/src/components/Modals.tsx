import { useEffect, useState } from 'react'
import { api } from '../api'
import type { DeferredJob, Job, ProjectInfo, Run, ScheduleKind } from '../types'
import { cleanAgentText, fmtDateTime, fmtDur } from '../utils'
import Pill from './Pill'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'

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
          {title}
          <span className="x" onClick={onClose}>
            ×
          </span>
        </h2>
        {children}
      </div>
    </div>
  )
}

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
  const opts = models.filter((m) =>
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
            <span>{codex ? 'Allow workspace writes' : 'Auto-approve OpenCode tools'}</span>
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
    api
      .runs(job.id)
      .then((d) => {
        if (alive) setRuns(d.runs.slice(0, 10))
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [job.id])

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
        #{current.id} · {current.schedule} · {current.backend === 'codex' ? 'Codex' : 'OpenCode'} · {perm} · timeout{' '}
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
          <pre>{cleanAgentText(current.prompt ?? '')}</pre>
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

/** Segmented agent-output rendering. Real outputs mix three shapes:
 *  (1) markdown prose (reflowed, headings/lists/tables/bold/italic/links),
 *  (2) numbered source dumps (`35:   code`) and grep dumps (path header +
 *      `Line N: code`) — rendered as mono code blocks with muted prefixes,
 *  (3) fenced code (syntax-highlighted) and diff hunks (tinted).
 *  Raw HTML is escaped by react-markdown (no rehype-raw): no injection. */
type CodeRow = { no: string; text: string; blank?: boolean }
type OutBlock =
  | { kind: 'md'; text: string }
  | { kind: 'code'; caption?: string; rows: CodeRow[] }
  | { kind: 'grep'; path: string; rows: CodeRow[] }
  | { kind: 'diff'; lines: string[] }

const NUMBERED_RE = /^(\s*)(\d+):(\s.*)?$/
const LINE_PREFIX_RE = /^(\s*Line\s+\d+:)(.*)$/

function isPathHeader(line: string): boolean {
  const t = line.trim()
  if (/\s/.test(t) || t.length <= 12) return false
  return /^(\/[\w.\-]+)+(:\d*)?$/.test(t) || /^[\w.\-]+(\/[\w.\-]+)+:\d+$/.test(t)
}

function segmentOutput(text: string): OutBlock[] {
  const lines = text.split('\n')
  const blocks: OutBlock[] = []
  let md: string[] = []
  const flushMd = () => {
    const t = md.join('\n')
    if (t.trim()) blocks.push({ kind: 'md', text: t })
    md = []
  }
  const numberedAt = (idx: number) => {
    const m = lines[idx]?.match(NUMBERED_RE)
    return m ? { no: m[2], rest: m[3] ?? '' } : null
  }
  const numberedRun = (idx: number) => {
    let n = 0
    while (idx + n < lines.length && numberedAt(idx + n)) n++
    return n
  }
  const isCaption = (line: string) => /lines\s+\d+-\d+/.test(line) || isPathHeader(line)
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    // Fenced code block -> colored mono block (caption = language tag)
    if (/^```/.test(line.trim())) {
      const lang = line.trim().slice(3).trim()
      const rows: CodeRow[] = []
      let j = i + 1
      while (j < lines.length && !/^```/.test(lines[j].trim())) {
        rows.push({ no: '', text: lines[j] })
        j++
      }
      flushMd()
      blocks.push({ kind: 'code', caption: lang || undefined, rows })
      i = Math.min(j + 1, lines.length)
      continue
    }
    // Captioned numbered-source block, e.g. "file.dart, lines 35-104" + "35: ..."
    if (isCaption(line) && numberedAt(i + 1) && numberedRun(i + 1) >= 3) {
      flushMd()
      const rows: CodeRow[] = []
      let j = i + 1
      while (j < lines.length) {
        const nb = numberedAt(j)
        if (!nb) break
        rows.push({ no: `${nb.no}:`, text: nb.rest, blank: nb.rest.trim() === '' })
        j++
      }
      blocks.push({ kind: 'code', caption: line.trim(), rows })
      i = j
      continue
    }
    // Bare numbered-source block
    if (numberedAt(i) && numberedRun(i) >= 3) {
      flushMd()
      const rows: CodeRow[] = []
      let j = i
      while (j < lines.length) {
        const nb = numberedAt(j)!
        rows.push({ no: `${nb.no}:`, text: nb.rest, blank: nb.rest.trim() === '' })
        j++
      }
      blocks.push({ kind: 'code', rows })
      i = j
      continue
    }
    // Grep group: path header + "Line N:" entries (blank separators slimmed)
    if (isPathHeader(line)) {
      let k = i + 1
      while (k < lines.length && lines[k].trim() === '') k++
      if (k < lines.length && LINE_PREFIX_RE.test(lines[k])) {
        flushMd()
        const rows: CodeRow[] = []
        let j = i + 1
        while (j < lines.length) {
          const lm = lines[j].match(LINE_PREFIX_RE)
          if (lm) {
            rows.push({ no: lm[1].trim(), text: lm[2] })
            j++
            continue
          }
          if (lines[j].trim() === '') {
            let k2 = j + 1
            while (k2 < lines.length && lines[k2].trim() === '') k2++
            if (k2 < lines.length && LINE_PREFIX_RE.test(lines[k2])) {
              rows.push({ no: '', text: '', blank: true })
              j++
              continue
            }
          }
          break
        }
        blocks.push({ kind: 'grep', path: line.trim(), rows })
        i = j
        continue
      }
    }
    // Diff hunk
    if (/^@@/.test(line)) {
      const dl = [line]
      let j = i + 1
      while (j < lines.length && /^(@@|\+(?=\S)|-(?=\S)| )/.test(lines[j])) {
        dl.push(lines[j])
        j++
      }
      if (dl.length >= 2) {
        flushMd()
        blocks.push({ kind: 'diff', lines: dl })
        i = j
        continue
      }
    }
    // Indented code run (4+ spaces / tab, 3+ lines)
    if (/^( {4}|\t)/.test(line) && line.trim() !== '') {
      const rows: CodeRow[] = []
      let j = i
      while (j < lines.length) {
        if (/^( {4}|\t)/.test(lines[j]) && lines[j].trim() !== '') {
          rows.push({ no: '', text: lines[j].replace(/^( {4}|\t)/, '') })
          j++
          continue
        }
        if (lines[j].trim() === '') {
          let k = j + 1
          while (k < lines.length && lines[k].trim() === '') k++
          if (k < lines.length && /^( {4}|\t)/.test(lines[k])) {
            rows.push({ no: '', text: '', blank: true })
            j++
            continue
          }
        }
        break
      }
      if (rows.filter((r) => !r.blank).length >= 3) {
        flushMd()
        blocks.push({ kind: 'code', rows })
        i = j
        continue
      }
    }
    md.push(line)
    i++
  }
  flushMd()
  return blocks
}

const TOKEN_RE =
  /(\/\/.*$)|('(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`)|(@[\w.]+)|\b(final|const|var|let|void|int|double|num|bool|dynamic|await|async|return|if|else|for|while|do|switch|case|break|continue|new|class|extends|implements|abstract|static|import|export|from|def|print|try|catch|finally|throw|throws|function|true|false|null|nil|this|super|in|of|is|as|get|set|late|required|factory|typedef|enum|with|on|yield|func|go|defer|package|type|struct|interface|public|private|protected|lambda|pass|raise|elif|global|nonlocal)\b|\b([A-Z][A-Za-z0-9_]*)\b|\b(\d[\d_]*(?:\.\d+)?)\b/g
const TOKEN_CLASSES = ['tok-com', 'tok-str', 'tok-anno', 'tok-kw', 'tok-type', 'tok-num']

/** Per-line syntax coloring (keywords/strings/numbers/comments/types) as
 *  safe React text spans — works for every code/block shape incl. Dart. */
function colorizeLine(line: string): React.ReactNode {
  if (line.trimStart().startsWith('#')) return <span className="tok-com">{line}</span>
  const nodes: React.ReactNode[] = []
  let last = 0
  let k = 0
  TOKEN_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = TOKEN_RE.exec(line)) !== null) {
    if (m.index > last) nodes.push(line.slice(last, m.index))
    const gi = m.slice(1).findIndex((g) => g !== undefined)
    nodes.push(
      <span key={k++} className={TOKEN_CLASSES[gi]}>
        {m[0]}
      </span>,
    )
    last = m.index + m[0].length
    if (m[0].length === 0) TOKEN_RE.lastIndex++
  }
  if (last < line.length) nodes.push(line.slice(last))
  return nodes.length ? nodes : line
}

/** Filepath header: directory dimmed, basename bright. */
function PathHead({ path }: { path: string }) {
  const idx = path.lastIndexOf('/')
  if (idx < 0) return <>{path}</>
  return (
    <>
      <span className="path-dir">{path.slice(0, idx + 1)}</span>
      <span className="path-base">{path.slice(idx + 1)}</span>
    </>
  )
}

function CodeRows({ rows }: { rows: CodeRow[] }) {
  return (
    <>
      {rows.map((r, idx) =>
        r.blank ? (
          <div className="code-row blank" key={idx}>
            <span className="code-no">{r.no}</span>
            <span className="code-text">{' '}</span>
          </div>
        ) : (
          <div className="code-row" key={idx}>
            <span className="code-no">{r.no}</span>
            <span className="code-text">{colorizeLine(r.text || ' ')}</span>
          </div>
        ),
      )}
    </>
  )
}

function AgentText({ label, text, copy }: { label: string; text: string; copy?: boolean }) {
  const cleaned = cleanAgentText(text)
  const display = cleaned.trim()
  const blocks = segmentOutput(display || '(empty)')
  const [copied, setCopied] = useState(false)
  async function doCopy() {
    try {
      await navigator.clipboard.writeText(cleaned)
      setCopied(true)
      setTimeout(() => setCopied(false), 1600)
    } catch {
      setCopied(false)
    }
  }
  return (
    <>
      <div className="out-head">
        <label>{label}</label>
        {copy && (
          <button type="button" className="out-copy" onClick={doCopy}>
            {copied ? 'Copied' : 'Copy output'}
          </button>
        )}
      </div>
      <div className="agent-output md">
        {blocks.map((b, idx) => {
          if (b.kind === 'md') {
            return (
              <div className="md-block" key={idx}>
                <ReactMarkdown
                  remarkPlugins={[remarkGfm]}
                  components={{
                    a: (props) => <a {...props} target="_blank" rel="noopener noreferrer" />,
                    code: ({ node: _node, ...props }) => {
                      const text = String(props.children ?? '').trim()
                      const isPath =
                        !/\s/.test(text) &&
                        /[\w.\-]+(\/[\w.\-]+)+(\.[a-z]{1,5})?(:\d+(-\d+)?)?$/.test(text)
                      return isPath ? (
                        <code {...props} className="path-chip" title={text} />
                      ) : (
                        <code {...props} />
                      )
                    },
                  }}
                >
                  {b.text}
                </ReactMarkdown>
              </div>
            )
          }
          if (b.kind === 'grep') {
            return (
              <div className="out-pre" key={idx}>
                <div className="out-pre-head">
                  <PathHead path={b.path} />
                </div>
                <CodeRows rows={b.rows} />
              </div>
            )
          }
          if (b.kind === 'diff') {
            return (
              <div className="out-pre" key={idx}>
                {b.lines.map((l, li) => (
                  <div className="code-row" key={li}>
                    <span
                      className={`code-text ${l.startsWith('+') ? 'd-add' : l.startsWith('-') ? 'd-del' : l.startsWith('@@') ? 'd-hunk' : ''}`}
                    >
                      {l}
                    </span>
                  </div>
                ))}
              </div>
            )
          }
          return (
            <div className="out-pre" key={idx}>
              {b.caption && <div className="out-pre-head">{b.caption}</div>}
              <CodeRows rows={b.rows} />
            </div>
          )
        })}
      </div>
    </>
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

export function ReportModal({ id, onClose }: { id: number; onClose: () => void }) {
  const [r, setR] = useState<Run | null>(null)
  useEffect(() => {
    let alive = true
    api
      .report(id)
      .then((d) => {
        if (alive) setR(d)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [id])

  return (
    <Shell title={r ? `Run #${r.id} — ${r.status}` : `Run #${id}`} onClose={onClose}>
      {r ? (
        <>
          <div className="mono dim" style={{ marginBottom: 12 }}>
            started {fmtDateTime(r.started_at)} · exit {r.exit_code ?? '-'} · score {r.report_score ?? '-'}
          </div>
          <AgentText label="Agent output" text={(r.output_text || '(none)').slice(0, 8000)} copy />
          {r.report_text ? <AgentText label="Report" text={r.report_text.slice(0, 8000)} /> : null}
        </>
      ) : (
        <pre>Loading…</pre>
      )}
    </Shell>
  )
}
