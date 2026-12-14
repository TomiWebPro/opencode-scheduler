// Ported verbatim from webui.py PAGE helpers (fmtDur) to keep display parity.
export function fmtDur(s: number | null | undefined): string {
  s = Math.max(0, Math.round(s || 0))
  if (s < 90) return s + 's'
  if (s < 5400) return Math.floor(s / 60) + 'm' + String(s % 60).padStart(2, '0')
  const h = Math.floor(s / 3600)
  if (h < 48) return h + 'h' + String(Math.floor((s % 3600) / 60)).padStart(2, '0')
  return Math.floor(s / 86400) + 'd' + String(h % 24).padStart(2, '0') + 'h'
}

export function fmtDateTime(tsSeconds: number): string {
  return new Date(tsSeconds * 1000).toLocaleString()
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
