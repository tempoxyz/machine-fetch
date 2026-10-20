import type {
  MachineFetch,
  MachineFetchOptions,
  MachineFetchRequestInit,
  PaymentClient,
} from '../interfaces/payment.js'
import { DisposedError } from './errors.js'
import { createBeforePayment } from './prepare.js'
import { neverAborted } from './time.js'
import { assertOperationId, assertPayer } from './validate.js'

/** Creates a paid Fetch function from any protocol client; `client` overrides `options.client`. */
export function machineFetchFrom<context = never>(
  client: PaymentClient<context>,
  options: Omit<MachineFetchOptions<context>, 'client'> = {},
): MachineFetch {
  return machineFetch({ ...options, client })
}

/** Creates a Fetch-compatible client that prepares funds before payment signing. */
export function machineFetch<context = never>(options: MachineFetchOptions<context>): MachineFetch {
  const { payer } = options
  if (payer !== undefined) assertPayer(payer)
  const funders = [...(options.funders ?? []), ...(options.client.funders ?? [])]
  const bound = options.client.bind({
    beforePayment: createBeforePayment({ ...options, funders }),
  })
  let disposed = false
  const fetcher = (async (input: RequestInfo | URL, init?: MachineFetchRequestInit) => {
    if (disposed) throw new DisposedError('machine-fetch wrapper was disposed')
    const { operationId = crypto.randomUUID(), ...requestInit } = init ?? {}
    assertOperationId(operationId)
    return bound.fetch(
      input,
      init === undefined ? undefined : requestInit,
      Object.freeze({
        operationId,
        signal: requestSignal(input, init),
        ...(payer === undefined ? {} : { payer }),
      }),
    )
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

/** The abort signal governing a Fetch call; an explicit `init.signal: null` opts out. */
export function requestSignal(input: RequestInfo | URL, init?: RequestInit): AbortSignal {
  if (init?.signal === null) return neverAborted
  return init?.signal ?? (input instanceof Request ? input.signal : neverAborted)
}
