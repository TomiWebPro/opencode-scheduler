import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { api } from '../api'
import type { GraphData, GraphJob, GraphLink } from '../types'
import {
  edgesWithin,
  graphById,
  jobStateLabel,
  linkedWorkflows,
  simpleChainOrder,
  simpleCycleOrder,
  type Workflow,
} from '../loops'
import { fmtDateTime } from '../utils'
import { isCronSchedule } from '../cron'

const EDGE_COLORS: Record<string, string> = {
  SUCCESS: 'var(--ok)',
  FAILURE: 'var(--err)',
  ALWAYS: 'var(--acc)',
}
const edgeColor = (on: string) => EDGE_COLORS[on] ?? 'var(--dim)'

function workflowKindLabel(w: Workflow, byId: Map<number, GraphJob>): string {
  if (w.kind === 'relay') return 'Relay loop'
  if (w.kind === 'chain') return 'Chain'
  const job = byId.get(w.members[0])
  return job && isCronSchedule(job.schedule) ? 'Cron loop' : 'Interval loop'
}

function workflowKindShort(w: Workflow): string {
  if (w.kind === 'relay') return 'Relay'
  if (w.kind === 'chain') return 'Chain'
  return w.schedule && isCronSchedule(w.schedule) ? 'Cron' : 'Interval'
}

function nodeTriggerLabel(job: GraphJob, linked: Set<number>): string {
  // Linked @once jobs are fired by the previous node's handoff, not a clock.
  return linked.has(job.id) && job.schedule === '@once' ? 'handoff' : job.schedule
}

function NodeCard({
  job,
  state,
  onOpen,
  style,
  scheduleLabel,
}: {
  job: GraphJob
  state: string
  onOpen: (id: number) => void
  style?: React.CSSProperties
  scheduleLabel?: string
}) {
  const trigger = scheduleLabel ?? job.schedule
  return (
    <button
      type="button"
      className={`node-card st-${state.toLowerCase()}`}
      style={style}
      title={`${job.name} · trigger: ${trigger}${job.schedule !== trigger ? ` (${job.schedule})` : ''}`}
      onClick={() => onOpen(job.id)}
    >
      <span className="node-name">{job.name}</span>
      <span className="node-meta">
        <span className={`node-state st-${state.toLowerCase()}`}>{state}</span>
        <span className="node-sched mono">{trigger}</span>
      </span>
    </button>
  )
}

function ArrowDefs({ edges }: { edges: GraphLink[] }) {
  const seen = new Map<string, string>()
  for (const e of edges) seen.set(e.on_status, edgeColor(e.on_status))
  return (
    <defs>
      {[...seen.entries()].map(([on, color]) => (
        <marker
          key={on}
          id={`arrow-${on}`}
          viewBox="0 0 10 10"
          refX="8"
          refY="5"
          markerWidth="7"
          markerHeight="7"
          orient="auto-start-reverse"
        >
          <path d="M 0 1 L 9 5 L 0 9 z" fill={color} />
        </marker>
      ))}
    </defs>
  )
}

/** True circular diagram for relay loops: nodes on a ring, curved arrows. */
function RingDiagram({
  order,
  edges,
  byId,
  linked,
  now,
  label,
  onOpen,
}: {
  order: number[]
  edges: GraphLink[]
  byId: Map<number, GraphJob>
  linked: Set<number>
  now: number
  label: string
  onOpen: (id: number) => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ w: 860, h: 420 })
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const update = () => setSize({ w: el.clientWidth, h: el.clientHeight })
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  const { w, h } = size
  const cx = w / 2
  const cy = h / 2
  const rx = Math.max(80, w / 2 - 118)
  const ry = Math.max(70, h / 2 - 88)
  const pos = new Map<number, { x: number; y: number }>()
  order.forEach((id, i) => {
    const a = -Math.PI / 2 + (i * 2 * Math.PI) / order.length
    pos.set(id, { x: cx + rx * Math.cos(a), y: cy + ry * Math.sin(a) })
  })
  const trim = (from: { x: number; y: number }, to: { x: number; y: number }, d: number) => {
    const dx = to.x - from.x
    const dy = to.y - from.y
    const len = Math.hypot(dx, dy) || 1
    return { x: from.x + (dx / len) * d, y: from.y + (dy / len) * d }
  }
  return (
    <div className="loop-stage" ref={ref}>
      <svg className="loop-svg" viewBox={`0 0 ${w} ${h}`} width={w} height={h} aria-hidden="true">
        <ArrowDefs edges={edges} />
        {order.map((id, i) => {
          const next = order[(i + 1) % order.length]
          const edge = edges.find((e) => e.parent_id === id && e.child_id === next)
          if (!edge) return null
          const a = pos.get(id)!
          const b = pos.get(next)!
          const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
          const ox = mid.x - cx
          const oy = mid.y - cy
          const olen = Math.hypot(ox, oy)
          let ctrl: { x: number; y: number }
          if (olen < 8) {
            // 2-node rings: midpoint is the centre, so bow the two directed
            // edges out to opposite sides instead of drawing them on top of
            // each other.
            const dx = b.x - a.x
            const dy = b.y - a.y
            const len = Math.hypot(dx, dy) || 1
            const bow = Math.min(260, Math.max(120, rx * 0.85))
            ctrl = { x: mid.x + (dy / len) * bow, y: mid.y - (dx / len) * bow }
          } else {
            ctrl = { x: mid.x + (ox / olen) * 34, y: mid.y + (oy / olen) * 34 }
          }
          const s = trim(a, ctrl, 96)
          const e2 = trim(b, ctrl, 104)
          const labelPos = { x: (mid.x + ctrl.x) / 2, y: (mid.y + ctrl.y) / 2 + 3 }
          return (
            <g key={`${id}-${next}`}>
              <path
                className={edge.on_status === 'FAILURE' ? undefined : 'flow-anim'}
                d={`M ${s.x} ${s.y} Q ${ctrl.x} ${ctrl.y} ${e2.x} ${e2.y}`}
                fill="none"
                stroke={edgeColor(edge.on_status)}
                strokeWidth={2.25}
                strokeDasharray={edge.on_status === 'FAILURE' ? '6 4' : '7 4'}
                markerEnd={`url(#arrow-${edge.on_status})`}
              />
              <text
                className="loop-edge-label"
                x={labelPos.x}
                y={labelPos.y}
                textAnchor="middle"
                fill={edgeColor(edge.on_status)}
              >
                {edge.on_status}
              </text>
            </g>
          )
        })}
      </svg>
      <div className="ring-center">
        <div className="ring-kind">Relay loop</div>
        <div className="ring-label">{label}</div>
        <div className="ring-sub dim">{order.length} jobs in cycle</div>
      </div>
      {order.map((id) => {
        const job = byId.get(id)
        const p = pos.get(id)!
        if (!job) return null
        return (
          <NodeCard
            key={id}
            job={job}
            state={jobStateLabel(job, now, linked.has(id))}
            onOpen={onOpen}
            style={{ left: p.x, top: p.y }}
            scheduleLabel={nodeTriggerLabel(job, linked)}
          />
        )
      })}
    </div>
  )
}

/** Horizontal step flow for simple chains. */
function FlowDiagram({
  order,
  edges,
  byId,
  linked,
  now,
  onOpen,
}: {
  order: number[]
  edges: GraphLink[]
  byId: Map<number, GraphJob>
  linked: Set<number>
  now: number
  onOpen: (id: number) => void
}) {
  return (
    <div className="flow-row">
      {order.map((id, i) => {
        const job = byId.get(id)
        if (!job) return null
        const next = order[i + 1]
        const edge = next ? edges.find((e) => e.parent_id === id && e.child_id === next) : undefined
        return (
          <span className="flow-step" key={id}>
            <NodeCard
              job={job}
              state={jobStateLabel(job, now, linked.has(id))}
              onOpen={onOpen}
              scheduleLabel={nodeTriggerLabel(job, linked)}
            />
            {i < order.length - 1 && (
              <span className="flow-arrow" style={edge ? { color: edgeColor(edge.on_status) } : undefined}>
                <span className="flow-arrow-glyph">→</span>
                {edge && <small>{edge.on_status}</small>}
              </span>
            )}
          </span>
        )
      })}
    </div>
  )
}

/** Layered columns + SVG bezier edges for branching/complex workflows. */
function LayeredDiagram({
  members,
  edges,
  byId,
  linked,
  now,
  onOpen,
}: {
  members: number[]
  edges: GraphLink[]
  byId: Map<number, GraphJob>
  linked: Set<number>
  now: number
  onOpen: (id: number) => void
}) {
  const columns = useMemo(() => {
    const incoming = new Map(members.map((id) => [id, 0]))
    const out = new Map<number, number[]>()
    for (const e of edges) {
      incoming.set(e.child_id, (incoming.get(e.child_id) ?? 0) + 1)
      if (!out.has(e.parent_id)) out.set(e.parent_id, [])
      out.get(e.parent_id)!.push(e.child_id)
    }
    const depth = new Map<number, number>()
    const queue: [number, number][] = members
      .filter((id) => incoming.get(id) === 0)
      .map((id) => [id, 0] as [number, number])
    for (let i = 0; i < queue.length; i++) {
      const [id, d] = queue[i]
      if (depth.has(id)) continue
      depth.set(id, d)
      for (const c of out.get(id) ?? []) queue.push([c, d + 1])
    }
    let guard = 0
    while (depth.size < members.length && guard++ < members.length + 2) {
      const maxD = Math.max(-1, ...depth.values())
      for (const id of members) {
        if (depth.has(id)) continue
        const parents = edges.filter((e) => e.child_id === id && depth.has(e.parent_id))
        depth.set(id, parents.length ? Math.max(...parents.map((e) => depth.get(e.parent_id)! + 1)) : maxD + 1)
      }
    }
    const cols: number[][] = []
    for (const id of members) {
      const d = depth.get(id) ?? 0
      if (!cols[d]) cols[d] = []
      cols[d].push(id)
    }
    return cols
  }, [members, edges])

  const containerRef = useRef<HTMLDivElement>(null)
  const nodeRefs = useRef(new Map<number, HTMLDivElement | null>())
  const [paths, setPaths] = useState<{ d: string; color: string; dashed: boolean; key: string }[]>([])

  useLayoutEffect(() => {
    const measure = () => {
      const box = containerRef.current
      if (!box) return
      const cr = box.getBoundingClientRect()
      const center = (id: number) => {
        const el = nodeRefs.current.get(id)
        if (!el) return null
        const r = el.getBoundingClientRect()
        return { left: r.left - cr.left, right: r.right - cr.left, y: r.top - cr.top + r.height / 2 }
      }
      const outPaths: typeof paths = []
      edges.forEach((e, i) => {
        const a = center(e.parent_id)
        const b = center(e.child_id)
        if (!a || !b) return
        const x1 = a.right
        const y1 = a.y
        const x2 = Math.max(0, b.left - 10)
        const y2 = b.y
        const back = x2 < x1 - 12
        const d = back
          ? `M ${x1} ${y1} C ${x1 + 26} ${y1 + 38}, ${x2} ${y2 + 52}, ${x2} ${y2}`
          : `M ${x1} ${y1} C ${x1 + 44} ${y1}, ${x2 - 44} ${y2}, ${x2} ${y2}`
        outPaths.push({ d, color: edgeColor(e.on_status), dashed: e.on_status === 'FAILURE' || back, key: `${e.parent_id}-${e.child_id}-${i}` })
      })
      setPaths(outPaths)
    }
    measure()
    const ro = new ResizeObserver(measure)
    if (containerRef.current) ro.observe(containerRef.current)
    return () => ro.disconnect()
  }, [columns, edges])

  return (
    <div className="layered" ref={containerRef}>
      <svg className="loop-svg layered-svg" aria-hidden="true" style={{ width: '100%', height: '100%' }}>
        <ArrowDefs edges={edges} />
        {paths.map((p) => {
          const e = edges[Number(p.key.split('-')[2])]
          return (
            <path
              key={p.key}
              d={p.d}
              fill="none"
              stroke={p.color}
              strokeWidth={2.25}
              strokeDasharray={p.dashed ? '6 4' : undefined}
              markerEnd={e ? `url(#arrow-${e.on_status})` : undefined}
            />
          )
        })}
      </svg>
      {columns.map((col, ci) => (
        <div className="layered-col" key={ci}>
          {col.map((id) => {
            const job = byId.get(id)
            if (!job) return null
            return (
              <div
                key={id}
                ref={(el) => {
                  nodeRefs.current.set(id, el)
                }}
              >
                <NodeCard
              job={job}
              state={jobStateLabel(job, now, linked.has(id))}
              onOpen={onOpen}
              scheduleLabel={nodeTriggerLabel(job, linked)}
            />
              </div>
            )
          })}
        </div>
      ))}
    </div>
  )
}

/** Self-loop diagram for a standalone repeating cron/interval job:
 *  job → schedule → back to job. */
function CronLoopDiagram({
  job,
  state,
  onOpen,
}: {
  job: GraphJob
  state: string
  onOpen: (id: number) => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ w: 860, h: 300 })
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const update = () => setSize({ w: el.clientWidth, h: el.clientHeight })
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  const { w, h } = size
  const cx = w / 2
  const cy = h / 2 + 20
  const color = EDGE_COLORS.ALWAYS
  const path = `M ${cx + 94} ${cy - 4} C ${cx + 250} ${cy + 6}, ${cx + 230} ${cy - 142}, ${cx} ${cy - 40}`
  const labelX = cx + 132
  const labelY = cy - 96
  return (
    <div className="loop-stage cron-stage" ref={ref}>
      <svg className="loop-svg" viewBox={`0 0 ${w} ${h}`} width={w} height={h} aria-hidden="true">
        <defs>
          <marker id="arrow-cron" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M 0 1 L 9 5 L 0 9 z" fill={color} />
          </marker>
        </defs>
        <path
          className={state === 'Paused' ? undefined : 'flow-anim'}
          d={path}
          fill="none"
          stroke={color}
          strokeWidth={2.25}
          strokeDasharray="7 4"
          markerEnd="url(#arrow-cron)"
        />
        <text className="loop-edge-label loop-cron-label" x={labelX} y={labelY} textAnchor="middle" fill={color}>
          {job.schedule}
        </text>
        <text className="loop-cron-sub" x={labelX} y={labelY + 15} textAnchor="middle" fill="var(--dim)">
          repeats
        </text>
      </svg>
      <NodeCard
        job={job}
        state={state}
        onOpen={onOpen}
        style={{ left: cx, top: cy }}
      />
    </div>
  )
}

export default function LoopsView({
  graph,
  onOpenJobId,
  projectId,
  assignment,
  onChanged,
  onToast,
}: {
  graph: GraphData | null
  onOpenJobId: (id: number) => void
  projectId?: string
  assignment?: Map<number, string>
  onChanged: () => void
  onToast: (m: string) => void
}) {
  const allWorkflows: Workflow[] = useMemo(() => (graph ? linkedWorkflows(graph) : []), [graph])
  const workflows = projectId
    ? allWorkflows.filter((w) => w.members.every((id) => assignment?.get(id) === projectId))
    : allWorkflows
  const [selected, setSelected] = useState('')
  const [confirmPower, setConfirmPower] = useState<'on' | 'off' | null>(null)
  const [powerBusy, setPowerBusy] = useState(false)
  useEffect(() => {
    if (workflows.length && !workflows.some((w) => w.key === selected)) setSelected(workflows[0].key)
  }, [workflows, selected])

  if (!graph) {
    return (
      <section className="view on">
        <div className="card empty dim">Loading loops…</div>
      </section>
    )
  }
  if (!workflows.length) {
    return (
      <section className="view on">
        <div className="stats">
          <div className="stat">
            <div className="n">0</div>
            <div className="l">Workflows</div>
          </div>
        </div>
        <div className="card empty dim">
          {projectId ? 'No workflows in this project.' : 'No linked jobs yet — chains and relay loops will appear here.'}
        </div>
      </section>
    )
  }

  const group = workflows.find((w) => w.key === selected) ?? workflows[0]
  const byId = graphById(graph)
  const linked = new Set(graph.links.flatMap((l) => [l.parent_id, l.child_id]))
  const memberSet = new Set(group.members)
  const inEdges = edgesWithin(graph.links, group.members)
  const external = graph.links.filter((l) => memberSet.has(l.parent_id) !== memberSet.has(l.child_id))
  const ringOrder = group.kind === 'relay' ? simpleCycleOrder(group.members, inEdges) : null
  const chainOrder = group.kind !== 'relay' && group.kind !== 'cron' ? simpleChainOrder(group.members, inEdges) : null
  const runningNow = group.members.map((id) => byId.get(id)).filter((j) => j?.status === 'running')
  const nextEligible = group.members
    .map((id) => byId.get(id))
    .filter((j): j is GraphJob => !!j && ['Scheduled', 'Due'].includes(jobStateLabel(j, graph.now, linked.has(j.id))))
    .sort((a, b) => (a.next_run_at ?? Infinity) - (b.next_run_at ?? Infinity))[0]

  const heads = group.members.filter((id) => !inEdges.some((e) => e.child_id === id))
  const rootIds = ringOrder ? [ringOrder[0]] : chainOrder ? [chainOrder[0]] : heads
  const rootName = byId.get(rootIds[0])?.name ?? ''
  const kindLabel = workflowKindLabel(group, byId)
  const loopStateText =
    group.kind === 'cron'
      ? group.power === 'OFF'
        ? `Loop OFF — ${group.armed}/${group.total} enabled · ${group.schedule ?? 'repeating schedule'}`
        : `Loop ON — repeats ${group.schedule ?? ''}${nextEligible ? ` · next ${fmtDateTime(nextEligible.next_run_at ?? graph.now)}` : ''}`
      : group.kind === 'relay'
        ? group.power === 'OFF'
          ? 'Loop OFF — all nodes disabled'
          : runningNow.length
            ? `Loop ON — ${runningNow.map((j) => j!.name).join(', ')} running · handoff arms the next node automatically`
            : `Loop ON — relay armed (${group.armed}/${group.total} enabled) · waiting for ${rootName}`
        : `Loop ${group.power} — ${group.armed}/${group.total} nodes enabled`
  async function doPower() {
    if (!confirmPower) return
    setPowerBusy(true)
    try {
      const r = await api.loopPower({
        state: confirmPower,
        members: group.members,
        roots: rootIds,
        kind: group.kind,
      })
      if (r.error) {
        onToast(r.error)
      } else if (confirmPower === 'on') {
        onToast(
          `Loop ${group.label} ON: enabled ${r.enabled?.length ?? 0}, started ${r.started?.join(', ') || '—'}${r.failed?.length ? `, ${r.failed.length} failed` : ''}`,
        )
      } else {
        onToast(
          `Loop ${group.label} OFF: disabled ${r.disabled?.length ?? 0}${r.running_now?.length ? `, running (finishes current run): ${r.running_now.join(', ')}` : ''}${r.failed?.length ? `, ${r.failed.length} failed` : ''}`,
        )
      }
      setConfirmPower(null)
      onChanged()
    } catch {
      onToast('Loop action failed')
    } finally {
      setPowerBusy(false)
    }
  }

  const edgeRow = (e: GraphLink, i: number) => {
    const p = byId.get(e.parent_id)
    const c = byId.get(e.child_id)
    if (!p || !c) return null
    return (
      <div className="loop-edge" key={i}>
        <button type="button" className="linklike" onClick={() => onOpenJobId(p.id)}>
          {p.name}
        </button>
        <span className="edge-rule" style={{ color: edgeColor(e.on_status) }}>
          → {e.on_status} →
        </span>
        <button type="button" className="linklike" onClick={() => onOpenJobId(c.id)}>
          {c.name}
        </button>
      </div>
    )
  }

  return (
    <section className="view on">
      <div className="loops-head">
        <h2 className="loops-title">Loops</h2>
        <span className="dim mono">
          {workflows.length} workflows · {graph.links.length} links
        </span>
      </div>
      <div className="loops-workspace">
        <aside className="loops-rail" aria-label="Workflows">
          <label className="loops-rail-label" htmlFor="loop-select">
            Workflow
          </label>
          <select
            id="loop-select"
            value={group.key}
            onChange={(e) => {
              setSelected(e.target.value)
              setConfirmPower(null)
            }}
            aria-label="Select workflow"
          >
            {workflows.map((w) => (
              <option key={w.key} value={w.key}>
                {w.label}
              </option>
            ))}
          </select>
          <div className="loop-list">
            {workflows.map((w) => (
              <button
                key={w.key}
                type="button"
                className={w.key === group.key ? 'on' : ''}
                aria-pressed={w.key === group.key}
                onClick={() => {
                  setSelected(w.key)
                  setConfirmPower(null)
                }}
              >
                <span className="loop-list-label">
                  <span className={`pw-dot pw-${w.power.toLowerCase()}`} aria-hidden="true" />
                  {w.label}
                </span>
                <small>
                  {w.members.length} {w.members.length === 1 ? 'job' : 'jobs'} · {workflowKindShort(w)} · {w.power}
                </small>
              </button>
            ))}
          </div>
        </aside>

        <div className="card loop-panel">
          <div className="loop-panel-head">
            <h3>{group.label}</h3>
            <span className={`pill ${group.kind === 'chain' ? 'warnp' : 'run'}`}>{kindLabel}</span>
            <span className={`pill power-${group.power.toLowerCase()}`}>
              {group.power === 'ON' ? '● ON' : group.power === 'OFF' ? '○ OFF' : '◐ PARTIAL'}
            </span>
            <span style={{ flex: 1 }} />
            {group.power === 'ON' ? (
              <button type="button" className="danger-btn" onClick={() => setConfirmPower('off')}>
                Turn off loop
              </button>
            ) : (
              <button type="button" className="primary" onClick={() => setConfirmPower('on')}>
                Turn on loop
              </button>
            )}
          </div>
          <p className="dim mono loop-state">{loopStateText}</p>
          {confirmPower && (
            <div className="power-confirm">
              <span>
                {confirmPower === 'on'
                  ? group.kind === 'cron'
                    ? `Enable ${rootName} and run it now? It will then repeat on its schedule (${group.schedule ?? ''}).`
                    : group.kind === 'relay'
                      ? `Enable all ${group.total} nodes and start from ${rootName}? Others stay parked until the baton reaches them.`
                      : `Enable all ${group.total} nodes and start from ${rootName}? The chain will run through in order.`
                  : group.kind === 'cron'
                    ? `Disable ${rootName}? A running instance finishes its current run, then the loop stops.`
                    : `Disable all ${group.total} nodes? A running node finishes its current run, then the loop stops.`}
              </span>
              <button
                type="button"
                className={confirmPower === 'on' ? 'primary' : 'danger-btn'}
                disabled={powerBusy}
                onClick={doPower}
              >
                {powerBusy ? 'Working…' : confirmPower === 'on' ? 'Turn on' : 'Turn off'}
              </button>
              <button type="button" disabled={powerBusy} onClick={() => setConfirmPower(null)}>
                Cancel
              </button>
            </div>
          )}

          {group.kind === 'cron' ? (
            (() => {
              const job = byId.get(group.members[0])
              return job ? (
                <CronLoopDiagram job={job} state={jobStateLabel(job, graph.now, false)} onOpen={onOpenJobId} />
              ) : null
            })()
          ) : ringOrder ? (
            <RingDiagram order={ringOrder} edges={inEdges} byId={byId} linked={linked} now={graph.now} label={group.label} onOpen={onOpenJobId} />
          ) : chainOrder ? (
            <FlowDiagram order={chainOrder} edges={inEdges} byId={byId} linked={linked} now={graph.now} onOpen={onOpenJobId} />
          ) : (
            <LayeredDiagram members={group.members} edges={inEdges} byId={byId} linked={linked} now={graph.now} onOpen={onOpenJobId} />
          )}
          {inEdges.length > 0 && (
            <div className="loop-legend" aria-label="Edge condition colours">
              {[...new Set(inEdges.map((e) => e.on_status))].map((on) => (
                <span key={on} className="loop-legend-item">
                  <i style={{ background: edgeColor(on) }} aria-hidden="true" />
                  {on}
                </span>
              ))}
              <span className="dim">arrow colour = handoff condition</span>
            </div>
          )}

          {runningNow.length ? (
            <>
              <h4 className="loop-subhead">Running now</h4>
              {runningNow.map((j) => (
                <div className="loop-edge" key={j!.id}>
                  <button type="button" className="linklike" onClick={() => onOpenJobId(j!.id)}>
                    {j!.name}
                  </button>
                  <span className="pill run">running</span>
                </div>
              ))}
            </>
          ) : nextEligible ? (
            <>
              <h4 className="loop-subhead">Next eligible</h4>
              <p className="dim">
                {nextEligible.name} · {fmtDateTime(nextEligible.next_run_at ?? graph.now)}
              </p>
            </>
          ) : group.kind === 'cron' && group.power === 'OFF' ? (
            <p className="dim">No active run — this repeat loop is paused.</p>
          ) : (
            <p className="dim">No active run or queued handoff.</p>
          )}

          {inEdges.length > 0 && (
            <details className="loop-edges">
              <summary>Edge conditions ({inEdges.length} links)</summary>
              {inEdges.map(edgeRow)}
            </details>
          )}
          {external.length > 0 && (
            <details className="loop-edges">
              <summary>Connected jobs ({external.length} links)</summary>
              {external.map(edgeRow)}
            </details>
          )}
        </div>
      </div>
    </section>
  )
}
