import fc from 'fast-check'

// Mutation runs replay one input sequence so scores are reproducible. Other runs explore new inputs
// and report a replayable seed on failure.
if (process.env.STRYKER_MUTATOR_WORKER !== undefined) fc.configureGlobal({ seed: 1 })
