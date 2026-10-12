import type { ChainId } from './chains.js'

/** One executable verification case and its prerequisites. Shared resources block on ambiguity. */
export type MatrixCase = {
  id: string
  group: string
  dependsOn: string[]
  readOnly?: boolean
  always?: boolean
  stages?: string[]
  resources?: string[]
  quote?: { from: ChainId; to: ChainId; amount: string; depositAddress: boolean }
}
/** Durable case outcome. Attempts survive retries; completed cases are not executed again. */
export type MatrixResult = {
  status: 'UNSUPPORTED' | 'PENDING' | 'RUNNING' | 'PASS' | 'FAIL' | 'BLOCKED' | 'RECOVERY_REQUIRED'
  attempts: number
  blockers?: string[]
  errors?: unknown
  startedAt?: string
  finishedAt?: string
}
/** Versioned matrix report, persisted before and after every case. */
export type MatrixReport = {
  version: 1
  definition?: readonly MatrixCase[]
  cases: Record<string, MatrixResult>
  history: { id: string; result: MatrixResult }[]
  stages?: Record<
    string,
    Record<
      string,
      {
        at: string
        event: string
        status: 'NOT_RUN' | 'OBSERVED' | 'PASS' | 'FAIL' | 'UNSUPPORTED'
        details: Record<string, unknown>
      }
    >
  >
}

/** Validates and topologically selects cases, including their dependency closure. */
export function selectCases(cases: readonly MatrixCase[], selected: readonly string[]) {
  const byId = new Map(cases.map((entry) => [entry.id, entry]))
  if (byId.size !== cases.length) throw Error('Duplicate matrix case')
  const visited = new Set<string>()
  const visiting = new Set<string>()
  const ordered: MatrixCase[] = []
  function visit(id: string) {
    const entry = byId.get(id)
    if (!entry) throw Error('Unknown matrix case or dependency')
    if (visiting.has(id)) throw Error('Cyclic matrix dependencies')
    if (visited.has(id)) return
    visiting.add(id)
    for (const dependency of entry.dependsOn) visit(dependency)
    visiting.delete(id)
    visited.add(id)
    ordered.push(entry)
  }
  // Validate the entire file even when selecting only a subset.
  for (const entry of cases) visit(entry.id)
  visited.clear()
  visiting.clear()
  ordered.length = 0
  for (const id of selected) visit(id)
  return ordered
}

/** Executes independent cases after failures, but never ignores dependencies or ambiguous shared funds. */
export async function runMatrix(options: {
  cases: readonly MatrixCase[]
  selected: readonly string[]
  report: MatrixReport
  execute(id: string): Promise<void> | Promise<undefined | { status: 'UNSUPPORTED' }>
  save(report: MatrixReport): void
  summarize(error: unknown): unknown
  onResult?(id: string, result: MatrixResult): void
}) {
  const ordered = selectCases(options.cases, options.selected)
  const { report } = options
  const put = (id: string, result: MatrixResult) => {
    report.cases[id] = result
    options.save(report)
    options.onResult?.(id, result)
  }
  for (const entry of ordered) {
    const previous = report.cases[entry.id]
    if (['PASS', 'UNSUPPORTED'].includes(previous?.status ?? '') && !entry.always) continue
    const blockers = entry.dependsOn.filter((id) => report.cases[id]?.status !== 'PASS')
    for (const other of options.cases) {
      if (other.id === entry.id || !entry.resources?.some((r) => other.resources?.includes(r)))
        continue
      if (['RUNNING', 'RECOVERY_REQUIRED'].includes(report.cases[other.id]?.status ?? ''))
        blockers.push(other.id)
    }
    if (blockers.length) {
      // Do not erase an unresolved operation's identity when its dependency is unavailable.
      if (previous?.status === 'RUNNING' || previous?.status === 'RECOVERY_REQUIRED') {
        put(entry.id, { ...previous, blockers })
      } else put(entry.id, { status: 'BLOCKED', attempts: previous?.attempts ?? 0, blockers })
      continue
    }
    if (previous) report.history.push({ id: entry.id, result: previous })
    const running: MatrixResult = {
      status: 'RUNNING',
      attempts: (previous?.attempts ?? 0) + 1,
      startedAt: new Date().toISOString(),
    }
    put(entry.id, running) // A persistence failure must stop before any side effect.
    let failure: unknown
    let failed = false
    let unsupported = false
    try {
      const outcome = await options.execute(entry.id)
      unsupported = outcome?.status === 'UNSUPPORTED'
      if (unsupported && !entry.readOnly) throw Error('Funded cases cannot be unsupported')
    } catch (error) {
      failure = error
      failed = true
    }
    put(entry.id, {
      ...running,
      status: failed
        ? entry.readOnly
          ? 'FAIL'
          : 'RECOVERY_REQUIRED'
        : unsupported
          ? 'UNSUPPORTED'
          : 'PASS',
      finishedAt: new Date().toISOString(),
      ...(failed ? { errors: options.summarize(failure) } : {}),
    })
  }
  return ordered.every((entry) =>
    ['PASS', 'UNSUPPORTED'].includes(report.cases[entry.id]?.status ?? ''),
  )
}

/** Records stage evidence without inferring success merely because execution advanced. */
export function recordStage(
  report: MatrixReport,
  id: string,
  phase: string,
  event: string,
  details: Record<string, unknown>,
  at: string,
) {
  report.stages ??= {}
  report.stages[id] ??= {}
  const stages = report.stages[id]
  stages[phase] = {
    at,
    event,
    status:
      event === 'stage.unsupported'
        ? 'UNSUPPORTED'
        : event === 'stage.passed' || event === 'case.passed'
          ? 'PASS'
          : event === 'matrix.case-error'
            ? 'FAIL'
            : stages[phase]?.status === 'PASS' || stages[phase]?.status === 'FAIL'
              ? stages[phase].status
              : 'OBSERVED',
    details: { ...stages[phase]?.details, ...details },
  }
}
