/** @author Pjh */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { AgyCliAdapter } from '../src/adapters/agy-cli.ts'
import { readAgySessionTreeUsage } from '../src/adapters/agy-transcript.ts'
import { DEFAULT_HOST_ROUTING_SETTINGS, type TokenUsageSummary } from '../src/contracts.ts'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { resolvePaths } from '../src/paths.ts'

const FIXTURE_TRANSCRIPT = resolve(import.meta.dirname, 'fixtures/agy-1.6.4-no-thinking-tokens.jsonl')

function withTempRoot<T>(run: (root: string) => Promise<T>): Promise<T> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sa-token-obs-')))
  return run(root).finally(() => rmSync(root, { recursive: true, force: true }))
}

function initGitRepo(dir: string): string {
  mkdirSync(dir, { recursive: true })
  execFileSync('git', ['-C', dir, 'init', '-b', 'main'], { stdio: 'ignore' })
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Test User'], { stdio: 'ignore' })
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.invalid'], { stdio: 'ignore' })
  writeFileSync(join(dir, 'README.md'), 'init\n', 'utf8')
  execFileSync('git', ['-C', dir, 'add', 'README.md'], { stdio: 'ignore' })
  execFileSync('git', ['-C', dir, 'commit', '-m', 'init'], { stdio: 'ignore' })
  return realpathSync(dir)
}

async function openMcpSession(port: number, authToken: string, headers?: Record<string, string>): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${authToken}`, ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  })
  assert.equal(res.status, 200)
  return res.headers.get('mcp-session-id') ?? ''
}

async function callStatus(
  port: number,
  authToken: string,
  sid: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${authToken}`, 'Mcp-Session-Id': sid },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'sa_status', arguments: args } }),
  })
  assert.equal(res.status, 200)
  const json = await res.json() as { result: { structuredContent: Record<string, unknown> } }
  return json.result.structuredContent
}

test('token-observability: AGY 顶层 turnUsage thinking_tokens 不被转录轮询清零，且保留 confirmedModel 与单调性防回退', async () => {
  await withTempRoot(async root => {
    const homeDir = join(root, 'home')
    const repo = initGitRepo(join(root, 'repo'))
    const paths = resolvePaths({ homeDir })
    const fakeBrainDir = join(root, 'agy-brain')
    const convId = 'agy-conv-thinking-1'
    const trDir = join(fakeBrainDir, convId, '.system_generated', 'logs')
    mkdirSync(trDir, { recursive: true })
    const trPath = join(trDir, 'transcript.jsonl')
    copyFileSync(FIXTURE_TRANSCRIPT, trPath)

    const fakeAgyBin = join(root, 'fake-agy-acp.mjs')
    writeFileSync(fakeAgyBin, `#!/usr/bin/env node
import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin })
const sessionId = '${convId}'
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n')
rl.on('close', () => process.exit(0))
rl.on('line', line => {
  let msg
  try { msg = JSON.parse(line) } catch { return }
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'Fake AGY ACP', version: '1.6.4' } } })
  } else if (msg.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId,
        models: { availableModels: [{ modelId: 'gemini-4-neon-high', name: 'Gemini Neon (High)' }], currentModelId: 'gemini-4-neon-high' },
      },
    })
  } else if (msg.method === 'session/set_model') {
    send({ jsonrpc: '2.0', id: msg.id, result: { models: { currentModelId: msg.params?.modelId ?? 'gemini-4-neon-high' } } })
  } else if (msg.method === 'session/set_config_option') {
    send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: [{ id: 'model', currentValue: msg.params?.value ?? 'gemini-4-neon-high' }] } })
  } else if (msg.method === 'session/prompt') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        stopReason: 'end_turn',
        _meta: {
          antigravity: {
            turnUsage: {
              input_tokens: 29206,
              cache_read_tokens: 43094,
              output_tokens: 3773,
              thinking_tokens: 4154,
            },
          },
        },
      },
    })
  } else if (msg.method === 'session/cancel') {
    // noop
  }
})
`, 'utf8')
    chmodSync(fakeAgyBin, 0o755)

    const adapter = new AgyCliAdapter({
      paths,
      agyBin: fakeAgyBin,
      baseArgs: ['acp', '--stdio'],
      homeEnvDir: root,
      transcriptBrainDir: fakeBrainDir,
      useSeatbelt: false,
      idleKeepAliveMs: 30_000,
    })

    const testSettings = {
      ...DEFAULT_HOST_ROUTING_SETTINGS,
      pools: {
        ...DEFAULT_HOST_ROUTING_SETTINGS.pools,
        'agy-app': {
          ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-app'],
          roles: {
            ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-app'].roles,
            worker: { model: 'gemini-4-neon-high' },
          },
          taskModels: {
            simple: { model: 'gemini-4-neon-high' },
            standard: { model: 'gemini-4-neon-high' },
            complex: { model: 'gemini-4-neon-high' },
            analysis: { model: 'gemini-4-neon-high' },
          },
        },
        'agy-cli': {
          ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-cli'],
          roles: {
            ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-cli'].roles,
            worker: { model: 'gemini-4-neon-high' },
          },
          taskModels: {
            simple: { model: 'gemini-4-neon-high' },
            standard: { model: 'gemini-4-neon-high' },
            complex: { model: 'gemini-4-neon-high' },
            analysis: { model: 'gemini-4-neon-high' },
          },
        },
      },
    }

    const coordinator = new CoordinatorServer({
      paths,
      port: 0,
      settings: testSettings,
      adapters: { 'agy-cli': adapter },
      watchdogIntervalMs: null,
      notificationsEnabled: false,
      residentRouterHandler: async () => ({ reply: 'ok' }),
    })
    await coordinator.start()
    try {
      const [ticket] = coordinator.domain.submit({
        opId: 'obs-sub-1',
        workspace: repo,
        message: 'stats with thinking tokens',
        channel: { surface: 'agy-app', clientSessionId: 'win-obs-1' },
        tasks: [{ title: '统计任务', instructions: 'do work', mode: 'live_read', role: 'worker' }],
      })
      await coordinator.runDispatchTick()
      await new Promise(resolveWait => setTimeout(resolveWait, 400))

      const active = coordinator.domain.get(ticket!.id)!
      assert.ok(active.assignmentId, '应成功派发 assignmentId')
      const assignmentId = active.assignmentId!

      const trUsageSame = readAgySessionTreeUsage({ brainDir: fakeBrainDir, conversationId: convId, source: 'agy-cli' })
      assert.ok(trUsageSame, '应从真实结构转录夹具读出基础用量')
      assert.equal(trUsageSame!.reasoningOutputTokens, 0, '前置确认：转录夹具不含 thinking_tokens 字段')

      const sid = await openMcpSession(coordinator.port, coordinator.authToken, { 'x-super-agent-multiplexed': '1' })
      const afterProtocol = await callStatus(coordinator.port, coordinator.authToken, sid, { all: true })
      const tAfterProtocol = (afterProtocol.tickets as Array<Record<string, unknown>>).find(t => t.id === ticket!.id)!
      assert.equal(tAfterProtocol.confirmedModel, 'gemini-4-neon-high', 'sa_status tickets[] 必须透出 confirmedModel')
      const usageAfterProtocol = tAfterProtocol.tokenUsage as TokenUsageSummary
      assert.equal(usageAfterProtocol.reasoningOutputTokens, 4154, '应提取顶层 _meta.antigravity.turnUsage.thinking_tokens')

      coordinator.domain.recordTokenUsage(assignmentId, 1, trUsageSame!)
      const higherTranscriptUsage: TokenUsageSummary = {
        ...trUsageSame!,
        inputTokens: trUsageSame!.inputTokens + 2000,
        totalTokens: trUsageSame!.totalTokens + 2000,
        reasoningOutputTokens: 0,
      }
      coordinator.domain.recordTokenUsage(assignmentId, 1, higherTranscriptUsage)

      const afterTranscriptPoll = await callStatus(coordinator.port, coordinator.authToken, sid, { all: true })
      const tAfterPoll = (afterTranscriptPoll.tickets as Array<Record<string, unknown>>).find(t => t.id === ticket!.id)!
      const usageAfterPoll = tAfterPoll.tokenUsage as TokenUsageSummary
      assert.equal(usageAfterPoll.reasoningOutputTokens, 4154, '转录轮询（reasoningOutputTokens=0）不得清零已上报 thinking_tokens')
      assert.equal(usageAfterPoll.totalTokens, higherTranscriptUsage.totalTokens)

      const higherProtocolUsage: TokenUsageSummary = {
        ...usageAfterPoll,
        outputTokens: usageAfterPoll.outputTokens + 200,
        totalTokens: usageAfterPoll.totalTokens + 200,
        reasoningOutputTokens: 5000,
      }
      coordinator.domain.recordTokenUsage(assignmentId, 1, higherProtocolUsage)

      const staleLowUsage: TokenUsageSummary = {
        ...usageAfterPoll,
        totalTokens: Math.max(1, usageAfterPoll.totalTokens - 5000),
        reasoningOutputTokens: 100,
      }
      coordinator.domain.recordTokenUsage(assignmentId, 1, staleLowUsage)

      const afterMonotonic = await callStatus(coordinator.port, coordinator.authToken, sid, { all: true })
      const tAfterMonotonic = (afterMonotonic.tickets as Array<Record<string, unknown>>).find(t => t.id === ticket!.id)!
      const usageFinal = tAfterMonotonic.tokenUsage as TokenUsageSummary
      assert.equal(usageFinal.reasoningOutputTokens, 5000, '更高协议值应递增且陈旧低 totalTokens 不得倒退')
      assert.equal(usageFinal.totalTokens, higherProtocolUsage.totalTokens)
      assert.equal(tAfterMonotonic.confirmedModel, 'gemini-4-neon-high')
    } finally {
      await coordinator.stop()
    }
  })
})

test('token-observability: sa_status 返回按工作区切片的 Router Token 且跨工作区严格隔离并在重启后持久保留', async () => {
  await withTempRoot(async root => {
    const homeDir = join(root, 'home')
    const wsA = initGitRepo(join(root, 'ws-a'))
    const wsB = initGitRepo(join(root, 'ws-b'))
    const paths = resolvePaths({ homeDir })

    const routerHandler = async (input: { readonly envelope: { readonly kind: string; readonly workspace: string } }) => {
      const tokens = input.envelope.workspace === wsA ? 120 : 250
      return {
        reply: `routed:${input.envelope.workspace}`,
        tokenUsage: {
          totalTokens: tokens,
          inputTokens: Math.round(tokens * 0.7),
          cachedInputTokens: 0,
          cacheWriteInputTokens: 0,
          outputTokens: tokens - Math.round(tokens * 0.7),
          reasoningOutputTokens: 10,
          source: 'agy-cli' as const,
          updatedAt: new Date().toISOString(),
        },
      }
    }

    const coordinator1 = new CoordinatorServer({
      paths,
      port: 0,
      settings: DEFAULT_HOST_ROUTING_SETTINGS,
      watchdogIntervalMs: null,
      notificationsEnabled: false,
      residentRouterHandler: routerHandler,
    })
    await coordinator1.start()
    try {
      const turnA = await fetch(`http://127.0.0.1:${coordinator1.port}/router/turn`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coordinator1.authToken}` },
        body: JSON.stringify({ surface: 'agy-app', clientSessionId: 'win-a', workspace: wsA, text: 'hello A' }),
      })
      assert.equal(turnA.status, 200)
      const turnB = await fetch(`http://127.0.0.1:${coordinator1.port}/router/turn`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coordinator1.authToken}` },
        body: JSON.stringify({ surface: 'agy-app', clientSessionId: 'win-b', workspace: wsB, text: 'hello B' }),
      })
      assert.equal(turnB.status, 200)

      const sid = await openMcpSession(coordinator1.port, coordinator1.authToken, { 'x-super-agent-multiplexed': '1' })
      const statusA = await callStatus(coordinator1.port, coordinator1.authToken, sid, { workspace: wsA })
      const wsRouterA = statusA.workspaceRouterTokenUsage as TokenUsageSummary | null
      const mapA = statusA.routerTokenUsageByWorkspace as Record<string, TokenUsageSummary> | undefined
      assert.equal(wsRouterA?.totalTokens, 120)
      assert.deepEqual(Object.keys(mapA ?? {}), [wsA], '工作区 A 视图不得泄漏工作区 B')
      assert.equal(mapA?.[wsA]?.totalTokens, 120)

      const statusB = await callStatus(coordinator1.port, coordinator1.authToken, sid, { workspace: wsB })
      const wsRouterB = statusB.workspaceRouterTokenUsage as TokenUsageSummary | null
      const mapB = statusB.routerTokenUsageByWorkspace as Record<string, TokenUsageSummary> | undefined
      assert.equal(wsRouterB?.totalTokens, 250)
      assert.deepEqual(Object.keys(mapB ?? {}), [wsB], '工作区 B 视图不得泄漏工作区 A')
      assert.equal(mapB?.[wsB]?.totalTokens, 250)

      const statusAll = await callStatus(coordinator1.port, coordinator1.authToken, sid, { all: true })
      const mapAll = statusAll.routerTokenUsageByWorkspace as Record<string, TokenUsageSummary> | undefined
      const globalSelf = statusAll.routerSelfTokenUsage as TokenUsageSummary | null
      assert.equal(mapAll?.[wsA]?.totalTokens, 120)
      assert.equal(mapAll?.[wsB]?.totalTokens, 250)
      assert.equal(globalSelf?.totalTokens, 370)
      assert.equal((mapAll?.[wsA]?.totalTokens ?? 0) + (mapAll?.[wsB]?.totalTokens ?? 0), globalSelf?.totalTokens)
    } finally {
      await coordinator1.stop()
    }

    const coordinator2 = new CoordinatorServer({
      paths,
      port: 0,
      settings: DEFAULT_HOST_ROUTING_SETTINGS,
      watchdogIntervalMs: null,
      notificationsEnabled: false,
      residentRouterHandler: routerHandler,
    })
    await coordinator2.start()
    try {
      const sid = await openMcpSession(coordinator2.port, coordinator2.authToken, { 'x-super-agent-multiplexed': '1' })
      const statusAfterRestart = await callStatus(coordinator2.port, coordinator2.authToken, sid, { all: true })
      const mapAfter = statusAfterRestart.routerTokenUsageByWorkspace as Record<string, TokenUsageSummary> | undefined
      assert.equal(mapAfter?.[wsA]?.totalTokens, 120, '重启后工作区 A Router Token 必须保留')
      assert.equal(mapAfter?.[wsB]?.totalTokens, 250, '重启后工作区 B Router Token 必须保留')
    } finally {
      await coordinator2.stop()
    }
  })
})
