/** @author Pjh Super Agent 确定性主命令 CLI（统一使用 super-agent 主命令）。 */
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { parsePoolKey, type PoolKey, type TaskInput } from './contracts.ts'
import { Domain } from './domain.ts'
import { CoordinatorServer } from './http-mcp.ts'
import { installLaunchdAgents } from './launchd.ts'
import { resolvePaths } from './paths.ts'
import { defaultSettingsPath, loadHostRoutingSettings } from './settings.ts'

interface DaemonConnection {
  readonly port: number
  readonly authToken: string
}

function readFlag(args: readonly string[], name: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const current = args[i]!
    if (current === name) return args[i + 1]
    if (current.startsWith(`${name}=`)) return current.slice(name.length + 1)
  }
  return undefined
}

function hasFlag(args: readonly string[], name: string): boolean {
  return args.includes(name)
}

function loadDaemonConnection(homeOverride?: string): DaemonConnection | null {
  const paths = resolvePaths({ homeDir: homeOverride })
  if (!existsSync(paths.daemonInfoPath) || !existsSync(paths.authTokenPath)) return null
  const info = JSON.parse(readFileSync(paths.daemonInfoPath, 'utf8')) as { port?: unknown }
  const port = typeof info.port === 'number' ? info.port : Number(info.port)
  if (!Number.isSafeInteger(port) || port <= 0) return null
  const authToken = readFileSync(paths.authTokenPath, 'utf8').trim()
  return authToken ? { port, authToken } : null
}

async function callRouterMcpTool(
  conn: DaemonConnection,
  toolName: string,
  toolArgs: Record<string, unknown>,
  surface?: PoolKey,
  clientSessionId?: string,
): Promise<unknown> {
  const url = `http://127.0.0.1:${conn.port}/mcp`
  const initHeaders: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${conn.authToken}`,
    ...(surface ? { 'x-super-agent-surface': surface } : {}),
    ...(clientSessionId ? { 'x-super-agent-client-session': clientSessionId } : {}),
  }
  const initRes = await fetch(url, {
    method: 'POST',
    headers: initHeaders,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  })
  if (!initRes.ok) throw new Error(`MCP initialize 失败: HTTP ${initRes.status}`)
  const sessionId = initRes.headers.get('mcp-session-id')
  if (!sessionId) throw new Error('服务端未返回 Mcp-Session-Id')

  const callRes = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${conn.authToken}`,
      'Mcp-Session-Id': sessionId,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: toolName, arguments: toolArgs },
    }),
  })
  const payload = await callRes.json() as { error?: { message?: string }; result?: { structuredContent?: unknown } }
  if (!callRes.ok || payload.error) {
    throw new Error(payload.error?.message ?? `MCP 调用失败: HTTP ${callRes.status}`)
  }
  await fetch(url, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${conn.authToken}`, 'Mcp-Session-Id': sessionId },
  }).catch(() => {})
  return payload.result?.structuredContent ?? payload.result
}

function usage(): string {
  return [
    '用法: super-agent <command> [options]',
    '',
    '命令:',
    '  daemon                          启动常驻 Coordinator 守护进程',
    '  install-launchd                 生成（或注册）launchd 用户级 plist',
    '  status [--workspace D] [--surface S] [--all]  查看工单与池态势',
    '  read <ref>                      分页查看事件/工单/证据详情',
    '  submit --workspace D --message M [--mode write|live_read] [--surface S]',
    '  follow <ticketId> --text T [--mode write|live_read]',
    '  pause <ticketId>                暂停工单',
    '  cancel <ticketId>               取消工单',
    '  resume <ticketId>               恢复暂停/失败工单',
    '  approve <attentionId> [--allow|--deny] [--reply R]',
  ].join('\n')
}

export async function runCli(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const [command, ...rest] = argv
  if (!command || command === '--help' || command === '-h') {
    process.stdout.write(`${usage()}\n`)
    return
  }

  const homeOverride = readFlag(rest, '--home')
  const settingsOverride = readFlag(rest, '--settings')

  if (command === 'daemon') {
    const portRaw = readFlag(rest, '--port')
    const server = new CoordinatorServer({
      paths: resolvePaths({ homeDir: homeOverride }),
      settingsPath: settingsOverride ?? defaultSettingsPath(),
      ...(portRaw !== undefined ? { port: Number(portRaw) } : {}),
    })
    const port = await server.start()
    process.stdout.write(`${JSON.stringify({ status: 'listening', port, mcpUrl: server.mcpUrl })}\n`)
    const shutdown = () => {
      void server.stop().then(() => process.exit(0))
    }
    process.on('SIGINT', shutdown)
    process.on('SIGTERM', shutdown)
    await new Promise(() => {})
    return
  }

  if (command === 'install-launchd') {
    const paths = resolvePaths({ homeDir: homeOverride })
    const plistDir = readFlag(rest, '--plist-dir')
    const load = !hasFlag(rest, '--no-load')
    const cliEntry = fileURLToPath(import.meta.url)
    const res = installLaunchdAgents({ paths, cliEntry, plistDir, load })
    process.stdout.write(`${JSON.stringify(res)}\n`)
    return
  }

  if (command === 'status') {
    const workspace = readFlag(rest, '--workspace')
    const surfaceRaw = readFlag(rest, '--surface')
    const surface = surfaceRaw ? parsePoolKey(surfaceRaw, 'surface') : undefined
    const all = hasFlag(rest, '--all')
    const conn = loadDaemonConnection(homeOverride)
    if (conn) {
      const result = await callRouterMcpTool(conn, 'sa_status', { workspace, surface, all })
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
      return
    }
    const paths = resolvePaths({ homeDir: homeOverride })
    const settings = loadHostRoutingSettings(settingsOverride ?? defaultSettingsPath())
    const domain = new Domain({ dbPath: paths.dbPath, settings })
    try {
      const tickets = domain.list(all ? { all: true } : { workspace, surface })
      process.stdout.write(`${JSON.stringify({ tickets, offline: true }, null, 2)}\n`)
    } finally {
      domain.close()
    }
    return
  }

  if (command === 'read') {
    const ref = rest.find(arg => !arg.startsWith('-'))
    if (!ref) throw new Error('read 命令需要提供 <ref>')
    const offset = Number(readFlag(rest, '--offset') ?? '0')
    const limit = Number(readFlag(rest, '--limit') ?? '20')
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

  const conn = loadDaemonConnection(homeOverride)
  if (!conn) throw new Error('Coordinator 守护进程未运行，请先执行 super-agent daemon')

  if (command === 'submit') {
    const workspace = readFlag(rest, '--workspace') ?? process.cwd()
    const message = readFlag(rest, '--message') ?? ''
    const title = readFlag(rest, '--title') ?? message.slice(0, 48)
    const mode = readFlag(rest, '--mode') ?? 'write'
    const role = readFlag(rest, '--role') ?? 'worker'
    const surfaceRaw = readFlag(rest, '--surface')
    const surface = surfaceRaw ? parsePoolKey(surfaceRaw, 'surface') : undefined
    const clientSessionId = readFlag(rest, '--session') ?? `cli-${process.pid}`
    const task: TaskInput = {
      title,
      instructions: message,
      mode: mode as TaskInput['mode'],
      role: role as TaskInput['role'],
    }
    const result = await callRouterMcpTool(
      conn,
      'sa_submit',
      { opId: randomUUID(), workspace, message, tasks: [task], ...(surface ? { surface } : {}), clientSessionId },
      surface,
      clientSessionId,
    )
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    return
  }

  if (command === 'follow') {
    const id = rest.find(arg => !arg.startsWith('-'))
    const text = readFlag(rest, '--text')
    const mode = readFlag(rest, '--mode')
    if (!id || !text) throw new Error('follow 需要提供 <ticketId> 和 --text')
    const result = await callRouterMcpTool(conn, 'sa_follow', {
      opId: randomUUID(),
      id,
      text,
      ...(mode ? { mode } : {}),
    })
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    return
  }

  if (command === 'pause' || command === 'cancel' || command === 'resume') {
    const id = rest.find(arg => !arg.startsWith('-'))
    if (!id) throw new Error(`${command} 需要提供 <ticketId>`)
    const result = await callRouterMcpTool(conn, 'sa_control', { opId: randomUUID(), id, action: command })
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    return
  }

  if (command === 'approve') {
    const attentionId = rest.find(arg => !arg.startsWith('-'))
    if (!attentionId) throw new Error('approve 需要提供 <attentionId>')
    const allow = hasFlag(rest, '--deny') ? false : true
    const reply = readFlag(rest, '--reply')
    const result = await callRouterMcpTool(conn, 'sa_resolve_attention', {
      opId: randomUUID(),
      attentionId,
      allow,
      ...(reply !== undefined ? { reply } : {}),
    })
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    return
  }

  throw new Error(`未知子命令: ${command}\n\n${usage()}`)
}

const isEntrypoint = process.argv[1] && (
  process.argv[1].endsWith('cli.ts') || process.argv[1].endsWith('super-agent.mjs')
)
if (isEntrypoint) {
  runCli().catch(error => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  })
}
