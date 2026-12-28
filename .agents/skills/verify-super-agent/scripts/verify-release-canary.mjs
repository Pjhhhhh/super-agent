#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'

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

function runCli(cliArgs, homeDir) {
  const fullArgs = homeDir ? [...cliArgs, '--home', homeDir] : cliArgs
  const env = isolated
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
  let parsed = null
  try { parsed = JSON.parse(raw) } catch {}
  return { status: res.status, stdout: raw, stderr: (res.stderr ?? '').trim(), json: parsed }
}

function runControl(controlArgs, timeoutMs = 45_000) {
  const res = spawnSync(process.execPath, [CONTROL, ...controlArgs], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: timeoutMs,
  })
  let parsed = null
  try { parsed = JSON.parse((res.stdout ?? '').trim()) } catch {}
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '', json: parsed }
}

async function runOneSurface(surface) {
  let stateFile = null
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
      if (launched.status !== 0 || !launched.json?.homeDir) {
        throw new Error(`隔离 Daemon 启动失败 (${surface}): ${launched.stderr || launched.stdout}`)
      }
      activeHome = launched.json.homeDir
    }

    const doctorRes = runCli(['doctor'], activeHome)
    const canaryRes = runCli(['canary', '--surface', surface], activeHome)
    const reportRes = runCli(['report', '--since', since], activeHome)

    const doctorOk = doctorRes.status === 0
      && doctorRes.json !== null
      && doctorRes.json.daemon?.online === true
      && doctorRes.json.daemon?.versionSkew === false
      && doctorRes.json.hooks?.hookTargetSkew === false
      && doctorRes.json.hostCompatibility?.supported === true
      && Array.isArray(doctorRes.json.settingsHealth?.issues)
      && doctorRes.json.settingsHealth.issues.length === 0
    const technicalOk = canaryRes.status === 0
      && Boolean(canaryRes.json?.ok)
      && doctorOk
      && reportRes.status === 0
    const readinessGateStatus = reportRes.json?.readinessGate?.status ?? 'unknown'
    const output = {
      checkedAt: new Date().toISOString(),
      mode: isolated ? 'isolated' : (explicitHome ? 'explicit-home' : 'production'),
      homeDir: activeHome,
      surface,
      since,
      doctor: doctorRes.json,
      canary: canaryRes.json,
      report: reportRes.json,
      doctorOk,
      technicalOk,
      readinessGateStatus,
      ok: requireReadiness ? (technicalOk && readinessGateStatus === 'pass') : technicalOk,
    }

    if (stateFile) {
      const teardown = runControl(['teardown', '--state-file', stateFile], 20_000)
      if (existsSync(stateFile)) rmSync(stateFile, { force: true })
      output.officialDbUntouched = teardown.json?.officialDbUntouched ?? null
      if (!teardown.json?.officialDbUntouched?.ok) output.ok = false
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

try {
  const results = []
  for (const s of surfaces) {
    results.push(await runOneSurface(s))
  }
  const output = surfaceArg === 'all'
    ? {
        checkedAt: new Date().toISOString(),
        mode: isolated ? 'isolated' : (explicitHome ? 'explicit-home' : 'production'),
        surface: 'all',
        since,
        ok: results.every(r => r.ok),
        results,
      }
    : results[0]
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`)
  if (!output.ok) process.exitCode = 1
} catch (err) {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
  process.exitCode = 1
}
