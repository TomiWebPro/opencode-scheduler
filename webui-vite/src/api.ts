// Thin client for the existing webui.py API. No scheduler core code is imported
// or modified by this frontend; it only talks HTTP to /api/* (proxied in dev).
import type { AddJobBody, AgentsData, ConfigureBody, ConfigureResult, CreateProjectBody, CreateProjectResult, DaemonInfo, GraphData, Job, JobActionResult, JournalEntry, LoopPowerBody, LoopPowerResult, ModelsData, ProjectActionResult, ProjectsData, Run, TimelineData } from './types'

async function getJson<T>(path: string): Promise<T> {
  const r = await fetch('/api/' + path)
  return (await r.json()) as T
}

async function postJson<T>(path: string, body: unknown): Promise<T> {
  const r = await fetch('/api/' + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  return (await r.json()) as T
}

export const api = {
  jobs: () => getJson<{ jobs: Job[]; now: number }>('jobs?all=1'),
  runs: (jobId?: number) =>
    getJson<{ runs: Run[] }>(jobId ? `runs?job_id=${jobId}` : 'runs'),
  report: (id: number) => getJson<Run>(`report?id=${id}`),
  journal: () => getJson<{ entries: JournalEntry[] }>('journal'),
  agents: () => getJson<AgentsData>('agents'),
  // Proxied to the read-only graph sidecar (8790), not webui.py.
  graph: () => getJson<GraphData>('graph'),
  timeline: () => getJson<TimelineData>('timeline'),
  models: () => getJson<ModelsData>('models'),
  configure: (body: ConfigureBody) => postJson<ConfigureResult>('configure', body),
  projects: () => getJson<ProjectsData>('projects'),
  projectAction: (action: 'shutdown' | 'enable', project: string) =>
    postJson<ProjectActionResult>(`projects/${action}`, { project }),
  assignProject: (name: string, project: string | null) =>
    postJson<{ ok?: boolean; error?: string }>('projects/assign', { name, project }),
  createProject: (body: CreateProjectBody) => postJson<CreateProjectResult>('projects/create', body),
  setProjectArchived: (project: string, archived: boolean) =>
    postJson<{ ok?: boolean; project?: string; archived?: boolean; error?: string }>(
      'projects/archive',
      { project, archived },
    ),
  jobAction: (name: string, action: 'enable' | 'disable' | 'hide' | 'unhide') =>
    postJson<JobActionResult>('jobs/action', { name, action }),
  loopPower: (body: LoopPowerBody) => postJson<LoopPowerResult>('loops/power', body),
  daemon: () => getJson<DaemonInfo>('daemon'),
  setWorkers: (workers: number) => postJson<DaemonInfo>('daemon/workers', { workers }),
  add: (body: AddJobBody) => postJson<{ ok: boolean; out: string }>('add', body),
  act: (name: string, action: 'enable' | 'disable' | 'remove' | 'run-now') =>
    postJson<{ ok: boolean; out: string }>(
      `jobs/${encodeURIComponent(name)}/${action}`,
      { name },
    ),
}
