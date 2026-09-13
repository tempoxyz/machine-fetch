import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'

/** Starts an isolated Anvil process; never attaches to an existing RPC or forks a public chain. */
export async function startNode(chainId: number, tempo: boolean) {
  const reservation = createServer()
  await new Promise<void>((resolve) => reservation.listen(0, '127.0.0.1', resolve))
  const address = reservation.address()
  if (!address || typeof address === 'string') throw new Error('Unable to reserve local RPC port')
  await new Promise<void>((resolve) => reservation.close(() => resolve()))
  const url = `http://127.0.0.1:${address.port}`
  const child = spawn(
    process.env.ANVIL_BIN ?? 'anvil',
    [
      '--silent',
      '--host',
      '127.0.0.1',
      '--port',
      String(address.port),
      '--chain-id',
      String(chainId),
      ...(tempo ? ['--network', 'tempo'] : []),
    ],
    { stdio: 'ignore' },
  )
  let failed = false
  child.on('error', () => {
    failed = true
  })
  const close = async () => {
    if (child.exitCode !== null || failed) return
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
    child.kill('SIGTERM')
    await exited
  }
  try {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (failed || child.exitCode !== null)
        throw new Error('Install Foundry 1.8.1 or newer, or set ANVIL_BIN')
      try {
        const response = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
          signal: AbortSignal.timeout(500),
        })
        const body = (await response.json()) as { result?: string }
        if (Number(body.result) === chainId) return { url, close }
      } catch {
        /* The node may still be starting. */
      }
      await delay(100)
    }
    throw new Error('Local Anvil startup timed out')
  } catch (error) {
    await close()
    throw error
  }
}
