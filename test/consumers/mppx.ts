import { extension, mppxFetch } from 'machine-fetch/adapters/mppx'
import type { CrossChainRoute } from 'machine-fetch/interfaces/evm'

const paid = mppxFetch({ methods: [] })
if ((await (await paid('data:text/plain,ok')).text()) !== 'ok') throw new Error('Mppx fetch failed')
paid.dispose()
void extension()
const routeName = (route: CrossChainRoute) => route.name
void routeName
