import { machineFetch, type PaymentSource } from 'machine-fetch'
import { fromMppx } from 'machine-fetch/mppx'
import { Mppx, tempo } from 'mppx/client'
import { privateKeyToAccount } from 'viem/accounts'

const source: PaymentSource = {
  name: 'treasury',
  resolve: (requirement) => (requirement.method === 'tempo' ? requirement : undefined),
  async prepare(requirement) {
    await treasury.ensureBalance({ asset: requirement.asset, amount: requirement.amount })
    return undefined
  },
}

declare const treasury: { ensureBalance(input: { asset: string; amount: bigint }): Promise<void> }
const account = privateKeyToAccount(process.env.TEMPO_PRIVATE_KEY as `0x${string}`)
const mppx = Mppx.create({ methods: [tempo({ account })], polyfill: false })
const fetchPaid = machineFetch({ payment: fromMppx(mppx), sources: [source] })

await fetchPaid('https://api.example.com/paid')
