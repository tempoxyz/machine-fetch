import { type RelayRoute, relayFund } from 'machine-fetch/relay'
import {
  createClient,
  createPublicClient,
  createWalletClient,
  erc20Abi,
  type Hex,
  http,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { baseSepolia } from 'viem/chains'
import { Actions, Addresses, Chain } from 'viem/tempo'

/** Canonical USDC contract used by x402 on Base Sepolia. */
export const baseSepoliaUsdc = '0x036CbD53842c5426634e7929541eC2318f3dCF7e'

/** Test accounts used by the inventory relay. */
export type InventoryRelayOptions = Readonly<{
  payerPrivateKey: Hex
  relayPrivateKey: Hex
}>

/** Creates a test-only inventory relay from Tempo testnet PATH to Base Sepolia USDC. */
export function tempoTestnetInventoryRelay(options: InventoryRelayOptions) {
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
  const baseRelayClient = createWalletClient({
    account: relay,
    chain: baseSepolia,
    transport: http(process.env.BASE_SEPOLIA_RPC_URL),
  })
  const completed = new Map<string, string>()
  let confirmedMinimumBalance: bigint | undefined

  const route: RelayRoute = Object.freeze({
    name: 'tempo-testnet-inventory-relay',
    async quote(request) {
      const relayBalance = await basePublicClient.readContract({
        address: baseSepoliaUsdc,
        abi: erc20Abi,
        functionName: 'balanceOf',
        args: [relay.address],
      })
      if (relayBalance < request.amountOut)
        throw new Error('Relay has insufficient Base Sepolia USDC')
      const [gas, gasPrice, nativeBalance] = await Promise.all([
        basePublicClient.estimateContractGas({
          account: relay.address,
          address: baseSepoliaUsdc,
          abi: erc20Abi,
          functionName: 'transfer',
          args: [payer.address, request.amountOut],
        }),
        basePublicClient.getGasPrice(),
        basePublicClient.getBalance({ address: relay.address }),
      ])
      if (nativeBalance < (gas * gasPrice * 120n) / 100n)
        throw new Error('Relay has insufficient Base Sepolia ETH for gas')
      return Object.freeze({
        amountIn: request.amountOut,
        expiresAt: request.deadline,
        reference: request.id,
      })
    },
    async execute({ quote, request }) {
      const previous = completed.get(request.id)
      if (previous) return Object.freeze({ reference: previous, status: 'confirmed' as const })
      if (request.signal.aborted) throw new Error('Inventory relay operation was aborted')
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

      const destinationHash = await baseRelayClient.writeContract({
        address: baseSepoliaUsdc,
        abi: erc20Abi,
        functionName: 'transfer',
        args: [payer.address, request.amountOut],
      })
      const destination = await basePublicClient.waitForTransactionReceipt({
        hash: destinationHash,
        timeout: Math.max(1, request.deadline * 1_000 - Date.now()),
      })
      if (destination.status !== 'success')
        throw new Error('Base Sepolia inventory transfer reverted')
      confirmedMinimumBalance = balanceBefore + request.amountOut
      completed.set(request.id, destinationHash)
      return Object.freeze({ reference: destinationHash, status: 'confirmed' as const })
    },
  })

  return relayFund({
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
      asset: baseSepoliaUsdc,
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
        address: baseSepoliaUsdc,
        abi: erc20Abi,
        functionName: 'balanceOf',
        args: [payer.address],
      })
      if (minimum === undefined || balance >= minimum || attempt === 19) return balance
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  }
}
