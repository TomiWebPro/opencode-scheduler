import { useEffect, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { api } from '../api'
import type { Run } from '../types'
import { cleanAgentText, fmtDateTime, fmtDur } from '../utils'
import { IconX } from './Icons'
import Pill from './Pill'

type CodeRow = { no: string; text: string; blank?: boolean }
type OutBlock =
  | { kind: 'md'; text: string }
  | { kind: 'code'; caption?: string; rows: CodeRow[] }
  | { kind: 'grep'; path: string; rows: CodeRow[] }
  | { kind: 'diff'; lines: string[] }

const NUMBERED_RE = /^(\s*)(\d+):(\s.*)?$/
const LINE_PREFIX_RE = /^(\s*Line\s+\d+:)(.*)$/

function isPathHeader(line: string): boolean {
  const t = line.trim()
  if (/\s/.test(t) || t.length <= 12) return false
  return /^(\/[\w.\-]+)+(:\d*)?$/.test(t) || /^[\w.\-]+(\/[\w.\-]+)+:\d+$/.test(t)
}

function segmentOutput(text: string): OutBlock[] {
  const lines = text.split('\n')
  const blocks: OutBlock[] = []
  let md: string[] = []
  const flushMd = () => {
    const t = md.join('\n')
    if (t.trim()) blocks.push({ kind: 'md', text: t })
    md = []
  }
  const numberedAt = (idx: number) => {
    const m = lines[idx]?.match(NUMBERED_RE)
    return m ? { no: m[2], rest: m[3] ?? '' } : null
  }
  const numberedRun = (idx: number) => {
    let n = 0
    while (idx + n < lines.length && numberedAt(idx + n)) n++
    return n
  }
  const isCaption = (line: string) => /lines\s+\d+-\d+/.test(line) || isPathHeader(line)
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (/^```/.test(line.trim())) {
      const lang = line.trim().slice(3).trim()
      const rows: CodeRow[] = []
      let j = i + 1
      while (j < lines.length && !/^```/.test(lines[j].trim())) {
        rows.push({ no: '', text: lines[j] })
        j++
      }
      flushMd()
      blocks.push({ kind: 'code', caption: lang || undefined, rows })
      i = Math.min(j + 1, lines.length)
      continue
    }
    if (isCaption(line) && numberedAt(i + 1) && numberedRun(i + 1) >= 3) {
      flushMd()
      const rows: CodeRow[] = []
      let j = i + 1
      while (j < lines.length) {
        const nb = numberedAt(j)
        if (!nb) break
        rows.push({ no: `${nb.no}:`, text: nb.rest, blank: nb.rest.trim() === '' })
        j++
      }
      blocks.push({ kind: 'code', caption: line.trim(), rows })
      i = j
      continue
    }
    if (numberedAt(i) && numberedRun(i) >= 3) {
      flushMd()
      const rows: CodeRow[] = []
      let j = i
      while (j < lines.length) {
        const nb = numberedAt(j)!
        rows.push({ no: `${nb.no}:`, text: nb.rest, blank: nb.rest.trim() === '' })
        j++
      }
      blocks.push({ kind: 'code', rows })
      i = j
      continue
    }
    if (isPathHeader(line)) {
      let k = i + 1
      while (k < lines.length && lines[k].trim() === '') k++
      if (k < lines.length && LINE_PREFIX_RE.test(lines[k])) {
        flushMd()
        const rows: CodeRow[] = []
        let j = i + 1
        while (j < lines.length) {
          const lm = lines[j].match(LINE_PREFIX_RE)
          if (lm) {
            rows.push({ no: lm[1].trim(), text: lm[2] })
            j++
            continue
          }
          if (lines[j].trim() === '') {
            let k2 = j + 1
            while (k2 < lines.length && lines[k2].trim() === '') k2++
            if (k2 < lines.length && LINE_PREFIX_RE.test(lines[k2])) {
              rows.push({ no: '', text: '', blank: true })
              j++
              continue
            }
          }
          break
        }
        blocks.push({ kind: 'grep', path: line.trim(), rows })
        i = j
        continue
      }
    }
    if (/^@@/.test(line)) {
      const dl = [line]
      let j = i + 1
      while (j < lines.length && /^(@@|\+(?=\S)|-(?=\S)| )/.test(lines[j])) {
        dl.push(lines[j])
        j++
      }
      if (dl.length >= 2) {
        flushMd()
        blocks.push({ kind: 'diff', lines: dl })
        i = j
        continue
      }
    }
    if (/^( {4}|\t)/.test(line) && line.trim() !== '') {
      const rows: CodeRow[] = []
      let j = i
      while (j < lines.length) {
        if (/^( {4}|\t)/.test(lines[j]) && lines[j].trim() !== '') {
          rows.push({ no: '', text: lines[j].replace(/^( {4}|\t)/, '') })
          j++
          continue
        }
        if (lines[j].trim() === '') {
          let k = j + 1
          while (k < lines.length && lines[k].trim() === '') k++
          if (k < lines.length && /^( {4}|\t)/.test(lines[k])) {
            rows.push({ no: '', text: '', blank: true })
            j++
            continue
          }
        }
        break
      }
      if (rows.filter((r) => !r.blank).length >= 3) {
        flushMd()
        blocks.push({ kind: 'code', rows })
        i = j
        continue
      }
    }
    md.push(line)
    i++
  }
  flushMd()
  return blocks
}

const TOKEN_RE =
  /(\/\/.*$)|('(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`)|(@[\w.]+)|\b(final|const|var|let|void|int|double|num|bool|dynamic|await|async|return|if|else|for|while|do|switch|case|break|continue|new|class|extends|implements|abstract|static|import|export|from|def|print|try|catch|finally|throw|throws|function|true|false|null|nil|this|super|in|of|is|as|get|set|late|required|factory|typedef|enum|with|on|yield|func|go|defer|package|type|struct|interface|public|private|protected|lambda|pass|raise|elif|global|nonlocal)\b|\b([A-Z][A-Za-z0-9_]*)\b|\b(\d[\d_]*(?:\.\d+)?)\b/g
const TOKEN_CLASSES = ['tok-com', 'tok-str', 'tok-anno', 'tok-kw', 'tok-type', 'tok-num']

function colorizeLine(line: string): React.ReactNode {
  if (line.trimStart().startsWith('#')) return <span className="tok-com">{line}</span>
  const nodes: React.ReactNode[] = []
  let last = 0
  let k = 0
  TOKEN_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = TOKEN_RE.exec(line)) !== null) {
    if (m.index > last) nodes.push(line.slice(last, m.index))
    const gi = m.slice(1).findIndex((g) => g !== undefined)
    nodes.push(
      <span key={k++} className={TOKEN_CLASSES[gi]}>
        {m[0]}
      </span>,
    )
    last = m.index + m[0].length
    if (m[0].length === 0) TOKEN_RE.lastIndex++
  }
  if (last < line.length) nodes.push(line.slice(last))
  return nodes.length ? nodes : line
}

function PathHead({ path }: { path: string }) {
  const idx = path.lastIndexOf('/')
  if (idx < 0) return <>{path}</>
  return (
    <>
      <span className="path-dir">{path.slice(0, idx + 1)}</span>
      <span className="path-base">{path.slice(idx + 1)}</span>
    </>
  )
}

function CodeRows({ rows }: { rows: CodeRow[] }) {
  return (
    <>
      {rows.map((r, idx) =>
        r.blank ? (
          <div className="code-row blank" key={idx}>
            <span className="code-no">{r.no}</span>
            <span className="code-text">{' '}</span>
          </div>
        ) : (
          <div className="code-row" key={idx}>
            <span className="code-no">{r.no}</span>
            <span className="code-text">{colorizeLine(r.text || ' ')}</span>
          </div>
        ),
      )}
    </>
  )
}

function AgentText({ label, text, copy }: { label: string; text: string; copy?: boolean }) {
  const cleaned = cleanAgentText(text)
  const display = cleaned.trim()
  const blocks = segmentOutput(display || '(empty)')
  const [copied, setCopied] = useState(false)
  async function doCopy() {
    try {
      await navigator.clipboard.writeText(cleaned)
      setCopied(true)
      setTimeout(() => setCopied(false), 1600)
    } catch {
      setCopied(false)
    }
  }
  return (
    <>
      <div className="out-head">
        <label>{label}</label>
        {copy && (
          <button type="button" className="out-copy" onClick={doCopy}>
            {copied ? 'Copied' : 'Copy output'}
          </button>
        )}
      </div>
      <div className="agent-output md">
        {blocks.map((b, idx) => {
          if (b.kind === 'md') {
            return (
              <div className="md-block" key={idx}>
                <ReactMarkdown
                  remarkPlugins={[remarkGfm]}
                  components={{
                    a: (props) => <a {...props} target="_blank" rel="noopener noreferrer" />,
                    code: ({ node: _node, ...props }) => {
                      const text = String(props.children ?? '').trim()
                      const isPath =
                        !/\s/.test(text) &&
                        /[\w.\-]+(\/[\w.\-]+)+(\.[a-z]{1,5})?(:\d+(-\d+)?)?$/.test(text)
                      return isPath ? (
                        <code {...props} className="path-chip" title={text} />
                      ) : (
                        <code {...props} />
                      )
                    },
                  }}
                >
                  {b.text}
                </ReactMarkdown>
              </div>
            )
          }
          if (b.kind === 'grep') {
            return (
              <div className="out-pre" key={idx}>
                <div className="out-pre-head">
                  <PathHead path={b.path} />
                </div>
                <CodeRows rows={b.rows} />
              </div>
            )
          }
          if (b.kind === 'diff') {
            return (
              <div className="out-pre" key={idx}>
                {b.lines.map((l, li) => (
                  <div className="code-row" key={li}>
                    <span
                      className={`code-text ${l.startsWith('+') ? 'd-add' : l.startsWith('-') ? 'd-del' : l.startsWith('@@') ? 'd-hunk' : ''}`}
                    >
                      {l}
                    </span>
                  </div>
                ))}
              </div>
            )
          }
          return (
            <div className="out-pre" key={idx}>
              {b.caption && <div className="out-pre-head">{b.caption}</div>}
              <CodeRows rows={b.rows} />
            </div>
          )
        })}
      </div>
    </>
  )
}

export default function ReportModal({
  id,
  onClose,
  onOpenJob,
}: {
  id: number
  onClose: () => void
  onOpenJob?: (jobId: number) => void
}) {
  const [r, setR] = useState<Run | null>(null)
  useEffect(() => {
    let alive = true
    api
      .report(id)
      .then((d) => {
        if (alive) setR(d)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [id])

  const statusPill = r ? (
    r.status === 'running' ? (
      <Pill status="running" />
    ) : r.exit_code === 0 || r.status === 'SUCCESS' ? (
      <span className="pill okp">OK</span>
    ) : r.status === 'ABORTED' ? (
      <span className="pill off">Aborted</span>
    ) : (
      <span className="pill errp">exit {r.exit_code ?? '?'}</span>
    )
  ) : null

  return (
    <div
      className="modal-bg open"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div className="modal">
        <h2>
          <span style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
            <span>{r?.job_name ? r.job_name : `Run #${id}`}</span>
            {statusPill}
          </span>
          <span className="x" onClick={onClose} role="button" aria-label="Close">
            <IconX size={18} />
          </span>
        </h2>
        {r ? (
          <>
            <div
              className="mono dim"
              style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 12 }}
            >
              <span>Run #{r.id}</span>
              <span>·</span>
              <span>{fmtDateTime(r.started_at)}</span>
              {r.duration_s != null && (
                <>
                  <span>·</span>
                  <span>{fmtDur(r.duration_s)}</span>
                </>
              )}
              <span>·</span>
              <span>exit {r.exit_code ?? '-'}</span>
              {r.report_score != null && (
                <>
                  <span>·</span>
                  <span>score {r.report_score}</span>
                </>
              )}
              {r.job_backend && (
                <span className={`chip backend backend-${r.job_backend}`}>
                  {r.job_backend === 'codex' ? 'Codex' : r.job_backend === 'agy' ? 'agy' : 'OpenCode'}
                </span>
              )}
              {onOpenJob && r.job_id != null && (
                <button
                  type="button"
                  className="linklike"
                  style={{ marginLeft: 'auto', fontSize: 12 }}
                  onClick={() => onOpenJob(r.job_id)}
                >
                  Open task →
                </button>
              )}
            </div>
            <AgentText label="Agent output (final message)" text={r.output_text || '(none)'} copy />
            {r.report_text ? <AgentText label="Report" text={r.report_text.slice(0, 8000)} /> : null}
          </>
        ) : (
          <pre>Loading…</pre>
        )}
      </div>
    </div>
  )
}
