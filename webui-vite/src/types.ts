// Mirrors the JSON returned by webui.py (see /api/* handlers there).
export interface LastResult {
  status?: string
  exit_code: number | null
  duration_s: number | null
  finished_at?: number | string | null
}

export interface Job {
  id: number
  name: string
  prompt?: string
  check_prompt?: string | null
  dir?: string
  schedule: string
  backend: string
  model?: string | null
  auto_approve?: number | boolean
  timeout_s?: number
  enabled: number | boolean
  archived?: number | boolean
  status: string
  running?: boolean
  next_run_at?: number | null
  next_in?: string | null
  last_run_at?: number | null
  last_ago?: string | null
  last_result?: LastResult | null
  deferred_since?: number | null
  deferred_reason?: string | null
  deferred_workers?: number | null
  deferred_busy?: number | null
}

export interface Run {
  id: number
  job_id: number
  job_name?: string
  job_backend?: string | null
  job_model?: string | null
  started_at: number
  finished_at?: number | null
  duration_s: number | null
  exit_code: number | null
  status: string
  check_passed?: number | null
  report_score?: number | null
  output_text?: string | null
  report_text?: string | null
}

export interface AgentRow {
  job: string
  run_id: number
  phase: string
  elapsed_s: number
  remaining_s: number
  pid: number | null
  pcpu?: number | string | null
  mem_kb?: number | null
  log_path?: string | null
  agent?: string | null
  model?: string | number | null
}

export interface AgentsData {
  counts?: { total?: number; main?: number; check?: number; report?: number }
  agents?: AgentRow[]
  daemon?: { pid: number } | null
  error?: string
}

export interface JournalEntry {
  time?: string
  ts?: number | string
  event: string
  [key: string]: unknown
}

export type View = 'jobs' | 'loops' | 'time' | 'projects' | 'agents' | 'runs' | 'journal'

// From the read-only graph sidecar (graph-api.py): jobs + chain links + relay loops.
export interface GraphJob {
  id: number
  name: string
  dir?: string | null
  schedule: string
  backend: string
  model?: string | null
  auto_approve?: number | boolean
  timeout_s?: number
  enabled: number | boolean
  archived?: number | boolean
  status: string
  last_run_at?: number | null
  next_run_at?: number | null
  prompt?: string | null
  check_prompt?: string | null
}

export interface GraphLink {
  parent_id: number
  child_id: number
  on_status: string
}

export interface GraphData {
  now: number
  jobs: GraphJob[]
  links: GraphLink[]
  loops: number[][]
}

// From the graph sidecar /api/timeline: recent runs for the Time portal.
export interface TimelineRun {
  id: number
  job_id: number
  job_name: string
  started_at: number
  finished_at?: number | null
  duration_s?: number | null
  exit_code?: number | null
  status: string
  check_passed?: number | null
  report_score?: number | null
  count?: number
}

export interface TimelineData {
  now: number
  window_s?: number
  raw_count?: number
  truncated?: boolean
  runs: TimelineRun[]
}

export interface ModelsData {
  models: string[]
  default_opencode?: string | null
  count?: number
}

export interface ConfigureBody {
  name: string
  backend?: string
  /** '' / omitted handling: empty string means "backend default" (clear override). */
  model?: string
  timeout?: number
  prompt?: string
}

export interface ConfigureResult {
  ok?: boolean
  out?: string
  error?: string
}

export interface ProjectInfo {
  id: string
  label: string
  color: string
  prefixes?: string[]
  derived?: boolean
  archived?: boolean
  jobs_count: number
  enabled_count: number
  running_count: number
  archived_count: number
}

export interface ProjectsData {
  projects: ProjectInfo[]
  assignment: Record<string, string>
  overrides: Record<string, string>
}

export interface ProjectActionResult {
  ok?: boolean
  project?: string
  action?: string
  changed?: string[]
  already?: number
  skipped_done?: number
  running_now?: string[]
  failed?: { name: string; out: string }[]
  error?: string
}

export interface CreateProjectBody {
  label: string
  id?: string
  color?: string
  prefixes?: string[]
}

export interface CreateProjectResult {
  ok?: boolean
  project?: { id: string; label: string; color: string; prefixes?: string[] }
  error?: string
}

export interface JobActionResult {
  ok?: boolean
  name?: string
  action?: string
  error?: string
}

export interface LoopPowerBody {
  state: 'on' | 'off'
  members: number[]
  roots: number[]
  kind: 'relay' | 'chain' | 'cron'
}

export interface LoopPowerResult {
  ok?: boolean
  state?: string
  enabled?: string[]
  disabled?: string[]
  parked?: string[]
  started?: string[]
  running_now?: string[]
  skipped_archived?: string[]
  failed?: { name: string; out: string }[]
  error?: string
}

export interface DeferredJob {
  id: number
  name: string
  deferred_since: number | null
  waiting_s: number
  reason: string
  reason_text: string
  workers: number
  busy: number
  next_run_at?: number | null
  inferred?: boolean
}

export interface DaemonInfo {
  now?: number
  running?: boolean
  pid?: number | null
  poll_s: number
  cli_workers?: number | null
  setting_workers?: number | null
  workers: number
  busy: number
  free: number
  deferred_count: number
  deferred: DeferredJob[]
  stagger_s?: number
  min_workers?: number
  max_workers?: number
  daemon_stale?: boolean
  ok?: boolean
  out?: string
  error?: string
}
export type ScheduleKind = 'cron' | 'every' | 'once'

export interface AddJobBody {
  name: string
  prompt: string
  backend: string
  dir: string
  model: string
  kind: ScheduleKind | 'cron'
  schedule?: string
  every?: string
  auto: boolean
  timeout: number
  check_prompt: string
}
