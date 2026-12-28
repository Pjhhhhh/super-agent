/** @author Pjh */
import { spawn, } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, symlinkSync, unlinkSync, } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, } from 'node:path'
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
} from './contracts.ts'
import { Domain } from './domain.ts'
import { createConsistencyBackup, inspectExistingSqliteStartupSha, } from './backup.ts'
import { CoordinatorServer } from './http-mcp.ts'
import type { PolicyStatusOutput } from './cli-contracts.ts'
import {
  isLoopbackLsAddress,
  resolvePaths,
  resolveRepoGitSha,
  saveAgyAppEndpointInfo,
  saveAutoRoutePolicyFile,
  type DaemonBuildInfo,
} from './paths.ts'
import { defaultSettingsPath, loadHostRoutingSettings } from './settings.ts'
import { disabledFeatureForCliCommand, featureDisabledMessage, resolveRuntimeFeatureFlags } from './features.ts'
import { SourcePoller } from './source-poller.ts'
import { runAwaitOutboxCommand } from './cli/await-outbox.ts'
import {
  assertNotBackgroundWorkerEnvironment,
  callRouterMcpTool,
  callWorkerMcpTool,
  decorateTickets,
  inspectCoordinatorState,
  loadAdminConnection,
  loadDaemonConnection,
  normalizeWatchWorkspace,
  parseEvidenceFlag,
  parseIntFlag,
  readAutoRoutePolicyReadOnly,
  type ParsedCliArgs,
} from './cli/client.ts'
import { runInstallDeployCommand } from './cli/install-deploy.ts'
import { runOpsObserveCommand } from './cli/ops-observe.ts'
import { runForegroundSurfaceWrapperCommand, runInboxCommand } from './cli/surface-wrappers.ts'
import { runAdminCancelReconcileIfRequested, runTicketCommand } from './cli/ticket-commands.ts'

const BOOLEAN_FLAGS = new Set([
  '--no-load',
  '--skip-checks',
  '--skip-install',
  '--canary',
  '--no-canary',
  '--include-canary',
  '--sync-hooks',
  '--no-sync-hooks',
  '--rollback-release',
  '--no-workspace',
  '--all',
  '--include-archived',
  '--allow',
  '--deny',
  '--defer',
  '--accepted',
  '--rejected',
  '--dirty',
  '--once',
  '--once-approval',
  '--observe',
  '--policy-apply',
  '--policy-history',
  '--dry-run',
  '--uninstall',
  '--bot',
  '--context',
  '--cross-system',
  '--allow-all-workspaces',
  '--confirm-no-active-execution',
  '--ack-dirty-lease',
  '--isolate-worktree',
  '--allow-model-turn',
  '--list',
  '--help',
  '-h',
])

const VALUE_FLAGS = new Set([
  '--home',
  '--settings',
  '--port',
  '--plist-dir',
  '--ref',
  '--releases-dir',
  '--since',
  '--format',
  '--health-timeout-ms',
  '--timeout-ms',
  '--agy-hooks',
  '--codex-hooks',
  '--canary-surface',
  '--workspace',
  '--surface',
  '--offset',
  '--limit',
  '--message',
  '--title',
  '--mode',
  '--role',
  '--session',
  '--text',
  '--reply',
  '--token-file',
  '--url',
  '--checkpoint',
  '--summary',
  '--kind',
  '--prompt',
  '--options',
  '--evidence',
  '--requirements-version',
  '--ticket',
  '--target',
  '--timeout',
  '--source',
  '--revision',
  '--report',
  '--codex-socket',
  '--codex-home',
  '--input',
  '--thread',
  '--actor',
  '--parent',
  '--priority',
  '--budget',
  '--complexity',
  '--reason',
  '--hard-timeout',
  '--rollback',
  '--explain',
  '--to-home',
  '--scope',
  '--tickets',
  '--source-pool',
  '--target-pool',
  '--model',
  '--effort',
  '--new-model',
  '--new-effort',
  '--expires',
  '--sources',
  '--id',
  '--answer',
  '--progress',
  '--assignment',
  '--generation',
])

function parseCliArgs(args: readonly string[]): ParsedCliArgs {
  const flags = new Map<string, string>()
  const booleans = new Set<string>()
  const positionals: string[] = []
  let stopFlags = false

  for (let i = 0; i < args.length; i++) {
    const current = args[i]!
    if (stopFlags) {
      positionals.push(current)
      continue
    }
    if (current === '--') {
      stopFlags = true
      continue
    }
    if (!current.startsWith('-') || current === '-') {
      positionals.push(current)
      continue
    }
    const eqIdx = current.indexOf('=')
    if (eqIdx !== -1) {
      const name = current.slice(0, eqIdx)
      const value = current.slice(eqIdx + 1)
      if (BOOLEAN_FLAGS.has(name)) {
        throw new Error(`布尔选项 ${name} 不接受参数值`)
      }
      if (!VALUE_FLAGS.has(name)) {
        throw new Error(`未知选项: ${name}`)
      }
      if (!value) {
        throw new Error(`选项 ${name} 缺少参数值`)
      }
      flags.set(name, value)
      continue
    }
    if (BOOLEAN_FLAGS.has(current)) {
      booleans.add(current)
      continue
    }
    if (VALUE_FLAGS.has(current)) {
      const next = args[i + 1]
      if (next === undefined || (next.startsWith('--') && next.length > 2)) {
        throw new Error(`选项 ${current} 缺少参数值`)
      }
      flags.set(current, next)
      i++
      continue
    }
    throw new Error(`未知选项: ${current}`)
  }

  return { flags, booleans, positionals }
}

function usage(): string {
  return [
    '用法: super-agent <command> [options]',
    '',
    '命令:',
    '  inbox --surface S --session S --workspace D [--once] [--codex-socket P] [--allow-model-turn]  空闲时接收后台回执，完整写出后确认',
    '  agy [--workspace D | --no-workspace] [--session ID] [--home D]  交互式 AGY CLI 薄包装器，空闲时实时回投后台回执',
    '  codex [--workspace D | --no-workspace] [--session ID] [--home D] [--codex-home D]  交互式 Codex CLI 薄包装器，空闲时实时回投后台回执',
    '  takeover <ticketId|sessionId> [--dry-run] [--home D]  本机接管 AGY/Codex 隔离会话',
  '  takeover T-01 --surface S --session ID [--workspace D] [--revision N] [--scope ticket|project|pool] [--tickets T1,T2] [--source-pool P] [--cross-system] [--new-model M] [--new-effort E] [--allow-all-workspaces]  转交前台归属或跨池迁移',
    '  event --input <JSON文件或->  提交一条本机来源记录',
    '  daemon [--port P]               启动常驻 Coordinator 守护进程',
    '  deploy [--ref REF] [--releases-dir D] [--plist-dir D] [--home D] [--no-load] [--sync-hooks|--no-sync-hooks] [--skip-checks] [--skip-install] [--canary|--no-canary] [--rollback-release | rollback]  发布到独立目录并支持失败自动回滚',
    '  doctor [--home D]               只读诊断守护进程、发布目录、launchd 与宿主版本兼容性',
    '  report [--since 24h|7d|all] [--surface S] [--format json|text] [--include-canary] [--home D]  只读统计正式账本真实指标',
    '  canary [--surface S] [--home D] [--timeout-ms N]  在隔离沙箱跑 3 单金丝雀验收',
    '  install-launchd [--uninstall] [--no-load] [--plist-dir D] [--home D]  安装或卸载 launchd 用户级常驻服务 plist',
    '  install-hooks [--uninstall] [--dry-run] [--home D] [--agy-hooks P] [--codex-hooks P]  安装或卸载三端自动路由 Hook',
    '  backup [--reason R] [--list] [--home D]  主动创建或列出一致性备份（在线走 Coordinator，离线本地执行）',
    '  on [--surface S]                开启默认或指定端自动路由（不传 --surface 时同时将各端覆盖重置为继承；Coordinator 常驻不变）',
    '  off [--surface S]               切回默认或指定端原生直通（离线可用；不传 --surface 时同时重置各端覆盖；在途工单不受影响）',
    '  policy [status] | set <auto-route|passthrough|inherit> [--surface S]  查看或设置 Auto-Route Policy 与三端生效态',
    '  watchdog --observe [--once] [--ticket T-01] [--home D]  独立只读检查响应与账本进展',
    '  watchdog [--once] [--explain T-01] [--policy-history] [--policy-apply --reason R ...] [--rollback V] [--home D] [--settings P]  执行休眠鲁棒 Watchdog 巡检、解释与策略维护',
    '  watch [--once] [--workspace D | --no-workspace] [--surface S] [--home D]  订阅 events.sock 只读渲染看板',
    '  rex [--dry-run] [--home D]      拉起只读 Rex 分屏观察器（rex new / rex split --focus=false）',
    '  status [--workspace D | --no-workspace] [--surface S] [--all] [--include-archived]  查看工单与池态势',
    '  read <ref> [--offset N] [--limit N]           分页查看事件/工单/证据详情',
    '  submit [--workspace D | --no-workspace] --message M [--title T] [--mode write|live_read|exclusive_exec] [--role worker|reviewer] [--surface S] [--target-pool P] [--model M] [--effort E] [--session ID] [--isolate-worktree]',
    '  spawn-subtask <parentTicketId> --title T --text M [--mode ...] [--role ...] [--workspace D] [--priority N] [--budget N] [--complexity simple|standard|complex] [--isolate-worktree]  从父工单派生受限子工单',
    '  follow <ticketId> --text T [--mode write|live_read|exclusive_exec]',
    '  pause <ticketId>                暂停工单',
    '  cancel <ticketId> [--confirm-no-active-execution --assignment A [--generation N] [--ack-dirty-lease] [--surface S --session C] [--revision N] [--workspace D | --no-workspace] [--reason R]]  取消工单或管理员核销 needs_reconcile',
    '  resume <ticketId>               恢复暂停/失败工单',
    '  approve <attentionId> [--allow|--deny|--defer] [--once-approval] [--target T-01] [--reply R] [--workspace D]',
    '  event --source S --thread source:id --text T [--workspace W] [--bot] [--actor A]',
    '  poll-sources [--once]           轮询外部 GitHub / Gitea 评论事件源',
    '  subscribe <ticketId> --thread source:id [--context]',
    '  unsubscribe --thread source:id [--ticket T]',
    '  await-outbox [--session S] [--surface S] [--ticket T1,T2] [--timeout Sec]  阻塞等待指定会话/工单的终态或 Attention 唤醒',
    '  worker-progress --token-file F [--url U] --checkpoint T [--evidence JSON]',
    '  worker-attention --token-file F [--url U] [--kind question|approval] --prompt T [--options a,b] [--dirty]',
    '  worker-report --token-file F [--url U] [--accepted|--rejected] [--requirements-version N] --summary T [--evidence JSON]',
  ].join('\n')
}

export async function runCli(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const [command, ...rest] = argv
  if (!command || command === '--help' || command === '-h') {
    process.stdout.write(`${usage()}\n`)
    return
  }

  const parsed = parseCliArgs(rest)
  const homeOverride = parsed.flags.get('--home')
  const settingsOverride = parsed.flags.get('--settings')
  const disabledFeature = disabledFeatureForCliCommand(command, parsed, resolveRuntimeFeatureFlags({ homeDir: homeOverride, settingsPath: settingsOverride }))
  if (disabledFeature) throw new Error(featureDisabledMessage(disabledFeature))
  if (
    command === 'takeover'
    && parsed.positionals[0]?.trim()
    && !parsed.flags.has('--surface')
    && !parsed.flags.has('--session')
    && !parsed.flags.has('--scope')
    && !parsed.flags.has('--tickets')
  ) {
    const targetRef = parsed.positionals[0]!.trim()
    const dryRun = parsed.booleans.has('--dry-run')
    const paths = resolvePaths({ homeDir: homeOverride })
    let resolvedSessionId = targetRef
    let resolvedPool: string | null = null
    if (/^T-\d+$/i.test(targetRef) && existsSync(paths.dbPath)) {
      const domain = new Domain({ dbPath: paths.dbPath })
      try {
        const row = domain.store.getTicketIndex(targetRef.toUpperCase())
        if (!row) throw new Error(`找不到工单 ${targetRef}`)
        const handles = domain.store.listWorkerHandlesByTicket(row.id)
        const latest = handles[handles.length - 1]
        if (!latest?.hostSessionId) throw new Error(`工单 ${row.id} 尚无可接管的宿主会话`)
        resolvedSessionId = latest.hostSessionId
        resolvedPool = latest.adapter === 'codex-app-server' ? 'codex-cli' : 'agy-cli'
      } finally {
        domain.close()
      }
    }
    if (!resolvedSessionId || resolvedSessionId.includes('/') || resolvedSessionId.includes('\\') || resolvedSessionId.includes('..') || resolvedSessionId.includes('\0')) {
      throw new Error(`无效的会话 ID: ${resolvedSessionId}`)
    }
    if (resolvedPool === 'codex-cli') {
      const cmd = 'codex'
      const args = ['resume', resolvedSessionId]
      if (dryRun) {
        process.stdout.write(JSON.stringify({ ok: true, poolKey: 'codex-cli', sessionId: resolvedSessionId, command: `${cmd} ${args.join(' ')}`, linked: [] }) + '\n')
        return
      }
      const child = spawn(cmd, args, { stdio: 'inherit' })
      await new Promise<void>((res, rej) => {
        child.on('exit', code => code === 0 ? res() : rej(new Error(`codex 退出码 ${code ?? 'unknown'}`)))
        child.on('error', rej)
      })
      return
    }
    const hostCliRoot = join(homedir(), '.gemini', 'antigravity-cli')
    const isolatedCliRoot = join(paths.homeDir, 'agy-gemini', 'antigravity-cli')
    const linked: string[] = []
    const ensureSymlink = (src: string, dest: string) => {
      if (!existsSync(src)) return
      mkdirSync(dirname(dest), { recursive: true, mode: 0o700 })
      let alreadyLinked = false
      try {
        const st = lstatSync(dest)
        if (st.isSymbolicLink() && realpathSync(dest) === realpathSync(src)) {
          alreadyLinked = true
        } else if (st.isSymbolicLink()) {
          unlinkSync(dest)
        } else {
          return
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      }
      if (!alreadyLinked && !dryRun) {
        symlinkSync(src, dest)
      }
      linked.push(dest)
    }
    ensureSymlink(join(isolatedCliRoot, 'brain', resolvedSessionId), join(hostCliRoot, 'brain', resolvedSessionId))
    for (const ext of ['', '.pb', '.json', '.jsonl', '.sqlite', '.db']) {
      ensureSymlink(
        join(isolatedCliRoot, 'conversations', `${resolvedSessionId}${ext}`),
        join(hostCliRoot, 'conversations', `${resolvedSessionId}${ext}`),
      )
    }
    const agyCmd = 'agy'
    const agyArgs = ['--conversation', resolvedSessionId]
    if (dryRun) {
      process.stdout.write(JSON.stringify({ ok: true, poolKey: 'agy-cli', sessionId: resolvedSessionId, command: `${agyCmd} ${agyArgs.join(' ')}`, linked }) + '\n')
      return
    }
    const child = spawn(agyCmd, agyArgs, { stdio: 'inherit' })
    await new Promise<void>((res, rej) => {
      child.on('exit', code => code === 0 ? res() : rej(new Error(`agy 退出码 ${code ?? 'unknown'}`)))
      child.on('error', rej)
    })
    return
  }
  const envLsAddress = process.env.ANTIGRAVITY_LS_ADDRESS?.trim()
  const envCsrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN?.trim()
  const skipEndpointSync = new Set(['watchdog', 'policy', 'on', 'off', 'backup', 'install-hooks']).has(command)
    || (command === 'cancel' && parsed.booleans.has('--confirm-no-active-execution'))
  if (!skipEndpointSync && envLsAddress && envCsrfToken && isLoopbackLsAddress(envLsAddress)) {
    try {
      const envProjectId = process.env.ANTIGRAVITY_PROJECT_ID?.trim()
      saveAgyAppEndpointInfo(resolvePaths({ homeDir: homeOverride }).agyAppEndpointPath, {
        address: envLsAddress,
        csrfToken: envCsrfToken,
        workspaceDir: process.cwd(),
        ...(envProjectId ? { projectId: envProjectId } : {}),
      })
    } catch {}
  }

  if (command === 'worker-progress' || command === 'worker-attention' || command === 'worker-report') {
    const tokenFile = parsed.flags.get('--token-file')
    const url = parsed.flags.get('--url')
    const evidence = parseEvidenceFlag(parsed.flags.get('--evidence'))

    if (command === 'worker-progress') {
      const checkpoint = parsed.flags.get('--checkpoint') ?? parsed.flags.get('--text') ?? ''
      if (!checkpoint.trim()) throw new Error('worker-progress 需要提供 --checkpoint <text>')
      const result = await callWorkerMcpTool({
        tokenFile,
        url,
        homeOverride,
        toolName: 'sa_worker_progress',
        toolArgs: {
          checkpoint: checkpoint.trim(),
          ...(evidence !== undefined ? { evidence } : {}),
        },
      })
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
      return
    }

    if (command === 'worker-attention') {
      const kindRaw = parsed.flags.get('--kind') ?? 'question'
      if (kindRaw !== 'question' && kindRaw !== 'approval') {
        throw new Error('worker-attention 的 --kind 仅支持 question | approval')
      }
      const prompt = parsed.flags.get('--prompt') ?? parsed.flags.get('--text') ?? ''
      if (!prompt.trim()) throw new Error('worker-attention 需要提供 --prompt <text>')
      const optionsRaw = parsed.flags.get('--options')
      const options = optionsRaw ? optionsRaw.split(',').map(s => s.trim()).filter(Boolean) : undefined
      const result = await callWorkerMcpTool({
        tokenFile,
        url,
        homeOverride,
        toolName: 'sa_worker_attention',
        toolArgs: {
          kind: kindRaw,
          prompt: prompt.trim(),
          ...(options && options.length > 0 ? { options } : {}),
          ...(parsed.booleans.has('--dirty') ? { dirtyWorktree: true } : {}),
        },
      })
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
      return
    }

    const hasAccepted = parsed.booleans.has('--accepted')
    const hasRejected = parsed.booleans.has('--rejected')
    if (hasAccepted && hasRejected) {
      throw new Error('worker-report 的 --accepted 与 --rejected 不能同时指定')
    }
    const summary = parsed.flags.get('--summary') ?? parsed.flags.get('--text') ?? ''
    if (!summary.trim()) throw new Error('worker-report 需要提供 --summary <text>')
    const version = parsed.flags.get('--requirements-version')
    const result = await callWorkerMcpTool({
      tokenFile,
      url,
      homeOverride,
      toolName: 'sa_worker_report',
      toolArgs: {
        summary: summary.trim(),
        accepted: !hasRejected,
        ...(version !== undefined ? {requirementsVersion:parseIntFlag(version, '--requirements-version', {min:1})} : {}),
        ...(evidence !== undefined ? { evidence } : {}),
      },
    })
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    return
  }

  if (command === 'daemon') {
    const portRaw = parsed.flags.get('--port')
    const port = portRaw !== undefined ? parseIntFlag(portRaw, '--port', { min: 1, max: 65535 }) : undefined
    const server = new CoordinatorServer({
      paths: resolvePaths({ homeDir: homeOverride }),
      settingsPath: settingsOverride ?? defaultSettingsPath(homeOverride),
      ...(port !== undefined ? { port } : {}),
    })
    const boundPort = await server.start()
    process.stdout.write(`${JSON.stringify({ status: 'listening', port: boundPort, mcpUrl: server.mcpUrl })}\n`)
    const shutdown = () => {
      void server.stop().then(() => process.exit(0))
    }
    process.on('SIGINT', shutdown)
    process.on('SIGTERM', shutdown)
    await new Promise(() => {})
    return
  }

  if (await runOpsObserveCommand(command, parsed, homeOverride, settingsOverride)) return
  if (await runInstallDeployCommand(command, parsed, homeOverride)) return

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
          return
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
          return
        }
        process.stdout.write(`${JSON.stringify({
          ...formatPolicySummary(disk),
          offline: true,
          daemonState: 'confirmed_offline',
        }, null, 2)}\n`)
        return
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
        return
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
    return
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
      return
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
    return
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
      return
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
    return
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
      return
    }
    const domain = new Domain({ dbPath: resolvePaths({ homeDir: homeOverride }).dbPath })
    try {
      process.stdout.write(`${JSON.stringify(domain.read(ref, { offset, limit }) ?? null, null, 2)}\n`)
    } finally {
      domain.close()
    }
    return
  }

  if (command === 'inbox') {
    await runInboxCommand({ parsed, homeOverride, loadDaemonConnection })
    return
  }

  if (command === 'agy' || command === 'codex') {
    await runForegroundSurfaceWrapperCommand(command, { parsed, homeOverride, loadDaemonConnection })
    return
  }

  if (command === 'pause' || command === 'cancel' || command === 'resume') {
    if (await runAdminCancelReconcileIfRequested({
      command,
      parsed,
      homeOverride,
      parseIntFlag,
      normalizeWatchWorkspace,
      loadAdminConnection,
    })) {
      return
    }
  }

  const conn = loadDaemonConnection(homeOverride)
  if (!conn) throw new Error('Coordinator 守护进程未运行，请先执行 super-agent daemon')

  if (await runTicketCommand({
    command,
    parsed,
    conn,
    homeOverride,
    settingsOverride,
    parseIntFlag,
    normalizeWatchWorkspace,
    callRouterMcpTool,
  })) {
    return
  }

  if (command === 'await-outbox') {
    await runAwaitOutboxCommand({ parsed, conn, parseIntFlag, callRouterMcpTool })
    return
  }

  throw new Error(`未知子命令: ${command}\n\n${usage()}`)
}

const isEntrypoint = (() => {
  if (!process.argv[1]) return false
  let entryPath = process.argv[1]
  try {
    entryPath = realpathSync(entryPath)
  } catch {}
  return entryPath.endsWith('cli.ts')
})()
if (isEntrypoint) {
  runCli().catch(error => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  })
}
