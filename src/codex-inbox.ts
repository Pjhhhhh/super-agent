import { lstatSync, realpathSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import WebSocket from 'ws'
import { codexInboxDisplay, type CodexForeground } from './inbox.ts'

export function socketDisplay(
  socketPath: string,
  threadId: string,
  workspace: string,
  signal: AbortSignal,
  options?: { readonly allowModelTurn?: boolean },
) {
  if (!isAbsolute(socketPath) || realpathSync(socketPath) !== socketPath || socketPath.includes(':')) {
    throw new Error('请使用前台专用 Unix socket 的绝对实际路径')
  }
  const original = lstatSync(socketPath)
  if (!original.isSocket() || original.uid !== process.getuid?.()) throw new Error('需要当前用户持有的前台 socket')
  return async (items: Parameters<ReturnType<typeof codexInboxDisplay>>[0]) => {
    const current = lstatSync(socketPath)
    if (!current.isSocket() || current.ino !== original.ino || current.dev !== original.dev ||
        current.birthtimeMs !== original.birthtimeMs) throw new Error('前台 socket 已变化，需重新绑定')
    const ws = new WebSocket('ws+unix://' + socketPath + ':/', { handshakeTimeout: 3000 })
    const opened = Promise.withResolvers<void>()
    const lifetime = AbortSignal.any([signal, AbortSignal.timeout(100_000)])
    const close = () => ws.terminate()
    lifetime.addEventListener('abort', close, { once: true })
    let seq = 0
    let active: { id: number; resolve: (value: unknown) => void; reject: (e: Error) => void } | undefined
    const fail = () => {
      const error = new Error('前台连接已断开，回执保留供核对')
      opened.reject(error)
      active?.reject(error)
    }
    ws.once('error', fail)
    ws.once('close', fail)
    ws.once('open', () => opened.resolve())
    ws.on('message', raw => {
      let event: { method?: unknown; id?: unknown; error?: unknown; result?: unknown }
      try { event = JSON.parse(raw.toString()) } catch { close(); return }
      if (!active || event?.method || event?.id !== active.id) return
      if (event.error) active.reject(new Error('前台拒绝请求，回执保留供核对'))
      else active.resolve(event.result)
      active = undefined
    })
    const request: CodexForeground['request'] = async <T>(method: string, params: object) => {
      if (ws.readyState !== WebSocket.OPEN || active) throw new Error('前台连接不可用')
      return new Promise<T>((resolve, reject) => {
        active = { id: ++seq, resolve: data => resolve(data as T), reject }
        ws.send(JSON.stringify({ id: seq, method, params }))
      })
    }
    try {
      await opened.promise
      await request('initialize', { clientInfo: { name: 'super-agent-inbox', version: '1.0.0' } })
      ws.send(JSON.stringify({ method: 'initialized' }))
      const display = codexInboxDisplay({
        request,
        async waitForCompletion(id, turnId) {
          // A second connection might not receive another client's notifications.
          let wait = 80
          while (!lifetime.aborted) {
            const result = await request<{thread: {id: string; turns: {id: string; status: string}[]}}>(
              'thread/read', { threadId: id, includeTurns: true })
            const turn = result.thread.turns.find(row => row.id === turnId)
            if (result.thread.id !== id) throw new Error('回报线程不匹配')
            if (turn && turn.status !== 'inProgress') return
            await sleep(wait, undefined, { signal: lifetime })
            wait = Math.min(wait * 2, 1500)
          }
          throw new Error('回报等待已结束')
        },
      }, threadId, workspace, options)
      return await display(items)
    } finally {
      lifetime.removeEventListener('abort', close)
      ws.close()
    }
  }
}
