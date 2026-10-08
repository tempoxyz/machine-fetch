import { randomBytes } from 'node:crypto'
import { evm, Mppx } from 'mppx/server'
import {
  type Address,
  type Chain,
  createPublicClient,
  createWalletClient,
  getAddress,
  type Hex,
  http,
  type PrivateKeyAccount,
  parseAbi,
  parseSignature,
} from 'viem'
import { simulateContract, waitForTransactionReceipt, writeContract } from 'viem/actions'
import { base } from 'viem/chains'
import { accountFromEnv, redact } from './runtime.js'

const authorizationAbi = parseAbi([
  'function transferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce,uint8 v,bytes32 r,bytes32 s)',
])

/** Creates a USDC endpoint on the configured EVM chain; the local server pays settlement gas itself. */
export function x402Server(
  options: {
    chain?: Chain
    rpcUrl?: string
    account?: PrivateKeyAccount
    currency?: Address
    amount?: string
    authorization?: { name: string; version: string }
    onSubmitted?: (hash: Hex) => void
    onSettlement?: (receipt: { hash: Hex; blockNumber: bigint }) => void
  } = {},
) {
  const chain = options.chain ?? base
  const currency = options.currency ?? evm.assets.base.USDC.address
  const account = options.account ?? accountFromEnv('SERVER_PRIVATE_KEY')
  const client = createPublicClient({
    chain,
    pollingInterval: 50,
    transport: http(options.rpcUrl ?? process.env.BASE_RPC_URL),
  })
  const wallet = createWalletClient({
    account,
    chain,
    transport: http(options.rpcUrl ?? process.env.BASE_RPC_URL),
  })
  const method = evm.charge({
    currency,
    chainId: chain.id,
    decimals: 6,
    authorization: options.authorization ?? { name: 'USDC', version: '2' },
    recipient: account.address,
    async settle({ payload }) {
      // Mppx verifies the authorization before this callback; USDC enforces nonce replay protection.
      const signature = parseSignature(payload.signature as Hex)
      const { request } = await simulateContract(client, {
        account,
        address: currency,
        abi: authorizationAbi,
        functionName: 'transferWithAuthorization',
        args: [
          getAddress(payload.from),
          getAddress(payload.to),
          BigInt(payload.value),
          BigInt(payload.validAfter),
          BigInt(payload.validBefore),
          payload.nonce as Hex,
          Number(signature.v ?? BigInt(27 + signature.yParity)),
          signature.r,
          signature.s,
        ],
      })
      const hash = await writeContract(wallet, request)
      options.onSubmitted?.(hash)
      const receipt = await waitForTransactionReceipt(client, { hash })
      if (receipt.status !== 'success') throw new Error('USDC settlement reverted')
      options.onSettlement?.({ hash, blockNumber: receipt.blockNumber })
      return { reference: hash }
    },
  })
  const payments = Mppx.create({
    methods: [
      {
        ...method,
        verify: redact(method.verify),
        ...(method.broadcast ? { broadcast: redact(method.broadcast) } : {}),
        ...(method.validate ? { validate: redact(method.validate) } : {}),
      },
    ],
    secretKey: randomBytes(32).toString('hex'),
  })
  const paid = payments.evm.charge({ amount: options.amount ?? '0.10' })
  return async (request: Request): Promise<Response> => {
    if (new URL(request.url).pathname !== '/api/paid')
      return new Response('Not found', { status: 404 })
    const result = await paid(request)
    if (result.status === 402) return result.challenge
    return result.withReceipt(Response.json({ data: 'Paid with USDC via x402' }))
  }
}
