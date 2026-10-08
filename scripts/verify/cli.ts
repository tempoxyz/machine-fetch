import { verify } from './mainnet.js'
import { errorSummary } from './relay-diagnostics.js'

await verify().catch((error) => {
  console.error(JSON.stringify({ event: 'verification.setup-failed', errors: errorSummary(error) }))
  process.exitCode = 1
})
