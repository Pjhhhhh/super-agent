/** @author Pjh */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createConsistencyBackup, inspectExistingSqliteStartupSha, listBackups } from '../backup.ts'
import { drainCanaryOutboxViaInbox, runCanarySuite } from '../canary.ts'
import { parsePoolKey, type PoolKey } from '../contracts.ts'
import { deployRelease, rollbackRelease } from '../deploy.ts'
import { installHostHooks } from '../hooks-config.ts'
import { installLaunchdAgents, uninstallLaunchdAgents } from '../launchd.ts'
import { resolvePaths, resolveRepoGitSha } from '../paths.ts'
import {
  assertNotBackgroundWorkerEnvironment,
  callRouterMcpTool,
  inspectCoordinatorState,
  loadDaemonConnection,
  parseIntFlag,
  type ParsedCliArgs,
} from './client.ts'

export async function runInstallDeployCommand(
  command: string,
  parsed: ParsedCliArgs,
  homeOverride?: string,
): Promise<boolean> {
  if (command === 'deploy') {
    const paths = resolvePaths({ homeDir: homeOverride })
    const sourceRepoDir = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
    const releasesRoot = parsed.flags.get('--releases-dir')
    const plistDir = parsed.flags.get('--plist-dir')
    const loadLaunchd = !parsed.booleans.has('--no-load')
    const explicitSyncHooks = parsed.booleans.has('--sync-hooks')
    const noSyncHooks = parsed.booleans.has('--no-sync-hooks')
    const syncHooks = noSyncHooks ? false : (explicitSyncHooks || (loadLaunchd && !releasesRoot && !plistDir))
    const agyHooksPath = parsed.flags.get('--agy-hooks')
    const codexHooksPath = parsed.flags.get('--codex-hooks')
    const healthTimeoutRaw = parsed.flags.get('--health-timeout-ms')
    const healthTimeoutMs = healthTimeoutRaw ? parseIntFlag(healthTimeoutRaw, '--health-timeout-ms', { min: 200, max: 120_000 }) : 10_000
    if (parsed.booleans.has('--rollback-release') || parsed.positionals[0] === 'rollback') {
      const rolled = await rollbackRelease({
        releasesRoot,
        paths,
        plistDir,
        loadLaunchd,
        syncHooks,
        agyHooksPath,
        codexHooksPath,
        sourceRepoDir,
        healthTimeoutMs,
      })
      process.stdout.write(`${JSON.stringify(rolled, null, 2)}\n`)
      if (!rolled.ok) process.exitCode = 1
      return true
    }
    const wantCanary = parsed.booleans.has('--canary') && !parsed.booleans.has('--no-canary')
    const result = await deployRelease({
      sourceRepoDir,
      ref: parsed.flags.get('--ref'),
      releasesRoot,
      paths,
      plistDir,
      loadLaunchd,
      syncHooks,
      agyHooksPath,
      codexHooksPath,
      skipChecks: parsed.booleans.has('--skip-checks'),
      skipInstall: parsed.booleans.has('--skip-install'),
      healthTimeoutMs,
      ...(wantCanary
        ? {
            canaryFn: async () => {
              const conn = loadDaemonConnection(homeOverride)
              if (!conn) return { ok: false, error: '金丝雀阶段守护进程不可达' }
              const canaryTimeoutRaw = parsed.flags.get('--timeout-ms')
              const canaryTimeoutMs = canaryTimeoutRaw ? parseIntFlag(canaryTimeoutRaw, '--timeout-ms', { min: 1_000, max: 600_000 }) : 180_000
              const cRaw = parsed.flags.get('--canary-surface')?.trim()
              const avail: PoolKey[] = (['agy', 'codex'] as const).flatMap((b, i) => spawnSync('which', [b], { stdio: 'ignore' }).status === 0 ? [i === 0 ? 'agy-cli' : 'codex-cli'] : [])
              const canaryTargets: PoolKey[] = cRaw === 'all' ? ['agy-cli', 'codex-cli'] : cRaw ? [parsePoolKey(cRaw, 'canary-surface')] : (avail.length ? avail : ['agy-cli'])
              const failures: string[] = []
              for (const s of canaryTargets) {
                const c = await runCanarySuite({ homeDir: paths.homeDir, surface: s, timeoutMs: canaryTimeoutMs, verifyRealExecution: true, drainOutbox: args => drainCanaryOutboxViaInbox(conn, args), caller: { callTool: (n, a, sv, sid, ws) => callRouterMcpTool(conn, n, a, sv, sid, ws) as Promise<Record<string, unknown>> } })
                if (!c.ok) failures.push(`[${s}] ${c.checks.filter(x => !x.ok).map(x => x.error ?? x.id).join('；')}`)
              }
              return { ok: failures.length === 0, ...(failures.length ? { error: failures.join(' | ') } : {}) }
            },
          }
        : {}),
    })
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    if (!result.ok) process.exitCode = 1
    return true
  }

  if (command === 'install-launchd') {
    const plistDir = parsed.flags.get('--plist-dir')
    const load = !parsed.booleans.has('--no-load')
    if (parsed.booleans.has('--uninstall')) {
      const res = uninstallLaunchdAgents({ plistDir, unload: load })
      process.stdout.write(`${JSON.stringify(res)}\n`)
      return true
    }
    const paths = resolvePaths({ homeDir: homeOverride })
    const cliEntry = fileURLToPath(new URL('../cli.ts', import.meta.url))
    const res = installLaunchdAgents({ paths, cliEntry, plistDir, load })
    process.stdout.write(`${JSON.stringify(res)}\n`)
    return true
  }

  if (command === 'install-hooks') {
    assertNotBackgroundWorkerEnvironment('install-hooks')
    if (parsed.flags.has('--home') && !homeOverride?.trim()) {
      throw new Error('--home 不能为空')
    }
    const res = installHostHooks({
      ...(homeOverride ? { homeDir: homeOverride } : {}),
      agyHooksPath: parsed.flags.get('--agy-hooks'),
      codexHooksPath: parsed.flags.get('--codex-hooks'),
      uninstall: parsed.booleans.has('--uninstall'),
      dryRun: parsed.booleans.has('--dry-run'),
    })
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`)
    return true
  }

  if (command === 'backup') {
    if (parsed.flags.has('--home') && !homeOverride?.trim()) {
      throw new Error('--home 不能为空')
    }
    assertNotBackgroundWorkerEnvironment('backup')
    if (parsed.positionals.length > 0) {
      throw new Error(`backup 不接受位置参数: ${parsed.positionals.join(' ')}`)
    }
    for (const flag of parsed.flags.keys()) {
      if (flag !== '--reason' && flag !== '--home') {
        throw new Error(`backup 不支持选项: ${flag}`)
      }
    }
    for (const flag of parsed.booleans) {
      if (flag !== '--list') {
        throw new Error(`backup 不支持布尔选项: ${flag}`)
      }
    }
    const isList = parsed.booleans.has('--list')
    const rawReason = parsed.flags.get('--reason')
    if (isList && rawReason !== undefined) {
      throw new Error('backup --list 与 --reason 不能同时指定')
    }
    if (rawReason !== undefined && !rawReason.trim()) {
      throw new Error('--reason 不能为空')
    }
    const reason = rawReason?.trim() || 'manual'
    const paths = resolvePaths({ homeDir: homeOverride })
    const daemonState = inspectCoordinatorState(paths)

    if (daemonState.state === 'unknown') {
      throw new Error(`${daemonState.reason}，禁止本地回退备份`)
    }
    if (daemonState.state === 'online') {
      const envTimeout = Number(process.env.SA_BACKUP_HTTP_TIMEOUT_MS)
      const timeoutMs = Number.isFinite(envTimeout) && envTimeout >= 50 && envTimeout <= 60_000
        ? Math.trunc(envTimeout)
        : 15_000
      const res = await fetch(`http://127.0.0.1:${daemonState.conn.port}/backup`, {
        method: 'POST',
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${daemonState.conn.authToken}`,
        },
        body: JSON.stringify(isList ? { list: true } : { reason }),
      })
      if (!res.ok) {
        const text = (await res.text().catch(() => '')).trim()
        let detail = text
        if (text) {
          try {
            const errBody = JSON.parse(text) as { error?: unknown }
            if (typeof errBody.error === 'string' && errBody.error.trim()) detail = errBody.error.trim()
          } catch {}
        }
        throw new Error(detail ? `在线备份请求失败 (HTTP ${res.status}): ${detail}` : `在线备份请求失败 (HTTP ${res.status})`)
      }
      const payload = await res.json()
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
      return true
    }

    if (isList) {
      process.stdout.write(`${JSON.stringify({ ok: true, backups: listBackups(paths.backupsDir) }, null, 2)}\n`)
      return true
    }
    const dbNonEmpty = inspectExistingSqliteStartupSha(paths.dbPath).nonEmpty
    const configFiles = existsSync(paths.autoRoutePolicyPath)
      ? [{ name: 'auto-route-policy.json', sourcePath: paths.autoRoutePolicyPath }]
      : []
    const backup = createConsistencyBackup({
      backupsDir: paths.backupsDir,
      reason,
      gitSha: resolveRepoGitSha() ?? 'unknown',
      ...(dbNonEmpty ? { dbPath: paths.dbPath } : {}),
      configFiles,
    })
    process.stdout.write(`${JSON.stringify(backup, null, 2)}\n`)
    return true
  }

  return false
}
