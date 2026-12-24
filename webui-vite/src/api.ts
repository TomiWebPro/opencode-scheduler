// Fast HTTP client for webui.py (8788) and graph-api.py (8790).
// Supports ETag / 304 Not Modified conditional GETs, lightweight `?lite=1`
// polling payloads, and localStorage snapshots for instant first paint.
import type {
  AddJobBody,
  AgentsData,
  ConfigureBody,
  ConfigureResult,
  CreateProjectBody,
  CreateProjectResult,
  DaemonInfo,
  GraphData,
  Job,
  JobActionResult,
  JournalEntry,
  LoopPowerBody,
  LoopPowerResult,
  ModelsData,
  ProjectActionResult,
  ProjectsData,
  Run,
  TimelineData,
} from './types'

export interface CachedResponse<T> {
  data: T
  changed: boolean
  ms: number
}

const etagMap = new Map<string, string>()
const dataMap = new Map<string, unknown>()

async function getJson<T>(path: string): Promise<T> {
  const r = await fetch('/api/' + path)
  return (await r.json()) as T
}

async function getCached<T>(path: string): Promise<CachedResponse<T>> {
  const t0 = performance.now()
  const prevEtag = etagMap.get(path)
  const headers: Record<string, string> = {}
  if (prevEtag && dataMap.has(path)) headers['If-None-Match'] = prevEtag
  const r = await fetch('/api/' + path, { headers })
  const ms = Math.round(performance.now() - t0)
  if (r.status === 304 && dataMap.has(path)) {
    return { data: dataMap.get(path) as T, changed: false, ms }
  }
  const data = (await r.json()) as T
  const etag = r.headers.get('ETag')
  if (etag) etagMap.set(path, etag)
  dataMap.set(path, data)
  return { data, changed: true, ms }
}

async function postJson<T>(path: string, body: unknown): Promise<T> {
  const r = await fetch('/api/' + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  return (await r.json()) as T
}

const CACHE_PREFIX = 'sc_v2_'

export function readSnapshot<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(CACHE_PREFIX + key)
    return raw ? (JSON.parse(raw) as T) : null
  } catch {
    return null
  }
}

export function writeSnapshot(key: string, value: unknown): void {
  try {
    localStorage.setItem(CACHE_PREFIX + key, JSON.stringify(value))
  } catch {
    // quota or disabled storage
  }
}

export function clearEtags(): void {
  etagMap.clear()
}

export const api = {
  jobs: () => getJson<{ jobs: Job[]; now: number }>('jobs?all=1&lite=1'),
  jobsCached: () => getCached<{ jobs: Job[]; now: number }>('jobs?all=1&lite=1'),
  job: (id: number) => getJson<Job>(`job?id=${id}`),
  runs: (jobId?: number) => getJson<{ runs: Run[] }>(jobId ? `runs?job_id=${jobId}` : 'runs'),
  runsCached: () => getCached<{ runs: Run[] }>('runs'),
  report: (id: number) => getJson<Run>(`report?id=${id}`),
  journal: () => getJson<{ entries: JournalEntry[] }>('journal'),
  journalCached: () => getCached<{ entries: JournalEntry[] }>('journal'),
  agents: () => getJson<AgentsData>('agents'),
  agentsCached: () => getCached<AgentsData>('agents'),
  // Proxied to the read-only graph sidecar (8790), not webui.py.
  graph: () => getJson<GraphData>('graph?lite=1'),
  graphCached: () => getCached<GraphData>('graph?lite=1'),
  timeline: () => getJson<TimelineData>('timeline'),
  timelineCached: () => getCached<TimelineData>('timeline'),
  models: () => getJson<ModelsData>('models'),
  configure: (body: ConfigureBody) => postJson<ConfigureResult>('configure', body),
  projects: () => getJson<ProjectsData>('projects'),
  projectsCached: () => getCached<ProjectsData>('projects'),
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
  daemonCached: () => getCached<DaemonInfo>('daemon'),
  setWorkers: (workers: number) => postJson<DaemonInfo>('daemon/workers', { workers }),
  add: (body: AddJobBody) => postJson<{ ok: boolean; out: string }>('add', body),
  act: (name: string, action: 'enable' | 'disable' | 'remove' | 'run-now') =>
    postJson<{ ok: boolean; out: string }>(`jobs/${encodeURIComponent(name)}/${action}`, { name }),
}
