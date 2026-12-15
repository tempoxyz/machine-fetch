import type { PaymentRequirement } from '../interfaces/payment.js'
import type { AssetAmount } from '../interfaces/policy.js'
import { InvalidConfigurationError } from './errors.js'

/** Largest ERC-20/TIP-20 decimal value representable by the uint8 convention. */
const maxTokenDecimals = 255

/** Whether a value is a valid token decimal count. */
export function isTokenDecimals(value: unknown): value is number {
  // Number.isSafeInteger rejects every non-number, so the casts below see only numbers.
  return (
    Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= maxTokenDecimals
  )
}

/** Whether a value is a 0x-prefixed 20-byte hex EVM address, ignoring checksum case. */
export function isEvmAddress(value: string): boolean {
  return /^0x[\da-fA-F]{40}$/.test(value)
}

/** Whether a network is a canonical CAIP-2 EVM chain, `eip155:<chainId>` without leading zeros. */
export function isEvmNetwork(network: string): network is `eip155:${number}` {
  return /^eip155:[1-9]\d*$/.test(network)
}

/**
 * Comparable form of an asset or account identifier on a network. EVM addresses on EVM networks
 * compare case-insensitively; every other identifier must match exactly.
 */
export function canonicalIdentifier<identifier extends string | undefined>(
  network: string,
  identifier: identifier,
): identifier {
  return (
    identifier !== undefined && isEvmNetwork(network) && isEvmAddress(identifier)
      ? identifier.toLowerCase()
      : identifier
  ) as identifier
}

/** Key identifying an asset on a network, consistent with {@link canonicalIdentifier}. */
export function assetKey(asset: Readonly<{ network: string; asset: string }>): string {
  return JSON.stringify([asset.network, canonicalIdentifier(asset.network, asset.asset)])
}

/**
 * Identity of a payment's terms: protocol, method, intent, network, asset, amount, recipient, and
 * resource, encoded unambiguously (network and resource values themselves contain colons), with EVM
 * addresses compared case-insensitively.
 */
export function requirementKey({
  requirement,
}: Readonly<{ requirement: PaymentRequirement }>): string {
  const { network } = requirement
  return JSON.stringify([
    requirement.protocol,
    requirement.method,
    requirement.intent,
    network,
    canonicalIdentifier(network, requirement.asset),
    requirement.amount.toString(),
    canonicalIdentifier(network, requirement.recipient) ?? null,
    requirement.resource ?? null,
  ])
}

/** Rejects operation IDs that cannot identify a request. */
export function assertOperationId(operationId: unknown): asserts operationId is string {
  if (typeof operationId !== 'string' || !operationId.trim())
    throw new InvalidConfigurationError('Operation ID must be a non-empty string')
}

/** Rejects a payer that cannot identify a signing account. */
export function assertPayer(payer: unknown): asserts payer is string {
  if (typeof payer !== 'string' || !payer.trim())
    throw new InvalidConfigurationError('Payer must be a non-empty string')
}

/** Whether an optional payer is `account`; EVM addresses compare case-insensitively. */
export function isPayer(payer: string | undefined, account: string): boolean {
  return (
    payer === undefined ||
    payer === account ||
    (isEvmAddress(payer) && payer.toLowerCase() === account.toLowerCase())
  )
}

/** Whether a value is a string with a non-blank character. */
export function isText(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

/** Whether a value is a non-array object. */
export function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Whether a value is an {@link AssetAmount} with non-empty identifiers and a non-negative amount. */
export function isAssetAmount(value: unknown): value is AssetAmount {
  return (
    isRecord(value) &&
    isText(value.network) &&
    isText(value.asset) &&
    typeof value.amount === 'bigint' &&
    value.amount >= 0n
  )
}

/** Validates the shared optional quote settings of route-quoting funders. */
export function assertQuoteOptions(
  options: Readonly<{ concurrency?: number | undefined; timeoutMs?: number | undefined }>,
): void {
  if (
    options.concurrency !== undefined &&
    (!Number.isInteger(options.concurrency) || options.concurrency <= 0)
  )
    throw new InvalidConfigurationError('concurrency must be a positive integer')
  if (options.timeoutMs !== undefined && !isPositive(options.timeoutMs))
    throw new InvalidConfigurationError('timeoutMs must be a positive number')
}

/** Whether a value is a finite number greater than zero. */
export function isPositive(value: number): boolean {
  return Number.isFinite(value) && value > 0
}
