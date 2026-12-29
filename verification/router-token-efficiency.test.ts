/** @author Pjh */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DEFAULT_HOST_ROUTING_SETTINGS, type HostRoutingSettings } from '../src/contracts.ts'
import { DEFAULT_FEATURE_FLAGS } from '../src/features.ts'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { resolvePaths } from '../src/paths.ts'
import { buildResidentRouterPrompt, RESIDENT_ROUTER_TOKEN_HEADER } from '../src/resident-router.ts'
import { INTERNAL_ROUTER_PROMPT_PREFIX } from '../src/window-session-ledger.ts'
import { InMemoryExecutorAdapter } from './in-memory-adapter.ts'

function withTempRoot<T>(run: (root: string) => Promise<T>): Promise<T> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sa-router-tok-')))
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

function makeRouterSettings(routerModel = 'gemini-helium-low'): HostRoutingSettings {
  return {
    ...DEFAULT_HOST_ROUTING_SETTINGS,
    features: { ...DEFAULT_FEATURE_FLAGS },
    pools: {
      ...DEFAULT_HOST_ROUTING_SETTINGS.pools,
      'agy-cli': {
        ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-cli'],
        roles: {
          ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-cli'].roles,
          router: { model: routerModel },
        },
      },
    },
  }
}

async function postMcp(
  port: number,
  headers: Record<string, string>,
  body: Record<string, unknown>,
): Promise<{ status: number; sessionId: string | null; json: Record<string, unknown> }> {
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
  return {
    status: res.status,
    sessionId: res.headers.get('mcp-session-id'),
    json: (await res.json()) as Record<string, unknown>,
  }
}

function createFakeRouterAgyScript(scriptPath: string, logPath: string, options?: { failFirstSlimFlag?: boolean }): void {
  const failFirstSlimFlag = options?.failFirstSlimFlag === true
  writeFileSync(scriptPath, `#!/usr/bin/env node
import fs from 'node:fs'
import readline from 'node:readline'

const logPath = ${JSON.stringify(logPath)}
const argv = process.argv.slice(2)
const readLog = () => fs.existsSync(logPath)
  ? JSON.parse(fs.readFileSync(logPath, 'utf8'))
  : { spawns: [], prompts: [] }
const log = readLog()
const hasAgent = argv.includes('--agent')
const hasNoCustom = argv.includes('--include-default-customizations=false')
log.spawns.push({ argv, hasAgent, hasNoCustom, spawnIndex: log.spawns.length + 1 })
fs.writeFileSync(logPath, JSON.stringify(log))

if (${JSON.stringify(failFirstSlimFlag)} && log.spawns.length === 1 && hasAgent) {
  process.stderr.write('unknown flag: --agent\\n')
  process.exit(2)
}

const sessionId = 'fake-router-sess-' + log.spawns.length
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n')
const rl = readline.createInterface({ input: process.stdin })
rl.on('close', () => process.exit(0))
rl.on('line', line => {
  if (!line.trim()) return
  let msg
  try { msg = JSON.parse(line) } catch { return }
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'Fake AGY ACP', version: '1.6.5' } } })
  } else if (msg.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId,
        models: {
          currentModelId: 'gemini-helium-low',
          availableModels: [{ modelId: 'gemini-helium-low', name: 'Gemini Helium (Low)' }],
        },
      },
    })
  } else if (msg.method === 'session/set_config_option') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        configOptions: [{
          id: 'model',
          category: 'model',
          currentValue: msg.params?.value ?? 'gemini-helium-low',
          options: [{ value: 'gemini-helium-low', name: 'Gemini Helium (Low)' }],
        }],
      },
    })
  } else if (msg.method === 'session/set_model') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { models: { currentModelId: msg.params?.modelId ?? 'gemini-helium-low' } },
    })
  } else if (msg.method === 'session/prompt') {
    const promptText = Array.isArray(msg.params?.prompt)
      ? msg.params.prompt.map(item => typeof item?.text === 'string' ? item.text : '').join('\\n')
      : ''
    const nextLog = readLog()
    nextLog.prompts.push({ sessionId, text: promptText })
    fs.writeFileSync(logPath, JSON.stringify(nextLog))
    const reply = 'ok:' + nextLog.prompts.length
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { update: { sessionUpdate: 'agent_message_chunk', content: { text: reply } } },
    })
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
  }
})
`, 'utf8')
  chmodSync(scriptPath, 0o755)
}

interface FakeRouterLog {
  spawns: Array<{ argv: string[]; hasAgent: boolean; hasNoCustom: boolean; spawnIndex: number }>
  prompts: Array<{ sessionId: string; text: string }>
}

test('T3.3.2-1: AGY Router 启动零内置工具 Agent，且遇到旧版本 unknown flag 时自动回退重试', async () => {
  await withTempRoot(async root => {
    const repo = initGitRepo(join(root, 'repo'))
    const homeOk = join(root, 'home-ok')
    const logOk = join(root, 'log-ok.json')
    const fakeOk = join(root, 'fake-agy-ok.mjs')
    createFakeRouterAgyScript(fakeOk, logOk)

    const coordOk = new CoordinatorServer({
      paths: resolvePaths({ homeDir: homeOk }),
      port: 0,
      adapters: { memory: new InMemoryExecutorAdapter() },
      settings: makeRouterSettings(),
      residentRouterAgyBin: fakeOk,
      watchdogIntervalMs: null,
      notificationsEnabled: false,
    })
    await coordOk.start()
    try {
      const res = await coordOk.residentRouter.handleTurn({
        surface: 'agy-app',
        clientSessionId: 'win-slim-1',
        workspace: repo,
        text: '你好',
      })
      assert.equal(res.status, 'completed')
      assert.equal(res.reply, 'ok:1')
      const log = JSON.parse(readFileSync(logOk, 'utf8')) as FakeRouterLog
      assert.equal(log.spawns.length, 1)
      const argv = log.spawns[0]!.argv
      assert.ok(argv.includes('--include-default-customizations=false'), '应禁用默认内置 customizations')
      const agentIdx = argv.indexOf('--agent')
      assert.ok(agentIdx >= 0, '应传入 --agent 参数')
      assert.equal(argv[agentIdx + 1], 'super-agent-router')
      const agentMdPath = join(homeOk, 'agy-gemini', 'config', 'agents', 'super-agent-router', 'agent.md')
      assert.equal(existsSync(agentMdPath), true, '应落盘独立 Router agent.md')
      const agentMd = readFileSync(agentMdPath, 'utf8')
      assert.match(agentMd, /name:\s*super-agent-router/)
      assert.match(agentMd, /tools:\s*\[\]/)
      assert.match(agentMd, /mainAgent:\s*true/)
    } finally {
      await coordOk.stop()
    }

    // 反例/兼容回退：旧版 agy 报 unknown flag: --agent 时自动降级不带瘦身参数并成功完成
    const homeFb = join(root, 'home-fb')
    const logFb = join(root, 'log-fb.json')
    const fakeFb = join(root, 'fake-agy-fb.mjs')
    createFakeRouterAgyScript(fakeFb, logFb, { failFirstSlimFlag: true })
    const coordFb = new CoordinatorServer({
      paths: resolvePaths({ homeDir: homeFb }),
      port: 0,
      adapters: { memory: new InMemoryExecutorAdapter() },
      settings: makeRouterSettings(),
      residentRouterAgyBin: fakeFb,
      watchdogIntervalMs: null,
      notificationsEnabled: false,
    })
    await coordFb.start()
    try {
      const res = await coordFb.residentRouter.handleTurn({
        surface: 'agy-app',
        clientSessionId: 'win-fb-1',
        workspace: repo,
        text: '测试兼容回退',
      })
      assert.equal(res.status, 'completed')
      assert.equal(res.reply, 'ok:1')
      const log = JSON.parse(readFileSync(logFb, 'utf8')) as FakeRouterLog
      assert.equal(log.spawns.length, 2, '首次遇到 unknown flag 应自动降级重试一次')
      assert.equal(log.spawns[0]!.hasAgent, true)
      assert.equal(log.spawns[1]!.hasAgent, false)
      assert.equal(log.spawns[1]!.hasNoCustom, false)
    } finally {
      await coordFb.stop()
    }
  })
})

test('T3.3.2-2: 常驻会话首轮全量规则、续轮增量 Prompt、轮转重发首轮规则与紧凑快照', async () => {
  await withTempRoot(async root => {
    const repo = initGitRepo(join(root, 'repo'))
    const homeDir = join(root, 'home')
    const logPath = join(root, 'log-prompt.json')
    const fakeAgy = join(root, 'fake-agy-prompt.mjs')
    createFakeRouterAgyScript(fakeAgy, logPath)

    const prevMaxTurns = process.env.SA_ROUTER_MAX_SESSION_TURNS
    process.env.SA_ROUTER_MAX_SESSION_TURNS = '2'
    const coord = new CoordinatorServer({
      paths: resolvePaths({ homeDir }),
      port: 0,
      adapters: { memory: new InMemoryExecutorAdapter() },
      settings: makeRouterSettings(),
      residentRouterAgyBin: fakeAgy,
      watchdogIntervalMs: null,
      notificationsEnabled: false,
    })
    await coord.start()
    try {
      // Turn 1: 冷启动首轮，包含全量规则且按关闭开关裁剪噪声
      await coord.residentRouter.handleTurn({
        surface: 'agy-app',
        clientSessionId: 'win-inc-1',
        workspace: repo,
        text: '第一轮消息',
      })
      // Turn 2: 同活会话续轮，保留防污染前缀但不再重复全量规则
      await coord.residentRouter.handleTurn({
        surface: 'agy-app',
        clientSessionId: 'win-inc-1',
        workspace: repo,
        text: '第二轮消息',
      })
      // Turn 3: 触发 maxSessionTurns=2 轮转，新会话首轮必须重新注入全量规则与连续性摘要
      await coord.residentRouter.handleTurn({
        surface: 'agy-app',
        clientSessionId: 'win-inc-1',
        workspace: repo,
        text: '第三轮轮转消息',
      })

      const log = JSON.parse(readFileSync(logPath, 'utf8')) as FakeRouterLog
      assert.equal(log.prompts.length, 3)
      const [p1, p2, p3] = log.prompts as [
        { sessionId: string; text: string },
        { sessionId: string; text: string },
        { sessionId: string; text: string },
      ]
      assert.equal(p1.sessionId, p2.sessionId, '第 1/2 轮应复用同一常驻会话')
      assert.notEqual(p2.sessionId, p3.sessionId, '第 3 轮应触发轮转建立新会话')

      assert.ok(p1.text.startsWith(INTERNAL_ROUTER_PROMPT_PREFIX))
      assert.ok(p1.text.includes('三层架构真源'))
      assert.ok(p1.text.includes('sa_submit'))
      assert.equal(p1.text.includes('sa_memory('), false, 'decisionMemory 关闭时不应注入 sa_memory 提示')
      assert.equal(p1.text.includes('sa_takeover'), false, 'crossSurfaceTakeover 关闭时不应注入 sa_takeover 提示')

      assert.ok(p2.text.startsWith(INTERNAL_ROUTER_PROMPT_PREFIX), '续轮仍须保留防污染前缀')
      assert.equal(p2.text.includes('三层架构真源'), false, '续轮不应重复注入全量静态规则')
      assert.ok(p2.text.length < p1.text.length * 0.35, `续轮 Prompt (${p2.text.length}) 应显著小于首轮 (${p1.text.length}) 的 35%`)

      assert.ok(p3.text.startsWith(INTERNAL_ROUTER_PROMPT_PREFIX))
      assert.ok(p3.text.includes('三层架构真源'), '轮转后的新会话首轮必须重新注入完整静态规则')
      assert.ok(p3.text.includes('前序对话连续性摘要'), '轮转后的新会话首轮必须携带连续性摘要')
    } finally {
      await coord.stop()
      if (prevMaxTurns === undefined) delete process.env.SA_ROUTER_MAX_SESSION_TURNS
      else process.env.SA_ROUTER_MAX_SESSION_TURNS = prevMaxTurns
    }

    // 兼容检查：直接调用 buildResidentRouterPrompt 缺省仍返回完整静态规则，紧凑快照省略同目录 workspace 与 0 值 revision
    const directPrompt = buildResidentRouterPrompt({
      envelope: { kind: 'window', surface: 'agy-app', clientSessionId: 'win-snap', workspace: repo, workspaces: [repo] },
      items: [{ triggerId: 'trg-s', text: '测试快照' }],
      snapshot: {
        activeTickets: [{
          id: 'T-1',
          title: '同目录工单',
          status: 'running',
          mode: 'write',
          workspace: repo,
          foregroundRevision: 0,
        }],
        recentTerminalTickets: [{
          id: 'T-2',
          title: '已完工单',
          status: 'completed',
          workspace: repo,
          foregroundRevision: 0,
          summary: 'x'.repeat(200),
          updatedAt: '2026-12-29T00:00:00.000Z',
        }],
        pendingAttentions: [],
      },
      routerHost: 'agy-cli',
    })
    assert.ok(directPrompt.includes('三层架构真源'))
    const activeLine = directPrompt.split('\n').find(l => l.startsWith('活跃工单快照:'))
    assert.ok(activeLine)
    const activeParsed = JSON.parse(activeLine.replace(/^活跃工单快照:\s*/, '')) as Array<Record<string, unknown>>
    assert.equal('workspace' in activeParsed[0]!, false, '与 envelope 相同的 workspace 应省略')
    assert.equal('foregroundRevision' in activeParsed[0]!, false, '0 值 foregroundRevision 应省略')
    const termLine = directPrompt.split('\n').find(l => l.startsWith('近期终态快照:'))
    assert.ok(termLine)
    const termParsed = JSON.parse(termLine.replace(/^近期终态快照:\s*/, '')) as Array<Record<string, unknown>>
    assert.equal('updatedAt' in termParsed[0]!, false, '近期终态快照应省略 updatedAt')
    assert.ok(String(termParsed[0]!.summary).length <= 121)
  })
})

test('T3.3.2-3: Resident Router tools/list 精简且不破坏外部 MCP 契约与 structuredContent', async () => {
  await withTempRoot(async root => {
    const repo = initGitRepo(join(root, 'repo'))
    const coord = new CoordinatorServer({
      paths: resolvePaths({ homeDir: join(root, 'home') }),
      port: 0,
      adapters: { memory: new InMemoryExecutorAdapter() },
      settings: makeRouterSettings(),
      watchdogIntervalMs: null,
      notificationsEnabled: false,
      residentRouterHandler: async input => {
        const res = await fetch(`http://127.0.0.1:${coord.port}/mcp`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            [RESIDENT_ROUTER_TOKEN_HEADER]: input.routerToken,
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'initialize', params: {} }),
        })
        const sid = res.headers.get('mcp-session-id') ?? ''
        const callRes = await postMcp(
          coord.port,
          { [RESIDENT_ROUTER_TOKEN_HEADER]: input.routerToken, 'Mcp-Session-Id': sid },
          {
            jsonrpc: '2.0',
            id: 10,
            method: 'tools/call',
            params: {
              name: 'sa_submit',
              arguments: {
                message: '统计 CSV',
                tasks: [{ title: '统计 orders.csv', instructions: '只读统计', mode: 'live_read' }],
              },
            },
          },
        )
        const rpcResult = (callRes.json.result ?? {}) as {
          content: Array<{ type: string; text: string }>
          structuredContent: { tickets: Array<Record<string, unknown>> }
        }
        const textObj = JSON.parse(rpcResult.content[0]!.text) as { tickets: Array<Record<string, unknown>> }
        assert.equal('coreId' in textObj.tickets[0]!, false, 'Resident Router content 文本不应包含 coreId')
        assert.equal('modelEvidenceSource' in textObj.tickets[0]!, false, 'Resident Router content 文本不应包含模型证据冗余字段')
        assert.equal(typeof rpcResult.structuredContent.tickets[0]!.coreId, 'string', 'structuredContent 应保留完整工单结构')
        return '已派单'
      },
    })
    await coord.start()
    try {
      // 外部 MCP tools/list（保持完整契约）
      const extInit = await postMcp(
        coord.port,
        { Authorization: `Bearer ${coord.authToken}` },
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      )
      assert.equal(extInit.status, 200)
      const extToolsRes = await postMcp(
        coord.port,
        { Authorization: `Bearer ${coord.authToken}`, 'Mcp-Session-Id': extInit.sessionId ?? '' },
        { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      )
      const extTools = ((extToolsRes.json.result as { tools: Array<Record<string, unknown>> }).tools) ?? []
      assert.ok(extTools.some(t => t.name === 'sa_policy'), '外部 MCP 应保留 sa_policy')
      const extPanel = extTools.find(t => t.name === 'sa_open_panel')
      assert.ok(extPanel && typeof extPanel._meta === 'object' && extPanel._meta !== null, '外部 MCP 应保留 sa_open_panel 与 _meta')

      // Resident Router tools/list（精简）
      const resInit = await postMcp(
        coord.port,
        { [RESIDENT_ROUTER_TOKEN_HEADER]: coord.residentRouter.routerToken },
        { jsonrpc: '2.0', id: 3, method: 'initialize', params: {} },
      )
      assert.equal(resInit.status, 200)
      const resToolsRes = await postMcp(
        coord.port,
        { [RESIDENT_ROUTER_TOKEN_HEADER]: coord.residentRouter.routerToken, 'Mcp-Session-Id': resInit.sessionId ?? '' },
        { jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} },
      )
      const resTools = ((resToolsRes.json.result as { tools: Array<{ name: string; _meta?: unknown; annotations?: unknown; inputSchema?: { properties?: Record<string, Record<string, unknown>> } }> }).tools) ?? []
      assert.equal(resTools.some(t => t.name === 'sa_policy'), false, 'Resident Router 不应暴露 sa_policy')
      assert.equal(resTools.some(t => t.name === 'sa_open_panel'), false, 'Resident Router 不应暴露 sa_open_panel')
      for (const tool of resTools) {
        assert.equal(tool._meta, undefined, `${tool.name} 不应带 _meta`)
        assert.equal(tool.annotations, undefined, `${tool.name} 不应带 annotations`)
        const props = tool.inputSchema?.properties ?? {}
        for (const forbidden of ['surface', 'clientSessionId', 'opId', 'repoCommonDir', 'all', 'eventRef', 'threads', 'targetPool', 'foregroundRevision']) {
          assert.equal(forbidden in props, false, `${tool.name} 不应暴露 ${forbidden}`)
        }
      }
      const extLen = JSON.stringify(extTools).length
      const resLen = JSON.stringify(resTools).length
      assert.ok(resLen < extLen * 0.55, `Resident tools/list (${resLen}) 应低于外部 (${extLen}) 的 55%`)

      // 触发活跃回合验证 tools/call content[0].text 精简而 structuredContent 完整
      const turnRes = await coord.residentRouter.handleTurn({
        surface: 'agy-app',
        clientSessionId: 'win-tools-1',
        workspace: repo,
        text: '请派单统计 CSV',
      })
      assert.equal(turnRes.reply, '已派单')
    } finally {
      await coord.stop()
    }
  })
})

test('T3.3.2-4: 纯进度/状态查询走零模型 Fast Path 且不漏 T-编号，多意图/排障反例必进 LLM Router', async () => {
  await withTempRoot(async root => {
    const repo = initGitRepo(join(root, 'repo'))
    let routerCalls = 0
    const coord = new CoordinatorServer({
      paths: resolvePaths({ homeDir: join(root, 'home') }),
      port: 0,
      adapters: { memory: new InMemoryExecutorAdapter() },
      settings: makeRouterSettings(),
      watchdogIntervalMs: null,
      notificationsEnabled: false,
      residentRouterHandler: async () => {
        routerCalls += 1
        return 'llm-handled'
      },
    })
    await coord.start()
    try {
      const submitted = coord.domain.submit({
        opId: 'sub-fp-status',
        workspace: repo,
        message: '准备任务',
        channel: { surface: 'agy-app', clientSessionId: 'win-status-1' },
        tasks: [
          { title: '统计 orders.csv 各颜色数量', instructions: '只读统计', mode: 'live_read', role: 'worker' },
          { title: '编写 summarize.mjs 脚本', instructions: '写脚本并测试', mode: 'write', role: 'worker' },
        ],
      })
      assert.equal(submitted.length, 2)
      await coord.supervisor.scheduleDispatch()

      const positives = [
        '进度怎么样',
        '两项任务进度怎么样',
        '当前有哪些后台任务',
        '查看任务状态',
      ]
      for (const text of positives) {
        const res = await coord.residentRouter.handleTurn({
          surface: 'agy-app',
          clientSessionId: 'win-status-1',
          workspace: repo,
          text,
        })
        assert.equal(res.route, 'fast_path', `正例「${text}」应走 fast_path`)
        assert.equal(res.fastPathKind, 'status', `正例「${text}」fastPathKind 应为 status`)
        assert.equal(res.routerInvoked, false)
        assert.ok(res.reply.includes('统计 orders.csv 各颜色数量'), `回复应含任务标题: ${res.reply}`)
        assert.ok(res.reply.includes('编写 summarize.mjs 脚本'), `回复应含任务标题: ${res.reply}`)
        assert.equal(/\bT-\d+\b/.test(res.reply), false, `回复不得暴露 T- 内部编号: ${res.reply}`)
      }
      assert.equal(routerCalls, 0, '纯进度/状态查询不应唤醒 LLM Router')

      const negatives = [
        '两项任务进度怎么样，顺便把汇总脚本暂停了',
        '进度怎么样，如果没写完就加上 total 字段',
        '查看 T-1 的详细报错日志',
        '解释一下这个状态机的状态转换',
        '为什么卡住',
      ]
      for (const text of negatives) {
        const res = await coord.residentRouter.handleTurn({
          surface: 'agy-app',
          clientSessionId: 'win-status-1',
          workspace: repo,
          text,
        })
        assert.equal(res.route, 'resident_router', `反例「${text}」严禁被状态快路径误吞`)
        assert.equal(res.routerInvoked, true)
      }
      assert.equal(routerCalls, negatives.length)
    } finally {
      await coord.stop()
    }
  })
})
