import { execFileSync } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { formatOutboxReceiptMarkdown, formatReceiptBody, rewriteReportWorktreeLinks } from '../receipt-format.ts'
import { TRUSTED_CLI_SCRIPT, TRUSTED_NODE_BIN } from './shell-parser.ts'
import {
  formatSessionRouteLabel,
  inspectDaemonState,
  loadPolicy,
  resolveEffectiveMode,
  resolveSessionEffectiveMode,
  safeWriteAtomic,
  writeSessionRouteRecord,
} from './state.ts'
import {
  type AutoRoutePolicy,
  type CoordinatorPolicyResult,
  type DaemonInfo,
  type DeliveredOutboxItem,
  type HookHost,
  type HookInput,
  type HookOutputResult,
  isRecord,
  isSurfaceName,
  type PolicyPatch,
  type SessionEffectiveModeResult,
  type SurfaceName,
  toOverrideMode,
} from './types.ts'

function parsePolicyResponse(raw: unknown): AutoRoutePolicy | null {
  if (!isRecord(raw)) return null
  const surfaces = isRecord(raw.surfaces) ? raw.surfaces : {}
  return {
    version: typeof raw.version === 'number' ? raw.version : 1,
    defaultMode: raw.defaultMode === 'auto-route' ? 'auto-route' : 'passthrough',
    surfaces: {
      'agy-app': toOverrideMode(surfaces['agy-app']),
      'agy-cli': toOverrideMode(surfaces['agy-cli']),
      'codex-cli': toOverrideMode(surfaces['codex-cli']),
    },
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '1970-01-01T00:00:00.000Z',
  }
}

export function formatHostOutput(host: HookHost, event: string, result: HookOutputResult): Record<string, unknown> {
  if (host === 'agy') {
    if (event === 'PreToolUse') {
      return result.deny ? { decision: 'deny', reason: result.reason } : { decision: 'allow' }
    }
    if (event === 'PostToolUse') return {}
    if (event === 'Stop') {
      return { decision: '' }
    }
    if (result.context) {
      return { injectSteps: [{ systemMessage: { systemMessage: result.context } }] }
    }
    return {}
  }
  if (event === 'PreToolUse') {
    return result.deny ? { decision: 'block', reason: result.reason } : {}
  }
  if (event === 'Stop') return {}
  if (result.context) {
    return {
      hookSpecificOutput: {
        hookEventName: event || 'UserPromptSubmit',
        additionalContext: result.context,
      },
    }
  }
  return {}
}

export async function postCoordinator(
  daemon: DaemonInfo,
  path: string,
  body: unknown,
  timeoutMs = 800,
): Promise<Record<string, unknown> | null> {
  const res = await fetch(`http://127.0.0.1:${daemon.port}${path}`, {
    method: 'POST',
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${daemon.authToken}`,
    },
    body: JSON.stringify(body),
  })
  if (!res.ok) return null
  const data: unknown = await res.json()
  return isRecord(data) ? data : null
}

export async function postCoordinatorPolicy(
  daemon: DaemonInfo,
  patch: PolicyPatch,
  timeoutMs: number,
): Promise<CoordinatorPolicyResult> {
  try {
    const res = await fetch(`http://127.0.0.1:${daemon.port}/policy`, {
      method: 'POST',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${daemon.authToken}`,
      },
      body: JSON.stringify(patch),
    })
    if (!res.ok) {
      let detail = ''
      try {
        const raw = (await res.text()).trim()
        if (raw) {
          try {
            const parsed: unknown = JSON.parse(raw)
            detail = isRecord(parsed) && typeof parsed.error === 'string' ? parsed.error : raw
          } catch {
            detail = raw
          }
        }
      } catch {}
      return { ok: false, status: res.status, error: detail, timedOut: false, policy: null }
    }
    const data: unknown = await res.json()
    const policy = isRecord(data) ? parsePolicyResponse(data.policy) : null
    return { ok: Boolean(policy), status: res.status, error: '', timedOut: false, policy }
  } catch (error) {
    const errName = isRecord(error) && typeof error.name === 'string' ? error.name : ''
    const isTimeout = errName === 'TimeoutError' || errName === 'AbortError'
    return {
      ok: false,
      status: 0,
      error: error instanceof Error ? error.message : String(error),
      timedOut: isTimeout,
      policy: null,
    }
  }
}

export async function getCoordinatorPolicy(daemon: DaemonInfo, timeoutMs: number): Promise<AutoRoutePolicy | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${daemon.port}/policy`, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        Authorization: `Bearer ${daemon.authToken}`,
      },
    })
    if (!res.ok) return null
    const data: unknown = await res.json()
    return isRecord(data) ? parsePolicyResponse(data.policy) : null
  } catch {
    return null
  }
}

export function formatTurnTerminationOutput(
  host: HookHost,
  surface: SurfaceName,
  text: string,
  queuedUserMessage = '',
): Record<string, unknown> {
  if (host === 'codex') {
    if (process.env.SA_RESIDENT_ROUTER_SELF === '1') return {}
    return { decision: 'block', reason: text }
  }
  const prefixSteps = queuedUserMessage ? [{ userMessage: queuedUserMessage }] : []
  if (surface === 'agy-app') {
    return {
      terminationBehavior: 'terminate',
      injectSteps: [...prefixSteps, { systemMessage: { systemMessage: '', metadata: { user_markdown: text } } }],
    }
  }
  return {
    terminationBehavior: 'terminate',
    injectSteps: [...prefixSteps, { errorMessage: { userMessage: text } }],
  }
}

function hasNonEmptyMediaValue(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'string') return value.trim().length > 0
  if (isRecord(value)) return Object.keys(value).length > 0
  return false
}

export function hasRichMediaAttachment(input: HookInput, promptText: string): boolean {
  for (const field of ['attachments', 'images', 'media', 'files', 'inlineData']) {
    if (hasNonEmptyMediaValue(input[field])) return true
  }
  if (/data:(?:image|audio|video|application\/octet-stream|application\/pdf)(?:\/[a-z0-9.+-]+)?;base64,/i.test(promptText)) {
    return true
  }
  if (
    Array.isArray(input.content)
    && input.content.some(part => {
      if (!isRecord(part)) return false
      const t = String(part.type ?? '').toLowerCase()
      return t === 'image' || t === 'image_url' || t === 'file' || t === 'audio' || t === 'video' || hasNonEmptyMediaValue(part.inlineData)
    })
  ) {
    return true
  }
  return false
}

export function formatOutboxReceipts(deliveredOutbox: unknown, replyText: unknown, markdown: boolean): string {
  const items: DeliveredOutboxItem[] = Array.isArray(deliveredOutbox)
    ? deliveredOutbox.filter((item): item is DeliveredOutboxItem => isRecord(item))
    : []
  const rawBody = String(replyText ?? '').trim()
  const fallbackWs = items.find(i => typeof i.ticketWorkspace === 'string' && i.ticketWorkspace)?.ticketWorkspace
    ?? items.find(i => typeof i.workspace === 'string' && i.workspace)?.workspace
  const body = markdown && rawBody ? rewriteReportWorktreeLinks(rawBody, fallbackWs) : rawBody
  if (items.length === 0) return body
  if (markdown) {
    const receiptBlock = formatOutboxReceiptMarkdown(items)
    return body ? `${receiptBlock}\n\n---\n\n${body}` : receiptBlock
  }
  const lines = items.map(item => {
    const ids = Array.isArray(item.ticketIds) && item.ticketIds.length > 0
      ? item.ticketIds.map(id => String(id))
      : (item.ticketId ? [String(item.ticketId)] : [])
    const fullTitle = item.title ? String(item.title).trim() : ''
    const rawTitle = fullTitle.slice(0, 48)
    const formatted = formatReceiptBody(item.text, fullTitle, { ticketWorkspace: item.ticketWorkspace })
    const prefix = rawTitle ? `${rawTitle}: ` : (ids.length > 0 ? `[${ids.join(', ')}] ` : '')
    return `- ${prefix}${formatted.text}${formatted.hint}`
  })
  const receiptBlock = ['[后台回执]', ...lines].join('\n')
  return body ? `${receiptBlock}\n\n${body}` : receiptBlock
}

export async function handlePushClaimTurn(params: {
  readonly daemon: DaemonInfo | null
  readonly nonce: string
  readonly surface: SurfaceName
  readonly sessionId: string
  readonly workspace: string
  readonly setConfirmOutbox: (fn: () => Promise<unknown>) => void
  readonly finishTurn: (text: string) => Record<string, unknown>
}): Promise<Record<string, unknown>> {
  const { daemon: pushDaemon, nonce, surface, sessionId, workspace, setConfirmOutbox, finishTurn } = params
  if (!pushDaemon || !sessionId) {
    return finishTurn('[后台回执] 回执凭证无法校验当前会话，已拦截。')
  }
  let claim: Record<string, unknown> | null = null
  try {
    const res = await fetch(`http://127.0.0.1:${pushDaemon.port}/router/push-claim`, {
      method: 'POST',
      signal: AbortSignal.timeout(5_000),
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pushDaemon.authToken}` },
      body: JSON.stringify({ ...(nonce ? { nonce } : {}), surface, clientSessionId: sessionId, workspace }),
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
      if (!bucket) { bucket = new Set(); ackBuckets.set(targetWs, bucket) }
      bucket.add(String(entry.ackId))
    }
  } else if (Array.isArray(claim.ackIds) && claim.ackIds.length > 0) {
    ackBuckets.set(workspace, new Set(claim.ackIds.filter((v): v is string => typeof v === 'string' && Boolean(v))))
  }
  if (ackBuckets.size > 0) {
    setConfirmOutbox(() => Promise.allSettled(
      [...ackBuckets.entries()].map(([targetWs, ackSet]) => postCoordinator(pushDaemon, '/router/heartbeat', {
        surface,
        clientSessionId: sessionId,
        workspace: targetWs,
        ackOutbox: [...ackSet],
        deliveryProof: { kind: 'hook_injected', at: new Date().toISOString() },
      }, 1_000)),
    ))
  }
  return finishTurn(claim.markdown)
}

export async function handleSessionSlashCommand(
  homeDir: string,
  surface: SurfaceName,
  sessionId: string,
  sessionMatch: RegExpExecArray,
  sessionRoute: SessionEffectiveModeResult,
  finishTurn: (text: string, finishOpts?: { persistInjected?: boolean }) => Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const cmd = (sessionMatch[1] || 'status').toLowerCase()
  if (!sessionId) {
    return finishTurn(
      '[Super Agent Session Mode] 当前 Hook 事件缺少会话 ID，无法读写单会话路由模式。',
      { persistInjected: false },
    )
  }
  const policy = loadPolicy(homeDir)
  let activePolicy: AutoRoutePolicy = policy
  const daemonState = inspectDaemonState(homeDir)
  if (daemonState.state === 'online') {
    const livePolicy = await getCoordinatorPolicy(daemonState, 1200)
    if (livePolicy) activePolicy = livePolicy
  }
  const surfaceMode = resolveEffectiveMode(activePolicy, surface)
  if (cmd === 'status') {
    const label = formatSessionRouteLabel(sessionRoute)
    return finishTurn(
      `[Super Agent Session Mode] 接入端 ${surface} 生效模式=${surfaceMode}；当前会话模式=${label}（sessionId=${sessionId}）。`,
      { persistInjected: false },
    )
  }
  if (cmd === 'off' || cmd === 'passthrough') {
    writeSessionRouteRecord(homeDir, sessionId, { mode: 'passthrough', nativeExempt: false })
    return finishTurn(
      `[Super Agent Session Mode] 已将当前会话固定为 passthrough（原生直通，后台回执仍正常投递；接入端 ${surface}=${surfaceMode} 不受影响）。`,
      { persistInjected: false },
    )
  }
  if (cmd === 'on' || cmd === 'auto-route') {
    writeSessionRouteRecord(homeDir, sessionId, { mode: 'auto-route', autoRoutedOnce: true, nativeExempt: false })
    return finishTurn(
      `[Super Agent Session Mode] 已将当前会话固定为 auto-route（自动路由；接入端 ${surface}=${surfaceMode} 不受影响）。`,
      { persistInjected: false },
    )
  }
  const keepAutoRouted = surfaceMode === 'auto-route' || sessionRoute.autoRoutedOnce
  writeSessionRouteRecord(homeDir, sessionId, {
    mode: 'inherit',
    ...(keepAutoRouted ? { autoRoutedOnce: true } : {}),
    nativeExempt: false,
  })
  const nextRoute = resolveSessionEffectiveMode({
    homeDir,
    surface,
    sessionId,
    policy: activePolicy,
    hasHandledTriggers: keepAutoRouted,
    persistNativeExempt: false,
  })
  return finishTurn(
    `[Super Agent Session Mode] 已恢复为 inherit（跟随接入端 ${surface}=${surfaceMode}），当前会话模式=${formatSessionRouteLabel(nextRoute)}。`,
    { persistInjected: false },
  )
}

export async function handlePolicySlashCommand(
  homeDir: string,
  surface: SurfaceName,
  slashMatch: RegExpExecArray,
  finishTurn: (text: string, finishOpts?: { persistInjected?: boolean }) => Record<string, unknown>,
  sessionStatusSuffix = '',
): Promise<Record<string, unknown>> {
  const cmd = (slashMatch[1] || 'status').toLowerCase()
  const targetSurface = slashMatch[2]?.toLowerCase() ?? ''
  const policy = loadPolicy(homeDir)
  const daemonState = inspectDaemonState(homeDir)
  if (cmd === 'status') {
    let activePolicy: AutoRoutePolicy = policy
    if (daemonState.state === 'online') {
      const livePolicy = await getCoordinatorPolicy(daemonState, 1200)
      if (livePolicy) activePolicy = livePolicy
    }
    const cur = resolveEffectiveMode(activePolicy, surface)
    const daemonLabel = daemonState.state === 'online'
      ? 'online'
      : daemonState.state === 'confirmed_offline'
        ? 'offline'
        : `unknown（${daemonState.reason}）`
    return finishTurn(
      `[Super Agent Auto-Route Policy] 当前接入端 ${surface} 生效模式=${cur}（default=${activePolicy.defaultMode}, override=${activePolicy.surfaces[surface]}, daemon=${daemonLabel}）${sessionStatusSuffix}。`,
      { persistInjected: false },
    )
  }
  const nextDecision = cmd === 'on' || cmd === 'auto-route' ? 'auto-route' : 'passthrough'
  const patch: PolicyPatch = targetSurface && isSurfaceName(targetSurface)
    ? { surface: targetSurface, mode: nextDecision }
    : (targetSurface === 'inherit'
        ? { surface, mode: 'inherit' }
        : { defaultMode: nextDecision, resetSurfaces: true })
  if (daemonState.state === 'unknown') {
    return finishTurn(
      `[Super Agent Auto-Route Policy] Coordinator 状态未知（${daemonState.reason}），已中止离线策略改写，请用 /sa status 核实。`,
      { persistInjected: false },
    )
  }
  let nextPolicy: AutoRoutePolicy = policy
  if (daemonState.state === 'online') {
    const envTimeout = Number(process.env.SA_HOOK_POLICY_TIMEOUT_MS)
    const postTimeoutMs = Number.isFinite(envTimeout) && envTimeout >= 50 && envTimeout <= 10_000
      ? Math.trunc(envTimeout)
      : 4000
    const postRes = await postCoordinatorPolicy(daemonState, patch, postTimeoutMs)
    if (!postRes.ok || !postRes.policy) {
      const livePolicy = await getCoordinatorPolicy(daemonState, Math.min(1500, postTimeoutMs))
      if (livePolicy) {
        const liveEff = resolveEffectiveMode(livePolicy, surface)
        const failHeader = postRes.timedOut
          ? '策略切换请求超时'
          : (postRes.status ? `策略切换失败（HTTP ${postRes.status}${postRes.error ? `: ${postRes.error.slice(0, 120)}` : ''}）` : '策略切换请求异常')
        return finishTurn(
          `[Super Agent Auto-Route Policy] ${failHeader}；重查确认当前生效策略：default=${livePolicy.defaultMode}，当前 ${surface} 生效=${liveEff}。`,
        )
      }
      return finishTurn(
        `[Super Agent Auto-Route Policy] 策略切换请求${postRes.timedOut ? '超时' : '失败'}且无法重查确认，切换结果未知，请用 /sa status 核实。`,
      )
    }
    nextPolicy = postRes.policy
  }
  if (daemonState.state === 'confirmed_offline') {
    const dbPath = join(homeDir, 'state.sqlite')
    const walPath = `${dbPath}-wal`
    const policyPath = join(homeDir, 'auto-route-policy.json')
    const hasDbContent = (existsSync(dbPath) && statSync(dbPath).size > 0)
      || (existsSync(walPath) && statSync(walPath).size > 0)
    if (hasDbContent || existsSync(policyPath)) {
      try {
        execFileSync(
          TRUSTED_NODE_BIN,
          [TRUSTED_CLI_SCRIPT, 'backup', '--home', homeDir, '--reason', 'policy-change'],
          { stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000 },
        )
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        return finishTurn(
          `[Super Agent Auto-Route Policy] 离线策略切换前自动备份失败，已中止改写：${detail.slice(0, 160)}。`,
        )
      }
    }
    nextPolicy = {
      version: policy.version + 1,
      defaultMode: patch.defaultMode ?? policy.defaultMode,
      surfaces: {
        ...policy.surfaces,
        ...(patch.surface && patch.mode ? { [patch.surface]: patch.mode } : {}),
        ...(patch.defaultMode ? { 'agy-app': 'inherit', 'agy-cli': 'inherit', 'codex-cli': 'inherit' } : {}),
      },
      updatedAt: new Date().toISOString(),
    }
    safeWriteAtomic(policyPath, nextPolicy)
  }
  const eff = resolveEffectiveMode(nextPolicy, surface)
  return finishTurn(
    `[Super Agent Auto-Route Policy] 已切换完成：default=${nextPolicy.defaultMode}，当前 ${surface} 生效=${eff}。`,
  )
}
