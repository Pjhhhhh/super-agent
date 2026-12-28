import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { buildSeatbeltProfile, SANDBOX_EXEC_PATH } from '../src/adapters/seatbelt.ts'
import { DEFAULT_HOST_ROUTING_SETTINGS, type HostRoutingSettings } from '../src/contracts.ts'
import { Domain } from '../src/domain.ts'
import { RECOMMENDED_AGY_TASK_MODELS } from '../src/model-router.ts'
import { renderPanelHtml } from '../src/panel.ts'
import { resolvePaths } from '../src/paths.ts'
import { loadHostRoutingSettings } from '../src/settings.ts'
import { buildErrorFingerprint, Watchdog } from '../src/watchdog.ts'
import { InMemoryExecutorAdapter } from './in-memory-adapter.ts'
import { withFeatures } from './test-features.ts'

function withTempRoot(run: (root: string) => Promise<void> | void): Promise<void> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sa-dec23-fix-')))
  return Promise.resolve().then(() => run(root)).finally(() => rmSync(root, { recursive: true, force: true }))
}

function makeTaskModelSettings(): HostRoutingSettings {
  return {
    ...DEFAULT_HOST_ROUTING_SETTINGS,
    pools: {
      ...DEFAULT_HOST_ROUTING_SETTINGS.pools,
      'agy-app': {
        ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-app'],
        roles: {
          ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-app'].roles,
          worker: { model: 'gemini-4-neon-high' },
          reviewer: { model: 'gemini-4-carbon-high' },
        },
        taskModels: RECOMMENDED_AGY_TASK_MODELS,
      },
      'agy-cli': {
        ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-cli'],
        roles: {
          ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-cli'].roles,
          worker: { model: 'gemini-4-neon-high' },
          reviewer: { model: 'gemini-4-carbon-high' },
        },
        taskModels: RECOMMENDED_AGY_TASK_MODELS,
      },
    },
  }
}

test('Dec23 修复 1: Seatbelt 沙箱放行 PTY 创建，同时保持越界写与 auth.token 读取阻断', async () => {
  await withTempRoot(root => {
    const ws = join(root, 'repo')
    const outside = join(root, 'outside')
    const home = join(root, 'home')
    mkdirSync(ws, { recursive: true })
    mkdirSync(outside, { recursive: true })
    mkdirSync(home, { recursive: true })
    const authToken = join(home, 'auth.token')
    writeFileSync(authToken, 'secret-token-value\n', { mode: 0o600 })
    chmodSync(authToken, 0o600)

    for (const accessMode of ['live_read', 'write'] as const) {
      const profile = buildSeatbeltProfile({
        accessMode,
        workspaceDir: ws,
        superAgentHome: home,
        authTokenPath: authToken,
      })
      assert.ok(profile.profileText.includes('(literal "/dev/ptmx")'))
      assert.ok(profile.profileText.includes('(regex #"^/dev/ttys[0-9]+$")'))

      if (!existsSync(SANDBOX_EXEC_PATH)) continue
      const ptyCheck = spawnSync(
        SANDBOX_EXEC_PATH,
        ['-p', profile.profileText, '/usr/bin/python3', '-c', 'import os, pty; m, s = pty.openpty(); os.close(m); os.close(s); print("PTY_OK")'],
        { encoding: 'utf8', cwd: ws },
      )
      assert.equal(ptyCheck.status, 0, `${accessMode} PTY 失败: ${ptyCheck.stderr}`)
      assert.equal(ptyCheck.stdout.trim(), 'PTY_OK')

      const denyWrite = spawnSync(
        SANDBOX_EXEC_PATH,
        ['-p', profile.profileText, '/usr/bin/touch', join(outside, `denied-${accessMode}`)],
        { encoding: 'utf8', cwd: ws },
      )
      assert.notEqual(denyWrite.status, 0, `${accessMode} 越界写入必须被内核拒绝`)

      const denyRead = spawnSync(
        SANDBOX_EXEC_PATH,
        ['-p', profile.profileText, '/bin/cat', authToken],
        { encoding: 'utf8', cwd: ws },
      )
      assert.notEqual(denyRead.status, 0, `${accessMode} auth.token 读取必须被内核拒绝`)
    }
  })
})

test('Dec23 修复 2: settings.json taskModels 校验及按任务类型自动分配独立 Worker 模型', async () => {
  await withTempRoot(root => {
    const ws = join(root, 'repo')
    mkdirSync(ws, { recursive: true })
    const settingsFile = join(root, 'settings.json')
    writeFileSync(settingsFile, JSON.stringify({
      schemaVersion: 2,
      pools: {
        'agy-cli': {
          adapter: 'agy-cli',
          maxWorkers: 6,
          roles: {
            router: { model: 'gemini-helium-low' },
            worker: { model: 'gemini-4-neon-high' },
            reviewer: { model: 'gemini-4-carbon-high' },
            watchdog: { model: 'gemini-helium-low' },
          },
          taskModels: {
            simple: { model: 'gemini-helium-high' },
            standard: { model: 'gemini-4-neon-high' },
            complex: { model: 'gemini-4-neon-high' },
            analysis: { model: 'gemini-4-carbon-high' },
          },
        },
      },
    }), 'utf8')
    const loaded = loadHostRoutingSettings(settingsFile)
    assert.deepEqual(loaded.pools['agy-cli'].taskModels, RECOMMENDED_AGY_TASK_MODELS)

    const badSettingsFile = join(root, 'bad-settings.json')
    writeFileSync(badSettingsFile, JSON.stringify({
      schemaVersion: 2,
      pools: {
        'agy-cli': {
          adapter: 'agy-cli',
          taskModels: { unknownKey: { model: 'gemini-helium-high' } },
        },
      },
    }), 'utf8')
    assert.throws(() => loadHostRoutingSettings(badSettingsFile), /unknownKey/)

    const domain = new Domain({ dbPath: join(root, 'state.sqlite'), settings: makeTaskModelSettings() })
    try {
      const cases = [
        { title: '简单查询', instructions: '简单只读', mode: 'live_read' as const, role: 'worker' as const, complexity: 'simple' as const, expectModel: 'gemini-helium-high' },
        { title: '常规写码', instructions: '写功能', mode: 'write' as const, role: 'worker' as const, complexity: 'standard' as const, isolateWorktree: false, expectModel: 'gemini-4-neon-high' },
        { title: '复杂重构', instructions: '架构调整', mode: 'write' as const, role: 'worker' as const, complexity: 'complex' as const, isolateWorktree: false, expectModel: 'gemini-4-neon-high' },
        { title: '常规只读', instructions: '查源码', mode: 'live_read' as const, role: 'worker' as const, complexity: 'standard' as const, expectModel: 'gemini-4-neon-high' },
        { title: '深度分析', instructions: '根因分析', mode: 'live_read' as const, role: 'worker' as const, complexity: 'complex' as const, expectModel: 'gemini-4-carbon-high' },
        { title: '独立审查', instructions: '代码审查', mode: 'live_read' as const, role: 'reviewer' as const, complexity: 'complex' as const, expectModel: 'gemini-4-carbon-high' },
        { title: '显式覆盖', instructions: '用户点名', mode: 'write' as const, role: 'worker' as const, complexity: 'simple' as const, model: 'claude-sonnet-5-5-high', modelLocked: true, isolateWorktree: false, expectModel: 'claude-sonnet-5-5-high' },
      ]
      for (let i = 0; i < cases.length; i++) {
        const c = cases[i]!
        const taskDir = join(root, `ws-${i}`)
        mkdirSync(taskDir, { recursive: true })
        const [ticket] = domain.submit({
          opId: `dec23-model-route-${i}`,
          workspace: taskDir,
          channel: { surface: 'agy-cli', clientSessionId: 's-dec23-m' },
          message: c.title,
          tasks: [{
            title: c.title,
            instructions: c.instructions,
            mode: c.mode,
            role: c.role,
            complexity: c.complexity,
            ...(c.isolateWorktree !== undefined ? { isolateWorktree: c.isolateWorktree } : {}),
            ...(c.model ? { model: c.model, modelLocked: c.modelLocked } : {}),
          }],
        })
        const handle = domain.beginLaunch(ticket!.id)
        assert.ok(handle, `工单 ${c.title} 应成功进入 launching`)
        assert.equal(handle.roleModel.model, c.expectModel, `${c.title} 应选中 ${c.expectModel}`)
      }
    } finally {
      domain.close()
    }

    const legacyDomain = new Domain({ dbPath: join(root, 'legacy.sqlite'), settings: DEFAULT_HOST_ROUTING_SETTINGS })
    try {
      const [legacyTicket] = legacyDomain.submit({
        opId: 'dec23-legacy-route',
        workspace: ws,
        channel: { surface: 'agy-cli', clientSessionId: 's-legacy' },
        message: '无 taskModels 兼容',
        tasks: [{ title: '默认单', instructions: '按默认', mode: 'live_read', role: 'worker', complexity: 'complex' }],
      })
      const handle = legacyDomain.beginLaunch(legacyTicket!.id)
      assert.equal(handle?.roleModel.model, DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-cli'].roles.worker.model)
    } finally {
      legacyDomain.close()
    }
  })
})

test('Dec23 修复 3: Watchdog 指纹归一化消除动态时长抖动并受 maxPerFingerprint 熔断约束', async () => {
  const fp1 = buildErrorFingerprint('semantic_transcript_spin', '推理 36 步、消耗 5938735 Token 且超过 303s 无新进展')
  const fp2 = buildErrorFingerprint('semantic_transcript_spin', '推理 108 步、消耗 27052226 Token 且超过 1213s 无新进展')
  assert.equal(fp1, fp2)
  assert.ok(fp1.includes('<n>s'))

  await withTempRoot(async root => {
    const ws = join(root, 'repo')
    mkdirSync(ws, { recursive: true })
    let nowMs = Date.parse('2026-12-23T10:00:00.000Z')
    let diagnoseCalls = 0
    const elapsedSecSeq = [310, 620, 930, 1240]
    const adapter = new InMemoryExecutorAdapter()
    const domain = new Domain({
      dbPath: join(root, 'state.sqlite'),
      settings: DEFAULT_HOST_ROUTING_SETTINGS,
      clock: () => new Date(nowMs).toISOString(),
      clockMs: () => nowMs,
    })
    try {
      const [ticket] = domain.submit({
        opId: 'dec23-fp-breaker',
        workspace: ws,
        channel: { surface: 'agy-cli', clientSessionId: 's-fp' },
        message: '验证指纹熔断',
        tasks: [{ title: '长任务', instructions: '持续运行', mode: 'live_read', role: 'worker' }],
      })
      const plan = domain.beginLaunch(ticket!.id)!
      const handle = await adapter.startAssignment(plan.ctx, plan.roleModel)
      domain.confirmLaunch({
        ticketId: ticket!.id,
        assignmentId: plan.ctx.assignmentId,
        generation: plan.ctx.generation,
        launchAttemptId: plan.ctx.launchAttemptId,
        handle,
      })
      const watchdog = new Watchdog({
        domain,
        adapters: { memory: adapter },
        clock: () => new Date(nowMs).toISOString(),
        clockMs: () => nowMs,
        monotonicMs: () => nowMs,
        ticketCooldownMs: 60_000,
        maxPerFingerprint: 2,
        semanticProbe: () => {
          const sec = elapsedSecSeq[Math.min(diagnoseCalls, elapsedSecSeq.length - 1)]!
          return { kind: 'semantic_transcript_spin', reason: `推理 ${30 + diagnoseCalls * 20} 步且超过 ${sec}s 无新进展` }
        },
        diagnose: () => {
          diagnoseCalls++
          return { summary: '正常推进' }
        },
      })
      for (let i = 0; i < 4; i++) {
        nowMs += 90_000
        await watchdog.inspectOnce()
      }
      assert.equal(diagnoseCalls, 2, '动态时长归一化后第 3/4 次必须被 maxPerFingerprint: 2 熔断')
    } finally {
      domain.close()
    }
  })
})

test('Dec23 修复 4: 预算 80% 软提醒去重入队，100% 触发硬熔断暂停', async () => {
  await withTempRoot(async root => {
    const ws = join(root, 'repo')
    mkdirSync(ws, { recursive: true })
    const paths = resolvePaths({ homeDir: join(root, 'home') })
    assert.ok(paths.homeDir.length > 0)
    const adapter = new InMemoryExecutorAdapter()
    const domain = new Domain({ dbPath: join(root, 'state.sqlite'), settings: withFeatures(['hardBudget']) })
    try {
      const [ticket] = domain.submit({
        opId: 'dec23-budget-warn',
        workspace: ws,
        channel: { surface: 'agy-cli', clientSessionId: 's-bw' },
        message: '验证预算提醒',
        tasks: [{ title: '重型分析任务', instructions: '分析日志', mode: 'live_read', role: 'worker', budgetTokens: 1000 }],
      })
      const plan = domain.beginLaunch(ticket!.id)!
      const handle = await adapter.startAssignment(plan.ctx, plan.roleModel)
      domain.confirmLaunch({
        ticketId: ticket!.id,
        assignmentId: plan.ctx.assignmentId,
        generation: plan.ctx.generation,
        launchAttemptId: plan.ctx.launchAttemptId,
        handle,
      })
      const usageAt = (total: number, step: string) => ({
        totalTokens: total,
        inputTokens: total,
        cachedInputTokens: 0,
        cacheWriteInputTokens: 0,
        outputTokens: 0,
        reasoningOutputTokens: 0,
        modelContextWindow: null,
        costUsd: null,
        source: 'agy-cli' as const,
        updatedAt: `2026-12-23T10:00:0${step}.000Z`,
      })

      const v70 = domain.recordTokenUsage(plan.ctx.assignmentId, plan.ctx.generation, usageAt(700, '1'))
      assert.equal(v70?.status, 'running')
      assert.equal(domain.store.listOutbox().filter(o => o.text.includes('[预算提醒]')).length, 0)

      const v80 = domain.recordTokenUsage(plan.ctx.assignmentId, plan.ctx.generation, usageAt(800, '2'))
      assert.equal(v80?.status, 'running')
      const warnsAfter80 = domain.store.listOutbox().filter(o => o.text.includes('[预算提醒]'))
      assert.equal(warnsAfter80.length, 1)
      assert.ok(warnsAfter80[0]!.text.includes('重型分析任务'))
      assert.ok(warnsAfter80[0]!.text.includes('80%'))

      domain.recordTokenUsage(plan.ctx.assignmentId, plan.ctx.generation, usageAt(900, '3'))
      assert.equal(domain.store.listOutbox().filter(o => o.text.includes('[预算提醒]')).length, 1)

      const v105 = domain.recordTokenUsage(plan.ctx.assignmentId, plan.ctx.generation, usageAt(1050, '4'))
      assert.equal(v105?.status, 'pause_requested')
      const breakers = domain.store.listOutbox().filter(o => o.text.includes('[预算熔断自动暂停]'))
      assert.equal(breakers.length, 1)
      assert.ok(breakers[0]!.text.includes('重型分析任务'))
    } finally {
      domain.close()
    }
  })
})

test('Dec23 修复 5: 面板页签顺序严格为 总览 | Router | Worker | 回执', () => {
  const html = renderPanelHtml()
  assert.ok(html.includes("const TAB_KEYS = ['overview', 'sessions', 'tickets', 'outbox'];"))
  const tabDefsIdx = html.indexOf("{ key: 'overview', label: '总览'")
  const routerIdx = html.indexOf("{ key: 'sessions', label: 'Router'")
  const workerIdx = html.indexOf("{ key: 'tickets', label: 'Worker'")
  const outboxIdx = html.indexOf("{ key: 'outbox', label: '回执'")
  assert.ok(tabDefsIdx > 0 && tabDefsIdx < routerIdx && routerIdx < workerIdx && workerIdx < outboxIdx)
  assert.ok(html.includes("text: 'Router 协调会话'"))
  assert.ok(html.includes("text: 'Worker 执行队列'"))
  assert.ok(html.includes('root.append(overviewPanel, sessionsPanel, ticketsPanel, outboxPanel);'))
})
