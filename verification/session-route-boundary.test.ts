/** @author Pjh */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'

const REPO_ROOT = resolve(import.meta.dirname, '..')
const HOOK_BIN = join(REPO_ROOT, 'bin', 'auto-route-hook.mjs')
const REAL_NATIVE_TRANSCRIPT_FIXTURE = join(
  REPO_ROOT,
  'verification',
  'fixtures',
  'agy-1.6.4-no-thinking-tokens.jsonl',
)

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function readFixtureLines(): string[] {
  return readFileSync(REAL_NATIVE_TRANSCRIPT_FIXTURE, 'utf8')
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean)
}

function writeTranscript(path: string, lines: readonly string[]): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${lines.join('\n')}\n`, 'utf8')
}

interface MockCoordinator {
  readonly port: number
  readonly homeDir: string
  readonly fakeUserHome: string
  readonly workspace: string
  readonly turns: Array<Record<string, unknown>>
  readonly pushClaims: Array<Record<string, unknown>>
  readonly heartbeats: Array<Record<string, unknown>>
  close: () => Promise<void>
}

async function startMockCoordinator(
  dir: string,
  policyMode: 'auto-route' | 'passthrough' = 'auto-route',
): Promise<MockCoordinator> {
  const homeDir = join(dir, 'sa-home')
  const fakeUserHome = join(dir, 'user-home')
  const workspace = join(dir, 'workspace')
  const socketDir = join(dir, 'sock')
  mkdirSync(homeDir, { recursive: true, mode: 0o700 })
  mkdirSync(fakeUserHome, { recursive: true, mode: 0o700 })
  mkdirSync(workspace, { recursive: true })
  mkdirSync(socketDir, { recursive: true, mode: 0o700 })
  writeFileSync(join(socketDir, 'events.sock'), '', 'utf8')

  const authToken = 'test-router-token-session-route-boundary'
  const turns: Array<Record<string, unknown>> = []
  const pushClaims: Array<Record<string, unknown>> = []
  const heartbeats: Array<Record<string, unknown>> = []

  const server: Server = createServer((req, res) => {
    let body = ''
    req.on('data', chunk => {
      body += String(chunk)
    })
    req.on('end', () => {
      const parsed = body.trim() ? (JSON.parse(body) as Record<string, unknown>) : {}
      const url = req.url ?? '/'
      res.setHeader('Content-Type', 'application/json')
      if (url === '/policy' && req.method === 'GET') {
        const policy = JSON.parse(readFileSync(join(homeDir, 'auto-route-policy.json'), 'utf8')) as Record<string, unknown>
        res.end(JSON.stringify({ policy }))
        return
      }
      if (url === '/router/turn' && req.method === 'POST') {
        turns.push(parsed)
        res.end(JSON.stringify({ reply: `已由 Router 处理: ${String(parsed.text ?? '')}`, deliveredOutbox: [] }))
        return
      }
      if (url === '/router/push-claim' && req.method === 'POST') {
        pushClaims.push(parsed)
        res.end(JSON.stringify({ markdown: '**[后台回执]** 后台任务已完成', ackIds: [], acks: [] }))
        return
      }
      if (url === '/router/heartbeat' && req.method === 'POST') {
        heartbeats.push(parsed)
        res.end(JSON.stringify({ ok: true, deliveredOutbox: [] }))
        return
      }
      res.statusCode = 404
      res.end(JSON.stringify({ error: `unexpected route ${url}` }))
    })
  })

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(0, '127.0.0.1', () => resolveListen())
  })
  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0

  writeFileSync(join(homeDir, 'auth.token'), `${authToken}\n`, { mode: 0o600 })
  writeFileSync(
    join(homeDir, 'daemon.json'),
    `${JSON.stringify({
      pid: process.pid,
      port,
      socketDir,
      hostCompatibility: { supported: true },
    })}\n`,
    'utf8',
  )
  writeFileSync(
    join(homeDir, 'auto-route-policy.json'),
    `${JSON.stringify({
      version: 1,
      defaultMode: 'passthrough',
      surfaces: { 'agy-app': policyMode, 'agy-cli': 'inherit', 'codex-cli': 'inherit' },
      updatedAt: '2026-12-31T00:00:00.000Z',
    })}\n`,
    'utf8',
  )

  return {
    port,
    homeDir,
    fakeUserHome,
    workspace,
    turns,
    pushClaims,
    heartbeats,
    close: () => new Promise<void>(resolveClose => server.close(() => resolveClose())),
  }
}

function runHook(
  coord: MockCoordinator,
  event: 'PreInvocation' | 'PreToolUse' | 'Stop',
  payload: Record<string, unknown>,
  surface: 'agy-app' | 'agy-cli' = 'agy-app',
): Promise<Record<string, unknown>> {
  return new Promise((resolveHook, rejectHook) => {
    const env: NodeJS.ProcessEnv = { ...process.env }
    delete env.ANTIGRAVITY_LS_ADDRESS
    delete env.ANTIGRAVITY_CSRF_TOKEN
    delete env.SA_RESIDENT_ROUTER_SELF
    delete env.SA_AGY_DAEMON_DIR
    delete env.SA_ASSIGNMENT_ID
    delete env.SA_TICKET_ID
    delete env.SA_WORKER_HOST
    delete env.SA_WRAPPER_CLIENT_SESSION_ID
    env.HOME = coord.fakeUserHome
    env.SUPER_AGENT_HOME = coord.homeDir
    env.SA_ISOLATED_TEST = '1'
    env.SA_ENFORCE_AGY_VERSION_GUARD = '0'

    const child = spawn(
      process.execPath,
      [HOOK_BIN, '--host', 'agy', '--event', event, '--surface', surface, '--home', coord.homeDir],
      { cwd: REPO_ROOT, env, stdio: ['pipe', 'pipe', 'pipe'] },
    )
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => {
      stdout += String(chunk)
    })
    child.stderr.on('data', chunk => {
      stderr += String(chunk)
    })
    child.on('error', rejectHook)
    child.on('close', code => {
      if (code !== 0) {
        rejectHook(new Error(`Hook exited ${code}: ${stderr}`))
        return
      }
      resolveHook(stdout.trim() ? (JSON.parse(stdout.trim()) as Record<string, unknown>) : {})
    })
    child.stdin.write(JSON.stringify(payload))
    child.stdin.end()
  })
}

function readUserMarkdown(out: Record<string, unknown>): string {
  const steps = out.injectSteps
  if (!Array.isArray(steps) || !steps[0] || typeof steps[0] !== 'object') return ''
  const sysMsg = (steps[0] as { systemMessage?: { metadata?: { user_markdown?: unknown }; systemMessage?: unknown } }).systemMessage
  return String(sysMsg?.metadata?.user_markdown ?? sysMsg?.systemMessage ?? '')
}

function readSessionModeFile(homeDir: string, sessionId: string): Record<string, unknown> | null {
  const file = join(homeDir, 'session-modes', `${sha256Hex(sessionId)}.json`)
  if (!existsSync(file)) return null
  return JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
}

function readHookInjectedHandledIds(homeDir: string, sessionId: string): string[] {
  const file = join(homeDir, 'hook-injected', `${sha256Hex(sessionId)}.json`)
  if (!existsSync(file)) return []
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as { handledTriggerIds?: unknown }
  return Array.isArray(parsed.handledTriggerIds) ? parsed.handledTriggerIds.map(String) : []
}

async function withMockCoord(run: (coord: MockCoordinator) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'sa-session-route-boundary-'))
  const coord = await startMockCoordinator(dir, 'auto-route')
  try {
    await run(coord)
  } finally {
    await coord.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

test('session-route-boundary: 既有原生老会话在全局 auto-route 下自动免拦截（含 PreToolUse 缺省 transcriptPath）', async () => {
  await withMockCoord(async coord => {
    const fixtureLines = readFixtureLines()
    const legacySid = '797da809-legacy-native-session'
    const legacyTranscript = join(
      coord.fakeUserHome,
      '.gemini',
      'antigravity',
      'brain',
      legacySid,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    )
    writeTranscript(legacyTranscript, fixtureLines)

    const preInv = await runHook(coord, 'PreInvocation', {
      hookEventName: 'PreInvocation',
      conversationId: legacySid,
      invocationNum: 0,
      workspacePaths: [coord.workspace],
      transcriptPath: legacyTranscript,
      lastUserInput: '继续分析刚才那个文件',
      turnId: 'legacy-turn-1',
    })
    assert.deepEqual(preInv, {}, '老原生会话 PreInvocation 应直接放行')
    assert.equal(coord.turns.length, 0, '老原生会话绝不能进入 /router/turn')

    const record = readSessionModeFile(coord.homeDir, legacySid)
    assert.ok(record, '应持久化 session-modes/<sha256(sessionId)>.json')
    assert.equal(record.nativeExempt, true)
    assert.equal(record.autoRoutedOnce, false)

    const preWrite = await runHook(coord, 'PreToolUse', {
      hookEventName: 'PreToolUse',
      conversationId: legacySid,
      workspacePaths: [coord.workspace],
      toolCall: { name: 'write_file', args: { Path: join(coord.workspace, 'note.txt'), Content: 'ok' } },
    })
    assert.equal(preWrite.decision, 'allow', '老原生会话写文件 PreToolUse（未传 transcriptPath）应放行')

    const preShell = await runHook(coord, 'PreToolUse', {
      hookEventName: 'PreToolUse',
      conversationId: legacySid,
      workspacePaths: [coord.workspace],
      toolCall: { name: 'run_command', args: { CommandLine: 'touch note.txt' } },
    })
    assert.equal(preShell.decision, 'allow', '老原生会话变更命令 PreToolUse（未传 transcriptPath）应放行')

    const unseenLegacySid = '8888aaaa-unseen-legacy-session'
    const unseenLegacyTranscript = join(
      coord.fakeUserHome,
      '.gemini',
      'antigravity',
      'brain',
      unseenLegacySid,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    )
    writeTranscript(unseenLegacyTranscript, fixtureLines)
    const unseenPreWrite = await runHook(coord, 'PreToolUse', {
      hookEventName: 'PreToolUse',
      conversationId: unseenLegacySid,
      workspacePaths: [coord.workspace],
      toolCall: { name: 'write_file', args: { Path: join(coord.workspace, 'other.txt'), Content: 'ok' } },
    })
    assert.equal(unseenPreWrite.decision, 'allow', '首次仅触发 PreToolUse 且缺省 transcriptPath 的老原生会话也应回退探测并放行')
    assert.equal(readSessionModeFile(coord.homeDir, unseenLegacySid)?.nativeExempt, true)
  })
})

test('session-route-boundary: 全新会话正常进入自动路由并持久化 autoRoutedOnce', async () => {
  await withMockCoord(async coord => {
    const fixtureLines = readFixtureLines()
    const freshSid = '1111bbbb-fresh-session'
    const freshTranscript = join(
      coord.fakeUserHome,
      '.gemini',
      'antigravity',
      'brain',
      freshSid,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    )
    writeTranscript(freshTranscript, [fixtureLines[0]!])

    const preInv = await runHook(coord, 'PreInvocation', {
      hookEventName: 'PreInvocation',
      conversationId: freshSid,
      invocationNum: 0,
      workspacePaths: [coord.workspace],
      transcriptPath: freshTranscript,
      lastUserInput: '统计 orders.csv 各颜色数量',
      turnId: 'fresh-turn-1',
    })
    assert.equal(preInv.terminationBehavior, 'terminate')
    assert.equal(coord.turns.length, 1)

    const record = readSessionModeFile(coord.homeDir, freshSid)
    assert.ok(record)
    assert.equal(record.autoRoutedOnce, true)
    assert.equal(record.nativeExempt, false)
  })
})

test('session-route-boundary: 必败反例 — auto-route 会话中途或首轮执行 /direct 产生 PLANNER_RESPONSE 后仍须回到 auto-route', async () => {
  await withMockCoord(async coord => {
    const fixtureLines = readFixtureLines()
    const sidA = '2222cccc-direct-mid-session'
    const trA = join(coord.fakeUserHome, '.gemini', 'antigravity', 'brain', sidA, '.system_generated', 'logs', 'transcript.jsonl')
    writeTranscript(trA, [fixtureLines[0]!])

    const turn1 = await runHook(coord, 'PreInvocation', {
      hookEventName: 'PreInvocation',
      conversationId: sidA,
      invocationNum: 0,
      workspacePaths: [coord.workspace],
      transcriptPath: trA,
      lastUserInput: '先派一个只读任务',
      turnId: 'mid-t1',
    })
    assert.equal(turn1.terminationBehavior, 'terminate')
    assert.equal(coord.turns.length, 1)

    const directTurn = await runHook(coord, 'PreInvocation', {
      hookEventName: 'PreInvocation',
      conversationId: sidA,
      invocationNum: 0,
      workspacePaths: [coord.workspace],
      transcriptPath: trA,
      lastUserInput: '/direct 修一下 typo',
      turnId: 'mid-t2-direct',
    })
    assert.ok(!directTurn.terminationBehavior, '/direct 回合应直通放行')
    assert.deepEqual(readHookInjectedHandledIds(coord.homeDir, sidA), [], '/direct 会清空 hook-injected')

    writeTranscript(trA, fixtureLines)
    const afterDirect = await runHook(coord, 'PreInvocation', {
      hookEventName: 'PreInvocation',
      conversationId: sidA,
      invocationNum: 0,
      workspacePaths: [coord.workspace],
      transcriptPath: trA,
      lastUserInput: '继续下一步',
      turnId: 'mid-t3',
    })
    assert.equal(afterDirect.terminationBehavior, 'terminate', 'auto-route 会话 /direct 后下一轮不得误豁免')
    assert.equal(coord.turns.length, 2)
    assert.equal(readSessionModeFile(coord.homeDir, sidA)?.nativeExempt, false)

    const sidB = '3333dddd-direct-first-turn'
    const trB = join(coord.fakeUserHome, '.gemini', 'antigravity', 'brain', sidB, '.system_generated', 'logs', 'transcript.jsonl')
    writeTranscript(trB, [fixtureLines[0]!])

    const firstDirect = await runHook(coord, 'PreInvocation', {
      hookEventName: 'PreInvocation',
      conversationId: sidB,
      invocationNum: 0,
      workspacePaths: [coord.workspace],
      transcriptPath: trB,
      lastUserInput: '/direct 首轮直接查一下',
      turnId: 'first-t1-direct',
    })
    assert.ok(!firstDirect.terminationBehavior)

    writeTranscript(trB, fixtureLines)
    const secondNormal = await runHook(coord, 'PreInvocation', {
      hookEventName: 'PreInvocation',
      conversationId: sidB,
      invocationNum: 0,
      workspacePaths: [coord.workspace],
      transcriptPath: trB,
      lastUserInput: '把结果做成脚本',
      turnId: 'first-t2',
    })
    assert.equal(secondNormal.terminationBehavior, 'terminate', '新会话首轮 /direct 后第 2 轮仍须回到 auto-route')
    assert.equal(coord.turns.length, 3)
  })
})

test('session-route-boundary: 跨会话隔离反例 — 会话 A /sa session off 不影响回执投递且不放松同工作区会话 B', async () => {
  await withMockCoord(async coord => {
    const sidA = '4444eeee-session-a-off'
    const sidB = '5555ffff-session-b-auto'

    const offOut = await runHook(coord, 'PreInvocation', {
      hookEventName: 'PreInvocation',
      conversationId: sidA,
      invocationNum: 0,
      workspacePaths: [coord.workspace],
      lastUserInput: '/sa session off',
      turnId: 'a-off',
    })
    assert.equal(offOut.terminationBehavior, 'terminate')
    assert.match(readUserMarkdown(offOut), /passthrough/)
    assert.deepEqual(readHookInjectedHandledIds(coord.homeDir, sidA), [], '/sa session off 不得污染 handledTriggerIds')

    for (let i = 1; i <= 2; i++) {
      const aMsg = await runHook(coord, 'PreInvocation', {
        hookEventName: 'PreInvocation',
        conversationId: sidA,
        invocationNum: 0,
        workspacePaths: [coord.workspace],
        lastUserInput: `会话 A 直通消息 ${i}`,
        turnId: `a-msg-${i}`,
      })
      assert.deepEqual(aMsg, {})
    }
    const aWrite = await runHook(coord, 'PreToolUse', {
      hookEventName: 'PreToolUse',
      conversationId: sidA,
      workspacePaths: [coord.workspace],
      toolCall: { name: 'write_file', args: { Path: join(coord.workspace, 'a.txt'), Content: 'hi' } },
    })
    assert.equal(aWrite.decision, 'allow')
    const aShell = await runHook(coord, 'PreToolUse', {
      hookEventName: 'PreToolUse',
      conversationId: sidA,
      workspacePaths: [coord.workspace],
      toolCall: { name: 'run_command', args: { CommandLine: 'touch a.txt' } },
    })
    assert.equal(aShell.decision, 'allow')

    const pushOut = await runHook(coord, 'PreInvocation', {
      hookEventName: 'PreInvocation',
      conversationId: sidA,
      invocationNum: 0,
      workspacePaths: [coord.workspace],
      lastUserInput: '[后台回执] 同步结果',
      turnId: 'a-push',
    })
    assert.equal(pushOut.terminationBehavior, 'terminate')
    assert.equal(coord.pushClaims.length, 1, '单会话 off 不得阻断后台回执投递')
    assert.match(readUserMarkdown(pushOut), /后台任务已完成/)

    const bMsg = await runHook(coord, 'PreInvocation', {
      hookEventName: 'PreInvocation',
      conversationId: sidB,
      invocationNum: 0,
      workspacePaths: [coord.workspace],
      lastUserInput: '帮我改 README',
      turnId: 'b-msg-1',
    })
    assert.equal(bMsg.terminationBehavior, 'terminate', '同工作区会话 B 仍须被 auto-route 接管')
    assert.equal(coord.turns.length, 1)

    const bWrite = await runHook(coord, 'PreToolUse', {
      hookEventName: 'PreToolUse',
      conversationId: sidB,
      workspacePaths: [coord.workspace],
      toolCall: { name: 'write_file', args: { Path: join(coord.workspace, 'b.txt'), Content: 'hi' } },
    })
    assert.equal(bWrite.decision, 'deny', '同工作区会话 B 写工具仍须被只读门禁拦截')
    const bShell = await runHook(coord, 'PreToolUse', {
      hookEventName: 'PreToolUse',
      conversationId: sidB,
      workspacePaths: [coord.workspace],
      toolCall: { name: 'run_command', args: { CommandLine: 'touch b.txt' } },
    })
    assert.equal(bShell.decision, 'deny', '同工作区会话 B 变更命令仍须被只读门禁拦截')
  })
})

test('session-route-boundary: 老原生会话查询 /sa status 与 /sa session status 后可经 /sa session on 主动接入并 inherit 保持接入', async () => {
  await withMockCoord(async coord => {
    const fixtureLines = readFixtureLines()
    const sid = '66660000-legacy-opt-in'
    const tr = join(coord.fakeUserHome, '.gemini', 'antigravity', 'brain', sid, '.system_generated', 'logs', 'transcript.jsonl')
    writeTranscript(tr, fixtureLines)

    const sessionStatus1 = await runHook(coord, 'PreInvocation', {
      hookEventName: 'PreInvocation',
      conversationId: sid,
      invocationNum: 0,
      workspacePaths: [coord.workspace],
      transcriptPath: tr,
      lastUserInput: '/sa session status',
      turnId: 'opt-s1',
    })
    assert.match(readUserMarkdown(sessionStatus1), /agy-app/)
    assert.match(readUserMarkdown(sessionStatus1), /auto-route/)
    assert.match(readUserMarkdown(sessionStatus1), /native-exempt/)
    assert.deepEqual(readHookInjectedHandledIds(coord.homeDir, sid), [])

    const globalStatus1 = await runHook(coord, 'PreInvocation', {
      hookEventName: 'PreInvocation',
      conversationId: sid,
      invocationNum: 0,
      workspacePaths: [coord.workspace],
      transcriptPath: tr,
      lastUserInput: '/sa status',
      turnId: 'opt-s2',
    })
    assert.match(readUserMarkdown(globalStatus1), /agy-app/)
    assert.match(readUserMarkdown(globalStatus1), /native-exempt/)
    assert.deepEqual(readHookInjectedHandledIds(coord.homeDir, sid), [])

    const onOut = await runHook(coord, 'PreInvocation', {
      hookEventName: 'PreInvocation',
      conversationId: sid,
      invocationNum: 0,
      workspacePaths: [coord.workspace],
      transcriptPath: tr,
      lastUserInput: '/sa session on',
      turnId: 'opt-on',
    })
    assert.match(readUserMarkdown(onOut), /auto-route/)
    const onRecord = readSessionModeFile(coord.homeDir, sid)
    assert.equal(onRecord?.mode, 'auto-route')
    assert.equal(onRecord?.autoRoutedOnce, true)
    assert.equal(onRecord?.nativeExempt, false)

    const routed = await runHook(coord, 'PreInvocation', {
      hookEventName: 'PreInvocation',
      conversationId: sid,
      invocationNum: 0,
      workspacePaths: [coord.workspace],
      transcriptPath: tr,
      lastUserInput: '统计 orders.csv',
      turnId: 'opt-turn-1',
    })
    assert.equal(routed.terminationBehavior, 'terminate')
    assert.equal(coord.turns.length, 1)

    const inheritOut = await runHook(coord, 'PreInvocation', {
      hookEventName: 'PreInvocation',
      conversationId: sid,
      invocationNum: 0,
      workspacePaths: [coord.workspace],
      transcriptPath: tr,
      lastUserInput: '/sa session inherit',
      turnId: 'opt-inherit',
    })
    assert.match(readUserMarkdown(inheritOut), /inherit/)
    const inheritRecord = readSessionModeFile(coord.homeDir, sid)
    assert.equal(inheritRecord?.mode, 'inherit')
    assert.equal(inheritRecord?.autoRoutedOnce, true)
    assert.equal(inheritRecord?.nativeExempt, false)

    const stillRouted = await runHook(coord, 'PreInvocation', {
      hookEventName: 'PreInvocation',
      conversationId: sid,
      invocationNum: 0,
      workspacePaths: [coord.workspace],
      transcriptPath: tr,
      lastUserInput: '继续统计',
      turnId: 'opt-turn-2',
    })
    assert.equal(stillRouted.terminationBehavior, 'terminate')
    assert.equal(coord.turns.length, 2)

    const globalStatus2 = await runHook(coord, 'PreInvocation', {
      hookEventName: 'PreInvocation',
      conversationId: sid,
      invocationNum: 0,
      workspacePaths: [coord.workspace],
      transcriptPath: tr,
      lastUserInput: '/sa status',
      turnId: 'opt-s3',
    })
    assert.doesNotMatch(readUserMarkdown(globalStatus2), /native-exempt/)
    assert.match(readUserMarkdown(globalStatus2), /auto-route/)
  })
})
