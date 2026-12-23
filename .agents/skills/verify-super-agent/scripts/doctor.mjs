#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

const home = homedir()
const repoRoot = resolve(import.meta.dirname, '../../../..')

function readJsonSafe(filePath) {
  if (!existsSync(filePath)) return { exists: false, data: null, error: null }
  try {
    return { exists: true, data: JSON.parse(readFileSync(filePath, 'utf8')), error: null }
  } catch (err) {
    return { exists: true, data: null, error: err instanceof Error ? err.message : String(err) }
  }
}

const appCfgPath = join(home, '.gemini', 'config', 'config.json')
const cliCfgPath = join(home, '.gemini', 'antigravity-cli', 'settings.json')
const saCfgPath = join(home, '.config', 'super-agent', 'settings.json')

const appCfg = readJsonSafe(appCfgPath)
const cliCfg = readJsonSafe(cliCfgPath)
const saCfg = readJsonSafe(saCfgPath)

let daemonStatus = null
let daemonError = null
try {
  const out = execFileSync(process.execPath, [join(repoRoot, 'bin/super-agent.mjs'), 'status', '--all'], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 8000,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const parsed = JSON.parse(out)
  daemonStatus = {
    online: true,
    buildInfo: parsed.buildInfo ?? null,
    versionSkew: parsed.versionSkew ?? null,
    routerSessionsCount: Array.isArray(parsed.routerSessions) ? parsed.routerSessions.length : null,
    activeSlots: Array.isArray(parsed.pools) ? parsed.pools.map(p => [p.poolKey, p.activeSlots]) : [],
    totalTokenUsage: parsed.totalTokenUsage?.totalTokens ?? null,
    routerSelfTokenUsage: parsed.routerSelfTokenUsage?.totalTokens ?? null,
    workerPoolTokenUsage: parsed.workerPoolTokenUsage?.totalTokens ?? null,
    watchdogTokenUsage: parsed.watchdogTokenUsage?.totalTokens ?? null,
  }
} catch (err) {
  daemonError = err instanceof Error ? err.message : String(err)
}

const report = {
  checkedAt: new Date().toISOString(),
  daemon: daemonStatus ?? { online: false, error: daemonError },
  configs: {
    agyApp: {
      path: appCfgPath,
      exists: appCfg.exists,
      error: appCfg.error,
      orchestratorModel: appCfg.data?.userSettings?.orchestratorModel ?? null,
      orchestratorExecutorModel: appCfg.data?.userSettings?.orchestratorExecutorModel ?? null,
    },
    agyCli: {
      path: cliCfgPath,
      exists: cliCfg.exists,
      error: cliCfg.error,
      orchestrator: cliCfg.data?.orchestrator ?? null,
    },
    superAgent: {
      path: saCfgPath,
      exists: saCfg.exists,
      error: saCfg.error,
      agyCliWorkerRole: saCfg.data?.pools?.['agy-cli']?.roles?.worker ?? null,
      agyCliReviewerRole: saCfg.data?.pools?.['agy-cli']?.roles?.reviewer ?? null,
    },
  },
}

process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
if (!report.daemon.online) {
  process.exitCode = 1
}
