import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import {
  type MatrixCase,
  type MatrixReport,
  recordStage,
  runMatrix,
  selectCases,
} from './matrix.js'

const cases: MatrixCase[] = [
  { id: 'rpc', group: 'setup', dependsOn: [], readOnly: true, always: true },
  { id: 'payment', group: 'pay', dependsOn: ['rpc'], resources: ['usdc'] },
  { id: 'other-payment', group: 'pay', dependsOn: ['rpc'], resources: ['usdc'] },
  { id: 'roundtrip', group: 'bridge', dependsOn: ['rpc'] },
  { id: 'return', group: 'bridge', dependsOn: ['roundtrip'] },
]
function fixture(report: MatrixReport = { version: 1, cases: {}, history: [] }) {
  const executed: string[] = []
  const saved: MatrixReport[] = []
  return {
    report,
    executed,
    saved,
    options: {
      cases,
      selected: cases.map(({ id }) => id),
      report,
      execute: async (id: string) => {
        executed.push(id)
      },
      save: (value: MatrixReport) => {
        saved.push(structuredClone(value))
      },
      summarize: () => 'redacted',
    },
  }
}
test('continues independent branches but blocks shared funds after ambiguity', async () => {
  const f = fixture()
  expect(
    await runMatrix({
      ...f.options,
      execute: async (id) => {
        f.executed.push(id)
        if (id === 'payment') throw Error('fail')
      },
    }),
  ).toBe(false)
  expect(f.executed).toEqual(['rpc', 'payment', 'roundtrip', 'return'])
  expect(f.report.cases['other-payment']?.blockers).toEqual(['payment'])
  expect(f.report.cases.payment?.status).toBe('RECOVERY_REQUIRED')
})
test('partial selection includes dependencies and excludes unrelated cases', async () => {
  const f = fixture()
  await runMatrix({ ...f.options, selected: ['return'] })
  expect(f.executed).toEqual(['rpc', 'roundtrip', 'return'])
})
test('resume skips passes, reruns preflight, resolves failures, retains history', async () => {
  const f = fixture()
  await runMatrix({
    ...f.options,
    execute: async (id) => {
      if (id === 'roundtrip') throw Error()
    },
  })
  expect(f.report.cases.return?.status).toBe('BLOCKED')
  await runMatrix(f.options)
  expect(f.executed).toEqual(['rpc', 'roundtrip', 'return'])
  expect(f.report.cases.roundtrip?.attempts).toBe(2)
  expect(
    f.report.history.some(
      ({ id, result }) => id === 'roundtrip' && result.status === 'RECOVERY_REQUIRED',
    ),
  ).toBe(true)
})
test('a failed prerequisite blocks only its dependents', async () => {
  const f = fixture()
  const independent = { id: 'other-rpc', group: 'setup', dependsOn: [], readOnly: true }
  await runMatrix({
    ...f.options,
    cases: [...cases, independent],
    selected: ['return', 'other-rpc'],
    execute: async (id) => {
      f.executed.push(id)
      if (id === 'rpc') throw Error()
    },
  })
  expect(f.executed).toEqual(['rpc', 'other-rpc'])
  expect(f.report.cases.return?.blockers).toEqual(['roundtrip'])
})
test('persistence failure prevents execution and stops the suite', async () => {
  const f = fixture()
  await expect(
    runMatrix({
      ...f.options,
      save: () => {
        throw Error('disk full')
      },
    }),
  ).rejects.toThrow('disk full')
  expect(f.executed).toEqual([])
})
test('crash records reach recovery instead of being marked passed', async () => {
  const f = fixture({
    version: 1,
    cases: { roundtrip: { status: 'RUNNING', attempts: 1 } },
    history: [],
  })
  await runMatrix({
    ...f.options,
    selected: ['return'],
    execute: async (id) => {
      f.executed.push(id)
      if (id === 'roundtrip') throw Error('needs reconciliation')
    },
  })
  expect(f.report.cases.roundtrip?.status).toBe('RECOVERY_REQUIRED')
  expect(f.report.cases.return?.status).toBe('BLOCKED')
})
test('unselected unresolved payment blocks another user of the same funds', async () => {
  const f = fixture({
    version: 1,
    cases: { payment: { status: 'RUNNING', attempts: 1 } },
    history: [],
  })
  await runMatrix({ ...f.options, selected: ['other-payment'] })
  expect(f.executed).toEqual(['rpc'])
})
test.each([
  { graph: [...cases, cases[0] as MatrixCase] },
  { graph: [{ id: 'bad', group: 'x', dependsOn: ['missing'] }] },
  { graph: [{ id: 'cycle', group: 'x', dependsOn: ['cycle'] }] },
])('rejects malformed graphs before executing', ({ graph }) => {
  expect(() => selectCases(graph, [])).toThrow()
})
test('rejects unknown selection', () => {
  expect(() => selectCases(cases, ['missing'])).toThrow()
})

test('stage evidence distinguishes observed activity from asserted success and failure', () => {
  const report: MatrixReport = { version: 1, cases: {}, history: [] }
  recordStage(report, 'pay', 'receipt', 'destination.receipt-check', { hash: 'public-hash' }, 'now')
  expect(report.stages?.pay?.receipt?.status).toBe('OBSERVED')
  recordStage(report, 'pay', 'receipt', 'stage.passed', {}, 'later')
  expect(report.stages?.pay?.receipt?.status).toBe('PASS')
  recordStage(report, 'pay', 'receipt', 'matrix.case', {}, 'later')
  expect(report.stages?.pay?.receipt?.status).toBe('PASS')
  recordStage(report, 'pay', 'balance', 'matrix.case-error', { errors: ['redacted'] }, 'last')
  expect(report.stages?.pay?.balance?.status).toBe('FAIL')
})

const configured = JSON.parse(
  readFileSync(new URL('./relay-matrix.json', import.meta.url), 'utf8'),
) as { cases: MatrixCase[] }
test.each(configured.cases.map(({ id }) => ({ failedId: id })))(
  'actual matrix resumes after interruption at $failedId',
  async ({ failedId }) => {
    const report: MatrixReport = { version: 1, cases: {}, history: [] }
    const executed: string[] = []
    const options = {
      cases: configured.cases,
      selected: configured.cases.map(({ id }) => id),
      report,
      save: () => {},
      summarize: () => 'redacted',
      execute: async (id: string) => {
        if (id === failedId) throw Error('injected interruption')
      },
    }
    expect(await runMatrix(options)).toBe(false)
    const alreadyPassed = new Set(
      Object.entries(report.cases)
        .filter(([, value]) => value.status === 'PASS')
        .map(([id]) => id),
    )
    expect(
      await runMatrix({
        ...options,
        execute: async (id) => {
          executed.push(id)
        },
      }),
    ).toBe(true)
    for (const id of executed) {
      const entry = configured.cases.find((entry) => entry.id === id)
      expect(entry?.always || !alreadyPassed.has(id)).toBe(true)
    }
  },
)

test('unsupported read-only cases are terminal observations but not successful dependencies', async () => {
  const report: MatrixReport = { version: 1, cases: {}, history: [] }
  const graph: MatrixCase[] = [
    { id: 'quote', group: 'quotes', dependsOn: [], readOnly: true },
    { id: 'dependent', group: 'x', dependsOn: ['quote'] },
  ]
  const options = {
    cases: graph,
    selected: ['quote'],
    report,
    execute: async () => ({ status: 'UNSUPPORTED' as const }),
    save: () => {},
    summarize: () => 'redacted',
  }
  expect(await runMatrix(options)).toBe(true)
  expect(report.cases.quote?.status).toBe('UNSUPPORTED')
  expect(await runMatrix({ ...options, selected: ['dependent'] })).toBe(false)
  expect(report.cases.dependent?.status).toBe('BLOCKED')
})
