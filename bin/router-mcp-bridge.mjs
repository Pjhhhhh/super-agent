#!/usr/bin/env node
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const VALID_SURFACES = new Set(['agy-app', 'agy-cli', 'codex-cli'])

function parseCliArgs(argv) {
  let surface = ''
  let homeDir = ''
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--surface' && argv[i + 1]) {
      surface = argv[++i].trim()
    } else if (arg.startsWith('--surface=')) {
      surface = arg.slice('--surface='.length).trim()
    } else if (arg === '--home' && argv[i + 1]) {
      homeDir = argv[++i].trim()
    } else if (arg.startsWith('--home=')) {
      homeDir = arg.slice('--home='.length).trim()
    }
  }
  return { surface, homeDir }
}

function detectExplicitSurface(explicit) {
  if (explicit) {
    if (!VALID_SURFACES.has(explicit)) {
      throw new Error(`无效 --surface: ${explicit}`)
    }
    return explicit
  }
  if (process.env.CODEX_THREAD_ID?.trim() || process.env.CODEX_SANDBOX?.trim()) return 'codex-cli'
  if (process.env.ANTIGRAVITY_LS_ADDRESS?.trim() && !process.env.TERM_PROGRAM?.trim()) return 'agy-app'
  return ''
}

let cachedTarget = null

function invalidateDaemonTargetCache() {
  cachedTarget = null
}

function readDaemonTarget(homeDir) {
  const daemonPath = join(homeDir, 'daemon.json')
  const tokenPath = join(homeDir, 'auth.token')
  const daemonStat = statSync(daemonPath)
  const tokenStat = statSync(tokenPath)
  if (
    cachedTarget
    && cachedTarget.homeDir === homeDir
    && cachedTarget.daemonMtimeMs === daemonStat.mtimeMs
    && cachedTarget.tokenMtimeMs === tokenStat.mtimeMs
  ) {
    return cachedTarget.target
  }
  const daemonRaw = JSON.parse(readFileSync(daemonPath, 'utf8'))
  const port = Number(daemonRaw?.port)
  if (!Number.isSafeInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`daemon.json 端口无效: ${String(daemonRaw?.port ?? '')}`)
  }
  const authToken = readFileSync(tokenPath, 'utf8').trim()
  if (!authToken) {
    throw new Error('auth.token 为空')
  }
  const target = {
    mcpUrl: `http://127.0.0.1:${port}/mcp`,
    authToken,
  }
  cachedTarget = {
    homeDir,
    daemonMtimeMs: daemonStat.mtimeMs,
    tokenMtimeMs: tokenStat.mtimeMs,
    target,
  }
  return target
}

const opts = parseCliArgs(process.argv.slice(2))
const homeDir = opts.homeDir || process.env.SUPER_AGENT_HOME?.trim() || join(homedir(), '.local', 'state', 'super-agent')
const fixedSurface = detectExplicitSurface(opts.surface)
const fixedClientSession = process.env.ANTIGRAVITY_CONVERSATION_ID?.trim()
  || process.env.CODEX_THREAD_ID?.trim()
  || ''
const isMultiplexed = !fixedClientSession

let sessionId = null
let hasInitializedOnce = false
let lastInitParams = {}
let initPromise = null
const inFlight = new Map()
let closing = false

function buildInitHeaders(authToken) {
  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${authToken}`,
  }
  if (fixedSurface) {
    headers['x-super-agent-surface'] = fixedSurface
  }
  if (fixedClientSession) {
    headers['x-super-agent-client-session'] = fixedClientSession
  }
  if (isMultiplexed) {
    headers['x-super-agent-multiplexed'] = '1'
  }
  try {
    const cwd = realpathSync(process.cwd())
    let homeReal = ''
    try { homeReal = realpathSync(homedir()) } catch {}
    const skipWorkspaceHeader = /^\/+$/.test(cwd) || (isMultiplexed && Boolean(homeReal) && cwd === homeReal)
    if (!skipWorkspaceHeader) {
      if (/^[\x20-\x7e]+$/.test(cwd)) headers['x-super-agent-workspace'] = cwd
      else headers['x-super-agent-workspace-encoded'] = encodeURIComponent(cwd)
    }
  } catch {
    throw new Error('无法确认 MCP 工作目录')
  }
  const lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS?.trim()
  const lsCsrf = process.env.ANTIGRAVITY_CSRF_TOKEN?.trim()
  const lsProject = process.env.ANTIGRAVITY_PROJECT_ID?.trim()
  if (lsAddress && lsCsrf) {
    headers['x-antigravity-ls-address'] = lsAddress
    headers['x-antigravity-csrf-token'] = lsCsrf
    if (lsProject) headers['x-antigravity-project-id'] = lsProject
  }
  return headers
}

async function openSession(target, initRpc, forceReopen = false) {
  if (sessionId && !forceReopen) return null
  if (initPromise && !forceReopen) return initPromise
  const isReconnect = !initRpc && hasInitializedOnce
  const run = (async () => {
    const initPayload = initRpc ?? { jsonrpc: '2.0', id: 0, method: 'initialize', params: lastInitParams }
    const res = await fetch(target.mcpUrl, {
      method: 'POST',
      headers: buildInitHeaders(target.authToken),
      body: JSON.stringify(initPayload),
    })
    const text = await res.text()
    if (!res.ok) {
      throw new Error(`Router HTTP ${res.status}: ${text}`)
    }
    sessionId = res.headers.get('mcp-session-id') || sessionId
    hasInitializedOnce = true
    if (isReconnect && !closing) {
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })}\n`)
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/resources/list_changed' })}\n`)
    }
    return text
  })()
  initPromise = run
  try {
    return await run
  } finally {
    if (initPromise === run) initPromise = null
  }
}

async function sendRpcWithReconnect(target, rpc, signal) {
  if (!sessionId) {
    await openSession(target)
  }
  const doPost = () => fetch(target.mcpUrl, {
    method: 'POST',
    signal,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${target.authToken}`,
      ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
    },
    body: JSON.stringify(rpc),
  })
  const usedSessionId = sessionId
  let res = await doPost()
  if (res.status === 404) {
    if (sessionId === usedSessionId) {
      sessionId = null
    }
    await openSession(target, undefined, false)
    res = await doPost()
  }
  return res
}

function writeError(id, message) {
  process.stdout.write(`${JSON.stringify({
    jsonrpc: '2.0',
    id,
    error: { code: -32000, message },
  })}\n`)
}

async function forwardLine(rawLine) {
  if (closing) return
  const trimmed = rawLine.trim()
  if (!trimmed) return
  let rpc
  try {
    rpc = JSON.parse(trimmed)
  } catch {
    return
  }
  if (!rpc || typeof rpc !== 'object') return
  if (rpc.method === 'notifications/cancelled') {
    const cancelId = rpc.params?.requestId
    if (cancelId !== undefined && cancelId !== null) {
      inFlight.get(cancelId)?.abort()
    }
    return
  }

  const hasId = Object.prototype.hasOwnProperty.call(rpc, 'id')
  const controller = new AbortController()
  if (hasId) {
    inFlight.set(rpc.id, controller)
  }
  try {
    const retryDelaysMs = [200, 500, 1000]
    const isTransientRestartError = err => {
      if (!err) return false
      if (err.name === 'AbortError') return false
      const msg = String(err.message || err)
      const code = err.code || err.cause?.code || ''
      return code === 'ECONNREFUSED'
        || code === 'ENOENT'
        || code === 'ECONNRESET'
        || /ECONNREFUSED|ENOENT|ECONNRESET|daemon\.json|fetch failed|未运行/i.test(msg)
    }
    const readTargetWithRetry = async () => {
      let lastErr
      for (let i = 0; i <= retryDelaysMs.length; i++) {
        try {
          return readDaemonTarget(homeDir)
        } catch (err) {
          lastErr = err
          if (i >= retryDelaysMs.length || !isTransientRestartError(err) || closing) throw err
          await new Promise(r => setTimeout(r, retryDelaysMs[i]))
        }
      }
      throw lastErr
    }
    let target = await readTargetWithRetry()
    if (rpc.method === 'initialize') {
      lastInitParams = rpc.params ?? {}
      let text
      let lastErr
      for (let i = 0; i <= retryDelaysMs.length; i++) {
        try {
          text = await openSession(target, rpc, true)
          lastErr = null
          break
        } catch (err) {
          lastErr = err
          if (i >= retryDelaysMs.length || !isTransientRestartError(err) || closing) break
          invalidateDaemonTargetCache()
          await new Promise(r => setTimeout(r, retryDelaysMs[i]))
          try { target = await readTargetWithRetry() } catch (readErr) { lastErr = readErr; break }
        }
      }
      if (lastErr) throw lastErr
      if (hasId && !closing) {
        const normalized = text && text.trim()
          ? JSON.stringify(JSON.parse(text))
          : JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: {} })
        process.stdout.write(`${normalized}\n`)
      }
      return
    }
    let res
    let lastSendErr
    for (let i = 0; i <= retryDelaysMs.length; i++) {
      try {
        res = await sendRpcWithReconnect(target, rpc, controller.signal)
        lastSendErr = null
        break
      } catch (err) {
        lastSendErr = err
        if (err && err.name === 'AbortError') throw err
        if (i >= retryDelaysMs.length || !isTransientRestartError(err) || closing) break
        invalidateDaemonTargetCache()
        await new Promise(r => setTimeout(r, retryDelaysMs[i]))
        try { target = await readTargetWithRetry() } catch (readErr) { lastSendErr = readErr; break }
      }
    }
    if (lastSendErr) throw lastSendErr
    if (res.status === 401) {
      invalidateDaemonTargetCache()
      target = await readTargetWithRetry()
      res = await sendRpcWithReconnect(target, rpc, controller.signal)
    }
    const text = await res.text()
    if (!hasId || closing) return
    if (!res.ok) {
      writeError(rpc.id, `Router HTTP ${res.status}: ${text}`)
      return
    }
    const normalized = text.trim() ? JSON.stringify(JSON.parse(text)) : JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: {} })
    process.stdout.write(`${normalized}\n`)
  } catch (error) {
    if (!hasId || closing) return
    if (error && error.name === 'AbortError') {
      writeError(rpc.id, '请求已取消')
      return
    }
    writeError(rpc.id, error instanceof Error ? error.message : String(error))
  } finally {
    if (hasId) {
      inFlight.delete(rpc.id)
    }
  }
}

const activeTasks = new Set()
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', line => {
  const task = forwardLine(line).finally(() => {
    activeTasks.delete(task)
  })
  activeTasks.add(task)
})
rl.on('close', () => {
  closing = true
  for (const controller of inFlight.values()) {
    try { controller.abort() } catch {}
  }
  inFlight.clear()
  void (async () => {
    await Promise.race([
      Promise.allSettled([...activeTasks]),
      new Promise(resolve => setTimeout(resolve, 300)),
    ])
    if (sessionId) {
      try {
        const target = readDaemonTarget(homeDir)
        await fetch(target.mcpUrl, {
          method: 'DELETE',
          signal: AbortSignal.timeout(800),
          headers: {
            Authorization: `Bearer ${target.authToken}`,
            'Mcp-Session-Id': sessionId,
          },
        })
      } catch {}
    }
    process.exit(0)
  })()
})
