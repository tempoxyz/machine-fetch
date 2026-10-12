import type {
  BoundedCrossChainQuote,
  CrossChainOperation,
  CrossChainOperationStore,
  CrossChainRoute,
  EstimatedCrossChainQuote,
} from '../interfaces/operation.js'
import type { CrossChainResult } from '../interfaces/route.js'
import { CrossChainRecoveryError, FundingError } from './errors.js'
import { immutableSnapshot } from './immutable.js'
import { nowSeconds, sleep } from './time.js'

/**
 * Submits only a newly claimed operation, then waits for provider completion. A claimed operation
 * that cannot be submitted (expired quote or cancellation) is released when the store supports it,
 * because nothing was broadcast; otherwise it stays claimed for reconciliation.
 */
export async function settleOperation(
  options: Readonly<{
    operation: CrossChainOperation
    route: CrossChainRoute
    store: CrossChainOperationStore<CrossChainOperation>
    signal: AbortSignal
    submit: boolean
    pollIntervalMs: number
  }>,
): Promise<CrossChainResult> {
  let operation = immutableSnapshot(options.operation)
  const { route, store, signal } = options
  if (options.submit) {
    // Checked synchronously before submit, so no await can let the quote expire in between.
    const failure = unsubmittable(operation, signal)
    if (failure) await releaseUnsubmitted(operation, store, failure)
  }
  try {
    signal.throwIfAborted()
    if (options.submit) {
      const request = Object.freeze({ ...operation.request, signal })
      const result =
        route.executionMode === 'provider-managed'
          ? await route.submit({
              quote: operation.quote as EstimatedCrossChainQuote,
              request,
            })
          : await route.submit({
              quote: operation.quote as BoundedCrossChainQuote,
              request,
            })
      if (!result.reference.trim()) throw new FundingError('Relay submission has no reference')
      // Persist even if cancellation arrived while the provider accepted the transfer.
      await store.setReference(operation.id, result.reference)
      operation = immutableSnapshot({ ...operation, reference: result.reference })
    }
    while (true) {
      signal.throwIfAborted()
      const result =
        route.executionMode === 'provider-managed'
          ? await route.status(operation as CrossChainOperation<EstimatedCrossChainQuote>, {
              signal,
            })
          : await route.status(operation as CrossChainOperation<BoundedCrossChainQuote>, { signal })
      signal.throwIfAborted()
      if (result.status === 'completed')
        return {
          status: 'confirmed',
          reference: operation.reference ?? operation.id,
          ...(result.amountIn !== undefined ? { amountIn: result.amountIn } : {}),
          ...(result.amountOut !== undefined ? { amountOut: result.amountOut } : {}),
        }
      if (result.status !== 'pending')
        throw new FundingError(`Relay operation requires reconciliation: ${result.status}`)
      await sleep(options.pollIntervalMs, signal)
    }
  } catch (cause) {
    throw new CrossChainRecoveryError(operation.id, { cause })
  }
}

/** Why a claimed operation must not be submitted now, if anything. */
function unsubmittable(
  operation: CrossChainOperation,
  signal: AbortSignal,
): Readonly<{ reason: unknown }> | undefined {
  if (signal.aborted) return { reason: signal.reason }
  if (operation.quote.expiresAt <= nowSeconds())
    return { reason: new FundingError('Relay quote expired before submission') }
  return undefined
}

/** Releases a claim proven unsubmitted and rethrows its reason, or keeps it for reconciliation. */
async function releaseUnsubmitted(
  operation: CrossChainOperation,
  store: CrossChainOperationStore<CrossChainOperation>,
  failure: Readonly<{ reason: unknown }>,
): Promise<never> {
  if (!store.release) throw new CrossChainRecoveryError(operation.id, { cause: failure.reason })
  try {
    await store.release(operation.id)
  } catch (cause) {
    throw new CrossChainRecoveryError(operation.id, { cause })
  }
  throw failure.reason
}
