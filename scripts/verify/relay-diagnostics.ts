const names = new Set([
  'Error',
  'AssertionError',
  'TypeError',
  'AbortError',
  'TimeoutError',
  // machine-fetch errors, by their namespaced `name`.
  'Errors.BaseError',
  'Errors.InvalidConfigurationError',
  'Errors.OperationStoreError',
  'Funder.FundingError',
  'Funder.NoRouteError',
  'Funder.FundingRecoveryError',
  'Funder.FundingLimitError',
  'Funder.InsufficientFundsError',
  'Funder.SourceBalanceError',
  'Policy.InvalidPaymentError',
  'Policy.LimitExceededError',
  'CrossChainFunder.OperationMismatchError',
  'HttpRequestError',
  'RpcRequestError',
  'TransactionReceiptNotFoundError',
  'WaitForTransactionReceiptTimeoutError',
  'TransactionExecutionError',
  'CallExecutionError',
  'ContractFunctionExecutionError',
  'ContractFunctionRevertedError',
])
const codes = new Set(['ETIMEDOUT', 'ECONNRESET', 'ENOTFOUND', 'ECONNREFUSED', 'ERR_ASSERTION'])

/** Reports bounded cause categories without exposing upstream messages, payloads, or stacks. */
export function errorSummary(error: unknown) {
  const causes: { name: string; code?: string | number }[] = []
  const seen = new Set<unknown>()
  let current = error
  while (current instanceof Error && !seen.has(current) && causes.length < 5) {
    seen.add(current)
    const code = (current as Error & { code?: unknown }).code
    causes.push({
      name: names.has(current.name) ? current.name : 'UnrecognizedError',
      ...(typeof code === 'number' && Number.isSafeInteger(code) && Math.abs(code) <= 32768
        ? { code }
        : typeof code === 'string' && codes.has(code)
          ? { code }
          : {}),
    })
    current = current.cause
  }
  return causes.length ? causes : [{ name: 'UnknownError' }]
}
