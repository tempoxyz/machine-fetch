import type { FundingSource } from 'machine-fetch'
import { mppxFetch } from 'machine-fetch/mppx'
import { tempo } from 'mppx/client'
import { privateKeyToAccount } from 'viem/accounts'

const source: FundingSource = {
  name: 'treasury',
  resolve: (requirement) => (requirement.method === 'tempo' ? requirement : undefined),
  async prepare(requirement) {
    await treasury.ensureBalance({ asset: requirement.asset, amount: requirement.amount })
    return undefined
  },
}

declare const treasury: { ensureBalance(input: { asset: string; amount: bigint }): Promise<void> }
const account = privateKeyToAccount(process.env.TEMPO_PRIVATE_KEY as `0x${string}`)
const fetchPaid = mppxFetch({ methods: [tempo({ account })], fundingSources: [source] })

await fetchPaid('https://api.example.com/paid')
