import assert from 'node:assert/strict'
import type { RelayRequest, RelayRoute } from 'machine-fetch/interfaces'

import { erc20Abi } from 'viem'
import { Actions, Addresses } from 'viem/tempo'
import type { Localnet } from './setup.js'

/** Local inventory relay: real source deposit and destination transfer, with an explicit 1:1 test rate. */
export function inventoryRelay(local: Localnet): RelayRoute {
  const validate = (request: RelayRequest) => {
    request.signal.throwIfAborted()
    assert.equal(request.from.chainId, local.tempoChain.id)
    assert.equal(request.to.chainId, local.evmChain.id)
    assert.equal(request.from.asset.toLowerCase(), Addresses.pathUsd.toLowerCase())
    assert.equal(request.to.asset.toLowerCase(), local.usdc.toLowerCase())
    assert.equal(request.from.account, local.payer.address)
    assert.equal(request.to.account, local.payer.address)
    assert(request.amountOut > 0n && request.amountOut <= 500_000n)
    assert(Math.floor(Date.now() / 1000) < request.deadline)
  }
  return {
    name: 'local-inventory',
    async quote(request) {
      validate(request)
      assert((await local.balance(local.usdc, local.maker.address)) >= request.amountOut)
      return { amountIn: request.amountOut, expiresAt: request.deadline, reference: request.id }
    },
    async execute({ request, quote }) {
      validate(request)
      assert.equal(quote.amountIn, request.amountOut)
      assert.equal(quote.reference, request.id)
      assert((await local.balance(local.usdc, local.maker.address)) >= request.amountOut)
      const deposit = await Actions.token.transferSync(local.tempoPayer, {
        feeToken: Addresses.pathUsd,
        token: Addresses.pathUsd,
        to: local.maker.address,
        amount: quote.amountIn,
      })
      assert.equal(deposit.receipt.status, 'success')
      request.signal.throwIfAborted()
      const hash = await local.evmMaker.writeContract({
        address: local.usdc,
        abi: erc20Abi,
        functionName: 'transfer',
        args: [local.payer.address, request.amountOut],
      })
      assert.equal((await local.evmPublic.waitForTransactionReceipt({ hash })).status, 'success')
      console.log('Local relay: source deposit and destination release confirmed.')
      return { status: 'confirmed', reference: hash }
    },
  }
}
