/** @author Pjh */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { clearLine, createInterface, cursorTo } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { socketDisplay } from '../codex-inbox.ts'
import {
  NO_WORKSPACE_SCOPE,
  isNoWorkspace,
  parsePoolKey,
  poolSupportsNoWorkspace,
  type PoolKey,
} from '../contracts.ts'
import { formatInboxReceiptLines, listenInbox } from '../inbox.ts'
import { resolvePaths } from '../paths.ts'

export interface SurfaceWrapperContext {
  readonly parsed: {
    readonly flags: ReadonlyMap<string, string>
    readonly booleans: ReadonlySet<string>
    readonly positionals: readonly string[]
  }
  readonly homeOverride?: string
  readonly loadDaemonConnection: (
    homeOverride?: string,
  ) => { readonly port: number; readonly authToken: string } | null
}

export async function runInboxCommand(ctx: SurfaceWrapperContext): Promise<void> {
  const { parsed, homeOverride, loadDaemonConnection } = ctx
  const surface = parsePoolKey(parsed.flags.get('--surface'), 'surface')
  const clientSessionId = parsed.flags.get('--session')?.trim()
  if (!clientSessionId) throw new Error('inbox 需要 --session')
  const noWorkspace = parsed.booleans.has('--no-workspace')
  const rawWorkspace = parsed.flags.get('--workspace')
  if (noWorkspace && rawWorkspace !== undefined) {
    throw new Error('--no-workspace 与 --workspace 不能同时指定')
  }
  const workspace = noWorkspace || (rawWorkspace !== undefined && isNoWorkspace(rawWorkspace))
    ? NO_WORKSPACE_SCOPE
    : realpathSync(rawWorkspace ?? process.cwd())
  if (isNoWorkspace(workspace) && !poolSupportsNoWorkspace(surface)) {
    throw new Error(`入口 ${surface} 不支持无目录会话`)
  }
  const abort = new AbortController()
  const socket = parsed.flags.get('--codex-socket')
  if (socket && isNoWorkspace(workspace)) throw new Error('--codex-socket 不支持无目录会话')
  if (socket && surface !== 'codex-cli') throw new Error('--codex-socket 仅适用于受控 Codex 前台')
  if (socket) {
    const workerSock = resolvePaths({ homeDir: homeOverride }).codexSockPath
    const canonicalWorkerSock = existsSync(workerSock)
      ? realpathSync(workerSock)
      : existsSync(dirname(workerSock))
        ? resolve(realpathSync(dirname(workerSock)), basename(workerSock))
        : workerSock
    if (realpathSync(socket) === canonicalWorkerSock) {
      throw new Error('不能把 Worker 执行端当作前台')
    }
  }
  const stop = () => abort.abort()
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  const allowModelTurn = parsed.booleans.has('--allow-model-turn')
  try {
    await listenInbox({
      surface, clientSessionId, workspace, once: parsed.booleans.has('--once'), signal: abort.signal,
      connect: () => loadDaemonConnection(homeOverride),
      display: socket
        ? socketDisplay(socket, clientSessionId, workspace, abort.signal, { allowModelTurn })
        : items => new Promise((resolveWrite, rejectWrite) => {
            const rendered = formatInboxReceiptLines(items)
            process.stdout.write(`${rendered}\n`, error => error ? rejectWrite(error) : resolveWrite())
          }),
    })
  } finally {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
}

export async function runForegroundSurfaceWrapperCommand(
  command: 'agy' | 'codex',
  ctx: SurfaceWrapperContext,
): Promise<void> {
  const { parsed, homeOverride, loadDaemonConnection } = ctx
  const surface: PoolKey = command === 'agy' ? 'agy-cli' : 'codex-cli'
  const noWorkspace = parsed.booleans.has('--no-workspace')
  const rawWorkspace = parsed.flags.get('--workspace')
  if (noWorkspace && rawWorkspace !== undefined) {
    throw new Error('--no-workspace 与 --workspace 不能同时指定')
  }
  const workspace = noWorkspace || (rawWorkspace !== undefined && isNoWorkspace(rawWorkspace))
    ? NO_WORKSPACE_SCOPE
    : realpathSync(rawWorkspace ?? process.cwd())
  if (isNoWorkspace(workspace) && !poolSupportsNoWorkspace(surface)) {
    throw new Error(`入口 ${surface} 不支持无目录会话`)
  }
  const paths = resolvePaths({ homeDir: homeOverride })
  const cliSessionsPath = join(paths.homeDir, 'cli-sessions.json')
  const cliSessionKey = `${surface}\0${workspace}`
  const loadSavedSession = (): { clientSessionId: string; hostCreated: boolean } | undefined => {
    try {
      const parsedSessions = JSON.parse(readFileSync(cliSessionsPath, 'utf8')) as Record<string, unknown>
      const value = parsedSessions[cliSessionKey]
      if (typeof value === 'string' && value.trim()) {
        return { clientSessionId: value.trim(), hostCreated: true }
      }
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const rec = value as Record<string, unknown>
        const cid = typeof rec.clientSessionId === 'string' ? rec.clientSessionId.trim() : ''
        if (cid) return { clientSessionId: cid, hostCreated: rec.hostCreated === true }
      }
      return undefined
    } catch {
      return undefined
    }
  }
  const saveSessionState = (nextId: string, hostCreated: boolean): void => {
    try {
      let current: Record<string, unknown> = {}
      try {
        const parsedSessions = JSON.parse(readFileSync(cliSessionsPath, 'utf8')) as Record<string, unknown>
        for (const [k, v] of Object.entries(parsedSessions)) {
          if (typeof v === 'string' && v.trim()) current[k] = { clientSessionId: v.trim(), hostCreated: true }
          else if (v && typeof v === 'object' && !Array.isArray(v)) current[k] = v
        }
      } catch {}
      current[cliSessionKey] = { clientSessionId: nextId, hostCreated }
      mkdirSync(dirname(cliSessionsPath), { recursive: true, mode: 0o700 })
      const tmpPath = `${cliSessionsPath}.${process.pid}.${randomUUID()}.tmp`
      writeFileSync(tmpPath, `${JSON.stringify(current, null, 2)}\n`, { mode: 0o600 })
      chmodSync(tmpPath, 0o600)
      renameSync(tmpPath, cliSessionsPath)
    } catch {}
  }
  const explicitSession = parsed.flags.get('--session')?.trim()
  const restoredSession = explicitSession ? undefined : loadSavedSession()
  let sessionId = explicitSession || restoredSession?.clientSessionId || randomUUID()
  let lockedHostSession = Boolean(explicitSession || restoredSession?.hostCreated)
  const cwd = isNoWorkspace(workspace) ? process.cwd() : workspace
  const childEnv: NodeJS.ProcessEnv = { ...process.env }
  const codexHomeOverride = parsed.flags.get('--codex-home')?.trim()
  if (homeOverride) childEnv.SUPER_AGENT_HOME = resolve(homeOverride)
  childEnv.SA_WRAPPER_CLIENT_SESSION_ID = sessionId
  childEnv.SA_SURFACE = surface
  if (codexHomeOverride) {
    childEnv.CODEX_HOME = resolve(codexHomeOverride)
  } else if (command === 'codex' && homeOverride && !childEnv.CODEX_HOME?.trim()) {
    process.stderr.write(`[super-agent] 提示：已指定隔离 --home ${resolve(homeOverride)}，建议同时传 --codex-home 或设置 CODEX_HOME 以确保命中隔离 hooks.json。\n`)
  }
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: `${command}> `,
  })
  let closing = false
  let inboxAbort = new AbortController()
  let inboxLoop: Promise<void> = Promise.resolve()
  const writeLinePreserveInput = (text: string): Promise<void> => new Promise((resolveWrite, rejectWrite) => {
    if (process.stdout.isTTY) {
      clearLine(process.stdout, 0)
      cursorTo(process.stdout, 0)
    }
    process.stdout.write(`${text}\n`, error => {
      if (error) {
        rejectWrite(error)
        return
      }
      if (!closing) { try { rl.prompt(true) } catch {} }
      resolveWrite()
    })
  })
  const startInboxForSession = (targetSessionId: string) => {
    if (closing) return
    inboxAbort.abort()
    const controller = new AbortController()
    inboxAbort = controller
    inboxLoop = listenInbox({
      surface,
      clientSessionId: targetSessionId,
      workspace,
      once: false,
      signal: controller.signal,
      connect: () => loadDaemonConnection(homeOverride),
      display: async items => {
        await writeLinePreserveInput(formatInboxReceiptLines(items))
        return { kind: 'stdout_sink', at: new Date().toISOString() }
      },
    }).catch(error => {
      if (!controller.signal.aborted) {
        process.stderr.write(`[super-agent] inbox 监听异常退出: ${error instanceof Error ? error.message : String(error)}\n`)
      }
    })
  }
  const hookScriptPath = fileURLToPath(new URL('../../bin/auto-route-hook.mjs', import.meta.url))
  const runHookPreflight = (line: string): Promise<{ intercepted: boolean; reply: string }> => new Promise(resolveHook => {
    const hookArgs = [
      hookScriptPath,
      '--host',
      command,
      '--surface',
      surface,
      '--event',
      command === 'agy' ? 'PreInvocation' : 'UserPromptSubmit',
      ...(homeOverride ? ['--home', resolve(homeOverride)] : []),
    ]
    const payload = command === 'agy'
      ? {
          conversationId: sessionId,
          invocationNum: 0,
          lastUserInput: line,
          workspacePaths: isNoWorkspace(workspace) ? [] : [workspace],
        }
      : {
          session_id: sessionId,
          prompt: line,
          cwd,
        }
    const child = spawn(process.execPath, hookArgs, { cwd, env: childEnv, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let settled = false
    const finish = (result: { intercepted: boolean; reply: string }) => {
      if (settled) return
      settled = true
      resolveHook(result)
    }
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout += String(chunk) })
    child.once('error', () => finish({ intercepted: false, reply: '' }))
    const timer = setTimeout(() => {
      child.kill('SIGTERM')
      finish({ intercepted: false, reply: '' })
    }, 32_000)
    timer.unref?.()
    child.once('close', code => {
      clearTimeout(timer)
      if (code !== 0) {
        finish({ intercepted: false, reply: '' })
        return
      }
      try {
        const parsedOut = JSON.parse(stdout.trim() || '{}') as Record<string, unknown>
        const isTerminated = parsedOut.terminationBehavior === 'terminate' || parsedOut.decision === 'block'
        if (!isTerminated) {
          finish({ intercepted: false, reply: '' })
          return
        }
        let reply = ''
        if (typeof parsedOut.reason === 'string' && parsedOut.reason.trim()) {
          reply = parsedOut.reason.trim()
        }
        const steps = Array.isArray(parsedOut.injectSteps) ? parsedOut.injectSteps : []
        for (const rawStep of steps) {
          if (!rawStep || typeof rawStep !== 'object') continue
          const step = rawStep as Record<string, unknown>
          const errObj = step.errorMessage as Record<string, unknown> | undefined
          if (typeof errObj?.userMessage === 'string' && errObj.userMessage.trim()) {
            reply = errObj.userMessage.trim()
            break
          }
          const sysObj = step.systemMessage as Record<string, unknown> | undefined
          const meta = sysObj?.metadata as Record<string, unknown> | undefined
          if (typeof meta?.user_markdown === 'string' && meta.user_markdown.trim()) {
            reply = meta.user_markdown.trim()
            break
          }
          if (typeof sysObj?.systemMessage === 'string' && sysObj.systemMessage.trim()) {
            reply = sysObj.systemMessage.trim()
            break
          }
        }
        finish({ intercepted: true, reply })
      } catch {
        finish({ intercepted: false, reply: '' })
      }
    })
    child.stdin.on('error', () => {})
    child.stdin.end(JSON.stringify(payload))
  })
  const runHostTurn = async (line: string): Promise<{ reply: string; nextSessionId?: string; bindCurrentSession?: boolean }> => {
    const preflight = await runHookPreflight(line)
    if (preflight.intercepted) {
      return { reply: preflight.reply, bindCurrentSession: true }
    }
    return await new Promise((resolveTurn, rejectTurn) => {
      const bin = command === 'agy'
        ? (process.env.SA_AGY_BIN?.trim() || 'agy')
        : (process.env.SA_CODEX_BIN?.trim() || 'codex')
      const args = command === 'agy'
        ? [
            '--no-server',
            ...(lockedHostSession ? ['--conversation', sessionId] : []),
            '-p',
            line,
            '--output-format',
            'json',
          ]
        : [
            'exec',
            ...(lockedHostSession ? ['resume', sessionId] : []),
            '--json',
            '--skip-git-repo-check',
            line,
          ]
      const child = spawn(bin, args, { cwd, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] })
      let stdout = ''
      let stderr = ''
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stdout.on('data', chunk => { stdout += String(chunk) })
      child.stderr.on('data', chunk => { stderr += String(chunk) })
      child.once('error', rejectTurn)
      child.once('close', code => {
        let nextSessionId: string | undefined
        let reply = ''
        if (command === 'agy') {
          try {
            const parsedJson = JSON.parse(stdout.trim()) as Record<string, unknown>
            const cid = parsedJson.conversation_id ?? parsedJson.conversationId ?? parsedJson.sessionId
            if (typeof cid === 'string' && cid.trim()) nextSessionId = cid.trim()
            const textCandidate = parsedJson.response ?? parsedJson.result ?? parsedJson.message ?? parsedJson.text
            reply = typeof textCandidate === 'string' ? textCandidate.trim() : stdout.trim()
          } catch {
            reply = stdout.trim()
          }
          if (!reply && stderr.trim()) {
            const agyErrMatch = /AGY_ERROR:\s*(\{[^\n]*\})/.exec(stderr)
            if (agyErrMatch) {
              try {
                const errParsed = JSON.parse(agyErrMatch[1]!) as Record<string, unknown>
                if (typeof errParsed.short_error === 'string' && errParsed.short_error.trim()) {
                  reply = errParsed.short_error.trim()
                }
              } catch {}
            }
          }
        } else {
          const messages: string[] = []
          for (const rawLine of stdout.split('\n')) {
            const trimmed = rawLine.trim()
            if (!trimmed) continue
            try {
              const ev = JSON.parse(trimmed) as Record<string, unknown>
              if (ev.type === 'thread.started' && typeof ev.thread_id === 'string' && ev.thread_id.trim()) {
                nextSessionId = ev.thread_id.trim()
              }
              const item = ev.item as Record<string, unknown> | undefined
              if (ev.type === 'item.completed' && item?.type === 'agent_message' && typeof item.text === 'string' && item.text.trim()) {
                messages.push(item.text.trim())
              }
            } catch {}
          }
          reply = messages.join('\n').trim() || stdout.trim()
        }
        if (code !== 0 && !reply) {
          rejectTurn(new Error(stderr.trim() || `${bin} 退出码 ${String(code)}`))
          return
        }
        resolveTurn({ reply: reply || stderr.trim(), ...(nextSessionId ? { nextSessionId } : {}) })
      })
    })
  }
  startInboxForSession(sessionId)
  let turnQueue: Promise<void> = Promise.resolve()
  const stopAll = () => {
    if (closing) return
    closing = true
    inboxAbort.abort()
    rl.close()
  }
  process.once('SIGINT', stopAll)
  process.once('SIGTERM', stopAll)
  rl.prompt()
  await new Promise<void>(resolveClosed => {
    rl.on('line', rawLine => {
      const line = rawLine.trim()
      if (!line) {
        if (!closing) rl.prompt()
        return
      }
      if (line === '/exit' || line === '/quit') {
        rl.pause()
        turnQueue = turnQueue.then(() => { stopAll() })
        return
      }
      turnQueue = turnQueue.then(async () => {
        try {
          const res = await runHostTurn(line)
          if (res.nextSessionId && (!lockedHostSession || res.nextSessionId !== sessionId)) {
            sessionId = res.nextSessionId
            childEnv.SA_WRAPPER_CLIENT_SESSION_ID = sessionId
            lockedHostSession = true
            saveSessionState(sessionId, true)
            startInboxForSession(sessionId)
          } else if (res.bindCurrentSession) {
            saveSessionState(sessionId, lockedHostSession)
          }
          if (res.reply) {
            await writeLinePreserveInput(res.reply)
          } else if (!closing) {
            rl.prompt(true)
          }
        } catch (error) {
          await writeLinePreserveInput(`[error] ${error instanceof Error ? error.message : String(error)}`).catch(() => {})
        }
      })
    })
    rl.once('close', () => {
      void turnQueue.catch(() => {}).finally(() => {
        closing = true
        inboxAbort.abort()
        resolveClosed()
      })
    })
  })
  await turnQueue.catch(() => {})
  await inboxLoop.catch(() => {})
  process.off('SIGINT', stopAll)
  process.off('SIGTERM', stopAll)
  process.stdin.pause()
  process.stdin.unref?.()
  if (!process.stdin.destroyed) process.stdin.destroy()
}
