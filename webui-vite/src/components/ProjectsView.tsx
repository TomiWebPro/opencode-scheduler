import { useState } from 'react'
import { api } from '../api'
import type { GraphData, ProjectInfo, ProjectsData } from '../types'
import Pill from './Pill'

/**
 * Projects page: every job grouped by its (backend-resolved) project, with
 * a per-job project dropdown. Changing it writes an override to the
 * sidecar registry (projects.json) and saves immediately.
 */
export default function ProjectsView({
  graph,
  projectsData,
  selProject,
  onChanged,
  onToast,
  onProjectAction,
  onOpenJobId,
}: {
  graph: GraphData | null
  projectsData: ProjectsData | null
  selProject?: string
  onChanged: () => void
  onToast: (m: string) => void
  onProjectAction: (action: 'shutdown' | 'enable', project: ProjectInfo) => void
  onOpenJobId: (id: number) => void
}) {
  const [query, setQuery] = useState('')
  const [busyName, setBusyName] = useState('')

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
  const registry = projectsData.projects.filter((p) => !p.derived)
  const q = query.trim().toLowerCase()
  const sections = projectsData.projects
    .filter((p) => !selProject || p.id === selProject)
    .map((p) => ({
      project: p,
      jobs: graph.jobs
        .filter((j) => assignment.get(j.id) === p.id && (!q || j.name.toLowerCase().includes(q)))
        .sort((a, b) => a.name.localeCompare(b.name)),
    }))
    .filter((s) => s.jobs.length > 0)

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

  return (
    <section className="view on">
      <div className="loops-head">
        <h2 className="loops-title">Projects</h2>
        <span className="dim mono">
          {projectsData.projects.length} projects · {graph.jobs.length} jobs
        </span>
      </div>
      <div className="time-tools">
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Filter jobs by name"
          aria-label="Filter jobs by name"
        />
      </div>
      {sections.length ? (
        sections.map(({ project: p, jobs }) => (
          <div className="card proj-section" key={p.id}>
            <div className="proj-head">
              <span className="pw-dot" style={{ background: p.color }} />
              <h3>{p.label}</h3>
              {p.derived && <span className="dim mono">(by name)</span>}
              <span className="dim mono proj-counts">
                {p.jobs_count} jobs · {p.enabled_count} enabled · {p.running_count} running
              </span>
              <span style={{ flex: 1 }} />
              {p.enabled_count > 0 ? (
                <button className="danger-btn" onClick={() => onProjectAction('shutdown', p)}>
                  Shutdown
                </button>
              ) : (
                <button onClick={() => onProjectAction('enable', p)}>Enable</button>
              )}
            </div>
            {jobs.map((j) => {
              const override = projectsData.overrides[j.name] ?? ''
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
                    {j.backend === 'codex' ? 'Codex' : 'OpenCode'} · {j.schedule}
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
                  <select
                    value={override}
                    disabled={busyName === j.name}
                    aria-label={`Project for ${j.name}`}
                    onChange={(e) => changeProject(j.name, e.target.value)}
                  >
                    <option value="">Auto → {p.label}</option>
                    {registry.map((rp) => (
                      <option key={rp.id} value={rp.id}>
                        {rp.label}
                      </option>
                    ))}
                  </select>
                </div>
              )
            })}
          </div>
        ))
      ) : (
        <div className="card empty dim">No jobs match.</div>
      )}
    </section>
  )
}
