import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Errors } from 'mppx'
import { NodeListener, Request as ServerRequest } from 'mppx/server'
import { getAddress, isHex, size } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'

/** Reads required example configuration without including its value in errors. */
export function required(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is required; see this example's README`)
  return value
}

/** Loads a signing account from an explicitly named environment variable. */
export function accountFromEnv(name: string) {
  const value = required(name)
  if (!isHex(value) || size(value) !== 32) throw new Error(`${name} must be a 32-byte hex key`)
  return privateKeyToAccount(value)
}

/** Reads a checksummed token or recipient address. */
export function addressFromEnv(name: string) {
  return getAddress(required(name))
}

/** Runs a real local HTTP server and always closes it after the example completes. */
export async function withServer(
  app: (request: Request) => Promise<Response>,
  run: (origin: string) => Promise<void>,
): Promise<void> {
  const server = createServer(async (request, response) => {
    try {
      await NodeListener.sendResponse(
        response,
        await app(ServerRequest.fromNodeListener(request, response)),
      )
    } catch {
      response.writeHead(500).end('Payment verification or settlement failed')
    }
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    )
  }
}

/**
 * Reports a failure without unbounded upstream detail, which can contain signing material. CI runs
 * use disposable local keys, so they also print the error name and a bounded message.
 */
export function failed(error: unknown): void {
  console.error('Example failed. Check configuration, balances, liquidity, and RPC availability.')
  if (process.env.CI && error instanceof Error)
    console.error(`${error.name}: ${error.message}`.slice(0, 500))
  process.exitCode = 1
}

/** Requires a successful paid response before displaying its local demo payload. */
export async function printResponse(response: Response): Promise<void> {
  if (!response.ok) throw new Error(`Paid endpoint returned HTTP ${response.status}`)
  console.log(await response.json())
}

/** Removes upstream transaction details before Mppx handles a verification failure. */
export function redact<args extends unknown[], result>(action: (...args: args) => Promise<result>) {
  return async (...args: args): Promise<result> => {
    try {
      return await action(...args)
    } catch {
      throw new Errors.VerificationFailedError({
        reason: 'Payment verification or settlement failed',
      })
    }
  }
}
