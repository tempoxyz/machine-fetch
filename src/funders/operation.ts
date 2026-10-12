import { FundingError } from '../core/errors.js'
import { immutableSnapshot } from '../core/immutable.js'
import { nowSeconds, sleep } from '../core/time.js'
import type {
  CrossChainOperation,
  CrossChainOperationStore,
  CrossChainRoute,
} from '../interfaces/cross-chain.js'

/** Relay submission may have moved funds and must be reconciled before retrying. */
export class CrossChainRecoveryError extends FundingError {
  override readonly name: string = 'CrossChainRecoveryError'
  /** Identity of the ambiguous funding operation; reconcile it before submitting another. */
  readonly operationId: string

  constructor(operationId: string, options: Readonly<{ cause?: unknown; message?: string }> = {}) {
    super(
      options.message ??
        `Cross-chain state is ambiguous; reconcile operation ${operationId} before retrying`,
      { cause: options.cause },
    )
    this.operationId = operationId
  }
}

/** Terminal provider completion of a settled operation. */
export type Settlement = Readonly<{ reference: string; amountIn?: bigint; amountOut?: bigint }>

/**
 * Submits only a newly claimed operation, then waits for provider completion. A claimed operation
 * that cannot be submitted (expired quote or cancellation) is released when the store supports it,
 * because nothing was broadcast; otherwise it stays claimed for reconciliation.
 */
export async function settleOperation(
  options: Readonly<{
    operation: CrossChainOperation
    route: CrossChainRoute
    store: CrossChainOperationStore
    signal: AbortSignal
    submit: boolean
    pollIntervalMs: number
  }>,
): Promise<Settlement> {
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
      const result = await route.submit({ quote: operation.quote, request })
      if (!result.reference.trim())
        throw new FundingError('Cross-chain submission has no reference')
      // Persist even if cancellation arrived while the provider accepted the transfer.
      await store.setReference(operation.id, result.reference)
      operation = immutableSnapshot({ ...operation, reference: result.reference })
    }
    while (true) {
      signal.throwIfAborted()
      const result = await route.status(operation, { signal })
      signal.throwIfAborted()
      if (result.status === 'completed')
        return {
          reference: operation.reference ?? operation.id,
          ...(result.amountIn !== undefined ? { amountIn: result.amountIn } : {}),
          ...(result.amountOut !== undefined ? { amountOut: result.amountOut } : {}),
        }
      if (result.status !== 'pending')
        throw new FundingError(`Cross-chain operation requires reconciliation: ${result.status}`)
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
    return { reason: new FundingError('Cross-chain quote expired before submission') }
  return undefined
}

/** Releases a claim proven unsubmitted and rethrows its reason, or keeps it for reconciliation. */
async function releaseUnsubmitted(
  operation: CrossChainOperation,
  store: CrossChainOperationStore,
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
