import { machineFetch } from 'machine-fetch'
import type { Funder, PaymentRequirement } from 'machine-fetch/interfaces'

const requirement: PaymentRequirement = {
  protocol: 'custom',
  method: 'custom',
  intent: 'charge',
  network: 'custom',
  asset: 'credits',
  amount: 1n,
}
const funder: Funder = { name: 'custom', prepare: () => undefined }
const paid = machineFetch({ client: { bind: () => ({ fetch, raw: fetch }) }, funders: [funder] })
if ((await (await paid('data:text/plain,ok')).text()) !== 'ok') throw new Error('Core fetch failed')
paid.dispose()
void requirement
