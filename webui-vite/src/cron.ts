// 5-field cron parsing + next-occurrence computation mirroring scheduler.py
// (FIELD_SPECS/ALIASES/parse_field/next_cron_time): dom AND dow must both
// match, dow 7 maps to Sunday(0), single value with a step means value..hi.

const FIELD_SPECS: [number, number][] = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 6],
]

const ALIASES: Record<string, string> = {
  '@hourly': '0 * * * *',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@weekly': '0 0 * * 0',
  '@monthly': '0 0 1 * *',
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
}

function parseField(expr: string, lo: number, hi: number): Set<number> {
  const values = new Set<number>()
  const globalStep = expr.includes('/')
  for (const rawPart of expr.split(',')) {
    const part0 = rawPart.trim()
    let part = part0
    let step = 1
    if (part.includes('/')) {
      const [p, s] = part.split('/')
      part = p
      step = parseInt(s, 10)
      if (!Number.isFinite(step) || step < 1) throw new Error('bad step')
    }
    let start: number
    let end: number
    if (part === '*' || part === '') {
      start = lo
      end = hi
    } else if (part.includes('-')) {
      const [a, b] = part.split('-')
      start = parseInt(a, 10)
      end = parseInt(b, 10)
    } else {
      start = end = parseInt(part, 10)
      if (globalStep) end = hi
    }
    if (!Number.isFinite(start) || !Number.isFinite(end)) throw new Error('bad field')
    for (let v = start; v <= end; v += step) values.add(v)
  }
  if (!values.size || Math.min(...values) < lo || Math.max(...values) > hi) {
    throw new Error('field out of range')
  }
  return values
}

export interface CronFields {
  minute: Set<number>
  hour: Set<number>
  dom: Set<number>
  month: Set<number>
  dow: Set<number>
}

export function parseCron(schedule: string): CronFields | null {
  let s = schedule.trim()
  if (ALIASES[s]) s = ALIASES[s]
  const parts = s.split(/\s+/)
  if (parts.length !== 5) return null
  try {
    const [minute, hour, dom, month, dowRaw] = parts.map((p, i) => parseField(p, FIELD_SPECS[i][0], FIELD_SPECS[i][1]))
    const dow = new Set(dowRaw)
    if (dow.has(7)) dow.add(0)
    return { minute, hour, dom, month, dow }
  } catch {
    return null
  }
}

const INTERVAL_RE = /^(?:@every|every)\s+(\d+)\s*([smhd])$/

export function parseInterval(schedule: string): number | null {
  const m = schedule.trim().match(INTERVAL_RE)
  if (!m) return null
  const n = parseInt(m[1], 10)
  if (!Number.isFinite(n) || n < 1) return null
  return n * ({ s: 1, m: 60, h: 3600, d: 86400 } as const)[m[2] as 's' | 'm' | 'h' | 'd']
}

export function isIntervalSchedule(schedule: string): boolean {
  return parseInterval(schedule) !== null
}

/** Interval firings on the backend grid: start at the job's next_run_at
 *  (backend-authoritative) and step by the interval. */
export function nextIntervalOccurrences(
  schedule: string,
  nextRunAtSec: number | null,
  nowSec: number,
  count = 5,
): Date[] {
  const iv = parseInterval(schedule)
  if (!iv) return []
  let t = nextRunAtSec ?? nowSec + iv
  let guard = 0
  while (t < nowSec && guard++ < 10000) t += iv
  if (t < nowSec) t = nowSec + iv
  const out: Date[] = []
  while (out.length < count) {
    out.push(new Date(t * 1000))
    t += iv
  }
  return out
}

export function nextScheduledOccurrences(
  job: { schedule: string; next_run_at?: number | null },
  from: Date,
  count = 5,
): Date[] {
  if (isCronSchedule(job.schedule)) return nextOccurrences(job.schedule, from, count)
  if (isIntervalSchedule(job.schedule))
    return nextIntervalOccurrences(job.schedule, job.next_run_at ?? null, from.getTime() / 1000, count)
  return []
}

export function isCronSchedule(schedule: string): boolean {
  const s = schedule.trim()
  if (ALIASES[s]) return true
  if (s === '@once' || s.startsWith('@every') || s.startsWith('every')) return false
  return parseCron(s) !== null
}

/** Next `count` occurrences strictly after `from` (minute resolution),
 *  matching scheduler.py next_cron_time semantics (dom AND dow). */
export function nextOccurrences(schedule: string, from: Date, count = 5): Date[] {
  const f = parseCron(schedule)
  if (!f) return []
  const start = new Date(from)
  start.setSeconds(0, 0)
  start.setMinutes(start.getMinutes() + 1)
  const hours = [...f.hour].sort((a, b) => a - b)
  const minutes = [...f.minute].sort((a, b) => a - b)
  const out: Date[] = []
  const day = new Date(start.getFullYear(), start.getMonth(), start.getDate())
  for (let offset = 0; offset <= 366 && out.length < count; offset++) {
    const d = new Date(day.getFullYear(), day.getMonth(), day.getDate() + offset)
    if (!f.month.has(d.getMonth() + 1) || !f.dom.has(d.getDate()) || !f.dow.has(d.getDay())) continue
    for (const h of hours) {
      for (const mi of minutes) {
        const cand = new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, mi, 0, 0)
        if (cand >= start) {
          out.push(cand)
          if (out.length >= count) break
        }
      }
      if (out.length >= count) break
    }
  }
  return out
}
