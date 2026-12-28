#!/usr/bin/env node
// @ts-check
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  evaluateDoctorTechnicalHealth,
  parseCanarySuiteOutput,
  parseDoctorOutput,
  parseLedgerReportOutput,
} from '../../../../src/cli-contracts.ts'

const REPO_ROOT = resolve(import.meta.dirname, '../../../..')
const CONTROL = resolve(import.meta.dirname, 'control-super-agent.mjs')
const SUPER_AGENT_BIN = join(REPO_ROOT, 'bin', 'super-agent.mjs')

const args = process.argv.slice(2)
const surfaceIdx = args.indexOf('--surface')
const surfaceArg = surfaceIdx >= 0 && args[surfaceIdx + 1] ? args[surfaceIdx + 1] : 'agy-cli'
const surfaces = surfaceArg === 'all' ? ['agy-cli', 'codex-cli'] : [surfaceArg]
const sinceIdx = args.indexOf('--since')
const since = sinceIdx >= 0 && args[sinceIdx + 1] ? args[sinceIdx + 1] : '24h'
const homeIdx = args.indexOf('--home')
const explicitHome = homeIdx >= 0 && args[homeIdx + 1] ? resolve(args[homeIdx + 1]) : null
const evidenceIdx = args.indexOf('--evidence-dir')
const evidenceDir = evidenceIdx >= 0 && args[evidenceIdx + 1]
  ? resolve(args[evidenceIdx + 1])
  : join(REPO_ROOT, '.gemini', 'tmp', 'verify-evidence')
const requireReadiness = args.includes('--require-readiness')
const isolated = explicitHome === null && !args.includes('--production')

/**
 * @param {string[]} cliArgs
 * @param {string | null} homeDir
 */
function runCli(cliArgs, homeDir) {
  const fullArgs = homeDir ? [...cliArgs, '--home', homeDir] : cliArgs
  const env = isolated && homeDir
    ? {
        ...process.env,
        SUPER_AGENT_HOME: homeDir,
        SA_ISOLATED_TEST: '1',
        SA_FORBID_OFFICIAL_PORT: '43123',
        SA_DISABLE_NOTIFICATIONS: '1',
      }
    : process.env
  const res = spawnSync(process.execPath, [SUPER_AGENT_BIN, ...fullArgs], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 180_000,
    env,
  })
  const raw = (res.stdout ?? '').trim()
  /** @type {Record<string, unknown> | null} */
  let parsed = null
  try { parsed = JSON.parse(raw) } catch {}
  return { status: res.status, stdout: raw, stderr: (res.stderr ?? '').trim(), json: parsed }
}

/**
 * @param {string[]} controlArgs
 * @param {number} [timeoutMs]
 */
function runControl(controlArgs, timeoutMs = 45_000) {
  const res = spawnSync(process.execPath, [CONTROL, ...controlArgs], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: timeoutMs,
  })
  /** @type {Record<string, unknown> | null} */
  let parsed = null
  try { parsed = JSON.parse((res.stdout ?? '').trim()) } catch {}
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '', json: parsed }
}

/**
 * @param {string} surface
 */
async function runOneSurface(surface) {
  /** @type {string | null} */
  let stateFile = null
  /** @type {string | null} */
  let activeHome = explicitHome
  try {
    if (isolated) {
      mkdirSync(evidenceDir, { recursive: true })
      stateFile = join(evidenceDir, `state-release-canary-${surface}-${process.pid}.json`)
      const launched = runControl([
        'launch',
        '--state-file', stateFile,
        '--evidence-dir', evidenceDir,
        '--policy', 'auto-route',
        '--settings-mode', 'single-model',
      ])
      const launchedHome = launched.json?.homeDir
      if (launched.status !== 0 || typeof launchedHome !== 'string') {
        throw new Error(`隔离 Daemon 启动失败 (${surface}): ${launched.stderr || launched.stdout}`)
      }
      activeHome = launchedHome
    }

    const doctorRes = runCli(['doctor'], activeHome)
    const canaryRes = runCli(['canary', '--surface', surface], activeHome)
    const reportRes = runCli(['report', '--since', since], activeHome)

    let doctorOk = false
    let parsedDoctor = null
    if (doctorRes.status === 0 && doctorRes.json !== null) {
      try {
        parsedDoctor = parseDoctorOutput(doctorRes.json)
        doctorOk = evaluateDoctorTechnicalHealth(parsedDoctor).ok
      } catch {}
    }

    let canaryOk = false
    let parsedCanary = null
    if (canaryRes.status === 0 && canaryRes.json !== null) {
      try {
        parsedCanary = parseCanarySuiteOutput(canaryRes.json)
        canaryOk = parsedCanary.ok === true
      } catch {}
    }

    let reportOk = false
    let parsedReport = null
    if (reportRes.status === 0 && reportRes.json !== null) {
      try {
        parsedReport = parseLedgerReportOutput(reportRes.json)
        reportOk = true
      } catch {}
    }

    const technicalOk = canaryOk && doctorOk && reportOk
    const readinessGateStatus = parsedReport?.readinessGate.status ?? 'unknown'
    /** @type {Record<string, unknown>} */
    const output = {
      checkedAt: new Date().toISOString(),
      mode: isolated ? 'isolated' : (explicitHome ? 'explicit-home' : 'production'),
      homeDir: activeHome,
      surface,
      since,
      doctor: parsedDoctor ?? doctorRes.json,
      canary: parsedCanary ?? canaryRes.json,
      report: parsedReport ?? reportRes.json,
      doctorOk,
      technicalOk,
      readinessGateStatus,
      ok: requireReadiness ? (technicalOk && readinessGateStatus === 'pass') : technicalOk,
    }

    if (stateFile) {
      const teardown = runControl(['teardown', '--state-file', stateFile], 20_000)
      if (existsSync(stateFile)) rmSync(stateFile, { force: true })
      const untouched = /** @type {{ ok?: boolean } | null | undefined} */ (teardown.json?.officialDbUntouched)
      output.officialDbUntouched = untouched ?? null
      if (!untouched?.ok) output.ok = false
      stateFile = null
    }
    return output
  } finally {
    if (stateFile) {
      runControl(['teardown', '--state-file', stateFile], 20_000)
      if (existsSync(stateFile)) rmSync(stateFile, { force: true })
    }
  }
}

const results = []
for (const s of surfaces) {
  results.push(await runOneSurface(s))
}
const finalOutput = surfaces.length === 1
  ? results[0]
  : {
      checkedAt: new Date().toISOString(),
      mode: isolated ? 'isolated' : (explicitHome ? 'explicit-home' : 'production'),
      since,
      ok: results.every(r => Boolean(r?.ok)),
      results,
    }
process.stdout.write(`${JSON.stringify(finalOutput, null, 2)}\n`)
if (!finalOutput?.ok) process.exitCode = 1
