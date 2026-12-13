/** @author Pjh 代码审查（725b2f9）修复回归测试：覆盖 P0/P1/P2 与半接线收口。 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DEFAULT_HOST_ROUTING_SETTINGS } from '../src/contracts.ts'
import {
  acceptA2A,
  answerA2AAttention,
  cancelA2A,
  completeA2A,
  delegateA2A,
  raiseA2AAttention,
  reportA2AProgress,
} from '../src/a2a-delegation.ts'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { InMemoryExecutorAdapter } from '../src/in-memory-adapter.ts'
import { applyWatchdogPolicyAdjustment, IndependentWatchdog } from '../src/independent-watchdog.ts'
import { ingestLocalSource } from '../src/local-source.ts'
import { resolvePaths } from '../src/paths.ts'
import { loadHostRoutingSettings } from '../src/settings.ts'
import { grantTrialPreauth } from '../src/trial-preauth.ts'

test('审查修复 P0-1：预算超限暂停自身，不击穿 dispatchLaunches 且不阻塞同池其他工单', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sa-rv-budget-')))
  const ws = join(root, 'repo')
  mkdirSync(ws)
  const paths = resolvePaths({ homeDir: join(root, 'home') })
  const adapter = new InMemoryExecutorAdapter()
  const c = new CoordinatorServer({
    paths, port: 0, settings: DEFAULT_HOST_ROUTING_SETTINGS, adapters: { memory: adapter }, watchdogIntervalMs: null,
  })
  await c.start()
  t.after(() => c.stop())

  const [over, ok] = c.domain.submit({
    opId: 'rv-budget', workspace: ws,
    channel: { surface: 'codex-cli', clientSessionId: 'rv-s1' },
    message: 'two',
    tasks: [
      { title: 'over', instructions: 'do', mode: 'live_read', role: 'reviewer', budgetTokens: 100 },
      { title: 'ok', instructions: 'do', mode: 'live_read', role: 'reviewer' },
    ],
  })
  c.domain.store.saveWorkerHandle({
    assignmentId: 'prev-over', ticketId: over!.id, generation: 1, adapter: 'memory',
    hostSessionId: 's-prev', hostTurnId: null, pgid: null, launchAttemptId: 'la-prev',
    requirementsVersion: 1, accessMode: 'live_read', workspaceDir: ws, dependencyReports: {},
    tokenUsage: {
      totalTokens: 500, inputTokens: 400, cachedInputTokens: 0, cacheWriteInputTokens: 0,
      outputTokens: 100, reasoningOutputTokens: 0, source: 'worker-report', updatedAt: new Date().toISOString(),
    },
    status: 'failed', startedAt: new Date().toISOString(), endedAt: new Date().toISOString(),
  })

  await c.runDispatchTick()
  assert.equal(c.domain.get(over!.id)?.status, 'paused')
  assert.match(c.domain.get(over!.id)?.waitReason ?? '', /预算/)
  assert.equal(c.domain.get(ok!.id)?.status, 'running')
})

test('审查修复 P0-2：/watchdog/explain 与 /router/delivery-audit 拒绝跨目录越权读取，且 sa_status 返回 subtaskTree', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sa-rv-scope-')))
  const wsA = join(root, 'repoA')
  const wsB = join(root, 'repoB')
  mkdirSync(wsA)
  mkdirSync(wsB)
  const paths = resolvePaths({ homeDir: join(root, 'home') })
  const adapter = new InMemoryExecutorAdapter()
  const c = new CoordinatorServer({
    paths, port: 0, settings: DEFAULT_HOST_ROUTING_SETTINGS, adapters: { memory: adapter }, watchdogIntervalMs: null,
  })
  await c.start()
  t.after(() => c.stop())

  const [tA] = c.domain.submit({
    opId: 'rv-tA', workspace: wsA,
    channel: { surface: 'codex-cli', clientSessionId: 'sess-A' },
    message: 'a', tasks: [{ title: 'A', instructions: 'do', mode: 'live_read', role: 'reviewer' }],
  })
  c.domain.spawnChildTicket({
    opId: 'rv-tA-child', parentTicketId: tA!.id, title: 'child', instructions: 'read', mode: 'live_read', role: 'reviewer',
  })
  c.domain.store.enqueueOutbox({
    id: 'rv-out-A',
    channel: { source: 'local:codex-cli', thread: 'sess-A', address: { surface: 'codex-cli', clientSessionId: 'sess-A', workspace: wsA } },
    kind: 'notice',
    ticketId: tA!.id,
    text: 'notice for A',
  }, false)
  const outboxId = 'rv-out-A'

  const headers = { Authorization: `Bearer ${c.authToken}` }
  const denyExplain = await fetch(
    `http://127.0.0.1:${c.port}/watchdog/explain?${new URLSearchParams({ ticket: tA!.id, workspace: wsB, surface: 'codex-cli', clientSessionId: 'sess-B' })}`,
    { headers },
  )
  assert.equal(denyExplain.status, 403)

  const denyAudit = await fetch(
    `http://127.0.0.1:${c.port}/router/delivery-audit?${new URLSearchParams({ outboxId: outboxId!, workspace: wsB, surface: 'codex-cli', clientSessionId: 'sess-B' })}`,
    { headers },
  )
  assert.equal(denyAudit.status, 403)

  const allowExplain = await fetch(
    `http://127.0.0.1:${c.port}/watchdog/explain?${new URLSearchParams({ ticket: tA!.id, workspace: wsA, surface: 'codex-cli', clientSessionId: 'sess-A' })}`,
    { headers },
  )
  assert.equal(allowExplain.status, 200)

  // POST /router/foreground 带 workbenchIdentity 执行映射接管并返回非人工 systemTurn
  const mappedRes = await fetch(`http://127.0.0.1:${c.port}/router/foreground`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      id: tA!.id, surface: 'codex-cli', workspace: wsA, clientSessionId: 'sess-A2',
      action: 'takeover', foregroundRevision: 0,
      projectMappings: [{ accountId: 'acct-1', executionLocation: 'vps-1', hostRoot: wsA }],
      workbenchIdentity: {
        accountId: 'acct-1', executionLocation: 'vps-1', hostWorkspace: wsA,
        entry: 'web-workbench', surface: 'codex-cli', clientSessionId: 'sess-A2',
      },
    }),
  })
  assert.equal(mappedRes.status, 200)
  const mapped = await mappedRes.json() as Record<string, any>
  assert.equal(mapped.foregroundRevision, 1)
  assert.equal(mapped.systemTurn.human, false)
  assert.equal(mapped.systemTurn.authorizesNewWork, false)

  // MCP sa_diagnose 跨目录拒读
  const initRes = await fetch(`http://127.0.0.1:${c.port}/mcp`, {
    method: 'POST',
    headers: {
      ...headers,
      'Content-Type': 'application/json',
      'x-super-agent-surface': 'codex-cli',
      'x-super-agent-client-session': 'sess-B',
      'x-super-agent-workspace': wsB,
    },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
    }),
  })
  const sidB = initRes.headers.get('mcp-session-id')!
  const diagRes = await fetch(`http://127.0.0.1:${c.port}/mcp`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json', 'mcp-session-id': sidB },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'sa_diagnose', arguments: { id: tA!.id } } }),
  })
  const diagJson = await diagRes.json() as { error?: { message?: string }; result?: { isError?: boolean; content?: Array<{ text: string }> } }
  const diagText = diagJson.error?.message ?? diagJson.result?.content?.[0]?.text ?? ''
  assert.match(diagText, /不属于当前工作区/)

  // MCP sa_status 返回 subtaskTree
  const initA = await fetch(`http://127.0.0.1:${c.port}/mcp`, {
    method: 'POST',
    headers: {
      ...headers,
      'Content-Type': 'application/json',
      'x-super-agent-surface': 'codex-cli',
      'x-super-agent-client-session': 'sess-A2',
      'x-super-agent-workspace': wsA,
    },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
    }),
  })
  const sidA = initA.headers.get('mcp-session-id')!
  const statusRes = await fetch(`http://127.0.0.1:${c.port}/mcp`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json', 'mcp-session-id': sidA },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'sa_status', arguments: { id: tA!.id } } }),
  })
  const statusJson = await statusRes.json() as { result?: { structuredContent?: { subtaskTree?: { childIds?: string[] } } } }
  assert.equal(statusJson.result?.structuredContent?.subtaskTree?.childIds?.length, 1)
})

test('审查修复 P1：A2A 角色防伪造/过期/取消、preauth 防覆盖、Watchdog 策略生效与 worktree 精准匹配', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sa-rv-p1-')))
  const homeA = join(root, 'homeA')
  const homeB = join(root, 'homeB')
  const ws = join(root, 'repo')
  mkdirSync(ws)
  const pathsA = resolvePaths({ homeDir: homeA })
  const pathsB = resolvePaths({ homeDir: homeB })
  const cA = new CoordinatorServer({ paths: pathsA, port: 0, settings: DEFAULT_HOST_ROUTING_SETTINGS, adapters: { memory: new InMemoryExecutorAdapter() }, watchdogIntervalMs: null })
  const cB = new CoordinatorServer({ paths: pathsB, port: 0, settings: DEFAULT_HOST_ROUTING_SETTINGS, adapters: {}, watchdogIntervalMs: null })
  await cA.start()
  await cB.start()
  t.after(async () => { await cA.stop(); await cB.stop() })

  const future = '2027-06-01T00:00:00Z'
  const dlg = delegateA2A({ fromHome: homeA, toHome: homeB, opId: 'rv-a2a', scope: 'check', expiresAt: future })
  // 发起方不能自 accept
  assert.throws(() => acceptA2A(homeA, homeB, dlg.id), /角色方向不匹配/)
  // 接收方 accept → raise attention 后不能自 answer
  acceptA2A(homeB, homeA, dlg.id)
  reportA2AProgress(homeB, homeA, dlg.id, 'working')
  raiseA2AAttention(homeB, homeA, dlg.id, 'confirm?')
  assert.throws(() => answerA2AAttention(homeB, homeA, dlg.id, 'self-yes'), /角色方向不匹配/)
  // 过期阻断
  assert.throws(() => answerA2AAttention(homeA, homeB, dlg.id, 'late', '2028-01-01T00:00:00Z'), /已过期/)
  answerA2AAttention(homeA, homeB, dlg.id, 'ok')
  // 发起方不能自 complete
  assert.throws(() => completeA2A(homeA, homeB, dlg.id, 'fake', 'report:1'), /角色方向不匹配/)
  // cancelA2A
  assert.equal(cancelA2A(homeA, homeB, dlg.id).status, 'cancelled')

  // preauth 禁止同名覆盖重置额度
  grantTrialPreauth(cA.domain.store, { id: 'no-overwrite', workspace: ws, allowedSources: ['ci'], maxTrials: 1, expiresAt: future })
  assert.throws(() => grantTrialPreauth(cA.domain.store, { id: 'no-overwrite', workspace: ws, allowedSources: ['ci'], maxTrials: 5, expiresAt: future }), /已存在/)

  // Watchdog 策略调整动态生效 + T-1 不再误掩盖 T-10 worktree
  const [t1] = cA.domain.submit({ opId: 'rv-t1', workspace: ws, channel: { surface: 'codex-cli', clientSessionId: 's1' }, message: 'm', tasks: [{ title: 't1', instructions: 'do', mode: 'live_read', role: 'reviewer' }] })
  assert.equal(t1!.id, 'T-01')
  mkdirSync(join(pathsA.worktreeDir, 'wt-T-01-active'), { recursive: true })
  mkdirSync(join(pathsA.worktreeDir, 'wt-T-010-stale'), { recursive: true })
  applyWatchdogPolicyAdjustment(pathsA, { opId: 'wp-1', author: 'user', reason: 'tighten', hardTimeoutMs: 5000 })
  const obs = await new IndependentWatchdog(pathsA).inspectOnce()
  assert.equal(obs.policy.hardTimeoutMs, 5000)
  assert.ok((obs as any).infrastructure.orphanedWorktrees.includes('wt-T-010-stale'))
  assert.ok(!(obs as any).infrastructure.orphanedWorktrees.includes('wt-T-01-active'))
})

test('审查修复 P1/P2：Outbox 脱敏、local-source 撤回重放返回 retracted、settings fallbackModels 解析', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sa-rv-p2-')))
  const ws = join(root, 'repo')
  mkdirSync(ws)
  const settingsPath = join(root, 'settings.json')
  writeFileSync(settingsPath, JSON.stringify({
    sources: { enabled: true, local: [{ kind: 'email', instance: 'm.test', account: 'u', workspace: ws, allowedAuthors: ['u'] }] },
    pools: {
      'codex-cli': {
        roles: { worker: { model: 'primary-m', fallbacks: [{ model: 'fallback-m', reasoningEffort: 'low' }] } },
      },
    },
  }))
  const loaded = loadHostRoutingSettings(settingsPath)
  assert.equal(loaded.pools['codex-cli'].roles.worker.fallbacks?.[0]?.model, 'fallback-m')

  const paths = resolvePaths({ homeDir: join(root, 'home') })
  const c = new CoordinatorServer({
    paths, port: 0, settings: loaded, adapters: { memory: new InMemoryExecutorAdapter() }, watchdogIntervalMs: null,
  })
  await c.start()
  t.after(() => c.stop())

  // Outbox 脱敏
  c.domain.store.enqueueOutbox({
    id: 'out-secret',
    channel: { source: 'local:codex-cli', thread: 's1', address: { surface: 'codex-cli', clientSessionId: 's1', workspace: ws } },
    kind: 'notice',
    text: 'leak SA_CANARY_SECRET_outbox99',
  }, false)
  const stored = c.domain.store.listOutbox('pending').find(x => x.id === 'out-secret')!
  assert.ok(!stored.text.includes('SA_CANARY_SECRET_outbox99'))
  assert.match(stored.text, /\[REDACTED_SECRET\]/)

  // local-source 撤回后重放返回 retracted
  ingestLocalSource(c.domain, {
    source: 'email', instance: 'm.test', account: 'u', workspace: ws,
    actorId: 'u', eventId: 'ev-ret', thread: 'th-ret', text: 'hello',
  })
  ingestLocalSource(c.domain, {
    source: 'email', instance: 'm.test', account: 'u', workspace: ws,
    actorId: 'u', eventId: 'ev-ret', thread: 'th-ret', text: 'hello', retracted: true,
  })
  const replay = ingestLocalSource(c.domain, {
    source: 'email', instance: 'm.test', account: 'u', workspace: ws,
    actorId: 'u', eventId: 'ev-ret', thread: 'th-ret', text: 'hello',
  })
  assert.equal(replay?.route, 'retracted')
})
