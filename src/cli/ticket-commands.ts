/** @author Pjh */
import { randomUUID } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import {
  NO_WORKSPACE_SCOPE,
  executionPoolSupportsNoWorkspace,
  isNoWorkspace,
  parseAccessMode,
  parseAgentRole,
  parseExecutionPoolKey,
  parseOptionalReasoningEffort,
  parsePoolKey,
  resolveDefaultExecutionPool,
  type PoolKey,
  type TaskInput,
} from '../contracts.ts'
import { defaultSettingsPath, loadHostRoutingSettings } from '../settings.ts'

interface ParsedCliArgsLike {
  readonly flags: ReadonlyMap<string, string>
  readonly booleans: ReadonlySet<string>
  readonly positionals: readonly string[]
}

export interface AdminCancelContext {
  readonly command: 'pause' | 'cancel' | 'resume'
  readonly parsed: ParsedCliArgsLike
  readonly homeOverride?: string
  readonly parseIntFlag: (
    raw: string,
    flagName: string,
    bounds: { min: number; max?: number },
  ) => number
  readonly normalizeWatchWorkspace: (raw: string) => string
  readonly loadAdminConnection: (
    homeOverride?: string,
  ) => { readonly port: number; readonly adminToken: string }
}

export interface TicketCommandContext {
  readonly command: string
  readonly parsed: ParsedCliArgsLike
  readonly conn: {
    readonly port: number
    readonly authToken: string
  }
  readonly homeOverride?: string
  readonly settingsOverride?: string
  readonly parseIntFlag: (
    raw: string,
    flagName: string,
    bounds: { min: number; max?: number },
  ) => number
  readonly normalizeWatchWorkspace: (raw: string) => string
  readonly callRouterMcpTool: (
    conn: { readonly port: number; readonly authToken: string },
    toolName: string,
    toolArgs: Record<string, unknown>,
    surface?: PoolKey,
    clientSessionId?: string,
    workspace?: string,
    signal?: AbortSignal,
  ) => Promise<unknown>
}

export async function runAdminCancelReconcileIfRequested(
  ctx: AdminCancelContext,
): Promise<boolean> {
  const {
    command,
    parsed,
    homeOverride,
    parseIntFlag,
    normalizeWatchWorkspace,
    loadAdminConnection,
  } = ctx
  const id = parsed.positionals[0]
  if (!id) throw new Error(`${command} 需要提供 <ticketId>`)
  const confirmNoActiveExecution = parsed.booleans.has('--confirm-no-active-execution')
  const ackDirtyLease = parsed.booleans.has('--ack-dirty-lease')
  const rawAssignment = parsed.flags.get('--assignment')
  const rawGeneration = parsed.flags.get('--generation')
  const rawReason = parsed.flags.get('--reason')
  const hasManualWriteOffFlag = confirmNoActiveExecution
    || ackDirtyLease
    || rawAssignment !== undefined
    || rawGeneration !== undefined
    || rawReason !== undefined
  if ((command === 'pause' || command === 'resume') && hasManualWriteOffFlag) {
    throw new Error(`${command} 不支持人工核销参数（--confirm-no-active-execution / --assignment / --ack-dirty-lease / --generation / --reason）`)
  }
  if (!confirmNoActiveExecution && hasManualWriteOffFlag) {
    throw new Error('--assignment / --ack-dirty-lease / --generation / --reason 仅可配合 --confirm-no-active-execution 使用')
  }
  if (!confirmNoActiveExecution) {
    return false
  }
  const assignmentId = rawAssignment?.trim()
  if (rawAssignment !== undefined && !assignmentId) {
    throw new Error('--assignment 不能为空')
  }
  const generation = rawGeneration !== undefined
    ? parseIntFlag(rawGeneration, '--generation', { min: 1 })
    : undefined
  const reason = rawReason?.trim()
  if (rawReason !== undefined && !reason) {
    throw new Error('--reason 不能为空')
  }
  const noWorkspace = parsed.booleans.has('--no-workspace')
  const rawWorkspace = parsed.flags.get('--workspace')
  if (noWorkspace && rawWorkspace !== undefined) {
    throw new Error('--no-workspace 与 --workspace 不能同时指定')
  }
  if (rawWorkspace !== undefined && !rawWorkspace.trim()) {
    throw new Error('工作目录 不能为空')
  }
  const controlWorkspace = noWorkspace
    ? NO_WORKSPACE_SCOPE
    : (rawWorkspace !== undefined ? normalizeWatchWorkspace(rawWorkspace) : undefined)
  const surfaceRaw = parsed.flags.get('--surface')
  const sessionRaw = parsed.flags.get('--session')
  const revisionRaw = parsed.flags.get('--revision')
  if ((surfaceRaw !== undefined) !== (sessionRaw !== undefined)) {
    throw new Error('--surface 与 --session 必须同时提供或同时省略')
  }
  const surface = surfaceRaw !== undefined ? parsePoolKey(surfaceRaw, 'surface') : undefined
  const clientSessionId = sessionRaw !== undefined ? sessionRaw.trim() : undefined
  if (sessionRaw !== undefined && !clientSessionId) {
    throw new Error('--session 不能为空')
  }
  const foregroundRevision = revisionRaw !== undefined
    ? parseIntFlag(revisionRaw, '--revision', { min: 0 })
    : undefined
  const adminConn = loadAdminConnection(homeOverride)
  const res = await fetch(`http://127.0.0.1:${adminConn.port}/admin/reconcile-cancel`, {
    method: 'POST',
    redirect: 'error',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminConn.adminToken}`,
    },
    body: JSON.stringify({
      opId: randomUUID(),
      id,
      confirmNoActiveExecution: true,
      ...(assignmentId !== undefined ? { assignmentId } : {}),
      ...(generation !== undefined ? { generation } : {}),
      ...(ackDirtyLease ? { ackDirtyLease: true } : {}),
      ...(surface !== undefined && clientSessionId !== undefined ? { surface, clientSessionId } : {}),
      ...(foregroundRevision !== undefined ? { foregroundRevision } : {}),
      ...(controlWorkspace !== undefined ? { workspace: controlWorkspace } : {}),
      ...(reason !== undefined ? { reason } : {}),
    }),
  })
  const body = await res.json().catch(() => ({})) as { error?: string }
  if (!res.ok) {
    throw new Error(typeof body.error === 'string' && body.error ? body.error : `管理员核销失败 (HTTP ${res.status})`)
  }
  process.stdout.write(`${JSON.stringify(body, null, 2)}\n`)
  return true
}

export async function runTicketCommand(ctx: TicketCommandContext): Promise<boolean> {
  const {
    command,
    parsed,
    conn,
    homeOverride,
    settingsOverride,
    parseIntFlag,
    normalizeWatchWorkspace,
    callRouterMcpTool,
  } = ctx

  if (command === 'takeover') {
    const surface = parsePoolKey(parsed.flags.get('--surface'), 'surface')
    const clientSessionId = parsed.flags.get('--session')?.trim()
    const explicitWorkspaceFlag = parsed.flags.get('--workspace')
    if (explicitWorkspaceFlag !== undefined && !explicitWorkspaceFlag.trim()) {
      throw new Error('接管工作区 --workspace 不能为空')
    }
    const callerWorkspace = realpathSync(explicitWorkspaceFlag ?? process.cwd())
    const explicitWorkspace = explicitWorkspaceFlag !== undefined ? realpathSync(explicitWorkspaceFlag) : undefined
    const id = parsed.positionals[0]?.trim()
    const scope = parsed.flags.get('--scope')?.trim()
    if (scope !== undefined && scope !== 'ticket' && scope !== 'project' && scope !== 'pool') {
      throw new Error(`接管范围 --scope 无效：${scope}`)
    }
    let ticketIds: string[] | undefined
    const rawTicketsFlag = parsed.flags.get('--tickets')
    if (rawTicketsFlag !== undefined) {
      ticketIds = rawTicketsFlag.trim() === '' ? [] : rawTicketsFlag.split(',').map(v => v.trim())
    }
    if (!clientSessionId) throw new Error('请指定 --session')
    if (scope !== 'project' && scope !== 'pool' && !id && ticketIds === undefined) {
      throw new Error('请指定工单或 --tickets')
    }
    const foregroundRevision = parsed.flags.get('--revision') !== undefined
      ? parseIntFlag(parsed.flags.get('--revision') ?? '', '--revision', { min: 0 })
      : undefined
    const sourcePool = parsed.flags.get('--source-pool')?.trim()
    const allowAllWorkspaces = parsed.booleans.has('--allow-all-workspaces')
    const newModel = parsed.flags.get('--new-model')?.trim()
    const rawNewEffort = parsed.flags.get('--new-effort')
    const newReasoningEffort = parseOptionalReasoningEffort(rawNewEffort, '--new-effort')
    if (rawNewEffort !== undefined && newReasoningEffort === undefined) {
      throw new Error(`--new-effort 无效: ${rawNewEffort}`)
    }
    const crossSystem = parsed.booleans.has('--cross-system')
      || Boolean(scope || sourcePool || newModel || newReasoningEffort || ticketIds !== undefined || allowAllWorkspaces)
    const authorized = parsed.booleans.has('--allow') && !parsed.booleans.has('--deny')
    const reportRef = parsed.flags.get('--report')
    const instructions = parsed.flags.get('--text')
    const takeoverWorkspaceField = explicitWorkspace !== undefined ? { workspace: explicitWorkspace } : (!allowAllWorkspaces && scope !== 'ticket') ? { workspace: callerWorkspace } : {}
    const result = await fetch(`http://127.0.0.1:${conn.port}/router/foreground`, {
      method: 'POST', redirect: 'error',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + conn.authToken },
      body: JSON.stringify({
        ...(id ? { id } : {}),
        ...(ticketIds !== undefined ? { ticketIds } : {}),
        surface,
        callerWorkspace,
        ...takeoverWorkspaceField,
        clientSessionId,
        ...(foregroundRevision !== undefined ? { foregroundRevision } : {}),
        action: command, authorized,
        ...(crossSystem ? { crossSystem: true } : {}),
        ...(scope ? { scope } : {}),
        ...(sourcePool ? { sourcePool } : {}),
        ...(allowAllWorkspaces ? { allowAllWorkspaces: true } : {}),
        ...(newModel ? { newModel } : {}),
        ...(newReasoningEffort ? { newReasoningEffort } : {}),
        reportRef, instructions, opId: randomUUID(),
      }),
    })
    const data = await result.json() as { error?: string }
    if (!result.ok) throw new Error(data.error ?? '前台操作失败')
    process.stdout.write(JSON.stringify(data) + '\n')
    return true
  }

  const foreground = () => {
    const surface = parsed.flags.get('--surface')
    const session = parsed.flags.get('--session')
    const revision = parsed.flags.get('--revision')
    if (surface === undefined && session === undefined && revision === undefined) return {}
    if (!session?.trim()) {
      throw new Error(surface !== undefined
        ? '指定 --surface 时必须同时提供 --session 以明确当前操作窗口'
        : '需要提供 --session')
    }
    return {
      surface: parsePoolKey(surface, 'surface'),
      clientSessionId: session.trim(),
      foregroundRevision: parseIntFlag(revision ?? '0', '--revision', { min: 0 }),
    }
  }

  if (command === 'submit') {
    const noWorkspace = parsed.booleans.has('--no-workspace')
    const rawWorkspace = parsed.flags.get('--workspace')
    if (noWorkspace && rawWorkspace !== undefined) {
      throw new Error('--no-workspace 与 --workspace 不能同时指定')
    }
    if (rawWorkspace !== undefined && !rawWorkspace.trim()) {
      throw new Error('工作目录 不能为空')
    }
    const isNoWs = noWorkspace || (rawWorkspace !== undefined && isNoWorkspace(rawWorkspace.trim()))
    const workspace = isNoWs ? NO_WORKSPACE_SCOPE : (rawWorkspace ?? process.cwd())
    const message = parsed.flags.get('--message') ?? ''
    const title = parsed.flags.get('--title') ?? ''
    const modeRaw = parsed.flags.get('--mode')
    const mode = parseAccessMode(modeRaw ?? (isNoWs ? 'live_read' : 'write'))
    if (isNoWs && mode !== 'live_read') {
      throw new Error('无目录会话仅支持 --mode live_read')
    }
    const role = parseAgentRole(parsed.flags.get('--role') ?? 'worker')
    const surfaceRaw = parsed.flags.get('--surface')
    const settings = loadHostRoutingSettings(settingsOverride ?? defaultSettingsPath(homeOverride))
    const surface: PoolKey = surfaceRaw ? parsePoolKey(surfaceRaw, 'surface') : settings.defaultSurface
    const targetPoolRaw = parsed.flags.get('--target-pool')
    const targetPool = targetPoolRaw !== undefined ? parseExecutionPoolKey(targetPoolRaw, '--target-pool') : undefined
    const defaultPool = resolveDefaultExecutionPool(surface)
    if (targetPool !== undefined && targetPool !== defaultPool) {
      throw new Error(`当前前台 ${surface} 仅允许使用 ${defaultPool} 后台执行池，禁止跨体系混用 ${targetPool}`)
    }
    const effectivePool = targetPool ?? defaultPool
    if (isNoWs && !executionPoolSupportsNoWorkspace(effectivePool)) {
      throw new Error(`无目录会话仅支持 AGY CLI 只读执行；当前目标池为 ${effectivePool}（Codex CLI 不支持无目录工单）`)
    }
    const model = parsed.flags.get('--model')?.trim() || undefined
    const rawEffort = parsed.flags.get('--effort')
    const reasoningEffort = parseOptionalReasoningEffort(rawEffort, '--effort')
    if (rawEffort !== undefined && reasoningEffort === undefined) {
      throw new Error(`--effort 无效: ${rawEffort}`)
    }
    const clientSessionId = parsed.flags.get('--session') ?? `cli-${process.pid}`
    const task: TaskInput = {
      title,
      instructions: message,
      mode,
      role,
      ...(targetPool !== undefined ? { targetPool } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      ...(parsed.booleans.has('--isolate-worktree') ? { isolateWorktree: true } : {}),
    }
    const result = await callRouterMcpTool(
      conn,
      'sa_submit',
      { opId: randomUUID(), workspace, message, tasks: [task], surface, clientSessionId },
      surface,
      clientSessionId,
    )
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    return true
  }

  if (command === 'follow') {
    const id = parsed.positionals[0]
    const text = parsed.flags.get('--text')
    const modeRaw = parsed.flags.get('--mode')
    const mode = modeRaw !== undefined ? parseAccessMode(modeRaw) : undefined
    if (!id || !text) throw new Error('follow 需要提供 <ticketId> 和 --text')
    const result = await callRouterMcpTool(conn, 'sa_follow', {
      ...foreground(),
      opId: randomUUID(),
      id,
      text,
      ...(mode !== undefined ? { mode } : {}),
    })
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    return true
  }

  if (command === 'event') {
    const source = parsed.flags.get('--source')?.trim() ?? ''
    const thread = parsed.flags.get('--thread')?.trim() ?? ''
    const text = parsed.flags.get('--text') ?? ''
    const workspace = parsed.flags.get('--workspace')?.trim()
    const actorId = parsed.flags.get('--actor')?.trim()
    const human = !parsed.booleans.has('--bot')
    const input = parsed.flags.get('--input')
    const record = input ? JSON.parse(readFileSync(input === '-' ? 0 : input, 'utf8')) : undefined
    if (input && (!record || typeof record !== 'object' || Array.isArray(record))) throw new Error('事件需要 JSON 对象')
    if (!input && (!source || !thread || !text.trim())) {
      throw new Error('event 需要提供 --source <src> --thread <source:id> --text <msg>')
    }
    const res = await fetch(`http://127.0.0.1:${conn.port}/events`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${conn.authToken}`,
      },
      redirect: 'error',
      body: JSON.stringify(record ?? {
        opId: randomUUID(),
        ...foreground(),
        source,
        thread,
        text,
        human,
        ...(workspace ? { workspace } : {}),
        ...(actorId ? { actorId } : {}),
      }),
    })
    const body = await res.json() as Record<string, unknown>
    if (!res.ok) {
      throw new Error(typeof body.error === 'string' ? body.error : `event 上报失败 (${res.status})`)
    }
    process.stdout.write(`${JSON.stringify(body, null, 2)}\n`)
    return true
  }

  if (command === 'subscribe') {
    const ticketId = parsed.positionals[0]
    const thread = parsed.flags.get('--thread')?.trim() ?? ''
    const contextOnly = parsed.booleans.has('--context')
    if (!ticketId || !thread) throw new Error('subscribe 需要提供 <ticketId> 和 --thread <source:id>')
    const result = await callRouterMcpTool(conn, 'sa_subscribe', {
      opId: randomUUID(),
      ...foreground(),
      action: 'subscribe',
      ticketId,
      thread,
      contextOnly,
    })
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    return true
  }

  if (command === 'unsubscribe') {
    const thread = parsed.flags.get('--thread')?.trim() ?? ''
    const ticketId = parsed.flags.get('--ticket')?.trim() ?? parsed.positionals[0]
    if (!thread) throw new Error('unsubscribe 需要提供 --thread <source:id>')
    const result = await callRouterMcpTool(conn, 'sa_subscribe', {
      opId: randomUUID(),
      ...foreground(),
      action: 'unsubscribe',
      thread,
      ...(ticketId ? { ticketId } : {}),
    })
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    return true
  }

  if (command === 'spawn-subtask') {
    const parentTicketId = parsed.positionals[0] ?? parsed.flags.get('--parent') ?? ''
    const title = parsed.flags.get('--title') ?? ''
    const instructions = parsed.flags.get('--text') ?? ''
    if (!parentTicketId || !title || !instructions) {
      throw new Error('spawn-subtask 需要 <parentTicketId>、--title 与 --text')
    }
    const priorityRaw = parsed.flags.get('--priority')
    const budgetRaw = parsed.flags.get('--budget')
    const complexity = parsed.flags.get('--complexity')
    const modeRaw = parsed.flags.get('--mode')
    const roleRaw = parsed.flags.get('--role')
    const workspace = parsed.flags.get('--workspace')
    const result = await callRouterMcpTool(conn, 'sa_spawn_subtask', {
      ...foreground(),
      opId: randomUUID(),
      parentTicketId,
      title,
      instructions,
      ...(modeRaw ? { mode: parseAccessMode(modeRaw) } : {}),
      ...(roleRaw ? { role: parseAgentRole(roleRaw) } : {}),
      ...(workspace ? { workspace } : {}),
      ...(priorityRaw !== undefined ? { priority: parseIntFlag(priorityRaw, '--priority', { min: -10, max: 100 }) } : {}),
      ...(budgetRaw !== undefined ? { budgetTokens: parseIntFlag(budgetRaw, '--budget', { min: 1 }) } : {}),
      ...(complexity ? { complexity } : {}),
      ...(parsed.booleans.has('--isolate-worktree') ? { isolateWorktree: true } : {}),
    })
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    return true
  }

  if (command === 'pause' || command === 'cancel' || command === 'resume') {
    const id = parsed.positionals[0]
    if (!id) throw new Error(`${command} 需要提供 <ticketId>`)
    const noWorkspace = parsed.booleans.has('--no-workspace')
    const rawWorkspace = parsed.flags.get('--workspace')
    if (noWorkspace && rawWorkspace !== undefined) {
      throw new Error('--no-workspace 与 --workspace 不能同时指定')
    }
    if (rawWorkspace !== undefined && !rawWorkspace.trim()) {
      throw new Error('工作目录 不能为空')
    }
    const controlWorkspace = noWorkspace
      ? NO_WORKSPACE_SCOPE
      : (rawWorkspace !== undefined ? normalizeWatchWorkspace(rawWorkspace) : undefined)
    const fg = foreground()
    const result = await callRouterMcpTool(
      conn,
      'sa_control',
      {
        ...fg,
        opId: randomUUID(),
        id,
        action: command,
      },
      fg.surface,
      fg.clientSessionId,
      controlWorkspace,
    )
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    return true
  }

  if (command === 'approve') {
    const attentionId = parsed.positionals[0]
    if (!attentionId) throw new Error('approve 需要提供 <attentionId>')
    const allow = parsed.booleans.has('--allow')
    const deny = parsed.booleans.has('--deny')
    const defer = parsed.booleans.has('--defer')
    if ([allow, deny, defer].filter(Boolean).length > 1) {
      throw new Error('--allow、--deny 与 --defer 不能同时使用')
    }
    const rawTarget = parsed.flags.get('--target')
    const targetTrim = rawTarget?.trim()
    if (rawTarget !== undefined && !targetTrim) {
      throw new Error('--target 不能为空')
    }
    if (targetTrim !== undefined) {
      if (!/^T-\d+$/i.test(targetTrim)) throw new Error(`无效 --target 工单编号: ${targetTrim}`)
      if (deny || defer) throw new Error('--target 不能与 --deny 或 --defer 同时使用')
    }
    const targetTicketId = targetTrim ? targetTrim.toUpperCase() : undefined
    const reply = parsed.flags.get('--reply'), fg = foreground(), approveWorkspace = parsed.flags.get('--workspace')?.trim() || undefined
    const result = await callRouterMcpTool(conn, 'sa_resolve_attention', {
      ...fg, opId: randomUUID(), attentionId,
      ...(allow ? { allow: true } : deny ? { allow: false } : {}),
      ...(defer ? { defer: true } : {}),
      ...(targetTicketId !== undefined ? { targetTicketId } : {}),
      ...(parsed.booleans.has('--once-approval') ? { scope: 'once' } : {}),
      ...(reply !== undefined ? { reply } : {}),
    }, fg.surface, fg.clientSessionId, approveWorkspace)
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    return true
  }

  return false
}
