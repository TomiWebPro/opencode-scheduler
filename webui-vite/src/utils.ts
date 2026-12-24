// Ported helpers + live client-side relative time formatting.
export function fmtDur(s: number | null | undefined): string {
  s = Math.max(0, Math.round(s || 0))
  if (s < 90) return s + 's'
  if (s < 5400) return Math.floor(s / 60) + 'm' + String(s % 60).padStart(2, '0')
  const h = Math.floor(s / 3600)
  if (h < 48) return h + 'h' + String(Math.floor((s % 3600) / 60)).padStart(2, '0')
  return Math.floor(s / 86400) + 'd' + String(h % 24).padStart(2, '0') + 'h'
}

export function fmtDeltaShort(sec: number): string {
  const s = Math.max(0, Math.round(Math.abs(sec)))
  if (s < 90) return `${s}s`
  if (s < 5400) return `${Math.floor(s / 60)}m`
  if (s < 172800) return `${Math.floor(s / 3600)}h`
  return `${Math.floor(s / 86400)}d`
}

export function fmtDateTime(tsSeconds: number): string {
  return new Date(tsSeconds * 1000).toLocaleString()
}

export function fmtNextIn(nextRunAt: number | null | undefined, nowSec: number, fallback?: string | null): string | null {
  if (!nextRunAt) return fallback ?? null
  const d = nextRunAt - nowSec
  return d <= 0 ? 'due now' : `in ${fmtDeltaShort(d)}`
}

export function fmtLastAgo(lastRunAt: number | null | undefined, nowSec: number, fallback?: string | null): string | null {
  if (!lastRunAt) return fallback ?? null
  return fmtDeltaShort(nowSec - lastRunAt)
}

/**
 * Clean raw agent output for display: strip ANSI escape sequences and
 * stray control characters, normalize CRLF, drop trailing whitespace per
 * line. Content (incl. tabs and blank lines) is otherwise preserved.
 */
export function cleanAgentText(input: string): string {
  return input
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[@-Z\\-_]/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .split('\n')
    .map((l) => l.replace(/[ \t]+$/, ''))
    .join('\n')
}
