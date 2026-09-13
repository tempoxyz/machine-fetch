import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const exec = promisify(execFile)

/** Starts fresh Docker containers with random loopback ports and Compose health checks. */
export async function startNodes() {
  const compose = (...args: string[]) =>
    exec('docker', [
      'compose',
      '-f',
      fileURLToPath(new URL('./compose.yaml', import.meta.url)),
      '-p',
      `machine-fetch-${process.pid}`,
      ...args,
    ])
  const close = async () => {
    await compose('down', '--volumes')
  }
  const url = async (service: string) =>
    `http://${(await compose('port', service, '8545')).stdout.trim()}`
  try {
    console.log('Starting local chains with Docker Compose...')
    await compose('up', '-d', '--wait', '--wait-timeout', '60')
    return { tempoUrl: await url('tempo'), evmUrl: await url('evm'), close }
  } catch {
    await close().catch(() => {})
    throw new Error('Unable to start local chains. Check Docker and Docker Compose.')
  }
}
