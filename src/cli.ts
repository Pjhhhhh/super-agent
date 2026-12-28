
import { realpathSync, } from 'node:fs'
import { disabledFeatureForCliCommand, featureDisabledMessage, resolveRuntimeFeatureFlags } from './features.ts'
import { runAwaitOutboxCommand } from './cli/await-outbox.ts'
import {
  callRouterMcpTool,
  loadAdminConnection,
  loadDaemonConnection,
  normalizeWatchWorkspace,
  parseIntFlag,
  type ParsedCliArgs,
} from './cli/client.ts'
import { runInstallDeployCommand } from './cli/install-deploy.ts'
import { runOpsObserveCommand } from './cli/ops-observe.ts'
import { runPolicyQueryCommand } from './cli/policy-query.ts'
import { runForegroundSurfaceWrapperCommand, runInboxCommand } from './cli/surface-wrappers.ts'
import { maybeSyncAgyAppEndpointFromEnv, runDirectTakeoverIfRequested } from './cli/takeover-commands.ts'
import { runAdminCancelReconcileIfRequested, runTicketCommand } from './cli/ticket-commands.ts'
import { runWorkerOrDaemonCommand } from './cli/worker-and-daemon.ts'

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
  if (await runDirectTakeoverIfRequested(command, parsed, homeOverride)) return
  maybeSyncAgyAppEndpointFromEnv(command, parsed, homeOverride)
  if (await runWorkerOrDaemonCommand(command, parsed, homeOverride, settingsOverride)) return

  if (await runOpsObserveCommand(command, parsed, homeOverride, settingsOverride)) return
  if (await runInstallDeployCommand(command, parsed, homeOverride)) return
  if (await runPolicyQueryCommand(command, parsed, homeOverride, settingsOverride)) return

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
