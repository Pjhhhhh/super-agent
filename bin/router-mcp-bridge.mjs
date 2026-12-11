#!/usr/bin/env node
import { readFileSync } from 'node:fs'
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

function detectSurface(explicit) {
  if (explicit) {
    if (!VALID_SURFACES.has(explicit)) {
      throw new Error(`无效 --surface: ${explicit}`)
    }
    return explicit
  }
  if (process.env.ANTIGRAVITY_LS_ADDRESS?.trim()) return 'agy-app'
  if (process.env.CODEX_THREAD_ID?.trim() || process.env.CODEX_SANDBOX?.trim()) return 'codex-cli'
  return 'agy-cli'
}

function readDaemonTarget(homeDir) {
  const daemonRaw = JSON.parse(readFileSync(join(homeDir, 'daemon.json'), 'utf8'))
  const port = Number(daemonRaw?.port)
  if (!Number.isSafeInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`daemon.json 端口无效: ${String(daemonRaw?.port ?? '')}`)
  }
  const authToken = readFileSync(join(homeDir, 'auth.token'), 'utf8').trim()
  if (!authToken) {
    throw new Error('auth.token 为空')
  }
  return {
    mcpUrl: `http://127.0.0.1:${port}/mcp`,
    authToken,
  }
}

const opts = parseCliArgs(process.argv.slice(2))
const homeDir = opts.homeDir || process.env.SUPER_AGENT_HOME?.trim() || join(homedir(), '.local', 'state', 'super-agent')
const surface = detectSurface(opts.surface)
const clientSession = process.env.ANTIGRAVITY_CONVERSATION_ID?.trim()
  || process.env.CODEX_THREAD_ID?.trim()
  || `bridge-${process.pid}`

let sessionId = null
let lastInitParams = {}

function buildInitHeaders(authToken) {
  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${authToken}`,
    'x-super-agent-surface': surface,
    'x-super-agent-client-session': clientSession,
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

async function openSession(target, initRpc) {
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
  return text
}

async function sendRpcWithReconnect(target, rpc) {
  if (!sessionId) {
    await openSession(target)
  }
  const doPost = () => fetch(target.mcpUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${target.authToken}`,
      ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
    },
    body: JSON.stringify(rpc),
  })
  let res = await doPost()
  if (res.status === 404) {
    sessionId = null
    await openSession(target)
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
  const trimmed = rawLine.trim()
  if (!trimmed) return
  let rpc
  try {
    rpc = JSON.parse(trimmed)
  } catch {
    return
  }
  const hasId = rpc !== null && typeof rpc === 'object' && Object.prototype.hasOwnProperty.call(rpc, 'id')
  try {
    const target = readDaemonTarget(homeDir)
    if (rpc.method === 'initialize') {
      lastInitParams = rpc.params ?? {}
      const text = await openSession(target, rpc)
      if (hasId) {
        const normalized = text.trim() ? JSON.stringify(JSON.parse(text)) : JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: {} })
        process.stdout.write(`${normalized}\n`)
      }
      return
    }
    const res = await sendRpcWithReconnect(target, rpc)
    const text = await res.text()
    if (!hasId) return
    if (!res.ok) {
      writeError(rpc.id, `Router HTTP ${res.status}: ${text}`)
      return
    }
    const normalized = text.trim() ? JSON.stringify(JSON.parse(text)) : JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: {} })
    process.stdout.write(`${normalized}\n`)
  } catch (error) {
    if (!hasId) return
    writeError(rpc.id, error instanceof Error ? error.message : String(error))
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
let chain = Promise.resolve()
rl.on('line', line => {
  chain = chain.then(() => forwardLine(line))
})
rl.on('close', () => {
  void chain
    .then(async () => {
      if (!sessionId) return
      try {
        const target = readDaemonTarget(homeDir)
        await fetch(target.mcpUrl, {
          method: 'DELETE',
          headers: {
            Authorization: `Bearer ${target.authToken}`,
            'Mcp-Session-Id': sessionId,
          },
        })
      } catch {}
    })
    .finally(() => process.exit(0))
})
