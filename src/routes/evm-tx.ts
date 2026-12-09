import { type Account, type Address, type Chain, erc20Abi, type Hex, zeroAddress } from 'viem'
import { estimateGas, getBalance, prepareTransactionRequest } from 'viem/actions'
import { estimateL1Fee, chainConfig as opStackConfig } from 'viem/op-stack'
import { InvalidConfigurationError, SourceBalanceError } from '../core/errors.js'
import { readWithoutSender } from '../core/read.js'
import { isRecord } from '../core/validate.js'
import type {
  CrossChainFee,
  CrossChainRequest,
  EvmTokenAccount,
} from '../interfaces/cross-chain.js'
import type { EvmClient } from '../interfaces/evm.js'
import { same } from './shared.js'

/** Viem clients by chain ID: the source client signs, every other client only reads. */
export type EvmClients = Readonly<Record<number, EvmClient>>

/** Declared gas fees allow twice the estimated cost, so fee movement before signing still fits. */
export const feeHeadroom = 2n
/** Tempo gas prices are in attodollars; TIP-20 fee tokens have six decimals. */
const tempoFeeScale = 10n ** 12n
const opStackSerializer = opStackConfig.serializers.transaction
/**
 * OP-stack chains a client may define without viem's OP-stack config: OP Mainnet, Base, and their
 * Sepolia testnets.
 */
const opStackChainIds: readonly number[] = [10, 8453, 84532, 11155420]
/** Upstream errors that mean the native or fee-token balance cannot pay for gas. */
const gasShortfall = /insufficient ?funds/i
/** Upstream errors that mean the token balance cannot cover a transfer. */
const tokenShortfall = /exceeds balance|insufficient ?balance/i

/** Validates clients by chain ID and returns a frozen copy. */
export function clientsOf(clients: unknown): EvmClients {
  if (!isRecord(clients)) throw new InvalidConfigurationError('Relay Protocol clients are invalid')
  for (const [chainId, client] of Object.entries(clients))
    if (!isRecord(client) || !isRecord(client.chain) || String(client.chain.id) !== chainId)
      throw new InvalidConfigurationError(
        `Relay Protocol client for chain ${chainId} must be a Viem client on that chain`,
      )
  return Object.freeze({ ...(clients as EvmClients) })
}

/** The client configured for `chainId`. */
export function clientFor(clients: EvmClients, chainId: number): EvmClient {
  const client = clients[chainId]
  if (!client) throw new InvalidConfigurationError(`No Viem client configured for chain ${chainId}`)
  return client
}

/**
 * The account to estimate a source transaction as: the client's own when it signs for `owner`, so
 * the estimate covers what that account's transactions carry, such as the authorization an
 * unpublished access key attaches to its first transaction; otherwise `owner`'s address.
 */
export function estimatingAccount(client: EvmClient, owner: Address): Account | Address {
  const signer = client.account
  return signer !== undefined && same(signer.address, owner) ? signer : owner
}

/**
 * Whether a client's chain is built from Viem's Tempo chain config, the only one that serializes a
 * transaction envelope. Checked by shape so routes never import that config, which brings Tempo's
 * ABIs and signature envelopes into every bundle.
 */
export function isTempo(client: EvmClient): boolean {
  // Clients are validated to have a chain.
  const serializers = (client.chain as Chain).serializers as
    | Readonly<Record<string, unknown>>
    | undefined
  return typeof serializers?.transactionEnvelope === 'function'
}

/**
 * Whether a client's chain is an OP-stack chain, which charges an L1 data fee on top of gas: one
 * built from viem's OP-stack config, or a known OP-stack chain ID.
 */
export function isOpStack(client: EvmClient): boolean {
  // Clients are validated to have a chain.
  const chain = client.chain as Chain
  return chain.serializers?.transaction === opStackSerializer || opStackChainIds.includes(chain.id)
}

/**
 * The L1 data fee an OP-stack chain charges for a call, in wei, read from its gas price oracle
 * predeploy; zero on other chains.
 */
export async function l1DataFee(
  client: EvmClient,
  call: Readonly<{ to: Address; data: Hex; value: bigint }>,
): Promise<bigint> {
  if (!isOpStack(client)) return 0n
  // The predeploy address is the same on every OP-stack chain, also one defined without it.
  return estimateL1Fee(client, {
    ...call,
    gasPriceOracleAddress: opStackConfig.contracts.gasPriceOracle.address,
  } as never)
}

/** Tempo charges the chain's fee token, or else the source token; other chains charge native gas. */
export function feeAsset(client: EvmClient, request: Pick<CrossChainRequest, 'from'>): Address {
  if (!isTempo(client)) return zeroAddress
  const token = (client.chain as { feeToken?: unknown }).feeToken
  return typeof token === 'string' ? (token as Address) : request.from.asset
}

/** Converts gas times fee per gas to atomic units of the fee asset, rounding up. */
export function feeAmount(client: EvmClient, cost: bigint): bigint {
  return isTempo(client) ? (cost + tempoFeeScale - 1n) / tempoFeeScale : cost
}

/** The declared gas fees in `asset` on the source network: the most signing may spend on gas. */
export function gasBudget(
  fees: readonly CrossChainFee[],
  request: Pick<CrossChainRequest, 'from'>,
  asset: Address,
): bigint {
  return fees
    .filter(
      (fee) => fee.kind === 'gas' && fee.network === request.from.network && same(fee.asset, asset),
    )
    .reduce((total, fee) => total + fee.amount, 0n)
}

/**
 * Gas the most a prepared transaction can charge, in the fee asset: its gas limit times its fee
 * cap. Viem always fills the limit; a legacy transaction without a fee cap costs zero here, which
 * callers refuse.
 */
export function preparedCost(
  client: EvmClient,
  prepared: Readonly<{ gas: bigint; maxFeePerGas?: bigint | undefined }>,
): bigint {
  return feeAmount(client, prepared.gas * (prepared.maxFeePerGas ?? 0n))
}

/**
 * Estimates gas for source transactions, and reports an estimation that failed because the funding
 * account cannot pay, such as `insufficient funds for gas` or `transfer amount exceeds balance`,
 * as `Funder.SourceBalanceError` with the balance read again. `debit` is what the transactions
 * spend of the source asset. Any other failure, or one whose balance cannot be read, is rethrown.
 */
export async function estimateSourceGas(
  client: EvmClient,
  parameters: Readonly<Record<string, unknown>>,
  request: Pick<CrossChainRequest, 'from'>,
  debit: bigint,
): Promise<bigint> {
  return refusingShortfall(client, request, debit, () => estimateGas(client, parameters as never))
}

/**
 * Gas for one Tempo source transaction of `calls`, sized on the path its signature takes. A client
 * that signs for the owner prepares the expiring transaction that submission signs, so the gas
 * covers what its node fills, such as an access key's signature checks. A client that only reads
 * estimates the calls as the owner. A shortfall is reported as {@link estimateSourceGas} reports it.
 */
export async function tempoSourceGas(
  client: EvmClient,
  transaction: Readonly<{
    calls: readonly Readonly<{ to: Address; data: Hex; value?: bigint | undefined }>[]
    /** Token that pays the fees. */
    feeToken: Address
    /** Unix seconds before which the signed transaction is valid: the quote's expiry. */
    validBefore: number
  }>,
  request: Pick<CrossChainRequest, 'from'>,
  debit: bigint,
): Promise<bigint> {
  const { calls, feeToken, validBefore } = transaction
  const account = estimatingAccount(client, request.from.owner)
  return refusingShortfall(client, request, debit, async () => {
    if (typeof account === 'string')
      return estimateGas(client, { account, calls, feeToken } as never)
    // The same request as submission prepares, so a node that fills for the signer, such as one
    // filling for an access key, sizes both alike.
    const prepared = (await prepareTransactionRequest(client, {
      account,
      calls,
      feeToken,
      nonceKey: 'expiring',
      validBefore,
    } as never)) as unknown as { gas: bigint }
    return prepared.gas
  })
}

/** Runs `measure`, reporting a failure because the funding account cannot pay as a refusal. */
async function refusingShortfall(
  client: EvmClient,
  request: Pick<CrossChainRequest, 'from'>,
  debit: bigint,
  measure: () => Promise<bigint>,
): Promise<bigint> {
  try {
    return await measure()
  } catch (error) {
    throw (await balanceRefusal(client, error, request, debit)) ?? error
  }
}

async function balanceRefusal(
  client: EvmClient,
  error: unknown,
  request: Pick<CrossChainRequest, 'from'>,
  debit: bigint,
): Promise<SourceBalanceError | undefined> {
  const text = errorText(error)
  const gas = gasShortfall.test(text)
  if (!gas && !tokenShortfall.test(text)) return undefined
  const { network, owner } = request.from
  const asset = gas ? feeAsset(client, request) : request.from.asset
  let held: bigint
  try {
    held = same(asset, zeroAddress)
      ? await getBalance(client, { address: owner })
      : await tokenBalance(client, { ...request.from, asset } as EvmTokenAccount, undefined)
  } catch {
    return undefined
  }
  // Nodes report what a gas shortfall wanted as `want N`; otherwise it needs more than is held.
  const wanted = /\bwant (\d+)/.exec(text)?.[1]
  const required = gas ? (wanted === undefined ? held + 1n : BigInt(wanted)) : debit
  return new SourceBalanceError(
    { network, asset, required, held },
    {
      cause: error,
      message: gas
        ? `The funding account cannot pay gas in ${asset}; it holds ${held}`
        : `The funding account holds ${held} atomic units of ${asset}, less than the ${debit} the transactions spend`,
    },
  )
}

/** Messages of an error and its causes, bounded, for matching only; never logged. */
function errorText(error: unknown): string {
  const parts: string[] = []
  let current: unknown = error
  for (let depth = 0; depth < 8 && current instanceof Error; depth++) {
    parts.push(current.name, current.message)
    current = current.cause
  }
  return parts.join('\n').slice(0, 16_384)
}

/** `account`'s balance of its token, read without a sender (see {@link readWithoutSender}). */
export async function tokenBalance(
  client: EvmClient,
  account: EvmTokenAccount,
  blockNumber: bigint | undefined,
): Promise<bigint> {
  return (await readWithoutSender(client, {
    address: account.asset,
    abi: erc20Abi,
    functionName: 'balanceOf',
    args: [account.owner],
    blockNumber,
  })) as bigint
}
