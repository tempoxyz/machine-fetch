import assert from 'node:assert/strict'
import {
  type Address,
  erc20Abi,
  type Hex,
  parseAbi,
  parseEventLogs,
  type TransactionReceipt,
} from 'viem'

/** USDC event tying a settlement to one recorded EIP-3009 authorization. */
export const authorizationEvents = parseAbi([
  'event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)',
])

/** Verifies exact payment delivery and consumption of its recorded authorization in one receipt. */
export function verifySettlement(
  receipt: { status: string; logs: TransactionReceipt['logs'] },
  input: { token: Address; payer: Address; merchant: Address; nonce: Hex; amount: bigint },
) {
  assert.equal(receipt.status, 'success')
  const logs = receipt.logs.filter((log) => log.address.toLowerCase() === input.token.toLowerCase())
  const used = parseEventLogs({ abi: authorizationEvents, logs })
  assert(
    used.some(
      ({ args }) =>
        args.authorizer.toLowerCase() === input.payer.toLowerCase() &&
        args.nonce.toLowerCase() === input.nonce.toLowerCase(),
    ),
    'Missing matching authorization event',
  )
  const transfers = parseEventLogs({ abi: erc20Abi, eventName: 'Transfer', logs }).filter(
    ({ args }) =>
      args.from.toLowerCase() === input.payer.toLowerCase() &&
      args.to.toLowerCase() === input.merchant.toLowerCase(),
  )
  assert.equal(transfers.length, 1)
  assert.equal(transfers[0]?.args.value, input.amount)
}
