import type { Challenge } from 'mppx'
import { Mppx, type Transport } from 'mppx/client'
import { Types as X402 } from 'mppx/x402'
import { immutableSnapshot } from '../core/immutable.js'
import { machineFetch } from '../core/machine-fetch.js'
import { createBeforePayment } from '../core/prepare.js'
import type { MaybePromise } from '../interfaces/common.js'
import type {
  MachineFetch,
  MachineFetchOptions,
  PaymentClient,
  PaymentRequirement,
} from '../interfaces/payment.js'

/** Mppx CLI payment-extension contract. */
export type MppxExtension = Readonly<{
  preparePayment(
    context: Readonly<{
      challenge: Challenge.Challenge
      credentialContext?: unknown
      signal?: AbortSignal
    }>,
  ): MaybePromise<Readonly<{ credentialContext?: unknown }> | undefined>
}>

/** Machine-fetch options accepted by {@link extension}. */
export type MppxExtensionOptions = Readonly<
  Omit<MachineFetchOptions, 'client'> & {
    /** Combines existing method context with context returned by a funder. */
    compose?(current: unknown, prepared: unknown): unknown
  }
>

/** Public Mppx client accepted by {@link fromMppx}. */
export type MppxClient<
  methods extends Mppx.Methods = Mppx.Methods,
  transport extends Transport.AnyTransport = Transport.Transport,
> = Readonly<{
  methods: methods
  rawFetch: Mppx.Mppx<readonly [], transport>['rawFetch']
  transport: transport
}>

/** Mppx create-time settings that cannot be recovered from an existing client. */
export type FromMppxOptions<
  methods extends Mppx.Methods = Mppx.Methods,
  transport extends Transport.AnyTransport = Transport.Transport,
> = Readonly<
  Omit<
    Mppx.create.Config<methods, transport>,
    'fetch' | 'methods' | 'onChallenge' | 'polyfill' | 'transport'
  >
>

/** Mppx and machine-fetch options for the direct Fetch wrapper. */
export type MppxFetchOptions<
  methods extends Mppx.Methods = Mppx.Methods,
  transport extends Transport.AnyTransport = Transport.Transport,
> = Readonly<
  Omit<Mppx.create.Config<methods, transport>, 'onChallenge' | 'polyfill'> &
    Omit<MachineFetchOptions, 'client'>
>

/** Creates a paid Fetch function from Mppx methods and machine-fetch policy. */
export function mppxFetch<
  const methods extends Mppx.Methods,
  const transport extends Transport.AnyTransport = Transport.Transport,
>(options: MppxFetchOptions<methods, transport>): MachineFetch {
  const { funders, onEvent, policy, ...mppx } = options
  return machineFetch({
    client: createMppxPayment(mppx),
    ...(funders ? { funders } : {}),
    ...(onEvent ? { onEvent } : {}),
    ...(policy ? { policy } : {}),
  })
}

/**
 * Adapts an existing Mppx client, reusing its methods, transport, and raw fetch.
 * Re-supply create-time settings in options; original event listeners are not transferred.
 */
export function fromMppx<
  const methods extends Mppx.Methods,
  const transport extends Transport.AnyTransport,
>(
  client: MppxClient<methods, transport>,
  options: FromMppxOptions<methods, transport> = {},
): PaymentClient {
  return createMppxPayment({
    methods: client.methods,
    transport: client.transport,
    fetch: client.rawFetch,
    ...options,
  })
}

/** Creates an Mppx CLI extension backed by machine-fetch policy and funders. */
export function extension(options: MppxExtensionOptions = {}): MppxExtension {
  const { compose, ...machineFetchOptions } = options
  const beforePayment = createBeforePayment(machineFetchOptions)
  return Object.freeze({
    async preparePayment({ challenge, credentialContext, signal }) {
      const prepared = await beforePayment(mppxRequirement(challenge), signal ? { signal } : {})
      if (!prepared || !Object.hasOwn(prepared, 'context')) return
      if (credentialContext === undefined)
        return Object.freeze({ credentialContext: prepared.context })
      if (prepared.context === undefined) return Object.freeze({ credentialContext })
      if (compose)
        return Object.freeze({
          credentialContext: compose(credentialContext, prepared.context),
        })
      if (isRecord(credentialContext) && isRecord(prepared.context))
        return Object.freeze({
          credentialContext: Object.freeze({ ...credentialContext, ...prepared.context }),
        })
      throw new TypeError('Cannot combine non-object Mppx credential contexts. Provide compose.')
    },
  })
}

function createMppxPayment<
  const methods extends Mppx.Methods,
  const transport extends Transport.AnyTransport,
>(config: Omit<Mppx.create.Config<methods, transport>, 'onChallenge' | 'polyfill'>): PaymentClient {
  return Object.freeze({
    bind({ beforePayment }) {
      // Mppx event listeners are observational and intentionally swallow listener errors. A new
      // wrapper with onChallenge keeps policy rejection fail-closed before credential creation.
      const wrap = (signal?: AbortSignal) =>
        Mppx.create({
          ...config,
          polyfill: false,
          async onChallenge(challenge, { createCredential }) {
            signal?.throwIfAborted()
            const prepared = await beforePayment(
              mppxRequirement(challenge),
              signal ? { signal } : {},
            )
            signal?.throwIfAborted()
            return createCredential(prepared?.context as never)
          },
        })
      const wrapped = wrap()
      const fetch: typeof globalThis.fetch = (input, init) => {
        const signal =
          init?.signal === null
            ? undefined
            : (init?.signal ?? (input instanceof Request ? input.signal : undefined))
        signal?.throwIfAborted()
        return (signal ? wrap(signal) : wrapped).fetch(input, init)
      }
      return Object.freeze({ fetch, raw: wrapped.rawFetch })
    },
  })
}

/** Converts an MPP or Mppx-translated x402 challenge to the common model. */
export function mppxRequirement(challenge: Challenge.Challenge): PaymentRequirement {
  if (challenge.id.startsWith(X402.syntheticChallengeIdPrefix))
    return normalizeX402Challenge(challenge)
  // Native MPP request fields are method-defined. Normalize the shared conventions after Mppx has
  // selected the method; x402 is handled above by its concrete public schema.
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
  return immutableSnapshot({
    protocol: 'mpp',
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
  })
}

function normalizeX402Challenge(challenge: Challenge.Challenge): PaymentRequirement {
  const request = X402.PaymentRequirementsSchema.parse(challenge.request)
  const resource = recordField(challenge.request, 'resource')
  return immutableSnapshot({
    protocol: 'x402',
    method: request.scheme,
    intent: X402.exactIntent,
    network: request.network,
    asset: request.asset,
    amount: BigInt(request.amount),
    recipient: request.payTo,
    resource: stringField(resource ?? {}, 'url') ?? challenge.realm,
    metadata: { challengeMeta: challenge.meta, request: challenge.request },
  })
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

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function networkFromChainId(value: unknown): string | undefined {
  if (typeof value === 'number' || typeof value === 'bigint') return `eip155:${value}`
  if (typeof value === 'string' && /^\d+$/.test(value)) return `eip155:${value}`
  return undefined
}

function networkFromId(method: string, value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? `${method}:${value}` : undefined
}
