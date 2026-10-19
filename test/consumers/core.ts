import { FundingRecoveryError, MachineFetchError, machineFetch } from 'machine-fetch'
import type {
  Funder,
  PaymentClient,
  PaymentContext,
  PaymentRequirement,
} from 'machine-fetch/interfaces'

type Note = Readonly<{ note: string }>

const requirement: PaymentRequirement = {
  protocol: 'custom',
  method: 'custom',
  intent: 'charge',
  network: 'custom',
  asset: 'credits',
  amount: 1n,
}
const contexts: PaymentContext[] = []
const client: PaymentClient<Note> = {
  bind: ({ beforePayment }) => ({
    raw: fetch,
    fetch: async (input, init, context) => {
      contexts.push(context)
      const prepared = await beforePayment(requirement, context)
      if (prepared?.context?.note !== 'typed') throw new Error('Credential context missing')
      return fetch(input, init)
    },
  }),
}
const funder: Funder<Note> = { name: 'custom', prepare: () => ({ context: { note: 'typed' } }) }
const paid = machineFetch({
  client,
  funders: [funder],
  policy: { maxPayment: [{ network: 'custom', asset: 'credits', amount: 1n }] },
})
const response = await paid.withOperation('attempt-1')('data:text/plain,ok')
if ((await response.text()) !== 'ok' || contexts[0]?.operationId !== 'attempt-1')
  throw new Error('Core fetch failed')
paid.dispose()
const disposed = await paid('data:text/plain,ok').then(
  () => undefined,
  (error: unknown) => error,
)
if (!(disposed instanceof MachineFetchError) || disposed.code !== 'DISPOSED')
  throw new Error('Disposed wrapper accepted a request')
if (new FundingRecoveryError('attempt-1', { reference: 'ref' }).code !== 'RECOVERY_REQUIRED')
  throw new Error('Recovery error code missing')

const contextless: PaymentClient = { bind: () => ({ fetch, raw: fetch }) }
// @ts-expect-error A funder that returns credential context needs a client that accepts it.
const rejected = () => machineFetch({ client: contextless, funders: [funder] })
void rejected
