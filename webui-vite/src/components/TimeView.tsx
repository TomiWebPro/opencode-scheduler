import { useEffect, useState } from 'react'
import type { Job, TimelineData } from '../types'
import { isCronSchedule, isIntervalSchedule, nextScheduledOccurrences } from '../cron'
import { fmtDateTime, fmtDur } from '../utils'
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
  const start = end - WINDOW_S
  const span = WINDOW_S
  const byJob = new Map<number, { name: string; runs: NonNullable<TimelineData['runs']> }>()
  for (const r of timeline?.runs ?? []) {
    if (projectId && assignment?.get(r.job_id) !== projectId) continue
    const rEnd = r.finished_at ?? end
    if (r.started_at > end || rEnd < start) continue
    if (!byJob.has(r.job_id)) byJob.set(r.job_id, { name: r.job_name, runs: [] })
    byJob.get(r.job_id)!.runs.push(r)
  }
  const timelineRows = [...byJob.values()].slice(0, 25)
  const barStyle = (s: number, e: number) => {
    const left = Math.max(0, Math.min(100, ((s - start) / span) * 100))
    const width = Math.max(0.5, Math.min(100 - left, ((e - s) / span) * 100))
    return { left: `${left}%`, width: `${width}%` }
  }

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

      <div className="card time-clock">
        <div className="time-now mono">
          {pad2(now.getHours())}:{pad2(now.getMinutes())}:{pad2(now.getSeconds())}
        </div>
        <div className="time-date">
          {now.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}
          {' · '}
          <span className="mono">{tz}</span>
        </div>
        <div className="time-next dim mono">
          {nextFiring
            ? `Next firing: ${nextFiring.job.name} ${relIn(nextFiring.at.getTime() / 1000, nowSec)} at ${fmtHM(nextFiring.at)}`
            : 'No upcoming firings'}
        </div>
      </div>

      <div className="card tl-wrap">
        <div className="tl-head">
          <h3 className="loop-subhead" style={{ margin: 0 }}>Runs timeline — last 24 hours</h3>
          <div className="tl-legend">
            <span><span className="tl-dot" style={{ background: 'var(--ok)' }} /> OK</span>
            <span><span className="tl-dot" style={{ background: 'var(--err)' }} /> failed</span>
            <span><span className="tl-dot" style={{ background: 'var(--run)' }} /> running</span>
          </div>
        </div>
        {timelineRows.length ? (
          <>
            <div className="tl-row">
              <span />
              <div className="tl-track">
                {[0, 0.25, 0.5, 0.75, 1].map((f) => (
                  <span className="tl-tick mono" key={f} style={{ left: `${f * 100}%` }}>
                    {fmtHM(new Date((start + f * span) * 1000))}
                  </span>
                ))}
              </div>
            </div>
            {timelineRows.map((row) => (
              <div className="tl-row" key={row.name}>
                <button
                  type="button"
                  className="linklike tl-label"
                  title={row.name}
                  onClick={() => {
                    const id = row.runs[0]?.job_id
                    if (id != null) onOpenJobId(id)
                  }}
                >
                  {row.name}
                </button>
                <div className="tl-track">
                  {row.runs.map((r) => {
                    const e = r.finished_at ?? end
                    const cls =
                      r.status === 'running'
                        ? 'bar-run'
                        : r.exit_code === 0
                          ? 'bar-ok'
                          : r.exit_code == null
                            ? 'bar-dim'
                            : 'bar-err'
                    return (
                      <button
                        key={r.id}
                        type="button"
                        className={`tl-bar ${cls}`}
                        style={barStyle(r.started_at, Math.max(e, r.started_at + 60))}
                        title={`${r.job_name} · ${fmtDateTime(r.started_at)} → ${r.finished_at ? fmtDateTime(r.finished_at) : 'running'} · exit ${r.exit_code ?? '-'}${r.duration_s != null ? ` · ${Math.round(r.duration_s)}s` : ''}`}
                        onClick={() => onOpenReport(r.id)}
                      />
                    )
                  })}
                </div>
              </div>
            ))}
            <p className="dim" style={{ fontSize: 12, marginTop: 10 }}>
              Bars span when each job ran (start → finish). Click a bar for its report.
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
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Filter scheduled jobs by name or expression"
          aria-label="Filter scheduled jobs"
        />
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
                      #{j.id} · {j.backend === 'codex' ? 'Codex' : 'OpenCode'}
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
