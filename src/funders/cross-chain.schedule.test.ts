import fc from 'fast-check'
import type { Address } from 'viem'
import { expect, test } from 'vitest'
import { baseUsdcAccount, tempoOusdAccount } from '../../test/fixtures/accounts.js'
import { FundingError, FundingRecoveryError } from '../core/errors.js'
import { resolvePolicy } from '../core/policy.js'
import type {
  BoundedCrossChainQuote,
  CrossChainOperationStore,
  CrossChainRequest,
} from '../interfaces/cross-chain.js'
import { memoryStore } from '../stores/memory.js'
import { crossChainFunder } from './cross-chain.js'

const account: Address = '0x0000000000000000000000000000000000000001'
const from = {
  ...tempoOusdAccount(account),
  asset: '0x0000000000000000000000000000000000000002' as const,
}
const to = baseUsdcAccount(account)
const requirement = {
  protocol: 'x402',
  method: 'exact',
  intent: 'charge',
  network: to.network,
  asset: to.asset,
  amount: 100n,
}
const policy = resolvePolicy({
  maxFundingSpend: [{ network: from.network, asset: from.asset, amount: 101n }],
})

/** True with probability 1/n. */
const oneIn = (n: number) => fc.nat({ max: n - 1 }).map((draw) => draw === 0)

function quote(request: CrossChainRequest): BoundedCrossChainQuote {
  return {
    amountIn: 100n,
    maxAmountIn: 101n,
    amountOut: request.amountOut,
    minAmountOut: request.amountOut,
    reference: 'quote',
    expiresAt: request.deadlineAt,
    fees: [],
  }
}

/**
 * One provider and one store shared by every worker. Each async step waits for the scheduler and
 * may fail before its effect or lose its response after it, as networks and disks do.
 */
function world(scheduler: fc.Scheduler, faults: readonly boolean[]) {
  let draws = 0
  let submissions = 0
  const step = async <value>(label: string, effect: () => value | Promise<value>) => {
    await scheduler.schedule(Promise.resolve(), label)
    if (faults[draws++]) throw new Error(`${label} failed`)
    const result = await effect()
    if (faults[draws++]) throw new Error(`${label} response lost`)
    return result
  }
  const backing = memoryStore()
  const store: CrossChainOperationStore = {
    get: (id) => step('get', () => backing.get(id)),
    list: () => step('list', () => backing.list()),
    claim: (operation) => step('claim', () => backing.claim(operation)),
    setReference: (id, reference) =>
      step('setReference', () => backing.setReference(id, reference)),
    release: (id) => step('release', () => backing.release?.(id)),
  }
  const status = () => ({ status: submissions ? 'completed' : 'actionRequired' }) as const
  return {
    backing,
    status,
    submissions: () => submissions,
    worker(submitted: () => void) {
      return crossChainFunder({
        from,
        to,
        routes: [
          {
            name: 'route',
            quote: (request) => step('quote', () => quote(request)),
            submit: () =>
              step('submit', () => {
                submissions++
                submitted()
                return { reference: 'transfer' }
              }),
            status: () => step('status', status),
          },
        ],
        balance: () => step('balance', () => (submissions ? 100n : 0n)),
        operations: store,
        // A failed balance read is retried, so keep retries from waiting on real time.
        pollIntervalMs: 1,
      })
    },
  }
}

test('concurrent workers under arbitrary interleavings, faults, and cancellation never submit twice', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.scheduler(),
      fc.integer({ min: 1, max: 3 }),
      fc.array(oneIn(20), { minLength: 80, maxLength: 80 }),
      fc.array(oneIn(4), { minLength: 3, maxLength: 3 }),
      async (scheduler, workers, faults, aborts) => {
        const shared = world(scheduler, faults)
        const submitted = new Set<number>()
        const outcomes = await scheduler.waitFor(
          Promise.allSettled(
            Array.from({ length: workers }, (_, worker) => {
              const controller = new AbortController()
              if (aborts[worker])
                void scheduler
                  .schedule(Promise.resolve(), `abort ${worker}`)
                  .then(() => controller.abort(new Error('cancelled')))
              return shared
                .worker(() => submitted.add(worker))
                .prepare(requirement, {
                  operationId: 'operation',
                  policy,
                  signal: controller.signal,
                })
            }),
          ),
        )
        await scheduler.waitIdle()

        expect(shared.submissions()).toBeLessThanOrEqual(1)
        outcomes.forEach((outcome, worker) => {
          if (outcome.status === 'fulfilled') expect(shared.submissions()).toBe(1)
          // Only an error that demands reconciliation may follow this worker's own submission.
          else if (outcome.reason instanceof FundingRecoveryError)
            expect(outcome.reason).toMatchObject({
              operationId: 'operation',
              reference: expect.toBeOneOf([undefined, 'transfer']),
            })
          else expect(submitted.has(worker)).toBe(false)
        })
        const saved = await shared.backing.get('operation')
        if (shared.submissions()) expect(saved).toBeDefined()

        // A later fault-free process reconciles whatever survived, without submitting again.
        const recovery = crossChainFunder({
          from,
          to,
          routes: [
            {
              name: 'route',
              quote,
              submit: () => expect.unreachable('recovery must not submit'),
              status: shared.status,
            },
          ],
          balance: () => (shared.submissions() ? 100n : 0n),
          operations: shared.backing,
        }).recover('operation')
        if (!saved)
          await expect(recovery).rejects.toThrow(new FundingError('Unknown funding operation'))
        else if (shared.submissions())
          await expect(recovery).resolves.toMatchObject({
            status: 'acquired',
            output: { amount: 100n },
          })
        else await expect(recovery).rejects.toBeInstanceOf(FundingRecoveryError)
      },
    ),
    { numRuns: 300 },
  )
})
