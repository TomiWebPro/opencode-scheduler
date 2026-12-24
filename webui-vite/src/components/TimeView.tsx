import { useEffect, useMemo, useState } from 'react'
import type { Job, TimelineData, TimelineRun } from '../types'
import { isCronSchedule, isIntervalSchedule, nextScheduledOccurrences } from '../cron'
import { fmtDateTime, fmtDur } from '../utils'
import { IconSearch } from './Icons'
import Pill from './Pill'

const WINDOW_S = 24 * 3600
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const pad2 = (n: number) => String(n).padStart(2, '0')

function relIn(tsSec: number, nowSec: number): string {
  const d = Math.round(tsSec - nowSec)
  return d <= 0 ? 'due now' : 'in ' + fmtDur(d)
}

function fmtHM(d: Date): string {
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

function fmtChip(d: Date): string {
  return `${DAYS[d.getDay()]} ${fmtHM(d)}`
}

export default function TimeView({
  jobs,
  timeline,
  onOpenJobId,
  onOpenReport,
  projectId,
  assignment,
}: {
  jobs: Job[]
  timeline: TimelineData | null
  onOpenJobId: (id: number) => void
  onOpenReport: (id: number) => void
  projectId?: string
  assignment?: Map<number, string>
}) {
  const [nowMs, setNowMs] = useState(() => Date.now())
  const [query, setQuery] = useState('')
  useEffect(() => {
    const t = setInterval(() => setNowMs(Date.now()), 1000)
    return () => clearInterval(t)
  }, [])
  const now = new Date(nowMs)
  const nowSec = nowMs / 1000
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone

  // Scheduled = proper cron expressions AND every-interval jobs (@every 2h etc.).
  const scheduledJobs = jobs.filter(
    (j) =>
      !j.archived &&
      (isCronSchedule(j.schedule) || isIntervalSchedule(j.schedule)) &&
      (!projectId || assignment?.get(j.id) === projectId),
  )
  // Only enabled jobs actually fire; paused ones stay table-only (greyed).
  const armedCron = scheduledJobs.filter((j) => j.enabled)
  const upcoming = armedCron
    .flatMap((job) => nextScheduledOccurrences(job, now, 3).map((at) => ({ job, at })))
    .sort((a, b) => a.at.getTime() - b.at.getTime())
    .slice(0, 12)
  const nextFiring = upcoming[0]

  // Runs timeline: last-24h bars grouped by job, most recent first.
  const end = timeline?.now ?? nowSec
  const span = timeline?.window_s ?? WINDOW_S
  const start = end - span
  const timelineRows = useMemo(() => {
    const byJob = new Map<number, { job_id: number; name: string; latest: number; runs: TimelineRun[] }>()
    for (const r of timeline?.runs ?? []) {
      if (projectId && assignment?.get(r.job_id) !== projectId) continue
      const isAborted = r.status === 'ABORTED' || (r.status !== 'running' && r.exit_code == null)
      const rEnd = isAborted && r.duration_s == null ? r.started_at : (r.finished_at ?? end)
      if (r.started_at > end || rEnd < start) continue
      let row = byJob.get(r.job_id)
      if (!row) {
        row = { job_id: r.job_id, name: r.job_name, latest: r.started_at, runs: [] }
        byJob.set(r.job_id, row)
      }
      if (r.started_at > row.latest) row.latest = r.started_at
      row.runs.push(r)
    }
    return [...byJob.values()]
      .sort((a, b) => b.latest - a.latest || a.name.localeCompare(b.name))
      .slice(0, 30)
  }, [timeline, projectId, assignment, end, start])
  const barStyle = (s: number, e: number, aborted: boolean) => {
    const clampedStart = Math.max(start, Math.min(end, s))
    const left = ((clampedStart - start) / span) * 100
    if (aborted) {
      return { left: `${left}%`, width: '5px', zIndex: 1 }
    }
    const clampedEnd = Math.max(clampedStart, Math.min(end, e))
    const width = Math.max(0.35, ((clampedEnd - clampedStart) / span) * 100)
    return { left: `${left}%`, width: `${width}%` }
  }
  const hasAborted = useMemo(
    () => timelineRows.some((row) => row.runs.some((r) => r.status === 'ABORTED' || (r.status !== 'running' && r.exit_code == null))),
    [timelineRows],
  )

  const q = query.trim().toLowerCase()
  const tableJobs = scheduledJobs
    .filter((j) => !q || `${j.name} ${j.schedule}`.toLowerCase().includes(q))
    .sort((a, b) => Number(b.enabled) - Number(a.enabled) || (a.next_run_at ?? Infinity) - (b.next_run_at ?? Infinity))

  return (
    <section className="view on">
      <div className="loops-head">
        <h2 className="loops-title">Time</h2>
        <span className="dim mono">{scheduledJobs.length} scheduled jobs</span>
      </div>

      <div className="time-hero">
        <div className="card time-clock">
          <div className="time-now mono">
            {pad2(now.getHours())}:{pad2(now.getMinutes())}:{pad2(now.getSeconds())}
          </div>
          <div className="time-date">
            {now.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}
            {' · '}
            <span className="mono">{tz}</span>
          </div>
        </div>
        <div className="card time-next-card">
          <div className="time-next-label">Next scheduled firing</div>
          {nextFiring ? (
            <>
              <button
                type="button"
                className="linklike time-next-name"
                onClick={() => onOpenJobId(nextFiring.job.id)}
              >
                {nextFiring.job.name}
              </button>
              <div className="time-next mono">
                {relIn(nextFiring.at.getTime() / 1000, nowSec)} · at {fmtHM(nextFiring.at)} ({DAYS[nextFiring.at.getDay()]})
              </div>
              <div className="dim mono" style={{ fontSize: 11.5 }}>{nextFiring.job.schedule}</div>
            </>
          ) : (
            <div className="dim">No upcoming firings</div>
          )}
        </div>
      </div>

      <div className="card tl-wrap">
        <div className="tl-head">
          <h3 className="loop-subhead" style={{ margin: 0 }}>
            Runs timeline — last 24 hours
            {timeline?.raw_count ? (
              <span className="dim mono" style={{ fontWeight: 500, fontSize: 12, marginLeft: 8 }}>
                {timeline.raw_count.toLocaleString()} runs
                {timeline.truncated ? ' (most recent)' : ''}
              </span>
            ) : null}
          </h3>
          <div className="tl-legend">
            <span><span className="tl-dot" style={{ background: 'var(--ok)' }} /> OK</span>
            <span><span className="tl-dot" style={{ background: 'var(--err)' }} /> failed</span>
            <span><span className="tl-dot" style={{ background: 'var(--run)' }} /> running</span>
            {hasAborted && (
              <span><span className="tl-dot aborted-dot" /> aborted</span>
            )}
          </div>
        </div>
        {timelineRows.length ? (
          <>
            <div className="tl-row tl-axis-row">
              <span />
              <div className="tl-axis">
                {[0, 0.25, 0.5, 0.75, 1].map((f) => (
                  <span
                    className={`tl-tick mono${f === 0 ? ' first' : f === 1 ? ' last' : ''}`}
                    key={f}
                    style={{ left: `${f * 100}%` }}
                  >
                    {fmtHM(new Date((start + f * span) * 1000))}
                  </span>
                ))}
              </div>
            </div>
            {timelineRows.map((row) => (
              <div className="tl-row" key={row.job_id}>
                <button
                  type="button"
                  className="linklike tl-label"
                  title={row.name}
                  onClick={() => onOpenJobId(row.job_id)}
                >
                  {row.name}
                </button>
                <div className="tl-track">
                  {row.runs.map((r) => {
                    const isRunning = r.status === 'running'
                    const isOk = !isRunning && (r.exit_code === 0 || r.status === 'SUCCESS')
                    const isAborted = !isRunning && !isOk && (r.status === 'ABORTED' || r.exit_code == null)
                    const e = isAborted && r.duration_s == null ? r.started_at : (r.finished_at ?? end)
                    const cls = isRunning
                      ? 'bar-run'
                      : isOk
                        ? 'bar-ok'
                        : isAborted
                          ? 'bar-aborted'
                          : 'bar-err'
                    const count = r.count && r.count > 1 ? r.count : 1
                    const statusLabel = isRunning
                      ? 'running'
                      : isOk
                        ? 'OK'
                        : isAborted
                          ? 'ABORTED (duration unknown)'
                          : `exit ${r.exit_code ?? '?'}`
                    const title = isAborted && r.duration_s == null
                      ? `${r.job_name} · ${statusLabel} · started ${fmtDateTime(r.started_at)}${r.finished_at ? ` · cleared ${fmtDateTime(r.finished_at)}` : ''}`
                      : `${r.job_name}${count > 1 ? ` · ${count} runs` : ''} · ${fmtDateTime(r.started_at)} → ${r.finished_at ? fmtDateTime(r.finished_at) : 'running'} · ${statusLabel}${r.duration_s != null ? ` · ${fmtDur(r.duration_s)}` : ''}`
                    return (
                      <button
                        key={`${r.id}-${r.status}`}
                        type="button"
                        className={`tl-bar ${cls}`}
                        style={barStyle(r.started_at, e, isAborted && r.duration_s == null)}
                        title={title}
                        onClick={() => onOpenReport(r.id)}
                      />
                    )
                  })}
                </div>
              </div>
            ))}
            <p className="dim" style={{ fontSize: 12, marginTop: 10 }}>
              Bars span start → finish across the last 24h (back-to-back runs with the same outcome
              are grouped; aborted runs show as markers at start time). Click a bar for its latest report.
            </p>
          </>
        ) : (
          <p className="dim" style={{ marginTop: 12 }}>No runs in the last 24 hours.</p>
        )}
      </div>

      <div className="card tl-wrap">
        <h3 className="loop-subhead" style={{ marginTop: 0 }}>Upcoming firings</h3>
        {upcoming.length ? (
          upcoming.map((u, i) => (
            <div className="up-row" key={i}>
              <span>
                <span className="up-time mono">{fmtHM(u.at)}</span>
                <span className="up-day">{DAYS[u.at.getDay()]}</span>
              </span>
              <button type="button" className="linklike tl-label" title={u.job.name} onClick={() => onOpenJobId(u.job.id)}>
                {u.job.name}
              </button>
              <span className="mono dim">{u.job.schedule}</span>
              <span className="mono dim">{relIn(u.at.getTime() / 1000, nowSec)}</span>
            </div>
          ))
        ) : (
          <p className="dim">No scheduled jobs firing soon.</p>
        )}
      </div>

      <div className="time-tools">
        <div className="search-box">
          <IconSearch size={14} />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter by name or schedule…"
            aria-label="Filter scheduled jobs"
          />
        </div>
      </div>
      <div className="card">
        <table>
          <thead>
            <tr>
              <th>Job</th>
              <th>Schedule</th>
              <th>Next run</th>
              <th>Upcoming</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {tableJobs.length ? (
              tableJobs.map((j) => (
                <tr key={j.id}>
                  <td>
                    <div className="name" onClick={() => onOpenJobId(j.id)}>{j.name}</div>
                    <div className="dim mono" style={{ fontSize: 11 }}>
                      #{j.id} · {j.backend === 'codex' ? 'Codex' : j.backend === 'agy' ? 'agy' : 'OpenCode'}
                    </div>
                  </td>
                  <td className="mono">{j.schedule}</td>
                  <td className="mono">
                    {j.next_run_at ? (
                      <>
                        {fmtDateTime(j.next_run_at)}
                        {j.next_in ? <span className="dim"> · {j.next_in}</span> : null}
                      </>
                    ) : (
                      <span className="dim">—</span>
                    )}
                  </td>
                  <td className="mono dim cron-times" style={!j.enabled ? { opacity: 0.55 } : undefined}>
                    {nextScheduledOccurrences(j, now, 5).map(fmtChip).join('  ')}
                  </td>
                  <td>
                    {j.running ? (
                      <Pill status="running" />
                    ) : j.enabled ? (
                      <Pill status="pending" />
                    ) : (
                      <Pill status="disabled" />
                    )}
                  </td>
                </tr>
              ))
            ) : (
              <tr>
                <td colSpan={5} className="dim empty">No cron jobs match.</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </section>
  )
}
