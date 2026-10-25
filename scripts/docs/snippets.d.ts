// Application-owned values the documentation snippets read without defining. Each stands for
// something your app already has: a signer, a configured protocol client, a store, a ledger.
// scripts/docs/snippets.mjs type-checks every snippet in README.md and docs/INTEGRATIONS.md with
// these in scope.

/** The payer's Viem account. */
declare const account: import('viem/accounts').PrivateKeyAccount
/** A Tempo access key that signs for {@link root}. */
declare const accessKey: import('viem/tempo').Account.AccessKeyAccount
/** The root account an access key spends for. */
declare const root: import('viem/accounts').PrivateKeyAccount
/** The account that signs x402 payments on Base. */
declare const payer: import('viem/accounts').PrivateKeyAccount
/** Your configured official x402 client. */
declare const x402: import('@x402/core/client').x402Client
/** Your Fetch-compatible transport. */
declare const instrumentedFetch: typeof globalThis.fetch
/** Your mppx client, created with `polyfill: false`. */
declare const mppx: import('mppx/client').Mppx.Mppx
/** Your configured mppx payment methods. */
declare const methods: import('mppx/client').Mppx.Methods
/** A Viem client on Tempo. */
declare const client: import('viem').Client<
  import('viem').Transport,
  typeof import('viem/chains').tempo
>
/** A Viem client used by an EVM funder. */
declare const viemClient: import('machine-fetch/evm').Evm.Client
/** Viem clients by chain ID, for cross-chain routes. */
declare const clients: Readonly<Record<number, import('machine-fetch/evm').Evm.Client>>
/** A durable operation store, such as a FileStore. Built-in stores implement the optional prune. */
declare const durableStore: import('machine-fetch/cross-chain').CrossChain.OperationStore &
  Readonly<{
    prune: NonNullable<import('machine-fetch/cross-chain').CrossChain.OperationStore['prune']>
  }>
/** A configured cross-chain funder. */
declare const funding: import('machine-fetch/cross-chain').CrossChainFunder.CrossChainFunder
/** A paid Fetch function. */
declare const fetchPaid: import('machine-fetch').MachineFetch.MachineFetch
/** Your Privy client and server wallet. */
declare const privy: import('@privy-io/node').PrivyClient
declare const wallet: import('machine-fetch/privy').PrivyRoute.Wallet
/** Any Viem token definition the wallet may spend. */
declare const baseUsdt: import('viem/tokens').Token
/** A paid request. */
declare const url: string
declare const body: string
declare const orderId: string
declare const operationId: string
declare const signal: AbortSignal
/** A payment requirement and the policy and funders to plan it with. */
declare const requirement: import('machine-fetch').Payment.Requirement
declare const maxPayment: import('machine-fetch').Policy.Policy['maxPayment']
declare const funders: readonly import('machine-fetch').Funder.Funder[]
/** Your token configuration, for a custom funder. */
declare const tokens: readonly Readonly<{ asset: string; currency: string; decimals: number }>[]
/** Application storage and side effects. */
declare const orders: { save(order: { orderId: string; operationId: string }): Promise<void> }
declare const ledger: {
  hold(operationId: string, amount: bigint): Promise<void>
  settle(operationId: string): Promise<void>
  cancel(operationId: string): Promise<void>
}
declare const payments: { record(payment: Record<string, unknown>): void }
declare function record(operationId: string, transactionHash: string | undefined): void
declare function reconcile(operationId: string): Promise<void>
declare function reconcileOperation(
  operationId: string,
  reference: string | undefined,
): Promise<void>
declare function skip(reason: string): void
declare function topUp(
  requirement: import('machine-fetch').Payment.Requirement,
  options: { idempotencyKey: string; signal: AbortSignal },
): Promise<void>
declare function machineTokenCovers(
  requirement: import('machine-fetch').Payment.Requirement,
): boolean
declare const spendLimit: import('machine-fetch/mppx').MppxFetch.AutoSwapSpendLimit
