import { mppxExtension, mppxFetch } from 'machine-fetch/adapters/mppx'
import type { Funder } from 'machine-fetch/interfaces'
import type { CrossChainRoute } from 'machine-fetch/interfaces/evm'

const plain: Funder = { name: 'plain', prepare: () => undefined }
const contextual: Funder<{ autoSwap: false }> = {
  name: 'contextual',
  prepare: () => ({ context: { autoSwap: false } }),
}
const paid = mppxFetch({ methods: [], funders: [plain, contextual] })
if ((await (await paid('data:text/plain,ok')).text()) !== 'ok') throw new Error('Mppx fetch failed')
paid.dispose()
void mppxExtension({ funders: [contextual] })
const routeName = (route: CrossChainRoute) => route.name
void routeName
