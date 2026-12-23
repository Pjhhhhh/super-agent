import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

interface JsonRpcMessage {
  readonly id?: string | number | null
  readonly [key: string]: unknown
}

function assertLoopbackUrl(rawUrl: string): string {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error(`SA_WORKER_MCP_URL 格式无效: ${rawUrl}`)
  }
  const host = parsed.hostname.toLowerCase()
  const ok = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !ok) {
    throw new Error(`SA_WORKER_MCP_URL 仅允许本机环回地址: ${rawUrl}`)
  }
  return parsed.toString()
}

export function runWorkerMcpBridge(): void {
  const workerMcpUrl = assertLoopbackUrl(process.env.SA_WORKER_MCP_URL || '')
  const tokenPath = (process.env.SA_WORKER_TOKEN_PATH || '').trim()
  if (!tokenPath) {
    throw new Error('缺少 SA_WORKER_TOKEN_PATH 环境变量')
  }

  const readWorkerToken = (): string => {
    const token = readFileSync(tokenPath, 'utf8').trim()
    if (!token) throw new Error(`Worker 令牌文件为空: ${tokenPath}`)
    return token
  }

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })

  const forwardLine = async (rawLine: string): Promise<void> => {
    const trimmed = rawLine.trim()
    if (!trimmed) return
    let rpc: unknown
    try {
      rpc = JSON.parse(trimmed)
    } catch {
      return
    }
    const rpcMsg: JsonRpcMessage | null = rpc !== null && typeof rpc === 'object' ? (rpc as JsonRpcMessage) : null
    const hasId = rpcMsg !== null && Object.hasOwn(rpcMsg, 'id')
    try {
      const res = await fetch(workerMcpUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${readWorkerToken()}`,
        },
        body: JSON.stringify(rpc),
      })
      if (!hasId || !rpcMsg) return
      const text = await res.text()
      if (!res.ok) {
        process.stdout.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id: rpcMsg.id,
            error: { code: -32000, message: `Worker HTTP ${res.status}: ${text}` },
          })}\n`,
        )
        return
      }
      const normalized = text.trim()
        ? JSON.stringify(JSON.parse(text))
        : JSON.stringify({ jsonrpc: '2.0', id: rpcMsg.id, result: {} })
      process.stdout.write(`${normalized}\n`)
    } catch (error) {
      if (!hasId || !rpcMsg) return
      process.stdout.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: rpcMsg.id,
          error: { code: -32000, message: error instanceof Error ? error.message : String(error) },
        })}\n`,
      )
    }
  }

  let chain = Promise.resolve()
  rl.on('line', line => {
    chain = chain.then(() => forwardLine(line))
  })
  rl.on('close', () => {
    void chain.finally(() => process.exit(0))
  })
}
