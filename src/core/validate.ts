import { FundingError } from './errors.js'

/** Largest ERC-20/TIP-20 decimal value representable by the uint8 convention. */
const maxTokenDecimals = 255

/** Whether a value is a valid token decimal count. */
export function isTokenDecimals(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && value <= maxTokenDecimals
}

/** Whether a value is a 20-byte hex EVM address, ignoring checksum case. */
export function isEvmAddress(value: string): boolean {
  return /^0x[\da-f]{40}$/i.test(value)
}

/** Whether a value is a non-array object. */
export function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Validates the shared optional quote settings of route-quoting funders. */
export function assertQuoteOptions(
  options: Readonly<{ concurrency?: number | undefined; timeoutMs?: number | undefined }>,
): void {
  if (
    options.concurrency !== undefined &&
    (!Number.isInteger(options.concurrency) || options.concurrency <= 0)
  )
    throw new FundingError('concurrency must be a positive integer')
  if (options.timeoutMs !== undefined && !isPositive(options.timeoutMs))
    throw new FundingError('timeoutMs must be a positive number')
}

/** Whether a value is a finite number greater than zero. */
export function isPositive(value: number): boolean {
  return Number.isFinite(value) && value > 0
}
