import { FundingError, FundingRecoveryError, UnsubmittedError } from '../core/errors.js'
import { immutableSnapshot } from '../core/immutable.js'
import { sleep } from '../core/time.js'
import { isRecord, isText } from '../core/validate.js'
import type {
  CrossChainOperation,
  CrossChainOperationStore,
  CrossChainRoute,
} from '../interfaces/cross-chain.js'
import { encode } from '../stores/serialization.js'

/** Terminal provider completion of a settled operation. */
export type Settlement = Readonly<{
  /** Provider submission reference, when one was returned now or saved earlier. */
  reference?: string
  /** Actual source spend, when the provider reports it. */
  amountIn?: bigint
  /** Distinct destination transactions the provider named for the delivery, if any. */
  destinationTxs?: readonly string[]
}>

/**
 * Submits only a newly claimed operation, then waits for provider completion. Before accepting a
 * status other than `pending` or `completed` without a reference, it rereads the operation and polls
 * again with a reference saved since, such as by the worker that claimed it, when the reread is the
 * same claim rather than a later one for the same ID after a release. A claimed operation
 * that cannot be submitted (expired quote or cancellation), or whose built-in route refused it
 * before signing or saving a reference, is released when the store supports it, because nothing
 * was broadcast, and then fails with a plain FundingError; otherwise it stays claimed for
 * reconciliation. A bounded route that reports spending more than its quote's
 * `maxAmountIn` needs reconciliation too.
 */
export async function settleOperation(
  options: Readonly<{
    operation: CrossChainOperation
    route: CrossChainRoute
    store: CrossChainOperationStore
    signal: AbortSignal
    submit: boolean
    pollIntervalMs: number
    /**
     * The caller's own cancellation, when it holds back aborting `signal` until submission starts,
     * so a claim cancelled before submission is released rather than abandoned.
     */
    cancel?: AbortSignal | undefined
    /** Called synchronously just before `route.submit`, once the claim is known submittable. */
    onSubmit?: (() => void) | undefined
  }>,
): Promise<Settlement> {
  let operation = immutableSnapshot(options.operation)
  const { route, store, signal } = options
  let reference = operation.reference
  if (options.submit) {
    // Checked synchronously before submit, so no await can let the quote expire in between.
    const failure = unsubmittable(operation, signal, options.cancel)
    if (failure) await releaseUnsubmitted(operation, store, failure)
    options.onSubmit?.()
  }
  try {
    if (options.submit) {
      const request = Object.freeze({ ...operation.request, signal })
      let saved: string | undefined
      // Lets a route persist the reference that will name its submission, such as a signed
      // transaction's hash, before broadcasting, so a crash in between stays reconcilable.
      const saveReference = async (value: string): Promise<void> => {
        if (!isText(value))
          throw new FundingError('Cross-chain submission reference must be a non-empty string')
        if (saved !== undefined && saved !== value)
          throw new FundingError('Cross-chain submission already saved a different reference')
        if (saved === value) return
        await store.setReference(operation.id, value)
        saved = value
        reference = value
      }
      const result: unknown = await route.submit(
        Object.freeze({ quote: operation.quote, request, saveReference }),
      )
      const submitted = isRecord(result) ? result.reference : undefined
      if (!isText(submitted)) throw new FundingError('Cross-chain submission has no reference')
      if (saved !== undefined && submitted !== saved)
        throw new FundingError(
          'Cross-chain submission returned a reference other than the one it saved',
        )
      reference = submitted
      // Persist even if cancellation arrived while the provider accepted the transfer.
      if (saved === undefined) await store.setReference(operation.id, submitted)
      operation = immutableSnapshot({ ...operation, reference: submitted })
    }
    while (true) {
      signal.throwIfAborted()
      const result = await route.status(operation, { signal })
      signal.throwIfAborted()
      if (result.status === 'completed') {
        if (overspent(operation, route, result.amountIn))
          throw new FundingError(
            'Cross-chain route reported spending more than the quoted maximum input',
          )
        const destinationTxs = transactionsOf(result.destinationTxs)
        return Object.freeze({
          ...(reference === undefined ? {} : { reference }),
          ...(typeof result.amountIn === 'bigint' ? { amountIn: result.amountIn } : {}),
          ...(destinationTxs.length === 0 ? {} : { destinationTxs }),
        })
      }
      if (result.status !== 'pending') {
        // Another worker may have saved its reference since this operation was read, and a route
        // polled without it can report a send that landed as never made.
        // The ID may have been released and claimed again for other terms, whose reference this
        // operation's quote must not be polled with.
        const stored = reference === undefined ? await store.get(operation.id) : undefined
        const saved = stored?.reference
        if (!isText(saved) || !sameClaim(stored as CrossChainOperation, operation))
          throw new FundingError(`Cross-chain operation requires reconciliation: ${result.status}`)
        reference = saved
        operation = immutableSnapshot({ ...operation, reference: saved })
        continue
      }
      await sleep(options.pollIntervalMs, signal)
    }
  } catch (cause) {
    // A built-in route refused before it signed or saved anything, so nothing can land.
    if (cause instanceof UnsubmittedError && reference === undefined)
      await releaseUnsubmitted(operation, store, {
        reason: cause,
        error: new FundingError(cause.shortMessage),
      })
    throw recoveryError(operation.id, reference, { cause })
  }
}

/**
 * Whether a stored operation is the same claim: the same ID, route, requirement, request, and quote,
 * compared as stores record them, so a round trip through a built-in store compares equal. An
 * operation that cannot be recorded throws an OperationStoreError.
 */
function sameClaim(stored: CrossChainOperation, operation: CrossChainOperation): boolean {
  return claimOf(stored) === claimOf(operation)
}

function claimOf({ id, route, requirementKey, request, quote }: CrossChainOperation): string {
  return encode({ id, route, requirementKey, request, quote })
}

/** Whether a bounded route reports an actual spend above the quote's guaranteed maximum. */
function overspent(
  operation: CrossChainOperation,
  route: CrossChainRoute,
  amountIn: unknown,
): boolean {
  const { maxAmountIn } = operation.quote as Partial<Record<'maxAmountIn', unknown>>
  return (
    route.executionMode !== 'providerManaged' &&
    typeof amountIn === 'bigint' &&
    typeof maxAmountIn === 'bigint' &&
    amountIn > maxAmountIn
  )
}

/** Most destination transactions read for one delivery; a provider fills with one or a few. */
const maxDestinationTxs = 8

/**
 * The distinct, case-insensitively deduplicated transaction hashes a provider named. A malformed
 * list is ignored, so a route bug cannot block confirmation by balance.
 */
function transactionsOf(value: unknown): readonly string[] {
  if (!Array.isArray(value) || !value.every((hash) => typeof hash === 'string' && hash.trim()))
    return []
  const distinct = new Map<string, string>()
  // Stryker disable next-line MethodExpression: either case folds duplicates into one key
  for (const hash of value as string[]) distinct.set(hash.toLowerCase(), hash)
  return distinct.size > maxDestinationTxs ? [] : Object.freeze([...distinct.values()])
}

/** Funds may have moved for an operation; carries its provider reference when one is known. */
export function recoveryError(
  operationId: string,
  reference: string | undefined,
  options: Readonly<{ cause?: unknown; message?: string }> = {},
): FundingRecoveryError {
  return new FundingRecoveryError(
    operationId,
    // Stryker disable next-line ConditionalExpression: an explicit undefined reference is stored exactly like an omitted one
    reference === undefined ? options : { ...options, reference },
  )
}

/**
 * Why a claimed operation must not be submitted now, if anything: the raw reason, kept as the cause
 * of a recovery error, and the plain error reported once the claim is released.
 */
function unsubmittable(
  operation: CrossChainOperation,
  signal: AbortSignal,
  cancel: AbortSignal | undefined,
): Readonly<{ reason: unknown; error: FundingError }> | undefined {
  const cancelled = signal.aborted ? signal : cancel?.aborted ? cancel : undefined
  if (cancelled)
    return {
      reason: cancelled.reason,
      error: new FundingError('Cross-chain funding was cancelled before submission', {
        cause: cancelled.reason,
      }),
    }
  if (operation.quote.expiresAt <= Date.now()) {
    const error = new FundingError('Cross-chain quote expired before submission')
    return { reason: error, error }
  }
  return undefined
}

/**
 * Releases a claim proven unsubmitted and then throws a plain FundingError, or keeps it for
 * reconciliation when it cannot be released.
 */
async function releaseUnsubmitted(
  operation: CrossChainOperation,
  store: CrossChainOperationStore,
  failure: Readonly<{ reason: unknown; error: FundingError }>,
): Promise<never> {
  if (!store.release) throw new FundingRecoveryError(operation.id, { cause: failure.reason })
  try {
    await store.release(operation.id)
  } catch (cause) {
    throw new FundingRecoveryError(operation.id, { cause })
  }
  throw failure.error
}
