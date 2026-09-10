import { createBeforePayment } from './prepare.js'
import type { MachineFetch, MachineFetchOptions } from './types.js'

export * from './errors.js'
export { createPaymentPlan, executePaymentPlan } from './prepare.js'
export type * from './types.js'

/** Creates a Fetch-compatible client that prepares funds before payment signing. */
export function machineFetch(options: MachineFetchOptions): MachineFetch {
  const bound = options.paymentClient.bind({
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
