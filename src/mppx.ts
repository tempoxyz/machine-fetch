import { Mppx } from 'mppx/client'
import type { PaymentClient, PaymentRequirement } from './types.js'

/** Minimum Mppx client surface accepted by {@link fromMppx}. */
export type MppxClient = Readonly<{
  fetch: typeof globalThis.fetch
  rawFetch: typeof globalThis.fetch
  methods: readonly unknown[]
  transport: unknown
}>

/** Mppx create-time settings that cannot be recovered from an existing client. */
export type FromMppxOptions = Readonly<
  Omit<
    Mppx.create.Config<Mppx.Methods>,
    'fetch' | 'methods' | 'onChallenge' | 'polyfill' | 'transport'
  >
>

/** Adapts an existing Mppx client without replacing its methods, transport, or raw fetch. */
export function fromMppx(client: MppxClient, options: FromMppxOptions = {}): PaymentClient {
  return {
    name: 'mppx',
    protocols: ['mpp', 'x402'],
    bind({ beforePayment }) {
      const wrapped = Mppx.create({
        methods: client.methods as Mppx.Methods,
        transport: client.transport as never,
        fetch: client.rawFetch,
        polyfill: false,
        ...options,
        async onChallenge(challenge, { createCredential }) {
          const prepared = await beforePayment(normalizeMppxChallenge(challenge))
          return createCredential(prepared?.context as never)
        },
      })
      return { fetch: wrapped.fetch, raw: client.rawFetch }
    },
  }
}

/** Converts an MPP or Mppx-translated x402 challenge to the common model. */
export function normalizeMppxChallenge(
  challenge: Readonly<{
    method: string
    intent: string
    realm: string
    id?: string | undefined
    request: Readonly<Record<string, unknown>>
    meta?: Readonly<Record<string, string>> | undefined
  }>,
): PaymentRequirement {
  const request = challenge.request
  const methodDetails = recordField(request, 'methodDetails')
  const asset = stringField(request, 'currency') ?? stringField(request, 'asset')
  const amount = stringField(request, 'amount') ?? stringField(request, 'maxAmountRequired')
  const network =
    stringField(request, 'network') ??
    networkFromChainId(request.chainId) ??
    networkFromChainId(methodDetails?.chainId) ??
    networkFromId(challenge.method, methodDetails?.networkId) ??
    `mpp:${challenge.method}`
  if (!asset || !amount) throw new TypeError('Unsupported Mppx payment challenge')
  const recipient = stringField(request, 'recipient') ?? stringField(request, 'payTo')
  const decimals = numberField(request, 'decimals') ?? numberField(methodDetails ?? {}, 'decimals')
  const currency =
    stringField(request, 'currencyCode') ??
    (challenge.method === 'stripe' ? stringField(request, 'currency')?.toUpperCase() : undefined)
  return {
    protocol: isX402Request(challenge.id, request) ? 'x402' : 'mpp',
    method: challenge.method,
    intent: challenge.intent,
    network,
    asset,
    amount: BigInt(amount),
    ...(recipient ? { recipient } : {}),
    resource: challenge.realm,
    ...(decimals !== undefined ? { decimals } : {}),
    ...(currency ? { currency } : {}),
    metadata: { challengeMeta: challenge.meta, request },
  }
}

function stringField(value: Readonly<Record<string, unknown>>, key: string): string | undefined {
  return typeof value[key] === 'string' ? value[key] : undefined
}

function numberField(value: Readonly<Record<string, unknown>>, key: string): number | undefined {
  return typeof value[key] === 'number' ? value[key] : undefined
}

function recordField(
  value: Readonly<Record<string, unknown>>,
  key: string,
): Readonly<Record<string, unknown>> | undefined {
  const field = value[key]
  return field !== null && typeof field === 'object' && !Array.isArray(field)
    ? (field as Readonly<Record<string, unknown>>)
    : undefined
}

function networkFromChainId(value: unknown): string | undefined {
  if (typeof value === 'number' || typeof value === 'bigint') return `eip155:${value}`
  if (typeof value === 'string' && /^\d+$/.test(value)) return `eip155:${value}`
  return undefined
}

function networkFromId(method: string, value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? `${method}:${value}` : undefined
}

function isX402Request(
  id: string | undefined,
  request: Readonly<Record<string, unknown>>,
): boolean {
  return id?.startsWith('x402:') === true || 'payTo' in request || 'maxAmountRequired' in request
}
