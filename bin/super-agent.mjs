#!/usr/bin/env node
await import('tsx')
const { runCli } = await import('../src/cli.ts')
runCli().catch(error => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exit(1)
})
