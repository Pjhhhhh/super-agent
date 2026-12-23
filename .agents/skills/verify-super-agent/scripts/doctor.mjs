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

let cliDoctor = null
let cliDoctorError = null
try {
  const out = execFileSync(process.execPath, [join(repoRoot, 'bin/super-agent.mjs'), 'doctor'], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 8000,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  cliDoctor = JSON.parse(out)
} catch (err) {
  cliDoctorError = err instanceof Error ? err.message : String(err)
}

let ledgerReport = null
let ledgerReportError = null
try {
  const out = execFileSync(process.execPath, [join(repoRoot, 'bin/super-agent.mjs'), 'report', '--since', '24h'], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 8000,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  ledgerReport = JSON.parse(out)
} catch (err) {
  ledgerReportError = err instanceof Error ? err.message : String(err)
}

const launchdPointsToRelease = cliDoctor?.release?.launchdPointsToRelease === true
const hostSupported = cliDoctor?.hostCompatibility?.supported === true
const warnings = []
if (!launchdPointsToRelease) {
  warnings.push('launchd 当前未指向独立 releases/<sha> 目录，仍在运行开发目录源码')
}
if (!hostSupported) {
  warnings.push(cliDoctor?.hostCompatibility?.reason ?? 'AGY 宿主版本未通过兼容性检查')
}

const report = {
  checkedAt: new Date().toISOString(),
  daemon: cliDoctor?.daemon ?? { online: false, error: cliDoctorError },
  release: cliDoctor?.release ?? null,
  hostCompatibility: cliDoctor?.hostCompatibility ?? null,
  ledger24h: ledgerReport ?? { error: ledgerReportError },
  warnings,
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
