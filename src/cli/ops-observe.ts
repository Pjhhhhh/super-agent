/** @author Pjh */
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { drainCanaryOutboxViaInbox, inspectDoctorDiagnostics, runCanarySuite } from '../canary.ts'
import type { DoctorOutput } from '../cli-contracts.ts'
import { NO_WORKSPACE_SCOPE, parsePoolKey, type PoolKey } from '../contracts.ts'
import { readFeaturesSafe } from '../features.ts'
import { probeAgyHostCompatibility } from '../host-version.ts'
import {
  IndependentWatchdog,
  applyWatchdogPolicyAdjustment,
  listWatchdogPolicyHistory,
  rollbackWatchdogPolicy,
} from '../independent-watchdog.ts'
import {
  readReleaseMeta,
  resolveDefaultReleasesRoot,
  resolvePaths,
  resolveRepoGitSha,
  type DaemonBuildInfo,
} from '../paths.ts'
import { formatReportText, generateLedgerReport } from '../report.ts'
import { launchRexObserver, runWatchObserver } from '../rex-observer.ts'
import { defaultSettingsPath } from '../settings.ts'
import {
  callRouterMcpTool,
  loadDaemonConnection,
  normalizeWatchWorkspace,
  parseIntFlag,
  runWatchdogOnce,
  type ParsedCliArgs,
} from './client.ts'

export async function runOpsObserveCommand(
  command: string,
  parsed: ParsedCliArgs,
  homeOverride?: string,
  settingsOverride?: string,
): Promise<boolean> {
  if (command === 'watchdog') {
    const paths = resolvePaths({ homeDir: homeOverride })
    const explainId = parsed.flags.get('--explain')
    if (explainId) {
      const result = await new IndependentWatchdog(paths).explainTicket(explainId)
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
      return true
    }
    if (parsed.booleans.has('--policy-history')) {
      process.stdout.write(`${JSON.stringify(listWatchdogPolicyHistory(paths), null, 2)}\n`)
      return true
    }
    const rollbackVer = parsed.flags.get('--rollback')
    if (rollbackVer !== undefined) {
      const target = parseIntFlag(rollbackVer, '--rollback', { min: 1 })
      process.stdout.write(`${JSON.stringify(rollbackWatchdogPolicy(paths, target), null, 2)}\n`)
      return true
    }
    if (parsed.booleans.has('--policy-apply')) {
      const reason = parsed.flags.get('--reason')?.trim() ?? ''
      if (!reason) throw new Error('watchdog --policy-apply 需要 --reason')
      const hardTimeoutRaw = parsed.flags.get('--hard-timeout')
      const hardTimeoutMs = hardTimeoutRaw !== undefined
        ? parseIntFlag(hardTimeoutRaw, '--hard-timeout', { min: 1000 })
        : undefined
      const entry = applyWatchdogPolicyAdjustment(paths, {
        opId: randomUUID(),
        author: 'user',
        reason,
        ...(hardTimeoutMs !== undefined ? { hardTimeoutMs } : {}),
      })
      process.stdout.write(`${JSON.stringify(entry, null, 2)}\n`)
      return true
    }
    const observer = parsed.booleans.has('--observe') ? new IndependentWatchdog(paths) : null
    const inspect = () => observer ? observer.inspectOnce(parsed.flags.get('--ticket')) : runWatchdogOnce(homeOverride)
    const once = parsed.booleans.has('--once')
    if (once) {
      const report = await inspect()
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
      return true
    }
    let running = false
    const runTick = async () => {
      if (running) return
      running = true
      try {
        const report = await inspect()
        process.stdout.write(`${JSON.stringify(report)}\n`)
      } finally {
        running = false
      }
    }
    await runTick()
    const timer = setInterval(() => {
      void runTick().catch(error => {
        process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
      })
    }, 60_000)
    const shutdown = () => {
      clearInterval(timer)
      process.exit(0)
    }
    process.on('SIGINT', shutdown)
    process.on('SIGTERM', shutdown)
    await new Promise(() => {})
    return true
  }

  if (command === 'rex') {
    const launch = await launchRexObserver({
      ...(homeOverride !== undefined ? { homeDir: homeOverride } : {}),
      dryRun: parsed.booleans.has('--dry-run'),
      ...(process.env.SUPER_AGENT_REX_BIN?.trim() ? { rexBin: process.env.SUPER_AGENT_REX_BIN.trim() } : {}),
    })
    process.stdout.write(`${JSON.stringify(launch)}\n`)
    return true
  }

  if (command === 'watch') {
    const noWorkspace = parsed.booleans.has('--no-workspace')
    const rawWorkspace = parsed.flags.get('--workspace')
    const surfaceRaw = parsed.flags.get('--surface')
    if (noWorkspace && rawWorkspace !== undefined) {
      throw new Error('--no-workspace 与 --workspace 不能同时指定')
    }
    const workspace = noWorkspace ? NO_WORKSPACE_SCOPE : rawWorkspace !== undefined ? normalizeWatchWorkspace(rawWorkspace) : undefined
    const surface = surfaceRaw ? parsePoolKey(surfaceRaw, 'surface') : undefined
    const controller = new AbortController()
    process.on('SIGINT', () => controller.abort())
    process.on('SIGTERM', () => controller.abort())
    await runWatchObserver({
      socketPath: resolvePaths({ homeDir: homeOverride }).eventsSockPath,
      once: parsed.booleans.has('--once'),
      filter: {
        ...(workspace !== undefined ? { workspace } : {}),
        ...(surface !== undefined ? { surface } : {}),
      },
      signal: controller.signal,
    })
    return true
  }

  if (command === 'report') {
    const paths = resolvePaths({ homeDir: homeOverride })
    const since = parsed.flags.get('--since') ?? '24h'
    const surfaceRaw = parsed.flags.get('--surface')
    const surface = surfaceRaw ? parsePoolKey(surfaceRaw, 'surface') : null
    const format = (parsed.flags.get('--format') ?? 'json').toLowerCase()
    const report = generateLedgerReport({
      dbPath: paths.dbPath,
      since,
      surface,
      includeCanary: parsed.booleans.has('--include-canary'),
    })
    if (format === 'text') {
      process.stdout.write(`${formatReportText(report)}\n`)
    } else {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
    }
    return true
  }

  if (command === 'doctor') {
    const paths = resolvePaths({ homeDir: homeOverride })
    const hostCompatibility = probeAgyHostCompatibility()
    const plistDir = parsed.flags.get('--plist-dir') ?? join(homedir(), 'Library', 'LaunchAgents')
    const daemonPlist = join(plistDir, 'io.super-agent.coordinator.plist')
    let launchdPointsToRelease = false
    let launchdWorkingDir: string | null = null
    if (existsSync(daemonPlist)) {
      const xml = readFileSync(daemonPlist, 'utf8')
      const m = /<key>WorkingDirectory<\/key>\s*<string>([^<]+)<\/string>/.exec(xml)
      launchdWorkingDir = m ? m[1]!.trim() : null
      launchdPointsToRelease = Boolean(launchdWorkingDir && launchdWorkingDir.includes('/releases/'))
    }
    const localMeta = readReleaseMeta()
    const localGitSha = resolveRepoGitSha()
    const settingsFile = settingsOverride ?? defaultSettingsPath(homeOverride)
    const diag = inspectDoctorDiagnostics({
      agyHooksPath: parsed.flags.get('--agy-hooks') ?? join(homedir(), '.gemini', 'config', 'hooks.json'),
      codexHooksPath: parsed.flags.get('--codex-hooks') ?? join(process.env.CODEX_HOME?.trim() || join(homedir(), '.codex'), 'hooks.json'),
      settingsFile,
      launchdPointsToRelease,
    })
    const conn = (() => { try { return loadDaemonConnection(homeOverride) } catch { return null } })()
    let daemon: DoctorOutput['daemon'] = { online: false }
    if (conn) {
      try {
        const hz = await fetch(`http://127.0.0.1:${conn.port}/healthz`, { signal: AbortSignal.timeout(2_000) })
        if (hz.ok) {
          const body = await hz.json() as { pid?: number; port?: number; buildInfo?: DaemonBuildInfo }
          const runningSha = body.buildInfo?.gitSha ?? null
          daemon = {
            online: true,
            pid: body.pid ?? null,
            port: body.port ?? conn.port,
            buildInfo: body.buildInfo ?? null,
            localGitSha,
            versionSkew: Boolean(runningSha && localGitSha && runningSha !== localGitSha),
          }
        }
      } catch (err) {
        daemon = { online: false, error: err instanceof Error ? err.message : String(err) }
      }
    }
    const doctorPayload = {
      checkedAt: new Date().toISOString(),
      homeDir: paths.homeDir,
      daemon,
      release: {
        releasesRoot: resolveDefaultReleasesRoot(parsed.flags.get('--releases-dir')),
        localReleaseMeta: localMeta,
        launchdPlistPath: daemonPlist,
        launchdWorkingDir,
        launchdPointsToRelease,
      },
      hooks: diag.hooks,
      settingsHealth: diag.settingsHealth,
      hostCompatibility,
      features: readFeaturesSafe(settingsFile),
    } satisfies DoctorOutput
    process.stdout.write(`${JSON.stringify(doctorPayload, null, 2)}\n`)
    return true
  }

  if (command === 'canary') {
    const paths = resolvePaths({ homeDir: homeOverride })
    const conn = loadDaemonConnection(homeOverride)
    if (!conn) throw new Error('Coordinator 守护进程未在线，无法执行 canary')
    const raw = parsed.flags.get('--surface')?.trim()
    const targets: PoolKey[] = raw === 'all' ? ['agy-cli', 'codex-cli'] : [raw ? parsePoolKey(raw, 'surface') : 'agy-cli']
    const tRaw = parsed.flags.get('--timeout-ms')
    const timeoutMs = tRaw ? parseIntFlag(tRaw, '--timeout-ms', { min: 1_000, max: 600_000 }) : 90_000
    const results = []
    for (const s of targets) results.push(await runCanarySuite({ homeDir: paths.homeDir, surface: s, timeoutMs, verifyRealExecution: true, drainOutbox: args => drainCanaryOutboxViaInbox(conn, args), caller: { callTool: (n, a, sv, sid, ws) => callRouterMcpTool(conn, n, a, sv, sid, ws) as Promise<Record<string, unknown>> } }))
    const out = targets.length === 1 ? results[0]! : { ok: results.every(r => r.ok), results }
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`)
    if (!out.ok) process.exitCode = 1
    return true
  }

  return false
}
