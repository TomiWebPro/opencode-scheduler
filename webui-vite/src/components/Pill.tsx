const MAP: Record<string, [string, string]> = {
  running: ['run', 'Running'],
  done: ['okp', 'Done'],
  pending: ['warnp', 'Pending'],
  error: ['errp', 'Error'],
  failed: ['errp', 'Failed'],
  disabled: ['off', 'Paused'],
  archived: ['arch', 'Archived'],
}

export default function Pill({ status }: { status: string }) {
  const [cls, label] = MAP[status] || ['off', status]
  return <span className={`pill ${cls}`}>{label}</span>
}
