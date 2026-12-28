/** @author Pjh */
import { existsSync, readFileSync } from 'node:fs'
import { createConsistencyBackup, inspectExistingSqliteStartupSha } from '../backup.ts'
import type { PolicyStatusOutput } from '../cli-contracts.ts'
import {
  NO_WORKSPACE_SCOPE,
  parseAutoRouteDecisionMode,
  parseAutoRouteMode,
  parsePoolKey,
  resolveSurfaceAutoRoute,
  type AutoRouteDecisionMode,
  type AutoRouteMode,
  type AutoRoutePolicy,
  type PoolKey,
} from '../contracts.ts'
import { Domain } from '../domain.ts'
import {
  resolvePaths,
  resolveRepoGitSha,
  saveAutoRoutePolicyFile,
  type DaemonBuildInfo,
} from '../paths.ts'
import { defaultSettingsPath, loadHostRoutingSettings } from '../settings.ts'
import { SourcePoller } from '../source-poller.ts'
import {
  assertNotBackgroundWorkerEnvironment,
  callRouterMcpTool,
  decorateTickets,
  inspectCoordinatorState,
  loadDaemonConnection,
  parseIntFlag,
  readAutoRoutePolicyReadOnly,
  type ParsedCliArgs,
} from './client.ts'

export async function runPolicyQueryCommand(
  command: string,
  parsed: ParsedCliArgs,
  homeOverride?: string,
  settingsOverride?: string,
): Promise<boolean> {
  if (command === 'on' || command === 'off' || command === 'policy') {
    const paths = resolvePaths({ homeDir: homeOverride })
    const daemonState = inspectCoordinatorState(paths)
    const conn = daemonState.state === 'online' ? daemonState.conn : null
    const applyPatchWithStateGuard = async (patch: {
      defaultMode?: AutoRouteDecisionMode
      surface?: PoolKey
      mode?: AutoRouteMode
      resetSurfaces?: boolean
    }): Promise<AutoRoutePolicy> => {
      if (daemonState.state === 'unknown') {
        throw new Error(`${daemonState.reason}，禁止离线改写路由策略`)
      }
      if (daemonState.state === 'online') {
        const res = await callRouterMcpTool(daemonState.conn, 'sa_policy', { action: 'set', ...patch }) as { policy: AutoRoutePolicy }
        return res.policy
      }
      const dbNonEmpty = inspectExistingSqliteStartupSha(paths.dbPath).nonEmpty
      const hasPolicyFile = existsSync(paths.autoRoutePolicyPath)
      if (dbNonEmpty || hasPolicyFile) {
        createConsistencyBackup({
          backupsDir: paths.backupsDir,
          reason: 'policy-change',
          gitSha: resolveRepoGitSha() ?? 'unknown',
          ...(dbNonEmpty ? { dbPath: paths.dbPath } : {}),
          configFiles: hasPolicyFile
            ? [{ name: 'auto-route-policy.json', sourcePath: paths.autoRoutePolicyPath }]
            : [],
        })
      }
      const settings = loadHostRoutingSettings(settingsOverride ?? defaultSettingsPath(homeOverride))
      const domain = new Domain({ dbPath: paths.dbPath, settings })
      try {
        const next = domain.setAutoRoutePolicy(patch)
        saveAutoRoutePolicyFile(paths.autoRoutePolicyPath, next)
        return next
      } finally {
        domain.close()
      }
    }
    const formatPolicySummary = (policy: AutoRoutePolicy): PolicyStatusOutput => ({
      policy,
      effective: {
        'agy-app': resolveSurfaceAutoRoute(policy, 'agy-app'),
        'agy-cli': resolveSurfaceAutoRoute(policy, 'agy-cli'),
        'codex-cli': resolveSurfaceAutoRoute(policy, 'codex-cli'),
      },
    })

    if (command === 'policy') {
      const sub = parsed.positionals[0]
      if (!sub || sub === 'status') {
        if (conn) {
          const res = await callRouterMcpTool(conn, 'sa_policy', { action: 'get' }) as { policy: AutoRoutePolicy }
          process.stdout.write(`${JSON.stringify(formatPolicySummary(res.policy), null, 2)}\n`)
          return true
        }
        const disk = readAutoRoutePolicyReadOnly(paths)
        if (daemonState.state === 'unknown') {
          process.stdout.write(`${JSON.stringify({
            ...formatPolicySummary(disk),
            offline: false,
            unknown: true,
            daemonState: 'unknown',
            daemonReason: daemonState.reason,
          }, null, 2)}\n`)
          return true
        }
        process.stdout.write(`${JSON.stringify({
          ...formatPolicySummary(disk),
          offline: true,
          daemonState: 'confirmed_offline',
        }, null, 2)}\n`)
        return true
      }
      if (sub === 'set') {
        assertNotBackgroundWorkerEnvironment('policy set')
        const modeRaw = parsed.positionals[1] ?? parsed.flags.get('--mode')
        const surfaceRaw = parsed.flags.get('--surface')
        const surface = surfaceRaw ? parsePoolKey(surfaceRaw, 'surface') : undefined
        const patch = surface
          ? { surface, mode: parseAutoRouteMode(modeRaw) }
          : { defaultMode: parseAutoRouteDecisionMode(modeRaw), resetSurfaces: true }
        const policy = await applyPatchWithStateGuard(patch)
        process.stdout.write(`${JSON.stringify(formatPolicySummary(policy), null, 2)}\n`)
        return true
      }
      throw new Error(`policy 未知子参数: ${sub}`)
    }

    assertNotBackgroundWorkerEnvironment(command)
    const decision: AutoRouteDecisionMode = command === 'on' ? 'auto-route' : 'passthrough'
    const surfaceRaw = parsed.flags.get('--surface')
    const surface = surfaceRaw ? parsePoolKey(surfaceRaw, 'surface') : undefined
    const patch = surface
      ? { surface, mode: decision }
      : { defaultMode: decision, resetSurfaces: true }
    const policy = await applyPatchWithStateGuard(patch)
    const notice = command === 'on'
      ? '已启用自动路由（新发话进入只读 Router；Coordinator 常驻不变）'
      : '已切回原生直通（新发话由宿主直接执行；在途 Ticket 与显式 sa_submit 不受影响）'
    process.stdout.write(`${JSON.stringify({ notice, ...formatPolicySummary(policy), offline: daemonState.state === 'confirmed_offline' }, null, 2)}\n`)
    return true
  }

  if (command === 'status') {
    const noWorkspace = parsed.booleans.has('--no-workspace')
    const rawWorkspace = parsed.flags.get('--workspace')
    const surfaceRaw = parsed.flags.get('--surface')
    const surface = surfaceRaw ? parsePoolKey(surfaceRaw, 'surface') : undefined
    const all = parsed.booleans.has('--all')
    const includeArchived = parsed.booleans.has('--include-archived')
    if (noWorkspace && rawWorkspace !== undefined) {
      throw new Error('--no-workspace 与 --workspace 不能同时指定')
    }
    if (noWorkspace && all) {
      throw new Error('--no-workspace 与 --all 不能同时指定')
    }
    if (rawWorkspace !== undefined && !rawWorkspace.trim()) {
      throw new Error('工作目录 不能为空')
    }
    const workspace = noWorkspace ? NO_WORKSPACE_SCOPE : rawWorkspace
    const filterArgs = {
      ...(workspace !== undefined ? { workspace } : {}),
      ...(surface !== undefined ? { surface } : {}),
      ...(all ? { all: true } : {}),
      ...(includeArchived ? { includeArchived: true } : {}),
    }
    const conn = loadDaemonConnection(homeOverride)
    if (conn) {
      const paths = resolvePaths({ homeDir: homeOverride })
      let buildInfo: DaemonBuildInfo | null = null
      try {
        const daemonJson = JSON.parse(readFileSync(paths.daemonInfoPath, 'utf8')) as { buildInfo?: DaemonBuildInfo }
        if (daemonJson.buildInfo) buildInfo = daemonJson.buildInfo
      } catch {}
      if (!buildInfo) {
        try {
          const hz = await fetch(`http://127.0.0.1:${conn.port}/healthz`, { signal: AbortSignal.timeout(1500) })
          if (hz.ok) {
            const body = await hz.json() as { buildInfo?: DaemonBuildInfo }
            if (body.buildInfo) buildInfo = body.buildInfo
          }
        } catch {}
      }
      const localGitSha = resolveRepoGitSha()
      const versionSkew = Boolean(buildInfo?.gitSha && localGitSha && buildInfo.gitSha !== localGitSha)
      const result = await callRouterMcpTool(conn, 'sa_status', filterArgs, surface) as Record<string, unknown>
      process.stdout.write(`${JSON.stringify(decorateTickets({
        ...result,
        ...(buildInfo ? { buildInfo, localGitSha, versionSkew } : {}),
      }), null, 2)}\n`)
      return true
    }
    const paths = resolvePaths({ homeDir: homeOverride })
    const settings = loadHostRoutingSettings(settingsOverride ?? defaultSettingsPath(homeOverride))
    const domain = new Domain({ dbPath: paths.dbPath, settings })
    try {
      const tickets = domain.list(all ? { all: true, includeArchived } : filterArgs)
      const archivedCount = domain.countArchived(all ? { all: true } : {
        ...(workspace !== undefined ? { workspace } : {}),
        ...(surface !== undefined ? { surface } : {}),
      })
      process.stdout.write(`${JSON.stringify(decorateTickets({
        tickets,
        archivedCount,
        archiveRetentionDays: domain.getArchiveRetentionDays(),
        offline: true,
      }), null, 2)}\n`)
    } finally {
      domain.close()
    }
    return true
  }

  if (command === 'poll-sources') {
    const conn = !settingsOverride ? loadDaemonConnection(homeOverride) : null
    if (conn) {
      const res = await fetch(`http://127.0.0.1:${conn.port}/sources/poll`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${conn.authToken}`,
        },
        body: '{}',
      })
      const body = await res.json() as Record<string, unknown>
      if (!res.ok) {
        throw new Error(typeof body.error === 'string' ? body.error : `poll-sources 失败 (${res.status})`)
      }
      process.stdout.write(`${JSON.stringify(body, null, 2)}\n`)
      return true
    }
    const paths = resolvePaths({ homeDir: homeOverride })
    const settings = loadHostRoutingSettings(settingsOverride ?? defaultSettingsPath(homeOverride))
    const domain = new Domain({ dbPath: paths.dbPath, settings })
    try {
      const poller = new SourcePoller({ domain, settings })
      const report = await poller.pollOnce()
      process.stdout.write(`${JSON.stringify({ ...report, offline: true }, null, 2)}\n`)
    } finally {
      domain.close()
    }
    return true
  }

  if (command === 'read') {
    const ref = parsed.positionals[0]
    if (!ref) throw new Error('read 命令需要提供 <ref>')
    const offsetRaw = parsed.flags.get('--offset')
    const limitRaw = parsed.flags.get('--limit')
    const offset = offsetRaw !== undefined ? parseIntFlag(offsetRaw, '--offset', { min: 0 }) : 0
    const limit = limitRaw !== undefined ? parseIntFlag(limitRaw, '--limit', { min: 1, max: 100 }) : 20
    const conn = loadDaemonConnection(homeOverride)
    if (conn) {
      const result = await callRouterMcpTool(conn, 'sa_read', { ref, offset, limit })
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
      return true
    }
    const domain = new Domain({ dbPath: resolvePaths({ homeDir: homeOverride }).dbPath })
    try {
      process.stdout.write(`${JSON.stringify(domain.read(ref, { offset, limit }) ?? null, null, 2)}\n`)
    } finally {
      domain.close()
    }
    return true
  }

  return false
}
