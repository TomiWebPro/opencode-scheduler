// Workflow grouping/state helpers for the Loops view.
// Improved port of the Codex-built console logic (console_assets/app.js
// linkedWorkflows/state): cycles come from the server (graph-api loops),
// remaining links are grouped into connected chains.
import { isCronSchedule, isIntervalSchedule } from './cron'
import type { GraphData, GraphJob, GraphLink } from './types'

export interface Workflow {
  key: string
  label: string
  members: number[]
  cycle: boolean
  kind: 'relay' | 'chain' | 'cron'
  /** Repeating schedule for a cron/interval loop (single unlinked job). */
  schedule?: string
  active: boolean
  /** Loop power: ON = armed (any node running, or every node enabled),
   *  OFF = no node enabled, PARTIAL = some nodes enabled, some paused. */
  power: 'ON' | 'OFF' | 'PARTIAL'
  armed: number
  total: number
}

export function graphById(graph: GraphData): Map<number, GraphJob> {
  return new Map(graph.jobs.map((j) => [j.id, j]))
}

export function jobStateLabel(job: GraphJob, now: number, linked: boolean): string {
  if (job.status === 'running') return 'Running'
  if (job.archived) return 'Archived'
  if (job.status === 'done') return linked ? 'Waiting' : 'Done'
  if (!job.enabled) return 'Paused'
  if (job.schedule === '@once' && linked && (job.next_run_at ?? 0) > now + 31536000) return 'Waiting'
  return (job.next_run_at ?? Infinity) <= now ? 'Due' : 'Scheduled'
}

function workflowLabel(names: string[]): string {
  if (names.length === 1) return names[0]
  const parts = names[0].split('-')
  while (parts.length > 1 && !names.every((n) => n.startsWith(parts.join('-') + '-'))) parts.pop()
  return names.every((n) => n.startsWith(parts[0] + '-')) ? parts.join(' ') : names[0]
}

export function linkedWorkflows(graph: GraphData): Workflow[] {
  const byId = graphById(graph)
  const linked = new Set(graph.links.flatMap((l) => [l.parent_id, l.child_id]))
  const cycleMembers = new Set(graph.loops.flat())
  const groups: { members: number[]; cycle: boolean; kind: Workflow['kind']; schedule?: string }[] = graph.loops.map((members) => ({
    members: [...members].sort((a, b) => a - b),
    cycle: true,
    kind: 'relay',
  }))
  const neighbors = new Map<number, number[]>()
  for (const { parent_id: p, child_id: c } of graph.links) {
    if (cycleMembers.has(p) || cycleMembers.has(c)) continue
    if (!neighbors.has(p)) neighbors.set(p, [])
    if (!neighbors.has(c)) neighbors.set(c, [])
    neighbors.get(p)!.push(c)
    neighbors.get(c)!.push(p)
  }
  const explored = new Set<number>()
  for (const start of neighbors.keys()) {
    if (explored.has(start)) continue
    const queue = [start]
    const members: number[] = []
    while (queue.length) {
      const id = queue.pop()!
      if (explored.has(id)) continue
      explored.add(id)
      members.push(id)
      queue.push(...neighbors.get(id)!)
    }
    groups.push({ members: members.sort((a, b) => a - b), cycle: false, kind: 'chain' })
  }
  // Standalone repeating jobs are implicit 1-node loops: job → schedule → job.
  // They have no job_links rows, so the graph sidecar's cycles cannot see them.
  for (const job of graph.jobs) {
    if (linked.has(job.id) || job.archived) continue
    if (!isCronSchedule(job.schedule) && !isIntervalSchedule(job.schedule)) continue
    groups.push({ members: [job.id], cycle: false, kind: 'cron', schedule: job.schedule })
  }
  const workflows = groups.map((group) => {
    const names = group.members.map((id) => byId.get(id)?.name ?? `#${id}`)
    const active = group.members.some((id) => {
      const job = byId.get(id)
      return job ? ['Running', 'Scheduled', 'Due'].includes(jobStateLabel(job, graph.now, linked.has(id))) : false
    })
    const armed = group.members.filter((id) => {
      const job = byId.get(id)
      return !!job && !!job.enabled && !job.archived
    }).length
    const anyRunning = group.members.some((id) => byId.get(id)?.status === 'running')
    // Relay loops deliberately arm one node at a time, so any armed/running
    // node means the loop is ON. Chains still report PARTIAL when some nodes
    // are disabled; cron loops are ON whenever their job is enabled/running.
    const power: Workflow['power'] =
      group.kind === 'relay' || group.kind === 'cron'
        ? anyRunning || armed > 0
          ? 'ON'
          : 'OFF'
        : anyRunning || armed === group.members.length
          ? 'ON'
          : armed === 0
            ? 'OFF'
            : 'PARTIAL'
    return {
      ...group,
      key: group.members.join('-'),
      label: workflowLabel(names),
      active,
      power,
      armed,
      total: group.members.length,
    }
  })
  const labels = workflows.map((w) => w.label)
  for (const [i, w] of workflows.entries()) {
    if (labels.some((l, other) => other !== i && l === w.label)) {
      w.label = byId.get(w.members[0])?.name ?? w.label
    }
  }
  return workflows.sort((a, b) => Number(b.active) - Number(a.active) || a.label.localeCompare(b.label))
}

export function edgesWithin(links: GraphLink[], members: number[]): GraphLink[] {
  const set = new Set(members)
  return links.filter((l) => set.has(l.parent_id) && set.has(l.child_id))
}

/** If the group is one simple cycle, return nodes in execution order. */
export function simpleCycleOrder(members: number[], edges: GraphLink[]): number[] | null {
  const next = new Map<number, number>()
  const indeg = new Map<number, number>(members.map((id) => [id, 0]))
  for (const e of edges) {
    if (next.has(e.parent_id)) return null
    next.set(e.parent_id, e.child_id)
    indeg.set(e.child_id, (indeg.get(e.child_id) ?? 0) + 1)
  }
  if ([...indeg.values()].some((d) => d !== 1) || next.size !== members.length) return null
  const order: number[] = []
  let cur: number | undefined = members[0]
  while (cur !== undefined && !order.includes(cur)) {
    order.push(cur)
    cur = next.get(cur)
  }
  return order.length === members.length && cur === members[0] ? order : null
}

/** If the group is one simple chain, return nodes in execution order. */
export function simpleChainOrder(members: number[], edges: GraphLink[]): number[] | null {
  const next = new Map<number, number>()
  const indeg = new Map<number, number>(members.map((id) => [id, 0]))
  for (const e of edges) {
    if (next.has(e.parent_id)) return null
    next.set(e.parent_id, e.child_id)
    indeg.set(e.child_id, (indeg.get(e.child_id) ?? 0) + 1)
  }
  const heads = members.filter((id) => indeg.get(id) === 0)
  if (heads.length !== 1) return null
  const order: number[] = []
  let cur: number | undefined = heads[0]
  while (cur !== undefined && !order.includes(cur)) {
    order.push(cur)
    cur = next.get(cur)
  }
  return order.length === members.length ? order : null
}

/** Project filter for workflows: every member must belong to the project. */
export function workflowInProject(
  w: Workflow,
  assignment: Map<number, string>,
  projectId: string,
): boolean {
  return w.members.every((id) => assignment.get(id) === projectId)
}
