import { useState } from 'react'
import { api } from '../api'
import type { GraphData, ProjectInfo, ProjectsData } from '../types'
import Pill from './Pill'

const PALETTE = ['#6ea8ff', '#4cc9ff', '#35d99a', '#ffd479', '#ff9c9c', '#b7a6ff', '#f5a65b', '#7ee0d2', '#e8b4d8']

function slugify(label: string): string {
  return label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '')
}

const ACTION_DONE: Record<string, string> = {
  enable: 'enabled',
  disable: 'disabled',
  hide: 'archived',
  unhide: 'unarchived',
}

type ProjJob = GraphData['jobs'][number]

/**
 * Configure page = project administration (deliberately NOT a second job
 * list — everyday tasks live in Tasks). Here: the project registry with
 * auto-file prefixes and counts, project creation, bulk Shutdown per
 * project, a jump-to-filtered-Tasks button, plus two short queues:
 * jobs that only landed in a derived (by-name) bucket, and jobs with a
 * manual override. Queue rows carry a project dropdown and individual
 * Enable/Disable/Archive buttons. There is no bulk enable.
 */
export default function ProjectsView({
  graph,
  projectsData,
  onChanged,
  onToast,
  onProjectAction,
  onViewProject,
  onOpenJobId,
}: {
  graph: GraphData | null
  projectsData: ProjectsData | null
  onChanged: () => void
  onToast: (m: string) => void
  onProjectAction: (action: 'shutdown' | 'enable', project: ProjectInfo) => void
  onViewProject: (projectId: string) => void
  onOpenJobId: (id: number) => void
}) {
  const [busyName, setBusyName] = useState('')
  const [busyProject, setBusyProject] = useState('')
  const [showCreate, setShowCreate] = useState(false)
  const [npLabel, setNpLabel] = useState('')
  const [npId, setNpId] = useState('')
  const [npPrefixes, setNpPrefixes] = useState('')
  const [npColor, setNpColor] = useState('')
  const [creating, setCreating] = useState(false)

  if (!graph || !projectsData) {
    return (
      <section className="view on">
        <div className="card empty dim">Loading projects…</div>
      </section>
    )
  }

  const assignment = new Map(
    Object.entries(projectsData.assignment).map(([k, v]) => [Number(k), v] as const),
  )
  const registry = projectsData.projects.filter((p) => !p.derived && !p.archived)
  const activeProjects = projectsData.projects.filter((p) => !p.archived)
  const archivedProjects = projectsData.projects.filter((p) => p.archived)
  const derivedIds = new Set(projectsData.projects.filter((p) => p.derived).map((p) => p.id))
  const byName = (a: ProjJob, b: ProjJob) => a.name.localeCompare(b.name)
  const derivedJobs = graph.jobs.filter((j) => derivedIds.has(assignment.get(j.id) ?? '')).sort(byName)
  const overrideJobs = graph.jobs
    .filter((j) => projectsData.overrides[j.name])
    .sort(byName)
  const labelOf = (id?: string) => projectsData.projects.find((p) => p.id === id)?.label ?? id ?? '—'

  async function changeProject(jobName: string, value: string) {
    setBusyName(jobName)
    try {
      const r = await api.assignProject(jobName, value || null)
      if (r.ok) {
        const label = registry.find((p) => p.id === value)?.label
        onToast(value ? `${jobName} → ${label ?? value}` : `${jobName} → auto (name rule)`)
        onChanged()
      } else {
        onToast(r.error || 'Assignment failed')
      }
    } catch {
      onToast('Assignment failed')
    } finally {
      setBusyName('')
    }
  }

  async function jobAct(jobName: string, action: 'enable' | 'disable' | 'hide' | 'unhide') {
    setBusyName(jobName)
    try {
      const r = await api.jobAction(jobName, action)
      if (r.ok) {
        onToast(`${jobName} ${ACTION_DONE[action]}`)
        onChanged()
      } else {
        onToast(r.error || 'Action failed')
      }
    } catch {
      onToast('Action failed')
    } finally {
      setBusyName('')
    }
  }

  async function setArchived(p: ProjectInfo, archived: boolean) {
    setBusyProject(p.id)
    try {
      const r = await api.setProjectArchived(p.id, archived)
      if (r.ok) {
        onToast(
          archived
            ? p.derived
              ? `${p.label} promoted & archived — jobs untouched`
              : `${p.label} archived — jobs untouched`
            : `${p.label} unarchived`,
        )
        onChanged()
      } else {
        onToast(r.error || 'Failed')
      }
    } catch {
      onToast('Failed')
    } finally {
      setBusyProject('')
    }
  }

  async function createProject() {
    const label = npLabel.trim()
    if (!label) {
      onToast('Project label required')
      return
    }
    setCreating(true)
    try {
      const r = await api.createProject({
        label,
        id: npId.trim() || undefined,
        color: npColor || undefined,
        prefixes: npPrefixes.split(',').map((s) => s.trim()).filter(Boolean),
      })
      if (r.ok && r.project) {
        onToast(`Project ${r.project.label} created`)
        setNpLabel('')
        setNpId('')
        setNpPrefixes('')
        setNpColor('')
        setShowCreate(false)
        onChanged()
      } else {
        onToast(r.error || 'Create failed')
      }
    } catch {
      onToast('Create failed')
    } finally {
      setCreating(false)
    }
  }

  const effectiveId = npId.trim().toLowerCase() || slugify(npLabel)

  function jobRow(j: ProjJob, autoLabel: string, showActions: boolean) {
    const override = projectsData!.overrides[j.name] ?? ''
    const busy = busyName === j.name
    return (
      <div className="proj-row" key={j.id}>
        <button
          type="button"
          className="linklike tl-label"
          title={j.name}
          onClick={() => onOpenJobId(j.id)}
        >
          {j.name}
        </button>
        <span className="dim mono proj-meta">
          {j.backend === 'codex' ? 'Codex' : j.backend === 'agy' ? 'agy' : 'OpenCode'} · {j.schedule}
        </span>
        {j.status === 'running' ? (
          <Pill status="running" />
        ) : j.archived ? (
          <Pill status="archived" />
        ) : j.status === 'done' ? (
          <Pill status="done" />
        ) : j.enabled ? (
          <Pill status="pending" />
        ) : (
          <Pill status="disabled" />
        )}
        <span className="proj-actions">
          {showActions &&
            j.status !== 'running' &&
            (j.archived ? (
              <button
                type="button"
                className="rowact"
                disabled={busy}
                onClick={() => jobAct(j.name, 'unhide')}
              >
                Unarchive
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className="rowact"
                  disabled={busy}
                  onClick={() => jobAct(j.name, j.enabled ? 'disable' : 'enable')}
                >
                  {j.enabled ? 'Disable' : 'Enable'}
                </button>
                <button
                  type="button"
                  className="rowact danger-hover"
                  disabled={busy}
                  onClick={() => jobAct(j.name, 'hide')}
                >
                  Archive
                </button>
              </>
            ))}
        </span>
        <select
          value={override}
          disabled={busy}
          aria-label={`Project for ${j.name}`}
          onChange={(e) => changeProject(j.name, e.target.value)}
        >
          <option value="">Auto → {autoLabel}</option>
          {registry.map((rp) => (
            <option key={rp.id} value={rp.id}>
              {rp.label}
            </option>
          ))}
        </select>
      </div>
    )
  }

  return (
    <section className="view on">
      <div className="loops-head">
        <h2 className="loops-title">Project settings</h2>
        <span className="dim mono">
          {activeProjects.length} projects · {graph.jobs.length} jobs ·{' '}
          {derivedJobs.length} need a decision · {overrideJobs.length} manual overrides
          {archivedProjects.length > 0 ? ` · ${archivedProjects.length} archived` : ''}
        </span>
        <span style={{ flex: 1 }} />
        <button type="button" className="primary" onClick={() => setShowCreate((v) => !v)}>
          ＋ New project
        </button>
      </div>
      <p className="dim cfg-sub">
        Projects file jobs automatically by name prefix, or by a manual override. Create
        projects and fix the few jobs in a derived bucket here — operating tasks (run, pause,
        delete) stays in <b>Tasks</b>.
      </p>
      {showCreate && (
        <div className="card create-project">
          <label>
            Label *
            <input
              type="text"
              value={npLabel}
              onChange={(e) => setNpLabel(e.target.value)}
              placeholder="LLM Chess"
              aria-label="New project label"
            />
          </label>
          <label>
            ID <span className="dim mono">({effectiveId || 'auto from label'})</span>
            <input
              type="text"
              value={npId}
              onChange={(e) => setNpId(e.target.value)}
              placeholder="auto"
              aria-label="New project id"
            />
          </label>
          <label>
            Prefixes <span className="dim">(comma-separated)</span>
            <input
              type="text"
              value={npPrefixes}
              onChange={(e) => setNpPrefixes(e.target.value)}
              placeholder="lmchess-"
              aria-label="New project prefixes"
            />
          </label>
          <label>
            Color
            <span className="cp-colors">
              <input
                type="color"
                value={npColor || '#6ea8ff'}
                onChange={(e) => setNpColor(e.target.value)}
                aria-label="New project color"
              />
              {PALETTE.map((c) => (
                <button
                  key={c}
                  type="button"
                  className={`swatch${npColor === c ? ' on' : ''}`}
                  style={{ background: c }}
                  aria-label={`Color ${c}`}
                  onClick={() => setNpColor(c)}
                />
              ))}
            </span>
          </label>
          <div className="cp-actions">
            <button type="button" className="primary" disabled={creating || !npLabel.trim()} onClick={createProject}>
              {creating ? 'Creating…' : 'Create project'}
            </button>
            <button type="button" disabled={creating} onClick={() => setShowCreate(false)}>
              Cancel
            </button>
          </div>
          <p className="dim" style={{ gridColumn: '1 / -1', margin: 0 }}>
            Prefixes auto-file matching job names (e.g. <span className="mono">lmchess-</span>{' '}
            catches <span className="mono">lmchess-hourly</span>). Leave empty to move jobs by
            hand with each row’s dropdown.
          </p>
        </div>
      )}

      <div className="card">
        <div className="table-scroll">
        <table>
          <thead>
            <tr>
              <th>Project</th>
              <th>ID</th>
              <th>Auto-file prefixes</th>
              <th>Jobs</th>
              <th>Enabled</th>
              <th>Running</th>
              <th>Archived</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {activeProjects.map((p) => (
              <tr key={p.id}>
                <td>
                  <span className="pw-dot" style={{ background: p.color, marginRight: 7 }} />
                  <b>{p.label}</b>
                  {p.derived && <span className="dim mono"> (by name)</span>}
                </td>
                <td className="mono">{p.id}</td>
                <td className="mono">
                  {(p.prefixes ?? []).length ? (p.prefixes ?? []).join('  ') : <span className="dim">—</span>}
                </td>
                <td className="mono">{p.jobs_count}</td>
                <td className="mono">{p.enabled_count}</td>
                <td className="mono">{p.running_count}</td>
                <td className="mono">{p.archived_count}</td>
                <td style={{ whiteSpace: 'nowrap' }}>
                  <button type="button" className="rowact" onClick={() => onViewProject(p.id)}>
                    View tasks
                  </button>{' '}
                  {p.enabled_count > 0 && (
                    <button
                      type="button"
                      className="rowact danger-hover"
                      onClick={() => onProjectAction('shutdown', p)}
                    >
                      Shutdown
                    </button>
                  )}{' '}
                  <button
                    type="button"
                    className="rowact danger-hover"
                    disabled={busyProject === p.id || p.enabled_count > 0}
                    title={
                      p.enabled_count > 0
                        ? 'Shutdown the project first'
                        : p.derived
                          ? 'Save as a project and archive it'
                          : 'Archive project'
                    }
                    onClick={() => setArchived(p, true)}
                  >
                    Archive
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        </div>
      </div>

      {archivedProjects.length > 0 && (
        <>
          <h3 className="cfg-h">Archived projects</h3>
          <p className="dim cfg-sub">
            Hidden from the project filter and assignment dropdowns. Their jobs keep their
            filing and state — archiving a project never touches a job.
          </p>
          <div className="card">
            <table>
              <thead>
                <tr>
                  <th>Project</th>
                  <th>ID</th>
                  <th>Jobs</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {archivedProjects.map((p) => (
                  <tr key={p.id} style={{ opacity: 0.55 }}>
                    <td>
                      <span className="pw-dot" style={{ background: p.color, marginRight: 7 }} />
                      <b>{p.label}</b>
                    </td>
                    <td className="mono">{p.id}</td>
                    <td className="mono">{p.jobs_count}</td>
                    <td>
                      <button
                        type="button"
                        className="rowact"
                        disabled={busyProject === p.id}
                        onClick={() => setArchived(p, false)}
                      >
                        Unarchive
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      <h3 className="cfg-h">Needs a project decision</h3>
      <p className="dim cfg-sub">
        These jobs only matched a derived bucket (first name segment) — file each into a real
        project, or leave it.
      </p>
      <div className="card proj-section">
        {derivedJobs.length ? (
          derivedJobs.map((j) => jobRow(j, labelOf(assignment.get(j.id)), true))
        ) : (
          <div className="empty dim">Every job is filed in a defined project.</div>
        )}
      </div>

      <h3 className="cfg-h">Manual overrides</h3>
      <p className="dim cfg-sub">
        Jobs pinned to a project regardless of name rules. Pick “Auto” to go back to the name
        rule.
      </p>
      <div className="card proj-section">
        {overrideJobs.length ? (
          overrideJobs.map((j) => jobRow(j, 'name rule', false))
        ) : (
          <div className="empty dim">No manual overrides — all jobs follow name rules.</div>
        )}
      </div>
    </section>
  )
}
