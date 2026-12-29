import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { resolvePaths } from '../src/paths.ts'
import { InMemoryExecutorAdapter } from './in-memory-adapter.ts'

async function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sa-agy-wakeup-')))
  try {
    return await run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function encodeProtoVarint(value: number): Buffer {
  const bytes: number[] = []
  let v = value
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80)
    v = Math.floor(v / 128)
  }
  bytes.push(v & 0x7f)
  return Buffer.from(bytes)
}

function encodeProtoBytesField(fieldNo: number, payload: Buffer): Buffer {
  return Buffer.concat([encodeProtoVarint(fieldNo * 8 + 2), encodeProtoVarint(payload.length), payload])
}

function encodeMockUserStepPayload(text: string): string {
  const userTextBuf = Buffer.from(text, 'utf8')
  const userInputMsg = encodeProtoBytesField(2, userTextBuf)
  const stepMsg = encodeProtoBytesField(19, userInputMsg)
  return stepMsg.toString('base64')
}

function formatAgyUserRequest(text: string, at = '2026-12-29T10:45:47+08:00'): string {
  return `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: ${at}.\n</ADDITIONAL_METADATA>`
}

function runHook(
  args: readonly string[],
  payload: Record<string, unknown>,
  envOverrides?: Record<string, string | undefined>,
): Promise<Record<string, unknown>> {
  return new Promise((resolveOut, reject) => {
    const childEnv: NodeJS.ProcessEnv = { ...process.env }
    delete childEnv.ANTIGRAVITY_LS_ADDRESS
    delete childEnv.ANTIGRAVITY_CSRF_TOKEN
    delete childEnv.SA_RESIDENT_ROUTER_SELF
    delete childEnv.SA_AGY_DAEMON_DIR
    if (envOverrides) {
      for (const [k, v] of Object.entries(envOverrides)) {
        if (v === undefined) delete childEnv[k]
        else childEnv[k] = v
      }
    }
    const child = spawn(process.execPath, [resolve('bin/auto-route-hook.mjs'), ...args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: childEnv,
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout += String(chunk) })
    child.stderr.on('data', chunk => { stderr += String(chunk) })
    child.once('error', reject)
    child.once('close', code => {
      if (code !== 0) {
        reject(new Error(`hook exit ${String(code)}: ${stderr}`))
        return
      }
      resolveOut(JSON.parse(stdout.trim() || '{}') as Record<string, unknown>)
    })
    child.stdin.end(JSON.stringify(payload))
  })
}

async function setupHarness(dir: string, sessionId: string, initialMode: 'auto-route' | 'passthrough' = 'auto-route') {
  const repo = join(dir, 'repo')
  const homeDir = join(dir, 'sa-home')
  const appData = join(dir, 'appdata')
  const logDir = join(appData, 'brain', sessionId, '.system_generated', 'logs')
  const msgDir = join(appData, 'brain', sessionId, '.system_generated', 'messages')
  const undelDir = join(msgDir, 'undelivered')
  const daemonDir = join(appData, 'daemon')
  mkdirSync(repo, { recursive: true })
  mkdirSync(homeDir, { recursive: true })
  mkdirSync(logDir, { recursive: true })
  mkdirSync(undelDir, { recursive: true })
  mkdirSync(daemonDir, { recursive: true })
  const transcriptPath = join(logDir, 'transcript.jsonl')

  const deletedMessages: Array<{ recipient?: string; messageId?: string }> = []
  const cancelCalls: Array<{ cascadeId?: string }> = []
  const mockLs = createServer((req, res) => {
    let body = ''
    req.setEncoding('utf8')
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json')
      const parsed = JSON.parse(body || '{}') as Record<string, unknown>
      if (req.url?.includes('DeleteAgentMessage')) {
        deletedMessages.push({
          recipient: typeof parsed.recipient === 'string' ? parsed.recipient : undefined,
          messageId: typeof parsed.messageId === 'string' ? parsed.messageId : undefined,
        })
        const mid = typeof parsed.messageId === 'string' ? parsed.messageId : ''
        const marker = join(undelDir, mid)
        if (mid && existsSync(marker)) {
          rmSync(marker, { force: true })
        }
        res.end('{}')
        return
      }
      if (req.url?.includes('CancelCascadeInvocation')) {
        cancelCalls.push({
          cascadeId: typeof parsed.cascadeId === 'string' ? parsed.cascadeId : undefined,
        })
        res.end('{}')
        return
      }
      res.statusCode = 404
      res.end('{}')
    })
  })
  await new Promise<void>(resolveListen => mockLs.listen(0, '127.0.0.1', resolveListen))
  const lsPort = (mockLs.address() as { port: number }).port
  writeFileSync(join(daemonDir, `hub_${lsPort}.json`), JSON.stringify({
    pid: process.pid,
    httpPort: lsPort,
    csrfToken: 'csrf-wakeup',
    subclientType: 'hub',
  }))

  const routerTexts: string[] = []
  const coord = new CoordinatorServer({
    paths: resolvePaths({ homeDir }),
    port: 0,
    adapters: { memory: new InMemoryExecutorAdapter() },
    residentRouterHandler: async input => {
      const txt = input.items.map(item => item.text).join('\n')
      routerTexts.push(txt)
      return { reply: `已处理:${txt}` }
    },
  })
  await coord.start()

  const setPolicyMode = (mode: 'auto-route' | 'passthrough') => {
    writeFileSync(join(homeDir, 'auto-route-policy.json'), JSON.stringify({
      version: mode === initialMode ? 2 : 3,
      defaultMode: 'passthrough',
      surfaces: { 'agy-app': mode, 'agy-cli': 'inherit', 'codex-cli': 'inherit' },
      updatedAt: new Date().toISOString(),
    }))
  }
  setPolicyMode(initialMode)

  const writeTranscriptRows = (rows: readonly Record<string, unknown>[]) => {
    writeFileSync(transcriptPath, `${rows.map(r => JSON.stringify(r)).join('\n')}\n`)
  }
  const writeUndeliveredMessage = (messageId: string, obj: Record<string, unknown>) => {
    writeFileSync(join(msgDir, `${messageId}.json`), JSON.stringify(obj))
    writeFileSync(join(undelDir, messageId), '')
  }
  const callHook = (payload: Record<string, unknown>) => runHook(
    ['--host', 'agy', '--surface', 'agy-app', '--event', 'PreInvocation', '--home', homeDir],
    {
      conversationId: sessionId,
      invocationNum: 0,
      transcriptPath,
      workspacePaths: [repo],
      ...payload,
    },
  )

  return {
    repo,
    homeDir,
    msgDir,
    undelDir,
    deletedMessages,
    cancelCalls,
    routerTexts,
    setPolicyMode,
    writeTranscriptRows,
    writeUndeliveredMessage,
    callHook,
    close: async () => {
      await coord.stop()
      await new Promise<void>(resolveClose => mockLs.close(() => resolveClose()))
    },
  }
}

test('agy-hook-wakeup: 用例 1 — 复现后台任务唤醒（STEP 2922）直接放行，不误发 Router 或调用 CancelCascadeInvocation', async () => {
  await withTempDir(async dir => {
    const sid = 'sess-wakeup-case1'
    const h = await setupHarness(dir, sid, 'auto-route')
    try {
      h.writeTranscriptRows([
        { step_index: 10, type: 'USER_INPUT', status: 'DONE', content: formatAgyUserRequest('确认') },
        { step_index: 11, type: 'PLANNER_RESPONSE', status: 'DONE', content: '已开始执行部署，完成后通知。' },
      ])
      h.writeUndeliveredMessage('task-done-2916', {
        id: 'task-done-2916',
        recipient: sid,
        sender: `${sid}/task-2916`,
        timestamp: '2026-12-29T02:51:45.627Z',
        content: 'Task completed',
      })
      const out = await h.callHook({ initialNumSteps: 12, lastUserInput: '确认' })
      assert.equal(out.terminationBehavior, undefined, '非用户后台唤醒必须放行宿主继续消费通知，不得 terminate')
      assert.deepEqual(out, {})
      assert.deepEqual(h.routerTexts, [])
      assert.deepEqual(h.cancelCalls, [])
    } finally {
      await h.close()
    }
  })
})

test('agy-hook-wakeup: 用例 2 — 复现 Router 终结回合后滞留非用户消息引发反复重入取消（STEP 2923-2942）', async () => {
  await withTempDir(async dir => {
    const sid = 'sess-wakeup-case2'
    const h = await setupHarness(dir, sid, 'auto-route')
    try {
      const rows: Record<string, unknown>[] = [
        { step_index: 20, type: 'USER_INPUT', status: 'DONE', content: formatAgyUserRequest('统计 orders.csv') },
      ]
      h.writeTranscriptRows(rows)
      const first = await h.callHook({ initialNumSteps: 21, lastUserInput: '统计 orders.csv' })
      assert.equal(first.terminationBehavior, 'terminate')
      assert.deepEqual(h.routerTexts, ['统计 orders.csv'])

      rows.push({ step_index: 21, type: 'SYSTEM_MESSAGE', status: 'DONE' })
      h.writeTranscriptRows(rows)
      h.writeUndeliveredMessage('bg-wakeup-2922', {
        id: 'bg-wakeup-2922',
        recipient: sid,
        sender: `${sid}/task-2916`,
        timestamp: '2026-12-29T02:51:45.627Z',
      })

      const wakeup = await h.callHook({ initialNumSteps: 22, lastUserInput: '统计 orders.csv' })
      assert.equal(wakeup.terminationBehavior, undefined)
      assert.deepEqual(wakeup, {})
      assert.deepEqual(h.routerTexts, ['统计 orders.csv'])
      assert.deepEqual(h.cancelCalls, [])
    } finally {
      await h.close()
    }
  })
})

test('agy-hook-wakeup: 用例 3 — 切回 passthrough 后相同 lastUserInput 重入不得再被 terminate 或取消', async () => {
  await withTempDir(async dir => {
    const sid = 'sess-wakeup-case3'
    const h = await setupHarness(dir, sid, 'auto-route')
    try {
      h.writeTranscriptRows([
        { step_index: 1, type: 'USER_INPUT', status: 'DONE', content: formatAgyUserRequest('统计 orders.csv') },
      ])
      const first = await h.callHook({ initialNumSteps: 2, lastUserInput: '统计 orders.csv' })
      assert.equal(first.terminationBehavior, 'terminate')

      h.setPolicyMode('passthrough')
      const afterOff = await h.callHook({ initialNumSteps: 3, lastUserInput: '统计 orders.csv' })
      assert.equal(afterOff.terminationBehavior, undefined)
      assert.deepEqual(h.cancelCalls, [])
    } finally {
      await h.close()
    }
  })
})

test('agy-hook-wakeup: 对抗反例 4a — 存在非用户消息但来了全新用户输入时必须仍走 Router', async () => {
  await withTempDir(async dir => {
    const sid = 'sess-wakeup-4a'
    const h = await setupHarness(dir, sid, 'auto-route')
    try {
      const rows: Record<string, unknown>[] = [
        { step_index: 1, type: 'USER_INPUT', status: 'DONE', content: formatAgyUserRequest('旧请求') },
        { step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', content: '处理中' },
      ]
      h.writeTranscriptRows(rows)
      h.writeUndeliveredMessage('non-user-pending', {
        id: 'non-user-pending',
        recipient: sid,
        sender: 'system',
        timestamp: '2026-12-29T02:51:45.627Z',
      })

      // 情形 1：转录尚未刷盘新 USER_INPUT，但 lastUserInput 与旧用户文本不同
      const newBeforeFlush = await h.callHook({ initialNumSteps: 3, lastUserInput: '全新的任务' })
      assert.equal(newBeforeFlush.terminationBehavior, 'terminate')
      assert.deepEqual(h.routerTexts, ['全新的任务'])

      // 情形 2：转录已追加新 USER_INPUT（hasStepAfterLastUser: false）
      rows.push({ step_index: 3, type: 'USER_INPUT', status: 'DONE', content: formatAgyUserRequest('第二个新任务') })
      h.writeTranscriptRows(rows)
      const newAfterFlush = await h.callHook({ initialNumSteps: 4, lastUserInput: '第二个新任务' })
      assert.equal(newAfterFlush.terminationBehavior, 'terminate')
      assert.deepEqual(h.routerTexts, ['全新的任务', '第二个新任务'])
      assert.deepEqual(h.cancelCalls, [])
    } finally {
      await h.close()
    }
  })
})

test('agy-hook-wakeup: 对抗反例 4b — 其他会话 recipient 的非用户消息不得绕过 auto-route 重入熔断', async () => {
  await withTempDir(async dir => {
    const sid = 'sess-wakeup-4b'
    const h = await setupHarness(dir, sid, 'auto-route')
    try {
      const rows: Record<string, unknown>[] = [
        { step_index: 1, type: 'USER_INPUT', status: 'DONE', content: formatAgyUserRequest('第一句') },
      ]
      h.writeTranscriptRows(rows)
      const first = await h.callHook({ initialNumSteps: 2, lastUserInput: '第一句' })
      assert.equal(first.terminationBehavior, 'terminate')

      rows.push({ step_index: 2, type: 'SYSTEM_MESSAGE', status: 'DONE' })
      h.writeTranscriptRows(rows)
      h.writeUndeliveredMessage('other-session-msg', {
        id: 'other-session-msg',
        recipient: 'another-session-id',
        sender: 'system',
        timestamp: '2026-12-29T02:51:45.627Z',
      })

      const reentry = await h.callHook({ initialNumSteps: 3, lastUserInput: '第一句' })
      assert.deepEqual(reentry, { terminationBehavior: 'terminate', injectSteps: [] })
      assert.equal(h.cancelCalls.length, 1)
      assert.equal(h.cancelCalls[0]?.cascadeId, sid)
    } finally {
      await h.close()
    }
  })
})

test('agy-hook-wakeup: 对抗反例 4c — 同时存在 user 排队消息与非用户消息时优先出队转发用户消息', async () => {
  await withTempDir(async dir => {
    const sid = 'sess-wakeup-4c'
    const h = await setupHarness(dir, sid, 'auto-route')
    try {
      const rows: Record<string, unknown>[] = [
        { step_index: 1, type: 'USER_INPUT', status: 'DONE', content: formatAgyUserRequest('首句任务') },
      ]
      h.writeTranscriptRows(rows)
      const first = await h.callHook({ initialNumSteps: 2, lastUserInput: '首句任务' })
      assert.equal(first.terminationBehavior, 'terminate')

      rows.push({ step_index: 2, type: 'SYSTEM_MESSAGE', status: 'DONE' })
      h.writeTranscriptRows(rows)
      h.writeUndeliveredMessage('non-user-first', {
        id: 'non-user-first',
        recipient: sid,
        sender: `${sid}/task-1`,
        timestamp: '2026-12-29T02:50:00.000Z',
      })
      const queuedText = '插队询问最新进度'
      h.writeUndeliveredMessage('user-queued-second', {
        id: 'user-queued-second',
        recipient: sid,
        sender: 'user',
        timestamp: '2026-12-29T02:51:00.000Z',
        stepPayload: encodeMockUserStepPayload(queuedText),
      })

      const dequeued = await h.callHook({ initialNumSteps: 3, lastUserInput: '首句任务' })
      assert.equal(dequeued.terminationBehavior, 'terminate')
      assert.deepEqual(h.deletedMessages, [{ recipient: sid, messageId: 'user-queued-second' }])
      assert.equal(existsSync(join(h.undelDir, 'user-queued-second')), false)
      assert.equal(existsSync(join(h.undelDir, 'non-user-first')), true)
      assert.deepEqual(h.routerTexts, ['首句任务', queuedText])
      assert.deepEqual(h.cancelCalls, [])
    } finally {
      await h.close()
    }
  })
})
