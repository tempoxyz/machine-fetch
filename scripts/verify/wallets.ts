import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Address, Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'

/** Locally stored verification account; secrets stay outside the repository. */
export type WalletRecord = {
  role: string
  address: Address
  keystore: string
  passwordFile: string
}

/** Loads a recorded Foundry account without disclosing its key or process output. */
export function loadAccount(wallet: WalletRecord) {
  try {
    const output = execFileSync(
      'cast',
      ['wallet', 'decrypt-keystore', 'keystore.json', '--keystore-dir', dirname(wallet.keystore)],
      {
        env: {
          ...process.env,
          CAST_UNSAFE_PASSWORD: readFileSync(wallet.passwordFile, 'utf8').trim(),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    ).toString()
    const key = output.match(/0x[0-9a-fA-F]{64}/)?.[0] as Hex | undefined
    assert(key)
    const account = privateKeyToAccount(key)
    assert.equal(account.address.toLowerCase(), wallet.address.toLowerCase())
    return account
  } catch {
    throw Error('Unable to load recorded signer')
  }
}
