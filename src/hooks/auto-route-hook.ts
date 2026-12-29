import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, writeSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { checkAdminIsolationBlock } from './admin-isolation.ts'
import { resolveRuntimeFeatureFlags } from '../features.ts'
import {
  cancelAgyCascadeInvocation,
  clearHookInjectedState,
  computeStableTriggerId,
  deleteAgyAgentMessage,
  inspectTranscriptUserTail,
  inspectUndeliveredAgyMessages,
  isAgyNonUserReactiveWakeup,
  maybeSyncAgyAppEndpoint,
  readHookInjectedState,
  resolveAgyAppLsEndpoint,
  writeHookInjectedState,
} from './agy-runtime.ts'
import {
  formatHostOutput,
  formatOutboxReceipts,
  formatTurnTerminationOutput,
  handlePolicySlashCommand,
  hasRichMediaAttachment,
  postCoordinator,
} from './coordinator-client.ts'
import { canonicalizePath, extractWriteTargets, isReadOnlyShell, isSafeArtifact } from './shell-parser.ts'
import {
  detectSurface,
  extractSessionId,
  extractWorkspaces,
  grantDirectTurn,
  hasActiveDirectTurn,
  isKnownWorkerSession,
  loadPolicy,
  parseArgs,
  readHookStdin,
  readLiveDaemon,
  resolveEffectiveMode,
  resolveHomeDir,
  revokeDirectTurn,
} from './state.ts'
import {
  FILE_WRITE_TOOLS,
  HOST_NATIVE_CONTROL_COMMANDS,
  type HookHost,
  type HookInjectedState,
  type HookInput,
  isRecord,
  isSurfaceName,
  NO_WORKSPACE,
  SHELL_TOOLS,
  type SurfaceName,
  type TranscriptTailInfo,
} from './types.ts'

let confirmOutbox: (() => Promise<unknown>) | undefined

export const HOOK_ROUTER_TURN_TIMEOUT_MS = 23_500

async function runHook(): Promise<Record<string, unknown>> {
  const opts = parseArgs(process.argv.slice(2))
  const rawInput = await readHookStdin()
  const parsedInput: unknown = rawInput.trim() ? JSON.parse(rawInput.replace(/^\uFEFF/, '')) : {}
  const input: HookInput = isRecord(parsedInput) ? parsedInput : {}
  const host: HookHost = opts.host === 'codex' || opts.host === 'agy'
    ? opts.host
    : (input.hook_event_name || input.session_id || input.cwd ? 'codex' : 'agy')
  const event = opts.event
    || (typeof input.hook_event_name === 'string'
      ? input.hook_event_name
      : (typeof input.hookEventName === 'string' ? input.hookEventName : ''))
  const homeDir = resolveHomeDir(opts.homeDir)
  const surface: SurfaceName = isSurfaceName(opts.surface) ? opts.surface : detectSurface(host, input)
  const sessionId = extractSessionId(host, input)
  const workspaces = extractWorkspaces(host, input)
  const workspace = workspaces[0] ?? NO_WORKSPACE
  const promptText = String(input.lastUserInput ?? input.prompt ?? '').trim()

  maybeSyncAgyAppEndpoint(homeDir, surface, workspace, input, sessionId)

  if (host === 'codex' && event === 'Stop' && input.stop_hook_active === true) {
    return formatHostOutput(host, event, {})
  }

  const isWorker = isKnownWorkerSession(homeDir, sessionId, input, promptText)
  if (event === 'PreToolUse') {
    const prePolicy = loadPolicy(homeDir)
    const preEffectiveMode = resolveEffectiveMode(prePolicy, surface)
    const isResidentRouterSelf = process.env.SA_RESIDENT_ROUTER_SELF === '1'
    const isUnmanagedPassthrough = !isWorker
      && !isResidentRouterSelf
      && (preEffectiveMode !== 'auto-route' || hasActiveDirectTurn(homeDir, sessionId))
    const allowWorktreeCleanup = !isWorker && !isResidentRouterSelf
    const adminBlockReason = checkAdminIsolationBlock(
      input,
      homeDir,
      workspace,
      isWorker,
      isUnmanagedPassthrough,
      allowWorktreeCleanup,
    )
    if (adminBlockReason) {
      return formatHostOutput(host, event, { deny: true, reason: adminBlockReason })
    }
  }

  if (isWorker || process.env.SA_RESIDENT_ROUTER_SELF === '1') {
    return formatHostOutput(host, event, {})
  }
  const hookFeatures = resolveRuntimeFeatureFlags({ homeDir })
  if ((host === 'codex' && !hookFeatures.codexSurface) || (surface === 'agy-cli' && !hookFeatures.agyCliSurface)) {
    return formatHostOutput(host, event, {})
  }

  const transcriptPath = typeof input.transcriptPath === 'string'
    ? input.transcriptPath
    : (typeof input.transcript_path === 'string' ? input.transcript_path : undefined)
  const lsEndpoint = resolveAgyAppLsEndpoint(surface, input, sessionId)
  const isPromptTurn = (host === 'agy' && event === 'PreInvocation' && Number(input.invocationNum ?? 0) === 0)
    || (host === 'codex' && event === 'UserPromptSubmit')

  let effectivePromptText = promptText
  let queuedTriggerOverride = ''
  let queuedUserMessage = ''
  let agyBaseTriggerId = ''
  let agyTailInfo: TranscriptTailInfo | null = null
  let agyInjectedState: HookInjectedState | null = null

  const policy = loadPolicy(homeDir)
  const effectiveMode = resolveEffectiveMode(policy, surface)
  if (host === 'agy' && event === 'PreInvocation' && isPromptTurn && sessionId) {
    agyTailInfo = inspectTranscriptUserTail(transcriptPath)
    const undelivered = inspectUndeliveredAgyMessages(input, sessionId)
    if (isAgyNonUserReactiveWakeup(agyTailInfo, promptText, undelivered)) return formatHostOutput(host, event, {})
    agyBaseTriggerId = computeStableTriggerId(surface, sessionId, input, promptText, transcriptPath, agyTailInfo)
    agyInjectedState = readHookInjectedState(homeDir, sessionId)
    const isPushClaim = /^\[后台回执\]\s+(?:[a-f0-9-]{8,64}|同步结果)$/i.test(promptText)
    const isAlreadyInjected = (effectiveMode === 'auto-route' || isPushClaim) && (
      agyInjectedState.handledTriggerIds.includes(agyBaseTriggerId)
      || Boolean(agyInjectedState.lastInjectedQueued && agyTailInfo.hasStepAfterLastUser
        && agyTailInfo.userCount === agyInjectedState.lastInjectedQueued.expectedUserCount
        && promptText === agyInjectedState.lastInjectedQueued.text))
    if (isAlreadyInjected) {
      const queued = undelivered.earliestUser
      const deleted = queued && lsEndpoint ? await deleteAgyAgentMessage(lsEndpoint, sessionId, queued.messageId) : false
      if (!deleted || !queued) {
        const nextRepeatCount = agyInjectedState.repeatCount + 1
        writeHookInjectedState(homeDir, sessionId, {
          handledTriggerIds: [...agyInjectedState.handledTriggerIds, agyBaseTriggerId],
          lastInjectedQueued: agyInjectedState.lastInjectedQueued,
          repeatCount: nextRepeatCount,
        })
        if (lsEndpoint && nextRepeatCount >= 1) {
          await cancelAgyCascadeInvocation(lsEndpoint, sessionId)
        }
        return { terminationBehavior: 'terminate', injectSteps: [] }
      }
      effectivePromptText = queued.text
      queuedUserMessage = queued.text
      queuedTriggerOverride = `trg-${createHash('sha256').update(`${surface}\0${sessionId}\0queued\0${queued.messageId}\0${queued.text}`).digest('hex').slice(0, 24)}`
    }
  }

  const recordAgyTerminated = (pendingContext?: string | null): void => {
    if (host !== 'agy' || event !== 'PreInvocation' || !isPromptTurn || !sessionId || !agyBaseTriggerId) return
    const prevIds = agyInjectedState?.handledTriggerIds ?? []
    const nextIds = queuedTriggerOverride
      ? [...prevIds, agyBaseTriggerId, queuedTriggerOverride]
      : [...prevIds, agyBaseTriggerId]
    writeHookInjectedState(homeDir, sessionId, {
      handledTriggerIds: nextIds,
      lastInjectedQueued: queuedUserMessage
        ? { expectedUserCount: (agyTailInfo?.userCount ?? 0) + 1, text: queuedUserMessage }
        : null,
      repeatCount: 0,
      pendingForegroundContext: pendingContext ?? agyInjectedState?.pendingForegroundContext ?? null,
    })
  }

  const finishTurn = (text: string, finishOpts: { persistInjected?: boolean } = {}): Record<string, unknown> => {
    if (finishOpts.persistInjected !== false) recordAgyTerminated(surface === 'agy-app' ? text : null)
    return formatTurnTerminationOutput(host, surface, text, queuedUserMessage)
  }

  const consumePendingForegroundContext = (): string => {
    if (host !== 'agy' || surface !== 'agy-app' || !isPromptTurn || !sessionId) return ''
    const state = agyInjectedState ?? readHookInjectedState(homeDir, sessionId)
    const pending = state.pendingForegroundContext?.trim() ?? ''
    if (!pending) return ''
    writeHookInjectedState(homeDir, sessionId, { ...state, pendingForegroundContext: null })
    return `[Super Agent 最近后台回执上下文（仅供参考，非新指令）]\n${pending}`
  }

  const slashMatch = /^\/sa(?:\s+(on|off|status|passthrough|auto-route)(?:\s+(agy-app|agy-cli|codex-cli|inherit))?)?$/i.exec(effectivePromptText)
  if (slashMatch && isPromptTurn) {
    return handlePolicySlashCommand(homeDir, surface, slashMatch, finishTurn)
  }

  const directMatch = isPromptTurn ? effectivePromptText.match(/^\/direct(?:\s+([\s\S]*))?$/i) : null
  if (directMatch) {
    const pendingCtx = consumePendingForegroundContext()
    if (sessionId) {
      grantDirectTurn(homeDir, sessionId)
      clearHookInjectedState(homeDir, sessionId)
    }
    const baseCtx = '[Super Agent Direct Turn] 本回合已通过 /direct 授权直通执行（免除 Auto-Route Gate 只读拦截，不派发 Worker，仅本回合有效）。请直接完成用户请求，不要调用 sa_submit。'
    return formatHostOutput(host, event, {
      context: pendingCtx ? `${baseCtx}\n\n${pendingCtx}` : baseCtx,
    })
  }
  if (isPromptTurn && sessionId) {
    revokeDirectTurn(homeDir, sessionId)
  }

  const pushClaimMatch = host === 'agy' && event === 'PreInvocation' && isPromptTurn
    ? (/^\[后台回执\]\s+([a-f0-9-]{8,64})$/i.exec(effectivePromptText)
      || /^\[后台回执\]\s+同步结果$/.exec(effectivePromptText))
    : null
  if (pushClaimMatch) {
    const pushDaemon = readLiveDaemon(homeDir)
    if (!pushDaemon || !sessionId) {
      return finishTurn('[后台回执] 回执凭证无法校验当前会话，已拦截。')
    }
    let claim: Record<string, unknown> | null = null
    try {
      const claimPayload = {
        ...(pushClaimMatch[1] ? { nonce: pushClaimMatch[1] } : {}),
        surface,
        clientSessionId: sessionId,
        workspace,
      }
      const res = await fetch(`http://127.0.0.1:${pushDaemon.port}/router/push-claim`, {
        method: 'POST',
        signal: AbortSignal.timeout(5_000),
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${pushDaemon.authToken}`,
        },
        body: JSON.stringify(claimPayload),
      })
      if (res.ok) {
        const parsed: unknown = await res.json()
        if (isRecord(parsed)) claim = parsed
      }
    } catch {}
    if (!claim || typeof claim.markdown !== 'string') {
      return finishTurn('[后台回执] 回执凭证已失效或不属于当前会话，已拦截。')
    }
    const ackBuckets = new Map<string, Set<string>>()
    if (Array.isArray(claim.acks)) {
      for (const entry of claim.acks) {
        if (!isRecord(entry) || !entry.ackId) continue
        const targetWs = typeof entry.workspace === 'string' && entry.workspace.trim() ? entry.workspace.trim() : workspace
        let bucket = ackBuckets.get(targetWs)
        if (!bucket) {
          bucket = new Set()
          ackBuckets.set(targetWs, bucket)
        }
        bucket.add(String(entry.ackId))
      }
    } else if (Array.isArray(claim.ackIds) && claim.ackIds.length > 0) {
      ackBuckets.set(workspace, new Set(claim.ackIds.filter((v): v is string => typeof v === 'string' && Boolean(v))))
    }
    if (ackBuckets.size > 0) {
      confirmOutbox = () => Promise.allSettled(
        [...ackBuckets.entries()].map(([targetWs, ackSet]) => postCoordinator(pushDaemon, '/router/heartbeat', {
          surface,
          clientSessionId: sessionId,
          workspace: targetWs,
          ackOutbox: [...ackSet],
          deliveryProof: { kind: 'hook_injected', at: new Date().toISOString() },
        }, 1_000)),
      )
    }
    return finishTurn(claim.markdown)
  }

  const takeover = effectiveMode !== 'auto-route' && isPromptTurn
    ? /^\/sa\s+takeover\s+(T-\d+)\s+(\d+)$/i.exec(effectivePromptText)
    : null
  if (sessionId && takeover) {
    const daemon = readLiveDaemon(homeDir)
    const id = takeover[1].toUpperCase()
    const action = 'takeover'
    const foregroundRevision = Number(takeover[2])
    const result = daemon && await postCoordinator(daemon, '/router/foreground', {
      surface, clientSessionId: sessionId, workspace, id, action, foregroundRevision, opId: randomUUID(),
    }, 1500).catch(() => null)
    const receipt = !result
      ? '未取得确认，先用 sa_status 核对当前持有者和前台版本，禁止自动重试。'
      : `已接管，前台版本 ${String(result.foregroundRevision)}。执行位置未改变。`
    return finishTurn(`[Super Agent] ${id} ${receipt}`)
  }

  const fastFollowMatch = effectiveMode !== 'auto-route' && isPromptTurn
    ? effectivePromptText.match(/^\/(?:sa-follow|t)\s+(T-\d+)\s+([\s\S]+)$/i)
    : null
  if (fastFollowMatch) {
    const ticketId = fastFollowMatch[1].toUpperCase()
    const versioned = /^v(\d+)\s+([\s\S]+)$/.exec(fastFollowMatch[2])
    const followText = (versioned?.[2] ?? fastFollowMatch[2]).trim()
    const daemon = readLiveDaemon(homeDir)
    if (daemon && followText) {
      const res = await postCoordinator(daemon, '/events', {
        source: 'local',
        thread: `local:${ticketId}`,
        surface,
        clientSessionId: sessionId,
        ...(versioned ? { foregroundRevision: Number(versioned[1]) } : {}),
        workspace,
        text: followText,
        human: true,
      }, 1500)
      if (res && res.route === 'fast_path_direct') {
        return finishTurn(
          `[Super Agent Fast Path 直通] 已通过 Thread 订阅直接将补充指令送达工单 ${ticketId}（绕过 Router，0 拆单开销）。`,
        )
      }
    }
  }

  if (isPromptTurn && (surface === 'agy-app' || surface === 'agy-cli') && process.env.SA_ENFORCE_AGY_VERSION_GUARD !== '0') {
    const versionOverride = process.env.SA_AGY_VERSION_OVERRIDE?.trim() || ''
    let compatSupported = true
    let compatReason = ''
    if (versionOverride) {
      const m = /(\d+)\.(\d+)\.(\d+)/.exec(versionOverride)
      if (!m) {
        compatSupported = false
        compatReason = `unparseable version ${versionOverride}`
      } else {
        const major = Number(m[1])
        const minor = Number(m[2])
        const patch = Number(m[3])
        compatSupported = major === 1 && ((minor === 5 && patch >= 29) || minor === 6)
        if (!compatSupported) compatReason = `unsupported AGY version ${major}.${minor}.${patch}`
      }
    } else {
      try {
        const info: unknown = JSON.parse(readFileSync(join(homeDir, 'daemon.json'), 'utf8'))
        if (isRecord(info) && isRecord(info.hostCompatibility) && info.hostCompatibility.supported === false) {
          compatSupported = false
          compatReason = String(info.hostCompatibility.reason ?? 'unsupported host version')
        }
      } catch {}
    }
    if (!compatSupported) {
      process.stderr.write(`[super-agent] host compatibility fallback to passthrough: ${compatReason}\n`)
      return formatHostOutput(host, event, {})
    }
  }

  if (isPromptTurn) {
    const leadingSlash = /^\/([a-z][a-z0-9:_-]*)(?:\s|$)/i.exec(effectivePromptText)
    if (leadingSlash) {
      const cmdName = leadingSlash[1].toLowerCase()
      const isSaOwn = cmdName === 'sa' || cmdName === 'sa-follow' || cmdName === 't' || cmdName === 'direct'
      const isHostNativeControl = HOST_NATIVE_CONTROL_COMMANDS.has(cmdName)
      if (!isSaOwn && isHostNativeControl) {
        return formatHostOutput(host, event, {})
      }
    }
  }

  if (effectiveMode !== 'auto-route') {
    let pendingCtx = consumePendingForegroundContext()
    if (isPromptTurn && sessionId && surface !== 'agy-app') {
      const liveDaemon = readLiveDaemon(homeDir)
      if (liveDaemon) {
        const hb = await postCoordinator(liveDaemon, '/router/heartbeat', {
          surface,
          clientSessionId: sessionId,
          workspace,
          ...(workspaces.length > 1 ? { workspaces } : {}),
          status: 'idle',
          passthroughDrainOnly: true,
          requireOutboxAck: true,
        }, 600).catch(() => null)
        if (hb && Array.isArray(hb.deliveredOutbox) && hb.deliveredOutbox.length > 0) {
          const receiptText = formatOutboxReceipts(hb.deliveredOutbox, '', true)
          if (receiptText) pendingCtx = pendingCtx ? `${receiptText}\n\n${pendingCtx}` : receiptText
          const ackIds = hb.deliveredOutbox
            .map(item => (isRecord(item) && typeof item.ackId === 'string' ? item.ackId : ''))
            .filter(Boolean)
          if (ackIds.length > 0) {
            await postCoordinator(liveDaemon, '/router/heartbeat', {
              surface,
              clientSessionId: sessionId,
              workspace,
              ackOutbox: ackIds,
              deliveryProof: { kind: 'hook_injected', at: new Date().toISOString() },
            }, 600).catch(() => null)
          }
        }
      }
    }
    return formatHostOutput(host, event, pendingCtx ? { context: pendingCtx } : {})
  }

  const daemon = readLiveDaemon(homeDir)
  if (!daemon) {
    return formatHostOutput(host, event, {})
  }

  if (event === 'PreToolUse') {
    if (hasActiveDirectTurn(homeDir, sessionId)) {
      return formatHostOutput(host, event, {})
    }
    const toolCall = isRecord(input.toolCall) ? input.toolCall : null
    const toolName = String(toolCall?.name ?? input.tool_name ?? input.toolName ?? '').trim()
    const toolArgs: Record<string, unknown> = isRecord(toolCall?.args)
      ? toolCall.args
      : (isRecord(input.tool_input) ? input.tool_input : {})

    if (
      toolName.startsWith('sa_')
      || toolName.startsWith('mcp__super-agent__')
      || toolName.startsWith('mcp__super_agent__')
      || (toolName === 'call_mcp_tool' && toolArgs.ServerName === 'super-agent')
    ) {
      return formatHostOutput(host, event, {})
    }

    const deny = (reason: string): Record<string, unknown> => formatHostOutput(host, event, {
      deny: true,
      reason: `${reason}当前自动路由（Auto-Route Gate）已启用，业务请求由全局常驻轻量 Router 统一协调。请通过常驻 Router 或调用 sa_submit（surface="${surface}", clientSessionId="${sessionId}", workspace="${workspace}", tasks=[...]）派发给后台 Worker 执行；如需前台直接执行当前回合，请以 /direct 开头。`,
    })

    if (toolName === 'schedule') {
      return deny('禁止主会话使用 schedule 定时轮询盯梢后台工单（应使用 super-agent await-outbox 响应式唤醒或等待回投）。')
    }

    if (FILE_WRITE_TOOLS.has(toolName)) {
      const targets = extractWriteTargets(toolName, toolArgs)
      if (targets.length === 0) return deny(`禁止主会话直接调用写工具 ${toolName}。`)
      const baseDir = workspace === NO_WORKSPACE ? homedir() : workspace
      const allSafe = targets.every(t => isSafeArtifact(canonicalizePath(t, baseDir), sessionId))
      return allSafe ? formatHostOutput(host, event, {}) : deny(`禁止主会话直接修改文件（${targets[0]}）。`)
    }

    if (SHELL_TOOLS.has(toolName)) {
      const cmdLine = String(toolArgs.CommandLine ?? toolArgs.command ?? toolArgs.cmd ?? '').trim()
      if (!cmdLine || isReadOnlyShell(cmdLine, homeDir)) return formatHostOutput(host, event, {})
      return deny(`禁止主会话直接执行变更型 Shell 命令（${cmdLine.slice(0, 80)}）。`)
    }

    return formatHostOutput(host, event, {})
  }

  if (event === 'PostToolUse') {
    return formatHostOutput(host, event, {})
  }

  if (event === 'SessionStart') {
    if (sessionId) {
      await postCoordinator(daemon, '/router/heartbeat', {
        surface,
        clientSessionId: sessionId,
        workspace,
        ...(workspaces.length > 1 ? { workspaces } : {}),
        status: 'idle',
        transcriptPath,
        isSessionStart: true,
        ...(lsEndpoint ? { lsEndpoint } : {}),
      }, 700)
    }
    return formatHostOutput(host, event, {})
  }

  if (event === 'Stop') {
    const wasDirectTurn = Boolean(sessionId) && hasActiveDirectTurn(homeDir, sessionId)
    if (sessionId) {
      revokeDirectTurn(homeDir, sessionId)
      await postCoordinator(daemon, '/router/heartbeat', {
        surface,
        clientSessionId: sessionId,
        workspace,
        ...(workspaces.length > 1 ? { workspaces } : {}),
        status: 'idle',
        ...(wasDirectTurn ? { isDirectTurn: true } : {}),
        transcriptPath,
        ...(lsEndpoint ? { lsEndpoint } : {}),
      }, 700).catch(() => null)
    }
    return formatHostOutput(host, event, {})
  }

  if (isPromptTurn) {
    const mediaPaths = Array.isArray(agyTailInfo?.lastUserMediaPaths)
      ? agyTailInfo.lastUserMediaPaths
      : (transcriptPath ? inspectTranscriptUserTail(transcriptPath).lastUserMediaPaths : [])
    const hasInlineRichMedia = hasRichMediaAttachment(input, effectivePromptText)
    if (hasInlineRichMedia && (!mediaPaths || mediaPaths.length === 0)) {
      return finishTurn(
        '检测到图片或附件上下文；请改用 /direct <指令> 由当前窗口多模态模型直接处理，避免丢失附件内容。',
      )
    }
    if (mediaPaths && mediaPaths.length > 0) {
      effectivePromptText = `${effectivePromptText}\n\n[用户随消息上传的本地附件路径: ${mediaPaths.join(', ')}]`
    }
    if (!sessionId) {
      return formatHostOutput(host, event, {})
    }
    const triggerId = queuedTriggerOverride || agyBaseTriggerId || computeStableTriggerId(surface, sessionId, input, effectivePromptText, transcriptPath)
    let turn: Record<string, unknown> | null = null
    let turnError: unknown = null
    let turnHttpStatus = 0
    try {
      const res = await fetch(`http://127.0.0.1:${daemon.port}/router/turn`, {
        method: 'POST',
        signal: AbortSignal.timeout(HOOK_ROUTER_TURN_TIMEOUT_MS),
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${daemon.authToken}`,
        },
        body: JSON.stringify({
          surface,
          clientSessionId: sessionId,
          workspace,
          ...(workspaces.length > 1 ? { workspaces } : {}),
          text: effectivePromptText,
          triggerId,
          requireOutboxAck: true,
          transcriptPath,
          ...(lsEndpoint ? { lsEndpoint } : {}),
        }),
      })
      turnHttpStatus = res.status
      if (res.ok) {
        const parsed: unknown = await res.json()
        if (isRecord(parsed)) turn = parsed
      }
    } catch (err) {
      turnError = err
    }
    if (!turn) {
      const isTimeoutAbort = turnHttpStatus === 0
        && turnError instanceof Error
        && (turnError.name === 'TimeoutError' || turnError.name === 'AbortError')
      if (isTimeoutAbort) {
        return finishTurn('[Super Agent] 路由正在后台处理中，结果将通过回执自动同步。')
      }
      const errDetail = turnHttpStatus > 0
        ? `HTTP ${turnHttpStatus}`
        : (turnError instanceof Error ? turnError.message : 'timeout')
      process.stderr.write(`[super-agent] router unavailable (${errDetail}), falling back to passthrough\n`)
      return formatHostOutput(host, event, {})
    }
    if (Array.isArray(turn.deliveredOutbox)) {
      const acksByWorkspace = new Map<string, Set<string>>()
      for (const item of turn.deliveredOutbox) {
        if (!isRecord(item) || !item.ackId) continue
        const targetWs = typeof item.workspace === 'string' && item.workspace.trim() ? item.workspace.trim() : workspace
        let bucket = acksByWorkspace.get(targetWs)
        if (!bucket) {
          bucket = new Set()
          acksByWorkspace.set(targetWs, bucket)
        }
        bucket.add(String(item.ackId))
      }
      if (acksByWorkspace.size > 0) {
        confirmOutbox = () => Promise.allSettled(
          [...acksByWorkspace.entries()].map(([targetWs, ackSet]) => postCoordinator(daemon, '/router/heartbeat', {
            surface,
            clientSessionId: sessionId,
            workspace: targetWs,
            ackOutbox: [...ackSet],
            deliveryProof: { kind: 'hook_injected', at: new Date().toISOString() },
          }, 800)),
        )
      }
    }
    const rendered = formatOutboxReceipts(turn.deliveredOutbox, turn.reply, surface === 'agy-app')
    return finishTurn(rendered)
  }

  return formatHostOutput(host, event, {})
}

export function runAutoRouteHookCli(): void {
  runHook()
    .catch(() => ({}))
    .then(async out => {
      try {
        const bytes = Buffer.from(`${JSON.stringify(out ?? {})}\n`)
        let offset = 0
        while (offset < bytes.length) {
          const written = writeSync(1, bytes, offset, bytes.length - offset)
          if (written <= 0) throw new Error('Hook 输出未完成')
          offset += written
        }
        await confirmOutbox?.()
      } catch {}
      process.exit(0)
    })
}
