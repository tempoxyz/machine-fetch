import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { erc20Abi, getAddress, type Hex, parseAbiItem } from 'viem'
import {
  deployContract,
  getBlockNumber,
  getLogs,
  readContract,
  waitForTransactionReceipt,
} from 'viem/actions'
import { Addresses } from 'viem/tempo'
import type { Localnet } from './setup.js'

/** The local OFT's fee: 1 basis point of the amount, plus 0.001 of LayerZero messaging fee. */
export const localStargateFee = { bps: 1n, native: 1_000n }
/** The LayerZero endpoint ID the local OFT uses for the EVM chain. */
export const localEndpointId = 40_000

const oftSent = parseAbiItem(
  'event OFTSent(bytes32 indexed guid, uint32 dstEid, address indexed fromAddress, uint256 amountSentLD, uint256 amountReceivedLD)',
)
const recipient = parseAbiItem('event Recipient(bytes32 indexed guid, bytes32 to)')

type Message = { to: `0x${string}`; amount: bigint; status: 'INFLIGHT' | 'DELIVERED'; tx?: Hex }

/**
 * A local Stargate: a mock OFT and LZEndpointDollar on the Tempo chain that bridge pathUSD, and
 * its off-chain half, which watches `OFTSent`, releases USDC from the maker's inventory on the
 * EVM chain, and answers LayerZero Scan's message API.
 */
export async function localStargate(local: Localnet) {
  const deploy = async (
    artifact: { abi: unknown; evm: { bytecode: { object: string } } },
    args: readonly unknown[],
  ) => {
    const hash = await deployContract(local.tempoMaker, {
      abi: artifact.abi as never,
      bytecode: `0x${artifact.evm.bytecode.object}`,
      args,
      feeToken: Addresses.pathUsd,
    } as never)
    const receipt = await waitForTransactionReceipt(local.tempoMaker, { hash })
    assert.equal(receipt.status, 'success')
    return getAddress(receipt.contractAddress as string)
  }
  const feeWrapper = await deploy(local.artifacts.feeWrapper, [])
  const oft = await deploy(local.artifacts.stargate, [
    Addresses.pathUsd,
    feeWrapper,
    localStargateFee.bps,
    localStargateFee.native,
  ])
  const messages = new Map<string, Message>()
  const fromBlock = await getBlockNumber(local.tempoMaker)
  const watch = async () => {
    const [sent, recipients] = await Promise.all([
      getLogs(local.tempoMaker, { address: oft, event: oftSent, fromBlock }),
      getLogs(local.tempoMaker, { address: oft, event: recipient, fromBlock }),
    ])
    for (const log of sent) {
      const hash = (log.transactionHash as Hex).toLowerCase()
      if (messages.has(hash)) continue
      const to = recipients.find((entry) => entry.args.guid === log.args.guid)?.args.to as Hex
      messages.set(hash, {
        to: getAddress(`0x${to.slice(26)}`),
        amount: log.args.amountReceivedLD as bigint,
        status: 'INFLIGHT',
      })
    }
  }
  const deliver = async (message: Message) => {
    if (message.status !== 'INFLIGHT') return
    const tx = await local.evmMaker.writeContract({
      address: local.usdc,
      abi: erc20Abi,
      functionName: 'transfer',
      args: [message.to, message.amount],
    })
    assert.equal((await local.evmPublic.waitForTransactionReceipt({ hash: tx })).status, 'success')
    Object.assign(message, { status: 'DELIVERED', tx })
  }
  let polling = true
  const poll = (async () => {
    while (polling) {
      await watch().catch(() => undefined)
      for (const message of messages.values()) await deliver(message).catch(() => undefined)
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
  })()
  const server = createServer((request, response) => {
    const json = (status: number, body: unknown) =>
      response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
    const match = /^\/v1\/messages\/tx\/(0x[\da-fA-F]{64})$/.exec(request.url ?? '')
    const message = match ? messages.get((match[1] as string).toLowerCase()) : undefined
    if (!message) return json(404, { message: 'Not found' })
    return json(200, {
      data: [
        {
          status: { name: message.status },
          ...(message.tx ? { destination: { tx: { txHash: message.tx } } } : {}),
        },
      ],
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    oft,
    feeWrapper,
    scanUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    /** Source transaction hashes of the sends seen. */
    sends: () => [...messages.keys()],
    /** What the OFT holds of pathUSD: every amount sent through it. */
    held: () =>
      readContract(local.tempoMaker, {
        address: Addresses.pathUsd,
        abi: erc20Abi,
        functionName: 'balanceOf',
        args: [oft],
      }),
    async close() {
      polling = false
      await poll
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}
