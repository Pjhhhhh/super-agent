#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'

const repoRoot = resolve(import.meta.dirname, '../../../..')
const args = process.argv.slice(2)
const surfaceIdx = args.indexOf('--surface')
const surface = surfaceIdx >= 0 && args[surfaceIdx + 1] ? args[surfaceIdx + 1] : 'agy-cli'
const sinceIdx = args.indexOf('--since')
const since = sinceIdx >= 0 && args[sinceIdx + 1] ? args[sinceIdx + 1] : '24h'

const runCli = cliArgs => {
  const raw = execFileSync(process.execPath, [resolve(repoRoot, 'bin/super-agent.mjs'), ...cliArgs], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 120_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  return JSON.parse(raw)
}

const doctor = runCli(['doctor'])
const canary = runCli(['canary', '--surface', surface])
const report = runCli(['report', '--since', since])

const output = {
  checkedAt: new Date().toISOString(),
  doctor,
  canary,
  report,
  ok: Boolean(canary?.ok) && Boolean(doctor?.hostCompatibility?.supported !== false),
}
process.stdout.write(`${JSON.stringify(output, null, 2)}\n`)
if (!output.ok) process.exitCode = 1
