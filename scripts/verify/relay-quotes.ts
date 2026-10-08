import { writeFileSync } from 'node:fs'
import { relayProtocol } from '../../src/routes/relay-protocol.js'

const payer = '0x92A31BE451dbE3BBd5FB9d0D71AeE1e647AE588e' as const
const chains = [
  { name: 'Tempo', chainId: 4217, asset: '0x20c0000000000000000000006a37da5c996874be' },
  { name: 'Base', chainId: 8453, asset: '0xb2000000000000000000002feb517dfec7415344' },
  { name: 'Ethereum', chainId: 1, asset: '0x9f6f3991d525015a6f8caf062c83b62fd3ac4436' },
] as const
const results = []
for (const from of chains)
  for (const to of chains) {
    if (from.chainId === to.chainId) continue
    for (const amountOut of [10000n, 50000n])
      for (const useDepositAddress of [false, true]) {
        const row = {
          from: from.name,
          to: to.name,
          amountOut: amountOut.toString(),
          mode: useDepositAddress ? 'strict-address' : 'contract',
        }
        const route = relayProtocol({
          useDepositAddress,
          guarantees: (quote, request) => ({
            maxAmountIn: BigInt(quote.details?.currencyIn?.amount ?? '0'),
            fees: [],
            expiresAt: request.deadline,
          }),
          status: () => ({ status: 'actionRequired' }),
          submit: () => {
            throw new Error('Read-only probe cannot execute')
          },
        })
        try {
          const endpoint = (chain: (typeof chains)[number]) => ({
            ...chain,
            account: payer,
            currency: 'USD',
            decimals: 6,
            network: `eip155:${chain.chainId}` as const,
          })
          const quote = await route.quote({
            id: `${from.name}-${to.name}-${amountOut}-${row.mode}`,
            from: endpoint(from),
            to: endpoint(to),
            amountOut,
            maxSlippageBps: 50,
            deadline: Math.floor(Date.now() / 1000) + 120,
            signal: AbortSignal.timeout(20000),
          })
          results.push({ ...row, status: 'QUOTE_PASS', amountIn: quote.amountIn.toString() })
        } catch (error) {
          results.push({
            ...row,
            status: 'QUOTE_REJECTED',
            error: error instanceof Error ? error.message.slice(0, 160) : 'Unknown error',
          })
        }
        console.log(JSON.stringify(results.at(-1)))
      }
  }
writeFileSync(
  process.env.QUOTE_RESULTS ?? '/tmp/relay-quote-matrix.json',
  JSON.stringify(
    {
      checkedAt: new Date().toISOString(),
      readOnly: true,
      results,
    },
    null,
    2,
  ),
  { flag: 'wx' },
)
