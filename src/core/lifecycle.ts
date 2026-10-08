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

/** Submits only a newly claimed operation, then waits for provider completion. */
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
  try {
    signal.throwIfAborted()
    if (options.submit) {
      if (operation.quote.expiresAt <= Math.floor(Date.now() / 1000))
        throw new FundingError('Relay quote expired before submission')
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
      await pause(options.pollIntervalMs, signal)
    }
  } catch (cause) {
    throw new CrossChainRecoveryError(operation.id, { cause })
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
