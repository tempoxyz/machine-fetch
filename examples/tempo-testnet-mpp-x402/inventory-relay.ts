import { HTTPFacilitatorClient } from '@x402/core/server'
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types'
import { crossChainFund } from 'machine-fetch/funders/cross-chain'
import type { CrossChainFundOptions, CrossChainRoute } from 'machine-fetch/interfaces/evm'
import { evm, Mppx } from 'mppx/client'
import { Types as X402, Header as X402Header } from 'mppx/x402'
import { createClient, createPublicClient, erc20Abi, type Hex, http } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { baseSepolia } from 'viem/chains'
import { Actions, Addresses, Chain } from 'viem/tempo'

/** Canonical USDC contract used by x402 on Base Sepolia. */
export const baseUsdc = '0x036CbD53842c5426634e7929541eC2318f3dCF7e'

/** Test accounts used by the inventory relay. */
export type RelayOptions = Readonly<{
  operationId: CrossChainFundOptions['operationId']
  operations: CrossChainFundOptions['operations']
  facilitator?: string | undefined
  payerPrivateKey: Hex
  relayPrivateKey: Hex
}>

/** Creates a test-only inventory relay from Tempo testnet PATH to Base Sepolia USDC. */
export function relay(options: RelayOptions) {
  const payer = privateKeyToAccount(options.payerPrivateKey)
  const relay = privateKeyToAccount(options.relayPrivateKey)
  const tempoClient = createClient({
    account: payer,
    chain: Chain.testnet,
    pollingInterval: 1_000,
    transport: http(process.env.TEMPO_RPC_URL),
  })
  const basePublicClient = createPublicClient({
    chain: baseSepolia,
    transport: http(process.env.BASE_SEPOLIA_RPC_URL),
  })
  const payments = Mppx.create({
    methods: [evm({ account: relay, currencies: [evm.assets.baseSepolia.USDC] })],
    polyfill: false,
  })
  const facilitator = new HTTPFacilitatorClient({
    url: options.facilitator ?? process.env.X402_FACILITATOR_URL ?? 'https://facilitator.x402.rs',
  })
  const completed = new Map<string, string>()
  const transfers = new Map<
    string,
    Readonly<{
      payload: PaymentPayload
      requirements: PaymentRequirements
    }>
  >()
  let confirmedMinimumBalance: bigint | undefined

  const route: CrossChainRoute = Object.freeze({
    name: 'tempo-testnet-inventory-relay',
    status: (operation) => ({
      status: completed.has(operation.id) ? 'completed' : 'actionRequired',
    }),
    async quote(request) {
      const code = await basePublicClient.getCode({ address: relay.address })
      if (code && code !== '0x')
        throw new Error('Relay must be an undelegated EOA for x402 EIP-3009 signatures')
      const relayBalance = await basePublicClient.readContract({
        address: baseUsdc,
        abi: erc20Abi,
        functionName: 'balanceOf',
        args: [relay.address],
      })
      if (relayBalance < request.amountOut)
        throw new Error('Relay has insufficient Base Sepolia USDC')
      const requirements = Object.freeze({
        amount: request.amountOut.toString(),
        asset: baseUsdc,
        extra: Object.freeze({ assetTransferMethod: 'eip3009', name: 'USDC', version: '2' }),
        maxTimeoutSeconds: Math.max(1, request.deadline - Math.floor(Date.now() / 1_000)),
        network: `eip155:${baseSepolia.id}` as const,
        payTo: payer.address,
        scheme: 'exact',
      })
      const paymentRequired = {
        accepts: [requirements],
        resource: { url: `https://machine-fetch.local/relay/${request.id}` },
        x402Version: 2 as const,
      }
      const challenge = new Response(null, {
        headers: {
          [X402.paymentRequiredHeader]: X402Header.encodePaymentRequired(paymentRequired),
        },
        status: 402,
      })
      const decoded = X402Header.decodePaymentSignature(await payments.createCredential(challenge))
      const payload: PaymentPayload = {
        accepted: requirements,
        ...(decoded.extensions ? { extensions: decoded.extensions } : {}),
        payload: decoded.payload,
        resource: decoded.resource ?? paymentRequired.resource,
        x402Version: 2,
      }
      const verified = await facilitator.verify(payload, requirements)
      if (!verified.isValid)
        throw new Error(
          `Facilitator rejected the inventory transfer: ${verified.invalidReason ?? verified.invalidMessage ?? 'unknown reason'}`,
        )
      const quote = Object.freeze({
        maxAmountIn: request.amountOut,
        amountOut: request.amountOut,
        minAmountOut: request.amountOut,
        fees: [],
        amountIn: request.amountOut,
        expiresAt: request.deadline,
        reference: request.id,
      })
      transfers.set(request.id, Object.freeze({ payload, requirements }))
      return quote
    },
    async submit({ quote, request }) {
      const previous = completed.get(request.id)
      if (previous) return Object.freeze({ reference: previous, status: 'confirmed' as const })
      if (request.signal.aborted) throw new Error('Inventory relay operation was aborted')
      const transfer = transfers.get(request.id)
      if (!transfer) throw new Error('Inventory relay can execute only its own quotes')
      const balanceBefore = await readBaseUsdcBalance()

      const source = await Actions.token.transferSync(tempoClient, {
        amount: quote.amountIn,
        to: relay.address,
        token: Addresses.pathUsd,
      })
      if (request.signal.aborted)
        throw new Error(
          `Inventory relay aborted after Tempo transfer ${source.receipt.transactionHash}`,
        )

      const settled = await facilitator.settle(transfer.payload, transfer.requirements)
      if (!settled.success) throw new Error('Facilitator could not settle the inventory transfer')
      confirmedMinimumBalance = balanceBefore + request.amountOut
      completed.set(request.id, settled.transaction)
      return Object.freeze({ reference: settled.transaction, status: 'confirmed' as const })
    },
  })

  return crossChainFund({
    operationId: options.operationId,
    operations: options.operations,
    from: Object.freeze({
      account: payer.address,
      asset: Addresses.pathUsd,
      chainId: Chain.testnet.id,
      currency: 'USD',
      decimals: 6,
      network: `eip155:${Chain.testnet.id}` as const,
    }),
    to: Object.freeze({
      account: payer.address,
      asset: baseUsdc,
      chainId: baseSepolia.id,
      currency: 'USD',
      decimals: 6,
      network: `eip155:${baseSepolia.id}` as const,
    }),
    routes: [route],
    balance: () => readBaseUsdcBalance(confirmedMinimumBalance),
  })

  async function readBaseUsdcBalance(minimum?: bigint): Promise<bigint> {
    for (let attempt = 0; ; attempt++) {
      const balance = await basePublicClient.readContract({
        address: baseUsdc,
        abi: erc20Abi,
        functionName: 'balanceOf',
        args: [payer.address],
      })
      if (minimum === undefined || balance >= minimum || attempt === 19) return balance
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  }
}
