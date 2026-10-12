import { errorSummary } from './relay-diagnostics.js'
import { verifyTempo } from './tempo-runner.js'

await verifyTempo().catch((error) => {
  console.error(
    JSON.stringify({
      event: 'verification.stopped',
      errors: errorSummary(error),
      nextAction: 'Inspect sanitized results and reconcile reservations before retrying.',
    }),
  )
  process.exitCode = 1
})
