import type { MachineFetch, MachineFetchOptions } from '../interfaces/payment.js'
import { createBeforePayment } from './prepare.js'

/** Creates a Fetch-compatible client that prepares funds before payment signing. */
export function machineFetch(options: MachineFetchOptions): MachineFetch {
  const bound = options.client.bind({
    beforePayment: createBeforePayment(options),
  })

  const fetcher = ((input: RequestInfo | URL, init?: RequestInit) =>
    bound.fetch(input, init)) as MachineFetch
  Object.defineProperties(fetcher, {
    raw: { value: bound.raw, enumerable: true },
    dispose: { value: () => bound.dispose?.(), enumerable: true },
  })
  return Object.freeze(fetcher)
}
