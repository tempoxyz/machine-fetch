import assert from 'node:assert/strict'
import { Receipt } from 'mppx'
import { type Address, erc20Abi, type Hex, parseEventLogs } from 'viem'
import { getTransactionReceipt } from 'viem/actions'
import { Addresses } from 'viem/tempo'
import type { Localnet } from './setup.js'

/** Proves that source spending and recipient payment were included in the same successful transaction. */
export async function verifyAtomicSwap(
  local: Localnet,
  response: Response,
  payer: Address = local.payer.address,
) {
  assert.equal(response.status, 200)
  const receipt = Receipt.fromResponse(response)
  assert.match(receipt.reference, /^0x[0-9a-fA-F]{64}$/)
  const transaction = await getTransactionReceipt(local.tempoPayer, {
    hash: receipt.reference as Hex,
  })
  assert.equal(transaction.status, 'success')
  const transfers = parseEventLogs({ abi: erc20Abi, logs: transaction.logs, eventName: 'Transfer' })
  assert(
    transfers.some(
      (log) =>
        log.address.toLowerCase() === Addresses.pathUsd.toLowerCase() &&
        log.args.from === payer &&
        log.args.value === 10_000n,
    ),
  )
  assert(
    transfers.some(
      (log) =>
        log.address.toLowerCase() === local.tempoUsdc.toLowerCase() &&
        log.args.to === local.recipient.address &&
        log.args.value === 10_000n,
    ),
  )
}
