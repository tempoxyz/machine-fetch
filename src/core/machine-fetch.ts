import type {
  MachineFetch,
  MachineFetchCreateOptions,
  MachineFetchRequestInit,
} from '../interfaces/payment.js'
import { DisposedError, InvalidConfigurationError } from './errors.js'
import { assertMachineFetchOptions } from './options.js'
import { createPaymentLifecycle } from './prepare.js'
import { neverAborted } from './time.js'
import { assertOperationId, assertPayer, isRecord } from './validate.js'

/** Creates a paid Fetch function from a protocol client plus funders, policy, and observers. */
export function machineFetch<context = never>(
  options: MachineFetchCreateOptions<context>,
): MachineFetch {
  // An untyped caller may pass the client itself, as the first argument, instead of options.
  if (!isRecord(options) || !isRecord(options.client) || typeof options.client.bind !== 'function')
    throw new InvalidConfigurationError(
      'client must be a Payment.Client, such as MppxFetch.client(mppx) or X402Fetch.client(x402)',
    )
  assertMachineFetchOptions(options)
  const { payer } = options
  if (payer !== undefined) assertPayer(payer)
  const funders = [...(options.funders ?? []), ...(options.client.funders ?? [])]
  const lifecycle = createPaymentLifecycle({ ...options, funders })
  const bound = options.client.bind(
    Object.freeze({
      beforePayment: lifecycle.beforePayment,
      paymentFailed: lifecycle.paymentFailed,
    }),
  )
  let disposed = false
  const fetcher = (async (input: RequestInfo | URL, init?: MachineFetchRequestInit) => {
    if (disposed) throw new DisposedError('machine-fetch wrapper was disposed')
    const operationId = init?.operationId === undefined ? crypto.randomUUID() : init.operationId
    assertOperationId(operationId)
    const context = Object.freeze({
      operationId,
      signal: requestSignal(input, init),
      ...(payer === undefined ? {} : { payer }),
    })
    try {
      const response = await bound.fetch(
        input,
        init?.operationId === undefined ? init : withoutOperationId(init),
        context,
      )
      lifecycle.paymentSettled(context, { response })
      return response
    } catch (error) {
      lifecycle.paymentSettled(context, { error })
      throw error
    }
  }) as MachineFetch
  Object.defineProperties(fetcher, {
    raw: { value: bound.raw, enumerable: true },
    dispose: {
      value: () => {
        disposed = true
        bound.dispose?.()
      },
      enumerable: true,
    },
  })
  return Object.freeze(fetcher)
}

/** Standard `RequestInit` members, which Fetch reads by property access. */
const requestInitKeys = [
  'body',
  'cache',
  'credentials',
  'duplex',
  'headers',
  'integrity',
  'keepalive',
  'method',
  'mode',
  'priority',
  'redirect',
  'referrer',
  'referrerPolicy',
  'signal',
  'window',
] as const

/**
 * A plain copy of `init` without `operationId`. Standard members are read by property access, as
 * Fetch reads them, so a `Request` or class-instance init keeps its inherited and accessor fields;
 * other own fields, such as mppx's `context`, are kept too.
 */
function withoutOperationId(init: MachineFetchRequestInit): RequestInit {
  const copy: Record<string, unknown> = {}
  for (const key of requestInitKeys) {
    const value = (init as Readonly<Record<string, unknown>>)[key]
    if (value !== undefined) copy[key] = value
  }
  for (const [key, value] of Object.entries(init)) if (key !== 'operationId') copy[key] = value
  return copy
}

/** The abort signal governing a Fetch call; an explicit `init.signal: null` opts out. */
export function requestSignal(input: RequestInfo | URL, init?: RequestInit): AbortSignal {
  if (init?.signal === null) return neverAborted()
  return init?.signal ?? (input instanceof Request ? input.signal : neverAborted())
}
