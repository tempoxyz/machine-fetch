import type { Address } from 'viem'
import { base, tempo } from 'viem/chains'
import { usdc } from 'viem/tokens'

const baseUsdc = usdc.addresses[base.id] as Address

export type TempoBaseRelay = Readonly<{
  name: string
  fundExactOutput(
    request: Readonly<{
      operationId: string
      source: Readonly<{ network: string; asset: Address; account: Address }>
      destination: Readonly<{ network: string; asset: Address; account: Address }>
      amountOut: bigint
      maxSlippageBps: number
      deadline: number
      signal: AbortSignal
    }>,
  ): Promise<Readonly<{ amountIn: bigint; reference: string }>>
}>

export type TempoBaseRelayFundingSourceOptions = Readonly<{
  relay: TempoBaseRelay
  ousd: Address
  sourceAccount: Address
  destinationAccount: Address
  readBaseUsdcBalance(account: Address): Promise<bigint>
}>

type Requirement = Readonly<{
  protocol: string
  method: string
  intent: string
  network: string
  asset: string
  amount: bigint
}>

type SourceContext = Readonly<{
  policy: Readonly<{
    maxSlippageBps: number
    deadlineSeconds: number
  }>
}>

/** Creates a custom funding source that funds Base USDC from OUSD held on Tempo. */
export function tempoOusdToBaseUsdc(options: TempoBaseRelayFundingSourceOptions) {
  const sourceNetwork = `eip155:${tempo.id}`
  const destinationNetwork = `eip155:${base.id}`

  return {
    name: 'tempo-ousd-to-base-usdc',
    resolve(requirement: Requirement) {
      if (
        requirement.protocol !== 'x402' ||
        requirement.method !== 'exact' ||
        requirement.network !== destinationNetwork ||
        requirement.asset.toLowerCase() !== baseUsdc.toLowerCase()
      )
        return undefined
      return { ...requirement, currency: 'USD', decimals: 6 }
    },
    async prepare(requirement: Requirement, { policy }: SourceContext) {
      const balance = await options.readBaseUsdcBalance(options.destinationAccount)
      if (balance >= requirement.amount)
        return {
          funding: {
            fundingSource: 'tempo-ousd-to-base-usdc',
            status: 'available' as const,
            network: destinationNetwork,
            assetOut: baseUsdc,
            amountOut: requirement.amount,
          },
        }

      const amountOut = requirement.amount - balance
      const operationId = crypto.randomUUID()
      const deadline = nowSeconds() + policy.deadlineSeconds
      const result = await beforeDeadline(
        (signal) =>
          options.relay.fundExactOutput({
            operationId,
            source: {
              network: sourceNetwork,
              asset: options.ousd,
              account: options.sourceAccount,
            },
            destination: {
              network: destinationNetwork,
              asset: baseUsdc,
              account: options.destinationAccount,
            },
            amountOut,
            maxSlippageBps: policy.maxSlippageBps,
            deadline,
            signal,
          }),
        policy.deadlineSeconds * 1_000,
        operationId,
      )
      if (result.amountIn <= 0n) throw new Error('Relay returned an invalid OUSD amount')

      const fundedBalance = await options.readBaseUsdcBalance(options.destinationAccount)
      if (fundedBalance < requirement.amount)
        throw new Error('Relay completed without funding the required Base USDC balance')

      return {
        funding: {
          route: options.relay.name,
          fundingSource: 'tempo-ousd-to-base-usdc',
          status: 'acquired' as const,
          network: destinationNetwork,
          assetIn: options.ousd,
          amountIn: result.amountIn,
          assetOut: baseUsdc,
          amountOut,
          reference: result.reference,
        },
      }
    },
  }
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1_000)
}

async function beforeDeadline<result>(
  run: (signal: AbortSignal) => Promise<result>,
  timeoutMs: number,
  operationId: string,
): Promise<result> {
  const controller = new AbortController()
  let rejectExpired!: (error: Error) => void
  const expired = new Promise<never>((_resolve, reject) => {
    rejectExpired = reject
  })
  const timeout = setTimeout(() => {
    rejectExpired(
      new Error(`Relay funding timed out; reconcile operation ${operationId} before retrying`),
    )
    controller.abort()
  }, timeoutMs)
  try {
    return await Promise.race([run(controller.signal), expired])
  } finally {
    clearTimeout(timeout)
  }
}
