import { existsSync, readFileSync } from 'node:fs'

// Prints undetected mutants from Stryker's JSON report as Markdown for a job summary.
const report = process.argv[2] ?? 'reports/mutation/mutation.json'
const undetected = new Set(['Survived', 'NoCoverage'])

if (!existsSync(report)) {
  console.log('No mutation report was written; see the job log.')
  process.exit(0)
}

const rows = []
for (const [file, { mutants }] of Object.entries(JSON.parse(readFileSync(report, 'utf8')).files)) {
  for (const { location, mutatorName, replacement, status } of mutants) {
    if (!undetected.has(status)) continue
    // Replacements are source text; keep table cells on one line and bounded.
    const shown = (replacement ?? '').replace(/\s+/g, ' ').replaceAll('|', '\\|').slice(0, 80)
    rows.push(`| \`${file}:${location.start.line}\` | ${mutatorName} | ${status} | \`${shown}\` |`)
  }
}

if (rows.length === 0) {
  console.log('No surviving mutants.')
} else {
  console.log(`${rows.length} undetected mutant(s):\n`)
  console.log('| Location | Mutator | Status | Replacement |')
  console.log('| --- | --- | --- | --- |')
  console.log(rows.join('\n'))
}
