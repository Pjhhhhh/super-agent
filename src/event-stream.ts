/** @author Pjh 短路径 events.sock 只读事件流：连接即下发 snapshot，其后广播单调 seq 的 JSONL 增量帧。 */
import { chmodSync, existsSync, unlinkSync } from 'node:fs'
import { connect, createServer, type Server, type Socket } from 'node:net'

export const STREAM_EVENT_TYPES = [
  'ticket.submitted',
  'ticket.followed',
  'ticket.controlled',
  'attention.resolved',
  'worker.progress',
  'worker.attention',
  'worker.report',
  'worker.usage',
  'policy.updated',
  'router.updated',
  'event.ingested',
  'watchdog.tick',
  'dispatch.tick',
] as const
export type StreamEventType = (typeof STREAM_EVENT_TYPES)[number]

export interface StreamSnapshotFrame {
  readonly type: 'snapshot'
  readonly seq: number
  readonly data: unknown
}

export interface StreamDeltaFrame {
  readonly type: StreamEventType
  readonly seq: number
  readonly at: string
  readonly data: unknown
}

export type StreamFrame = StreamSnapshotFrame | StreamDeltaFrame

export interface EventStreamServerOptions {
  readonly socketPath: string
  readonly snapshotProvider: () => unknown
  readonly clock?: () => string
  readonly maxBufferedBytes?: number
}

const DEFAULT_MAX_BUFFERED_BYTES = 1024 * 1024

function probeSocketAlive(socketPath: string): Promise<boolean> {
  return new Promise(resolve => {
    const probe = connect(socketPath)
    probe.once('connect', () => {
      probe.destroy()
      resolve(true)
    })
    probe.once('error', () => resolve(false))
  })
}

/** 仅服务端单向写出；客户端上行字节一律丢弃，保证观察者只读。 */
export class EventStreamServer {
  readonly socketPath: string
  private readonly snapshotProvider: () => unknown
  private readonly clock: () => string
  private readonly maxBufferedBytes: number
  private readonly clients = new Set<Socket>()
  private server: Server | null = null
  private seqCounter = 0

  constructor(options: EventStreamServerOptions) {
    this.socketPath = options.socketPath
    this.snapshotProvider = options.snapshotProvider
    this.clock = options.clock ?? (() => new Date().toISOString())
    this.maxBufferedBytes = options.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED_BYTES
  }

  get seq(): number { return this.seqCounter }
  get clientCount(): number { return this.clients.size }

  advanceSeq(): number {
    if (!this.server) return this.seqCounter
    return ++this.seqCounter
  }

  async start(): Promise<void> {
    if (this.server) return
    if (existsSync(this.socketPath)) {
      if (await probeSocketAlive(this.socketPath)) {
        throw new Error(`events.sock 已被其他进程占用: ${this.socketPath}`)
      }
      unlinkSync(this.socketPath)
    }
    const server = createServer(socket => this.accept(socket))
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(this.socketPath, () => {
        server.off('error', reject)
        resolve()
      })
    })
    chmodSync(this.socketPath, 0o600)
    server.on('error', () => {})
    this.server = server
  }

  async stop(): Promise<void> {
    const server = this.server
    if (!server) return
    this.server = null
    for (const client of this.clients) client.destroy()
    this.clients.clear()
    await new Promise<void>(resolve => server.close(() => resolve()))
    if (existsSync(this.socketPath)) unlinkSync(this.socketPath)
  }

  publish(type: StreamEventType, data: unknown): StreamDeltaFrame | null {
    if (!this.server) return null
    const frame: StreamDeltaFrame = { type, seq: ++this.seqCounter, at: this.clock(), data }
    this.broadcast(`${JSON.stringify(frame)}\n`)
    return frame
  }

  private accept(socket: Socket): void {
    this.clients.add(socket)
    const drop = () => {
      this.clients.delete(socket)
      socket.destroy()
    }
    socket.on('error', drop)
    socket.on('close', drop)
    socket.on('data', () => {})
    try {
      const frame: StreamSnapshotFrame = { type: 'snapshot', seq: this.seqCounter, data: this.snapshotProvider() }
      socket.write(`${JSON.stringify(frame)}\n`)
    } catch {
      drop()
    }
  }

  private broadcast(line: string): void {
    for (const client of [...this.clients]) {
      if (client.destroyed || !client.writable || client.writableLength > this.maxBufferedBytes) {
        this.clients.delete(client)
        client.destroy()
        continue
      }
      try {
        client.write(line)
      } catch {
        this.clients.delete(client)
        client.destroy()
      }
    }
  }
}
