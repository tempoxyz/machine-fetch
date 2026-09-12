import { FundingError, RelayReconciliationError } from '../errors.js'
import { immutableSnapshot } from '../immutable.js'
import type { RelayExec, RelayQuote, RelayRequest, RelayResult } from '../relay.js'
import type { FundingSpend, MaybePromise } from '../types.js'

/** A fee maximum; included fees are already covered by maxAmountIn. */
export type RelayFee = FundingSpend &
  Readonly<{
    kind: 'provider' | 'gas'
    includedInAmountIn: boolean
  }>

/** Executable delivery and spending guarantees, validated by the trusted route. */
export type GuaranteedRelayQuote = RelayQuote &
  Readonly<{
    amountOut: bigint
    minAmountOut: bigint
    maxAmountIn: bigint
    expiresAt: number
    /** Complete maximum fees, including source gas and approval transactions. */
    fees: readonly RelayFee[]
  }>

/** Durable identity and immutable funding intent saved before any submission. */
export type RelayOperation = Readonly<{
  id: string
  route: string
  requirementKey: string
  request: Omit<RelayRequest, 'signal'>
  quote: GuaranteedRelayQuote
  reference?: string
}>

/** Application-owned durable storage; claim must atomically insert only when absent. */
export type RelayOperationStore = Readonly<{
  get(id: string): MaybePromise<RelayOperation | undefined>
  claim(operation: RelayOperation): MaybePromise<boolean>
  /** Atomically attach a reference; reject attempts to replace a different reference. */
  setReference(id: string, reference: string): MaybePromise<void>
}>

/** Provider state; only completed permits payment credential creation. */
export type RelayStatus = Readonly<{
  status: 'pending' | 'completed' | 'refunded' | 'actionRequired'
}>

/** Resumable route whose status lookup also works after an ambiguous submit. */
export type ResumableRelayRoute = Readonly<{
  name: string
  quote(request: RelayRequest): MaybePromise<GuaranteedRelayQuote>
  /** Use request.id for provider idempotency and recovery, before broadcasting. */
  submit(
    input: RelayExec & Readonly<{ quote: GuaranteedRelayQuote }>,
  ): MaybePromise<{ reference: string }>
  /** Recover using operation.id/quote when submit returned no reference; never resubmit. */
  status(
    operation: RelayOperation,
    context: Readonly<{ signal: AbortSignal }>,
  ): MaybePromise<RelayStatus>
}>

/** Submits only a newly claimed operation, then waits for provider completion. */
export async function settleOperation(
  options: Readonly<{
    operation: RelayOperation
    route: ResumableRelayRoute
    store: RelayOperationStore
    signal: AbortSignal
    submit: boolean
    pollIntervalMs: number
  }>,
): Promise<RelayResult> {
  let operation = immutableSnapshot(options.operation)
  const { route, store, signal } = options
  try {
    signal.throwIfAborted()
    if (options.submit) {
      if (operation.quote.expiresAt <= Math.floor(Date.now() / 1000))
        throw new FundingError('Relay quote expired before submission')
      const result = await route.submit({
        quote: operation.quote,
        request: Object.freeze({ ...operation.request, signal }),
      })
      if (!result.reference.trim()) throw new FundingError('Relay submission has no reference')
      // Persist even if cancellation arrived while the provider accepted the transfer.
      await store.setReference(operation.id, result.reference)
      operation = immutableSnapshot({ ...operation, reference: result.reference })
    }
    while (true) {
      signal.throwIfAborted()
      const result = await route.status(operation, { signal })
      signal.throwIfAborted()
      if (result.status === 'completed')
        return { status: 'confirmed', reference: operation.reference ?? operation.id }
      if (result.status !== 'pending')
        throw new FundingError(`Relay operation requires reconciliation: ${result.status}`)
      await pause(options.pollIntervalMs, signal)
    }
  } catch (cause) {
    throw new RelayReconciliationError(operation.id, { cause })
  }
}

function pause(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort)
      resolve()
    }, milliseconds)
    signal.addEventListener('abort', abort, { once: true })
  })
}
