import type { Funder, Payment } from 'machine-fetch'

/** Creates a source whose treasury enforces funding policy and confirms the requested balance. */
export function treasuryFunder(
  treasury: Readonly<{
    ensureBalance(requirement: Payment.Requirement, context: Funder.Context): Promise<void>
  }>,
): Funder.Funder {
  return {
    name: 'treasury',
    resolve: (requirement) =>
      requirement.protocol === 'mpp' && requirement.method === 'tempo' ? requirement : undefined,
    async prepare(requirement, context) {
      await treasury.ensureBalance(requirement, context)
    },
  }
}
