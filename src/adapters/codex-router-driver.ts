/** @author Pjh */
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import WebSocket from 'ws'
import type { ModelEvidenceSource, RoleModel } from '../contracts.ts'
import { parseEffortValue } from '../model-evidence.ts'
import { evaluateCodexRuntimeEvidence } from '../model-proof.ts'
import type { SuperAgentPaths } from '../paths.ts'
import { buildCodexSensitiveFilesystemMap, RESIDENT_ROUTER_MCP_NAME } from '../workspace-guard.ts'
import {
  asRecord,
  buildSanitizedRouterEnv,
  firstNonEmptyString,
  formatTomlKeySegment,
  rejectAllRouterPending,
  RESIDENT_ROUTER_TOKEN_HEADER,
  sleep,
  type PendingRouterRpc,
  type RouterHostDriver,
  type RouterHostModelStatus,
  type RouterHostTurnContext,
  type RouterHostTurnOutput,
} from './agy-router-driver.ts'
import { discoverConfiguredMcpServers } from './codex-app-server.ts'
import { readCodexRolloutModelEvidence, snapshotCodexRolloutBoundary } from './codex-transcript.ts'
import { terminateProcessGroup } from './process-group.ts'

export interface CodexRouterHostDriverOptions {
  readonly paths: SuperAgentPaths
  readonly codexBin?: string
  readonly stopGraceMs: number
  readonly isClosed: () => boolean
}

export class CodexRouterHostDriver implements RouterHostDriver {
  readonly host = 'codex-cli' as const
  private readonly paths: SuperAgentPaths
  private readonly codexBin: string
  private readonly stopGraceMs: number
  private readonly isClosed: () => boolean
  private child: ChildProcess | null = null
  private pgid: number | null = null
  private stderrTail = ''
  private nextRpcId = 1
  private readonly pending = new Map<number, PendingRouterRpc>()
  private ws: WebSocket | null = null
  private socketPath: string | null = null
  private replyText = ''
  private turnResolve: ((text: string) => void) | null = null
  private turnReject: ((err: Error) => void) | null = null
  private hostSessionId: string | null = null
  private modelStatus: RouterHostModelStatus | null = null
  private configEvidenceSource: ModelEvidenceSource | null = null
  private activeCtx: RouterHostTurnContext | null = null

  constructor(options: CodexRouterHostDriverOptions) {
    this.paths = options.paths
    this.codexBin = options.codexBin?.trim() || 'codex'
    this.stopGraceMs = options.stopGraceMs
    this.isClosed = options.isClosed
  }

  isLive(): boolean {
    return Boolean(
      this.child
      && this.child.exitCode === null
      && !this.child.killed
      && this.ws?.readyState === WebSocket.OPEN
      && this.hostSessionId,
    )
  }

  getHostSessionId(): string | null {
    return this.hostSessionId
  }

  getModelStatus(): RouterHostModelStatus | null {
    return this.modelStatus
  }

  private rejectAll(reason: string): void {
    rejectAllRouterPending(this.pending, reason)
    if (this.turnReject) {
      const rejectTurn = this.turnReject
      this.turnResolve = null
      this.turnReject = null
      rejectTurn(new Error(reason))
    }
  }

  private sendJsonRpc(payload: Record<string, unknown>): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('Codex 常驻 Router 连接未就绪')
    }
    this.ws.send(JSON.stringify(payload))
  }

  private sendRpc(method: string, params: Record<string, unknown>, timeoutMs = 20_000): Promise<unknown> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('Codex 常驻 Router 连接未就绪'))
    }
    const id = this.nextRpcId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`常驻 Router RPC 超时: ${method}`))
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.sendJsonRpc({ jsonrpc: '2.0', id, method, params })
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  private handleMessage(msg: Record<string, unknown>): void {
    const hasMethod = typeof msg.method === 'string' && msg.method.length > 0
    const hasId = msg.id !== undefined
    if (!hasMethod && typeof msg.id === 'number' && this.pending.has(msg.id)) {
      const entry = this.pending.get(msg.id)!
      this.pending.delete(msg.id)
      clearTimeout(entry.timer)
      if (msg.error !== undefined) {
        const errMsg = firstNonEmptyString(asRecord(msg.error).message, JSON.stringify(msg.error))
        entry.reject(new Error(errMsg || 'RPC error'))
      } else {
        entry.resolve(msg.result)
      }
      return
    }
    if (hasMethod && !hasId) {
      const params = asRecord(msg.params)
      if (msg.method === 'thread/tokenUsage/updated') {
        this.activeCtx?.onUsagePayload?.(params, 'codex-app-server', true)
      } else if (msg.method === 'item/agentMessage/delta') {
        if (typeof params.delta === 'string') this.replyText += params.delta
      } else if (msg.method === 'item/completed') {
        const item = asRecord(params.item)
        if (item.type === 'agentMessage' && typeof item.text === 'string' && !this.replyText) {
          this.replyText = item.text
        }
      } else if (msg.method === 'turn/completed') {
        const turn = asRecord(params.turn)
        const turnStatus = firstNonEmptyString(turn.status).toLowerCase()
        const turnError = turn.error
        const resolveTurn = this.turnResolve
        const rejectTurn = this.turnReject
        this.turnResolve = null
        this.turnReject = null
        if (turnStatus === 'failed' || turnStatus === 'interrupted' || (turnError !== undefined && turnError !== null)) {
          const detail = firstNonEmptyString(asRecord(turnError).message, typeof turnError === 'string' ? turnError : '', turnStatus || 'failed')
          rejectTurn?.(new Error(`Codex 常驻 Router 回合失败: ${detail}`))
        } else {
          resolveTurn?.(this.replyText.trim())
        }
      }
      return
    }
    if (hasMethod && hasId) {
      const rpcId = typeof msg.id === 'string' || typeof msg.id === 'number' || msg.id === null ? msg.id : null
      if (String(msg.method).includes('requestApproval')) {
        try {
          this.sendJsonRpc({ jsonrpc: '2.0', id: rpcId, result: { decision: 'decline' } })
        } catch {}
        return
      }
      try {
        this.sendJsonRpc({
          jsonrpc: '2.0',
          id: rpcId,
          error: { code: -32601, message: `常驻 Router 不支持客户端方法: ${String(msg.method)}` },
        })
      } catch {}
    }
  }

  private buildRouterPermissions(): Record<string, 'none' | 'read' | 'write'> {
    return {
      '/': 'read',
      ...buildCodexSensitiveFilesystemMap({
        homeDir: this.paths.homeDir,
        authTokenPath: this.paths.authTokenPath,
        adminTokenPath: this.paths.adminTokenPath,
        allowReadLogDirs: false,
      }),
    }
  }

  private attachLifecycle(child: ChildProcess, ctx: RouterHostTurnContext): void {
    this.child = child
    this.pgid = child.pid ?? null
    this.stderrTail = ''
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', chunk => {
      this.stderrTail = `${this.stderrTail}${String(chunk)}`.slice(-4096)
    })
    const onGone = (reason: string) => {
      if (this.child === child) {
        this.child = null
        this.pgid = null
        this.hostSessionId = null
        ctx.onUnexpectedExit?.()
      }
      this.rejectAll(reason)
    }
    child.once('error', error => onGone(`Codex 常驻 Router 启动失败: ${error.message}`))
    child.once('exit', (code, signal) => onGone(
      `Codex 常驻 Router 已退出 (code=${String(code)}, signal=${String(signal)})${this.stderrTail ? `: ${this.stderrTail.trim()}` : ''}`,
    ))
  }

  private async ensureSession(ctx: RouterHostTurnContext): Promise<string> {
    if (this.isLive() && this.hostSessionId) return this.hostSessionId
    if (this.child || this.ws || this.socketPath) await this.terminate('respawn')
    const sockPath = join(this.paths.socketDir, `router-${randomUUID().slice(0, 8)}.sock`)
    if (existsSync(sockPath)) {
      try { unlinkSync(sockPath) } catch {}
    }
    this.socketPath = sockPath
    const sessionToken = ctx.rotateSessionToken()
    const disabledMcpNames = discoverConfiguredMcpServers(process.env.CODEX_HOME)
      .filter(name => name !== RESIDENT_ROUTER_MCP_NAME)
    const args = [
      'app-server',
      '--listen',
      `unix://${sockPath}`,
      '-c', 'features.plugins=false',
      '-c', 'features.hooks=false',
      '-c', 'project_doc_max_bytes=0',
      '-c', `mcp_servers.${formatTomlKeySegment(RESIDENT_ROUTER_MCP_NAME)}.url=${JSON.stringify(ctx.mcpUrl)}`,
      '-c', `mcp_servers.${formatTomlKeySegment(RESIDENT_ROUTER_MCP_NAME)}.http_headers.${formatTomlKeySegment(RESIDENT_ROUTER_TOKEN_HEADER)}=${JSON.stringify(sessionToken)}`,
      '-c', `mcp_servers.${formatTomlKeySegment(RESIDENT_ROUTER_MCP_NAME)}.default_tools_approval_mode="approve"`,
    ]
    for (const serverName of disabledMcpNames) {
      args.push('-c', `mcp_servers.${formatTomlKeySegment(serverName)}.enabled=false`)
    }
    const child = spawn(this.codexBin, args, {
      cwd: ctx.emptyCwd,
      detached: true,
      stdio: ['ignore', 'ignore', 'pipe'],
      env: buildSanitizedRouterEnv(),
    })
    this.attachLifecycle(child, ctx)
    try {
      const deadline = Date.now() + 10_000
      while (Date.now() < deadline) {
        if (!this.child) throw new Error(`Codex 常驻 Router 提前退出${this.stderrTail ? `: ${this.stderrTail.trim()}` : ''}`)
        if (existsSync(sockPath)) break
        await sleep(25)
      }
      if (!existsSync(sockPath)) throw new Error('Codex 常驻 Router Unix Socket 未就绪')
      const ws = new WebSocket(`ws+unix://${sockPath}:/`)
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Codex 常驻 Router WebSocket 连接超时')), 5_000)
        timer.unref?.()
        ws.once('open', () => { clearTimeout(timer); resolve() })
        ws.once('error', err => { clearTimeout(timer); reject(err) })
      })
      this.ws = ws
      ws.on('message', raw => {
        try { this.handleMessage(JSON.parse(String(raw)) as Record<string, unknown>) } catch {}
      })
      ws.on('error', err => {
        if (this.ws === ws) this.ws = null
        this.rejectAll(`Codex 常驻 Router WebSocket 错误: ${err.message}`)
        if (!this.isClosed()) void this.terminate('ws_error')
      })
      ws.once('close', () => {
        if (this.ws === ws) this.ws = null
        this.rejectAll('Codex 常驻 Router WebSocket 已关闭')
        if (!this.isClosed()) void this.terminate('ws_close')
      })
      await this.sendRpc('initialize', {
        clientInfo: { name: 'super-agent-resident-router', title: 'Super Agent Resident Router', version: '0.1.0' },
        capabilities: { experimentalApi: true, requestAttestation: false },
      })
      this.sendJsonRpc({ jsonrpc: '2.0', method: 'initialized', params: {} })
      const threadConfig: Record<string, unknown> = {
        project_doc_max_bytes: 0,
        [`mcp_servers.${formatTomlKeySegment(RESIDENT_ROUTER_MCP_NAME)}.default_tools_approval_mode`]: 'approve',
        default_permissions: 'sa_router',
        permissions: { sa_router: { filesystem: this.buildRouterPermissions(), network: { enabled: false } } },
        ...(ctx.model.reasoningEffort ? { model_reasoning_effort: ctx.model.reasoningEffort } : {}),
      }
      for (const serverName of disabledMcpNames) {
        threadConfig[`mcp_servers.${formatTomlKeySegment(serverName)}.enabled`] = false
      }
      const started = asRecord(await this.sendRpc('thread/start', {
        cwd: ctx.emptyCwd,
        sandbox: 'read-only',
        approvalPolicy: 'never',
        config: threadConfig,
        ...(ctx.model.model ? { model: ctx.model.model } : {}),
        ...(ctx.model.provider ? { modelProvider: ctx.model.provider } : {}),
      }))
      const threadId = firstNonEmptyString(asRecord(started.thread).id)
      if (!threadId) throw new Error('Codex 常驻 Router thread/start 未返回 thread.id')
      this.hostSessionId = threadId
      const confirmedModel = firstNonEmptyString(started.model, asRecord(started.thread).model) || null
      const modelMismatch = Boolean(ctx.model.model && confirmedModel && confirmedModel !== ctx.model.model)
      const confirmedEffort = parseEffortValue(firstNonEmptyString(started.effort, started.reasoningEffort, asRecord(started.thread).effort, asRecord(started.thread).reasoningEffort))
      const reasoningMismatch = Boolean(ctx.model.reasoningEffort && confirmedEffort && confirmedEffort !== ctx.model.reasoningEffort)
      this.configEvidenceSource = confirmedModel ? 'codex_thread_start' : null
      this.modelStatus = {
        requestedModel: ctx.model.model ?? null,
        resolvedModelId: ctx.model.model ?? null,
        confirmedModel,
        modelApplied: !modelMismatch,
        modelConfirmed: Boolean(ctx.model.model && confirmedModel === ctx.model.model),
        modelMismatch,
        modelUnconfirmed: Boolean(ctx.model.model && !confirmedModel),
        modelEvidenceSource: confirmedModel ? 'codex_thread_start' : null,
        modelEvidenceAt: confirmedModel ? new Date().toISOString() : null,
        requestedReasoningEffort: ctx.model.reasoningEffort ?? null,
        confirmedReasoningEffort: confirmedEffort,
        reasoningConfirmed: !ctx.model.reasoningEffort || confirmedEffort === ctx.model.reasoningEffort,
        reasoningMismatch,
        reasoningEvidenceSource: confirmedEffort ? 'codex_thread_start' : null,
        warning: modelMismatch
          ? `Codex thread/start 返回模型 ${confirmedModel} 与请求 ${ctx.model.model} 不一致`
          : (reasoningMismatch ? `Codex thread/start 返回档位 ${confirmedEffort} 与请求 ${ctx.model.reasoningEffort} 不一致` : null),
      }
      ctx.onSessionSpawned?.(threadId, this.modelStatus)
      if (modelMismatch) throw new Error(this.modelStatus.warning || `Codex Router 模型不匹配: ${confirmedModel}`)
      if (reasoningMismatch) throw new Error(this.modelStatus.warning || `Codex Router 推理档位不匹配: ${confirmedEffort}`)
      if (ctx.model.model && confirmedModel === null) throw new Error(`model_unconfirmed: Codex thread/start 未返回模型标识（请求 ${ctx.model.model}）`)
      return threadId
    } catch (error) {
      await this.terminate('session_init_error')
      throw error
    }
  }

  async executeTurn(ctx: RouterHostTurnContext): Promise<RouterHostTurnOutput> {
    this.activeCtx = ctx
    const roleModel: RoleModel = ctx.model
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const threadId = await this.ensureSession(ctx)
      this.replyText = ''
      const completion = new Promise<string>((resolve, reject) => {
        timer = setTimeout(() => {
          this.turnResolve = null
          this.turnReject = null
          reject(new Error('Codex 常驻 Router 回合超时'))
        }, ctx.hardTimeoutMs)
        timer.unref?.()
        this.turnResolve = text => { if (timer) clearTimeout(timer); resolve(text) }
        this.turnReject = err => { if (timer) clearTimeout(timer); reject(err) }
      })
      completion.catch(() => {})
      const turnStartedAt = new Date().toISOString()
      const codexBoundary = snapshotCodexRolloutBoundary({ threadId, codexHomeDir: process.env.CODEX_HOME })
      const rawTurnStart = await this.sendRpc('turn/start', {
        threadId,
        input: [{ type: 'text', text: ctx.prompt, text_elements: [] }],
        ...(roleModel.reasoningEffort ? { effort: roleModel.reasoningEffort } : {}),
      }, ctx.hardTimeoutMs)
      const turnResp = asRecord(rawTurnStart)
      const turnObj = asRecord(turnResp.turn)
      const turnId = firstNonEmptyString(turnObj.id, turnObj.turnId, turnResp.turnId) || null
      const reqModel = roleModel.model?.trim() || null
      const reqEffort = roleModel.reasoningEffort ?? null
      const turnModel = firstNonEmptyString(turnObj.model, turnResp.model) || null
      const turnEffort = parseEffortValue(firstNonEmptyString(turnObj.effort, turnResp.effort, turnObj.reasoningEffort, turnResp.reasoningEffort))
      if (turnModel && reqModel && turnModel !== reqModel) throw new Error(`Codex turn/start 返回模型 ${turnModel} 与要求 ${reqModel} 不一致`)
      if (turnEffort && reqEffort && turnEffort !== reqEffort) throw new Error(`Codex turn/start 返回推理档位 ${turnEffort} 与要求 ${reqEffort} 不一致`)
      const text = await completion
      const rolloutEv = readCodexRolloutModelEvidence({ threadId, codexHomeDir: process.env.CODEX_HOME, minTimestamp: turnStartedAt, boundary: codexBoundary, turnId })
      const verdict = evaluateCodexRuntimeEvidence({
        rollout: rolloutEv, requestedModel: reqModel, requestedReasoningEffort: reqEffort, turnModel, turnEffort,
        priorConfirmedModel: this.modelStatus?.confirmedModel ?? null, priorConfirmedEffort: parseEffortValue(this.modelStatus?.confirmedReasoningEffort),
        priorModelMismatch: this.modelStatus?.modelMismatch === true, priorReasoningConfirmed: this.modelStatus?.reasoningConfirmed,
        priorReasoningMismatch: this.modelStatus?.reasoningMismatch, priorEvidenceSource: this.modelStatus?.modelEvidenceSource ?? null,
        priorEvidenceAt: this.modelStatus?.modelEvidenceAt ?? null,
      })
      if (verdict.hasRuntimeRecords) {
        this.modelStatus = {
          requestedModel: reqModel, resolvedModelId: reqModel, confirmedModel: verdict.confirmedModel, modelApplied: !verdict.mismatch,
          modelConfirmed: verdict.runtimeVerified, modelMismatch: verdict.mismatch, modelUnconfirmed: verdict.unconfirmed,
          modelEvidenceSource: verdict.evidenceSource ?? 'codex_rollout', modelEvidenceAt: verdict.evidenceAt,
          runtimeModelConfirmed: verdict.runtimeVerified, runtimeConfirmedModel: verdict.confirmedModel,
          requestedReasoningEffort: reqEffort, confirmedReasoningEffort: verdict.confirmedReasoningEffort ?? null,
          reasoningConfirmed: verdict.reasoningConfirmed ?? !reqEffort, reasoningMismatch: verdict.reasoningMismatch ?? false,
          reasoningEvidenceSource: verdict.confirmedReasoningEffort ? 'codex_rollout' : null,
          warning: verdict.ok ? null : (verdict.reason ?? 'Codex 实际推理模型或档位未确认'),
        }
        ctx.onModelStatusChange?.(this.modelStatus)
        if (!verdict.ok) throw new Error(this.modelStatus.warning || 'Codex 实际推理模型或档位不匹配')
      } else if (reqModel || reqEffort) {
        const fallbackCfgSource = this.configEvidenceSource ?? (this.modelStatus?.modelEvidenceSource === 'codex_rollout' ? 'codex_thread_start' : (this.modelStatus?.modelEvidenceSource ?? null))
        this.modelStatus = {
          ...(this.modelStatus ?? { requestedModel: reqModel, resolvedModelId: reqModel, confirmedModel: null, modelApplied: false, modelConfirmed: false, modelMismatch: false, requestedReasoningEffort: reqEffort, confirmedReasoningEffort: null, reasoningConfirmed: !reqEffort, reasoningMismatch: false, warning: null }),
          modelUnconfirmed: true, runtimeModelConfirmed: false, runtimeConfirmedModel: null, modelEvidenceSource: fallbackCfgSource, modelEvidenceAt: null,
          reasoningEvidenceSource: this.modelStatus?.reasoningEvidenceSource === 'codex_rollout' ? (this.modelStatus?.confirmedReasoningEffort ? 'codex_thread_start' : null) : (this.modelStatus?.reasoningEvidenceSource ?? null),
          warning: 'model_unconfirmed: 当前回合缺少实际推理记录，未沿用上轮运行时证明',
        }
        ctx.onModelStatusChange?.(this.modelStatus)
      }
      return { reply: text || '已完成处理。', hostSessionId: threadId, modelStatus: this.modelStatus }
    } catch (error) {
      await this.terminate('turn_error')
      throw error
    } finally {
      if (timer) clearTimeout(timer)
      this.turnResolve = null
      this.turnReject = null
      this.activeCtx = null
    }
  }

  async terminate(_reason?: string): Promise<void> {
    const ws = this.ws
    this.ws = null
    if (ws) { try { ws.close() } catch {} }
    const child = this.child
    const pgid = this.pgid
    this.child = null
    this.pgid = null
    this.hostSessionId = null
    this.configEvidenceSource = null
    this.replyText = ''
    this.rejectAll('常驻 Router 会话已终止')
    if (child && !child.killed) {
      try { child.stdin?.end() } catch {}
    }
    if (pgid && pgid > 0) {
      await terminateProcessGroup(pgid, { stopGraceMs: this.stopGraceMs })
    }
    if (this.socketPath) {
      const sock = this.socketPath
      this.socketPath = null
      if (existsSync(sock)) { try { unlinkSync(sock) } catch {} }
    }
  }
}
