/** @author Pjh */
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { renderPanelHtml } from '../src/panel.ts'
import { resolvePaths } from '../src/paths.ts'
import { InMemoryExecutorAdapter } from './in-memory-adapter.ts'
import { withFeatures } from './test-features.ts'

const NO_WORKSPACE = 'sa:no-workspace'

function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'super-agent-panel-mainline-')))
  return run(dir).finally(() => rmSync(dir, { recursive: true, force: true }))
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolveFn => setTimeout(resolveFn, ms))
}

interface McpRpcResponse {
  readonly result?: {
    readonly structuredContent?: Record<string, unknown>
    readonly isError?: boolean
    readonly content?: ReadonlyArray<{ readonly text?: string }>
  }
  readonly error?: { readonly message: string }
}

interface McpClient {
  readonly sessionId: string
  request(method: string, params?: Record<string, unknown>): Promise<McpRpcResponse>
  call(name: string, args?: Record<string, unknown>): Promise<Record<string, unknown>>
}

async function openMcpClient(
  coordinator: CoordinatorServer,
  headers: Record<string, string> = {},
): Promise<McpClient> {
  const url = `http://127.0.0.1:${coordinator.port}/mcp`
  const base = { 'Content-Type': 'application/json', Authorization: `Bearer ${coordinator.authToken}` }
  const init = await fetch(url, {
    method: 'POST',
    headers: { ...base, ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  })
  assert.equal(init.status, 200)
  const sessionId = init.headers.get('mcp-session-id')!
  let seq = 1
  const request: McpClient['request'] = async (method, params = {}) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { ...base, 'Mcp-Session-Id': sessionId },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++seq, method, params }),
    })
    return await res.json() as McpRpcResponse
  }
  return {
    sessionId,
    request,
    call: async (name, args = {}) => {
      const payload = await request('tools/call', { name, arguments: args })
      if (payload.error) throw new Error(payload.error.message)
      return payload.result?.structuredContent ?? {}
    },
  }
}

class FakeElement {
  readonly attrs: Record<string, string> = {}
  readonly listeners = new Map<string, ((event: unknown) => void)[]>()
  children: (FakeElement | string)[] = []
  value = ''
  checked = false
  disabled = false
  hidden = false
  className = ''

  constructor(readonly tagName: string) {}

  setAttribute(name: string, value: unknown): void { this.attrs[name] = String(value) }
  append(...nodes: (FakeElement | string)[]): void { this.children.push(...nodes) }
  addEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
  }
  fire(type: string): void { for (const listener of this.listeners.get(type) ?? []) listener({ target: this }) }
  get textContent(): string {
    return this.children.map(child => (typeof child === 'string' ? child : child.textContent)).join('')
  }
  set textContent(value: string) { this.children = value === '' ? [] : [value] }
  find(predicate: (el: FakeElement) => boolean): FakeElement[] {
    const hits: FakeElement[] = predicate(this) ? [this] : []
    for (const child of this.children) if (typeof child !== 'string') hits.push(...child.find(predicate))
    return hits
  }
  byAttr(name: string, value: string): FakeElement[] { return this.find(el => el.attrs[name] === value) }
}

interface RpcMessage {
  readonly jsonrpc: string
  readonly id?: number
  readonly method?: string
  readonly params?: Record<string, unknown>
}

async function mountPanel(coordinator: CoordinatorServer, client: McpClient) {
  const root = new FakeElement('main')
  const toolCalls: Array<{ name: string; arguments: Record<string, unknown> }> = []
  const messageListeners: Array<(event: { data: unknown }) => void> = []
  let inflight = 0

  const deliver = (data: unknown) => { for (const listener of messageListeners) listener({ data }) }
  const respond = async (message: RpcMessage) => {
    inflight++
    try {
      if (message.method === 'ui/initialize') {
        deliver({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            protocolVersion: message.params?.protocolVersion,
            hostCapabilities: { serverTools: {} },
            hostContext: { theme: 'dark', styles: { variables: {} } },
          },
        })
      } else if (message.method === 'tools/call') {
        const name = String(message.params?.name ?? '')
        const args = (message.params?.arguments ?? {}) as Record<string, unknown>
        toolCalls.push(JSON.parse(JSON.stringify({ name, arguments: args })) as { name: string; arguments: Record<string, unknown> })
        const payload = await client.request('tools/call', { name, arguments: args })
        deliver({ jsonrpc: '2.0', id: message.id, ...(payload.error ? { error: payload.error } : { result: payload.result }) })
      }
    } finally {
      inflight--
    }
  }

  const sandbox = {
    document: {
      activeElement: null,
      getElementById: () => root,
      createElement: (tag: string) => new FakeElement(tag),
      documentElement: { scrollHeight: 640, style: { setProperty: () => {} } },
    },
    window: {
      parent: { postMessage: (message: RpcMessage) => { void respond(message) } },
      addEventListener: (type: string, listener: (event: { data: unknown }) => void) => {
        if (type === 'message') messageListeners.push(listener)
      },
    },
    setInterval: () => 0,
  }
  const script = /<script>([\s\S]*)<\/script>/.exec(renderPanelHtml())![1]!
  vm.runInNewContext(script, sandbox)

  const settle = async () => {
    for (let stable = 0; stable < 3;) {
      await sleep(10)
      stable = inflight === 0 ? stable + 1 : 0
    }
  }
  await settle()
  return { root, toolCalls, deliver, settle }
}

test('panel-mainline 1: 默认 AGY App 主线准确反映单端自动路由、隐藏已关闭入口与池、不虚报 0/20 槽位且点击池正确跳转', async () => {
  await withTempDir(async dir => {
    const paths = resolvePaths({ homeDir: join(dir, 'home') })
    const adapter = new InMemoryExecutorAdapter()
    const coordinator = new CoordinatorServer({
      paths,
      port: 0,
      adapters: { memory: adapter },
      coalesceMs: 60,
      notificationsEnabled: false,
      watchdogIntervalMs: null,
    })
    await coordinator.start()
    try {
      const client = await openMcpClient(coordinator, {
        'x-super-agent-surface': 'agy-app',
        'x-super-agent-client-session': 'tab-mainline',
      })
      await client.call('sa_policy', { action: 'set', surface: 'agy-app', mode: 'auto-route' })
      const submitted = await client.call('sa_submit', {
        opId: 'op-mainline-1',
        workspace: NO_WORKSPACE,
        message: '核查插件页面状态',
        surface: 'agy-app',
        clientSessionId: 'tab-mainline',
        tasks: [{ title: '核查插件页面状态', instructions: '只读核查', mode: 'live_read', role: 'worker' }],
      })
      const ticketId = ((submitted.tickets as Array<{ id: string }>)[0]!).id

      const panel = await mountPanel(coordinator, await openMcpClient(coordinator))

      const policyBadge = panel.root.byAttr('data-role', 'policy-default-badge')[0]!
      assert.ok(policyBadge.textContent.includes('已启用'), `agy-app 单端开启时徽标必须显示已启用，实际: ${policyBadge.textContent}`)
      assert.equal(policyBadge.attrs['data-status'], 'running')
      const policyBarText = panel.root.byAttr('data-role', 'policy-bar')[0]!.textContent
      assert.ok(!policyBarText.includes('三端'), '仅开启 AGY App 主线时不得显示“三端”文案')
      assert.ok(policyBarText.includes('/direct') && policyBarText.includes('/sa session'), '主线策略卡片应提示单窗直通与单窗开关命令')
      assert.equal(panel.root.byAttr('data-surface', 'codex-cli').length, 0, 'codexSurface 关闭时不得暴露 codex-cli 策略下拉框')
      assert.equal(panel.root.byAttr('data-surface', 'agy-cli').length, 0, 'agyCliSurface 关闭时不得暴露 agy-cli 策略下拉框')

      panel.root.byAttr('data-action', 'toggle-default-policy')[0]!.fire('click')
      await panel.settle()
      assert.equal(coordinator.domain.getAutoRoutePolicy().surfaces['agy-app'], 'passthrough', '一键切换应可将单端开启的 agy-app 切回原生直通')
      assert.ok(panel.root.byAttr('data-role', 'policy-default-badge')[0]!.textContent.includes('原生直通'))

      panel.root.byAttr('data-action', 'toggle-default-policy')[0]!.fire('click')
      await panel.settle()
      assert.equal(coordinator.domain.getAutoRoutePolicy().surfaces['agy-app'], 'auto-route', '再次点击应仅开启 agy-app 自动路由')

      const poolsSection = panel.root.byAttr('data-role', 'pools')[0]!
      assert.ok(!poolsSection.textContent.includes('双执行池'), 'codexSurface 关闭时不得显示双执行池标题')
      assert.equal(panel.root.byAttr('data-role', 'pool-bar').length, 1, 'codexSurface 关闭时仅渲染 1 个可用执行池')
      assert.equal(panel.root.byAttr('data-pool', 'codex-cli').length, 0, 'codexSurface 关闭且无活跃槽位时不渲染 codex-cli 占用行')

      const kpiToggleText = panel.root.byAttr('data-action', 'toggle-kpi')[0]!.textContent
      assert.ok(kpiToggleText.includes('槽位 1/8'), `仅启用 agy-cli 池时槽位总容量应为单池 8（非双池 16），实际: ${kpiToggleText}`)
      const topoPools = panel.root.byAttr('data-node', 'pools')[0]!.textContent
      assert.ok(topoPools.includes('1 Pool') && topoPools.includes('1/8 槽位'), `拓扑池节点应为 1 Pool / 1/8，实际: ${topoPools}`)

      assert.equal(panel.root.byAttr('data-role', 'takeover').length, 0, 'crossSurfaceTakeover 关闭时不得渲染失效的 takeover 命令')

      panel.root.byAttr('data-pool', 'agy-cli')[0]!.fire('click')
      await panel.settle()
      assert.equal(panel.root.byAttr('data-tab', 'tickets')[0]!.attrs['data-active'], 'true')
      assert.equal(panel.root.byAttr('data-ticket-id', ticketId).length, 1, '点击 agy-cli 执行池后应显示 AGY App 主线工单，而非过滤成空')

      const teamSection = panel.root.byAttr('data-role', 'team-section')[0]!
      assert.equal(teamSection.byAttr('data-role', 'coordinator-card').length, 1)
      assert.equal(teamSection.byAttr('data-role', 'router-role-card').length, 1, '协作角色区应展示常驻 Router 角色卡片')
      assert.equal(teamSection.byAttr('data-role', 'watchdog-role-card').length, 1, '协作角色区应展示 Watchdog 角色卡片')
    } finally {
      await coordinator.stop()
    }
  })
})

test('panel-mainline 2: 待合入直达横幅、状态筛选、交付阶段中文化、历史关闭池用量提示、已归档开关与回执全量展开', async () => {
  await withTempDir(async dir => {
    const paths = resolvePaths({ homeDir: join(dir, 'home') })
    const coordinator = new CoordinatorServer({
      paths,
      port: 0,
      adapters: { memory: new InMemoryExecutorAdapter() },
      coalesceMs: 60,
      notificationsEnabled: false,
      watchdogIntervalMs: null,
    })
    await coordinator.start()
    try {
      const panel = await mountPanel(coordinator, await openMcpClient(coordinator))
      const outboxItems = Array.from({ length: 15 }, (_, idx) => ({
        id: `ob-${idx + 1}`,
        ticketId: 'T-10',
        kind: idx === 14 ? 'acknowledgement' : 'reply',
        status: idx === 13 ? 'dropped' : 'sent',
        text: `第 ${idx + 1} 条回执正文`,
        createdAt: `2026-12-31T14:${String(idx).padStart(2, '0')}:00.000Z`,
      }))
      panel.deliver({
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-result',
        params: {
          structuredContent: {
            features: { agyCliSurface: false, codexSurface: false, crossSurfaceTakeover: false, watchdogSemantic: false },
            archivedCount: 4,
            archiveRetentionDays: 14,
            policy: { version: 2, defaultMode: 'passthrough', surfaces: { 'agy-app': 'auto-route', 'agy-cli': 'inherit', 'codex-cli': 'inherit' } },
            pools: [
              { poolKey: 'agy-cli', enabled: true, maxWorkers: 10, activeSlots: 0, queuedCount: 0, rateLimited: false, tokenUsage: { totalTokens: 68900000, inputTokens: 60000000, cachedInputTokens: 53400000, outputTokens: 8900000 } },
              { poolKey: 'codex-cli', enabled: false, maxWorkers: 10, activeSlots: 0, queuedCount: 0, rateLimited: false, tokenUsage: { totalTokens: 3610000, inputTokens: 3000000, cachedInputTokens: 2700000, outputTokens: 610000 } },
            ],
            tickets: [
              { id: 'T-10', title: '最新已交付单', mode: 'write', status: 'completed', deliveryStage: 'delivered', holdsSlot: false, surface: 'agy-app', poolKey: 'agy-cli', workspace: NO_WORKSPACE, updatedAt: '2026-12-31T15:00:00.000Z' },
              { id: 'T-09', title: '较早待合入单', mode: 'write', status: 'completed', deliveryStage: 'committed_unmerged', holdsSlot: false, surface: 'agy-app', poolKey: 'agy-cli', workspace: NO_WORKSPACE, updatedAt: '2026-12-31T14:00:00.000Z' },
              { id: 'T-08', title: '已失败单', mode: 'live_read', status: 'failed', deliveryStage: 'aborted', holdsSlot: false, surface: 'agy-app', poolKey: 'agy-cli', workspace: NO_WORKSPACE, updatedAt: '2026-12-31T14:30:00.000Z' },
            ],
            attentions: [],
            outbox: outboxItems,
            routerSessions: [],
            workspaces: [NO_WORKSPACE],
          },
        },
      })

      const disabledNote = panel.root.byAttr('data-role', 'disabled-pools-note')[0]!
      assert.ok(disabledNote.textContent.includes('codex-cli') && disabledNote.textContent.includes('3.61M tok'), '已关闭池存在历史用量时应以折叠提示说明，不虚增槽位')

      const orderedIds = panel.root.find(el => 'data-ticket-id' in el.attrs).map(el => el.attrs['data-ticket-id'])
      assert.deepEqual(orderedIds, ['T-09', 'T-10', 'T-08'], '待合入工单应置顶在普通终态单之前')

      const unmergedCard = panel.root.byAttr('data-ticket-id', 'T-09')[0]!
      assert.ok(unmergedCard.textContent.includes('已提交待合入'), '交付阶段必须中文化展示')
      assert.ok(!unmergedCard.textContent.includes('committed_unmerged'), '不得直接暴露英文 deliveryStage 枚举')
      assert.ok(unmergedCard.textContent.includes('写入'), '工单卡片应展示读写模式徽标')

      const pendingBanner = panel.root.byAttr('data-role', 'pending-delivery-banner')[0]!
      assert.ok(pendingBanner.textContent.includes('待合入/核实') && pendingBanner.textContent.includes('较早待合入单'))
      pendingBanner.fire('click')
      assert.equal(panel.root.byAttr('data-tab', 'tickets')[0]!.attrs['data-active'], 'true')
      assert.deepEqual(panel.root.find(el => 'data-ticket-id' in el.attrs).map(el => el.attrs['data-ticket-id']), ['T-09'], '点击待合入横幅应直接筛选出待合入工单')

      panel.root.byAttr('data-status-filter', 'all')[0]!.fire('click')
      assert.equal(panel.root.find(el => 'data-ticket-id' in el.attrs).length, 3)

      const archivedToggle = panel.root.byAttr('data-role', 'archived-toggle')[0]!
      archivedToggle.checked = true
      archivedToggle.fire('change')
      await panel.settle()
      assert.equal(panel.toolCalls.at(-1)?.arguments.includeArchived, true, '勾选已归档开关必须透传 includeArchived=true')

      panel.deliver({
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-result',
        params: {
          structuredContent: {
            features: { agyCliSurface: false, codexSurface: false, crossSurfaceTakeover: false, watchdogSemantic: false },
            policy: { version: 2, defaultMode: 'passthrough', surfaces: { 'agy-app': 'auto-route', 'agy-cli': 'inherit', 'codex-cli': 'inherit' } },
            pools: [{ poolKey: 'agy-cli', enabled: true, maxWorkers: 10, activeSlots: 0, queuedCount: 0, rateLimited: false, tokenUsage: null }],
            tickets: [{ id: 'T-10', title: '最新已交付单', mode: 'write', status: 'completed', deliveryStage: 'delivered', holdsSlot: false, surface: 'agy-app', poolKey: 'agy-cli', workspace: NO_WORKSPACE, updatedAt: '2026-12-31T15:00:00.000Z' }],
            attentions: [],
            outbox: outboxItems,
            routerSessions: [],
            workspaces: [NO_WORKSPACE],
          },
        },
      })
      const receiptsInitial = panel.root.find(el => 'data-outbox-status' in el.attrs)
      assert.equal(receiptsInitial.length, 12, '默认展示最近 12 条回执')
      assert.ok(receiptsInitial[0]!.textContent.includes('已受理'), 'acknowledgement 应中文化为 已受理')
      assert.ok(receiptsInitial[1]!.textContent.includes('已丢弃'), 'dropped 状态应中文化为 已丢弃')
      const expandOutboxBtn = panel.root.byAttr('data-action', 'toggle-all-outbox')[0]!
      expandOutboxBtn.fire('click')
      assert.equal(panel.root.find(el => 'data-outbox-status' in el.attrs).length, 15, '点击展开全部回执后应展示全部 15 条')
    } finally {
      await coordinator.stop()
    }
  })
})

test('panel-mainline 3: 开启多入口开关时动态展示双池、部分启用策略状态与 takeover 命令', async () => {
  await withTempDir(async dir => {
    const paths = resolvePaths({ homeDir: join(dir, 'home') })
    const coordinator = new CoordinatorServer({
      paths,
      port: 0,
      settings: withFeatures(['agyCliSurface', 'codexSurface', 'crossSurfaceTakeover']),
      adapters: { memory: new InMemoryExecutorAdapter() },
      coalesceMs: 60,
      notificationsEnabled: false,
      watchdogIntervalMs: null,
    })
    await coordinator.start()
    try {
      const client = await openMcpClient(coordinator)
      await client.call('sa_policy', { action: 'set', surface: 'agy-app', mode: 'auto-route' })
      await client.call('sa_submit', {
        opId: 'op-multi-1',
        workspace: NO_WORKSPACE,
        message: '多端测试',
        surface: 'agy-app',
        clientSessionId: 'tab-multi',
        tasks: [{ title: '多端测试', instructions: '只读核查', mode: 'live_read', role: 'worker' }],
      })

      const panel = await mountPanel(coordinator, await openMcpClient(coordinator))
      const badge = panel.root.byAttr('data-role', 'policy-default-badge')[0]!
      assert.ok(badge.textContent.includes('部分启用'), `多入口仅开 agy-app 时应标注部分启用，实际: ${badge.textContent}`)
      assert.equal(panel.root.byAttr('data-role', 'surface-policy').length, 3, '开启多入口开关时应渲染 3 个入口下拉框')
      assert.equal(panel.root.byAttr('data-role', 'pool-bar').length, 2, '开启 codexSurface 时应渲染双执行池')
      assert.ok(panel.root.byAttr('data-role', 'pools')[0]!.textContent.includes('双执行池'))
      assert.equal(panel.root.byAttr('data-role', 'takeover').length, 1, '开启 crossSurfaceTakeover 时应展示接管命令')
    } finally {
      await coordinator.stop()
    }
  })
})
