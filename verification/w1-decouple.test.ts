/** @author Pjh */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_HOST_ROUTING_SETTINGS,
  type HostRoutingSettings,
} from '../src/contracts.ts'
import { AgyAppAdapter } from '../src/adapters/agy-app.ts'
import { Domain } from '../src/domain.ts'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { InMemoryExecutorAdapter } from '../src/in-memory-adapter.ts'
import { resolvePaths } from '../src/paths.ts'
import { loadHostRoutingSettings } from '../src/settings.ts'
import { WorkspaceManager } from '../src/workspace-manager.ts'

const REPO_ROOT = realpathSync(fileURLToPath(new URL('../', import.meta.url)))
const HOOK_BIN = join(REPO_ROOT, 'bin', 'auto-route-hook.mjs')

function withTempDir<T>(run: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sa-w1-')))
  return Promise.resolve().then(() => run(dir)).finally(() => rmSync(dir, { recursive: true, force: true }))
}

function makeClock(start = Date.parse('2026-12-15T00:00:00.000Z')) {
  let ms = start
  return {
    now: () => new Date(ms).toISOString(),
    nowMs: () => ms,
    advanceMs: (delta: number) => {
      ms += delta
    },
  }
}

function initGitRepo(repoDir: string, fileName = 'README.md', content = 'init\n'): void {
  mkdirSync(repoDir, { recursive: true })
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' })
  writeFileSync(join(repoDir, fileName), content, 'utf8')
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' })
}

function twoPoolSettings(maxPerPool = 2): HostRoutingSettings {
  return {
    ...DEFAULT_HOST_ROUTING_SETTINGS,
    pools: {
      'agy-cli': { ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-cli'], maxWorkers: maxPerPool },
      'codex-cli': { ...DEFAULT_HOST_ROUTING_SETTINGS.pools['codex-cli'], maxWorkers: maxPerPool },
      'agy-app': { ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-app'], maxWorkers: maxPerPool },
    },
  }
}

function runHook(
  homeDir: string,
  payload: Record<string, unknown>,
  extraEnv: Record<string, string | undefined> = {},
  subcommand: 'hook' | 'agy-hook' = 'hook',
): string {
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    SUPER_AGENT_HOME: homeDir,
    SA_COORDINATOR_URL: 'http://127.0.0.1:1',
  }
  for (const [k, v] of Object.entries(extraEnv)) {
    if (v === undefined) delete env[k]
    else env[k] = v
  }
  return execFileSync('node', [HOOK_BIN, subcommand, '--home', homeDir], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env,
  })
}

test('W1-01: 默认 passthrough、/direct 直通、单端 auto-route 隔离与 Worker 会话豁免', async () => {
  await withTempDir(dir => {
    const home = join(dir, 'hook-home')
    mkdirSync(home, { recursive: true })
    const out1 = runHook(home, {
      hook_event_name: 'UserPromptSubmit',
      session_id: 's1',
      cwd: dir,
      prompt: '帮我看看这个报错',
    })
    assert.equal(out1.trim(), '{}', '默认 passthrough 下普通输入不拦截')

    const toggleOut = runHook(home, {
      hook_event_name: 'UserPromptSubmit',
      session_id: 's1',
      cwd: dir,
      prompt: '/sa on codex-cli',
    })
    assert.match(toggleOut, /auto-route/i)

    const agyAppOut = runHook(
      home,
      {
        hookEventName: 'BeforeAgent',
        appDataDir: 'antigravity',
        conversationId: 's2',
        workspacePaths: [dir],
        prompt: '普通问题',
      },
      {},
      'agy-hook',
    )
    assert.equal(agyAppOut.trim(), '{}', '开启 codex-cli auto-route 不影响 agy-app 默认 passthrough')

    const directOut = runHook(home, {
      hook_event_name: 'UserPromptSubmit',
      session_id: 's1',
      cwd: dir,
      prompt: '/direct 直接回答我',
    })
    assert.match(directOut, /Direct Turn/)

    const workerOut = runHook(
      home,
      {
        hook_event_name: 'UserPromptSubmit',
        session_id: 's-worker',
        cwd: dir,
        prompt: 'worker internal prompt',
      },
      { SA_WORKER_HOST: '1', SA_TICKET_ID: 'T-01' },
    )
    assert.equal(workerOut.trim(), '{}', 'Worker 内部会话必须被 Hook 忽略')
  })
})

test('W1-01: 多任务拆分独立控制、重放去重、Thread 唯一直达/多义澄清/外部重评与退订', async () => {
  await withTempDir(async dir => {
    const repo = join(dir, 'repo')
    initGitRepo(repo)
    const domain = new Domain({
      dbPath: join(dir, 'state.sqlite'),
      landingGate: async () => ({ passed: true, summary: 'ok', checks: [] }),
    })
    const adapter = new InMemoryExecutorAdapter()
    try {
      const created = domain.submit({
        opId: 'sub-multi-1',
        workspace: repo,
        message: '拆分两单独立推进',
        channel: { surface: 'agy-cli', clientSessionId: 'cli-1' },
        tasks: [
          { title: 'Task-1', instructions: 'do 1', mode: 'live_read', role: 'worker' },
          { title: 'Task-2', instructions: 'do 2', mode: 'live_read', role: 'worker' },
        ],
      })
      assert.equal(created.length, 2)
      const replay = domain.submit({
        opId: 'sub-multi-1',
        workspace: repo,
        message: '拆分两单独立推进',
        channel: { surface: 'agy-cli', clientSessionId: 'cli-1' },
        tasks: [
          { title: 'Task-1', instructions: 'do 1', mode: 'live_read', role: 'worker' },
          { title: 'Task-2', instructions: 'do 2', mode: 'live_read', role: 'worker' },
        ],
      })
      assert.deepEqual(replay.map(t => t.id), created.map(t => t.id), '同 opId 重放不重复建单')
      domain.control({ opId: 'pause-t1', id: created[0]!.id, action: 'pause' })
      assert.equal(domain.get(created[0]!.id)?.status, 'paused')
      assert.equal(domain.get(created[1]!.id)?.status, 'queued')

      const thread = 'local:thread-follow-1'
      domain.subscribeThread({ opId: 'sub-th-1', ticketId: created[1]!.id, thread })
      const hit1 = domain.ingestEvent({
        opId: 'ev-hit-1',
        source: 'local-event',
        thread,
        workspace: repo,
        actorId: 'user-1',
        human: true,
        text: '补充要求 1',
      })
      assert.equal(hit1.route, 'fast_path_direct')
      assert.deepEqual(hit1.fanoutTicketIds, [created[1]!.id])
      const replayHit = domain.ingestEvent({
        opId: 'ev-hit-1',
        source: 'local-event',
        thread,
        workspace: repo,
        actorId: 'user-1',
        human: true,
        text: '补充要求 1',
      })
      assert.equal(replayHit.eventRef, hit1.eventRef)
      assert.equal(domain.pendingInputs(created[1]!.id).filter(i => i.text.includes('补充要求 1')).length, 1, '同 opId 重放不重复投递输入')

      domain.subscribeThread({ opId: 'sub-th-2', ticketId: created[0]!.id, thread })
      const ambig = domain.ingestEvent({
        opId: 'ev-ambig-1',
        source: 'local-event',
        thread,
        workspace: repo,
        actorId: 'user-1',
        human: true,
        text: '继续处理',
      })
      assert.equal(ambig.route, 'slow_path_router')
      assert.deepEqual(ambig.fanoutTicketIds, [])
      assert.equal(domain.pendingInputs(created[0]!.id).filter(i => i.text.includes('继续处理')).length, 0)
      assert.equal(domain.pendingInputs(created[1]!.id).filter(i => i.text.includes('继续处理')).length, 0)

      domain.unsubscribeThread({ opId: 'unsub-th-1', ticketId: created[0]!.id, thread })
      domain.unsubscribeThread({ opId: 'unsub-th-2', ticketId: created[1]!.id, thread })
      const afterUnsub = domain.ingestEvent({
        opId: 'ev-after-unsub',
        source: 'local-event',
        thread,
        workspace: repo,
        actorId: 'user-1',
        human: true,
        text: '退订后不再投递',
      })
      assert.deepEqual(afterUnsub.fanoutTicketIds, [])

      domain.control({ opId: 'cancel-t2', id: created[1]!.id, action: 'cancel' })
      const [writer] = domain.submit({
        opId: 'sub-writer-ext',
        workspace: repo,
        message: '写单监听外部事件',
        channel: { surface: 'codex-cli', clientSessionId: 'cx-1' },
        tasks: [{ title: 'W-ext', instructions: 'edit', mode: 'write', role: 'worker' }],
      })
      await domain.dispatchTick({ memory: adapter })
      writeFileSync(join(repo, 'edit.txt'), 'edited\n', 'utf8')
      const extThread = 'github:pr-99'
      domain.subscribeThread({ opId: 'sub-ext', ticketId: writer!.id, thread: extThread })
      const wView = domain.get(writer!.id)!
      adapter.markExited(wView.assignmentId!)
      await domain.complete(
        writer!.id,
        {
          assignmentId: wView.assignmentId!,
          generation: wView.generation,
          requirementsVersion: wView.requirementsVersion,
          accepted: true,
          summary: 'initial report',
          evidence: ['edit.txt updated'],
        },
        adapter,
      )
      assert.equal(
        domain.get(writer!.id)?.status,
        'waiting',
        `writer should enter waiting: summary=${domain.get(writer!.id)?.summary} waitReason=${domain.get(writer!.id)?.waitReason}`,
      )

      const extEv = domain.ingestEvent({
        opId: 'ev-ext-1',
        source: 'issue',
        thread: extThread,
        workspace: repo,
        actorId: 'external-user',
        human: true,
        text: '外部评论请求改代码',
        metadata: { external: true },
      })
      assert.deepEqual(extEv.fanoutTicketIds, [writer!.id])
      assert.equal(domain.get(writer!.id)?.status, 'paused', '外部事件命中写单应暂停等待人工确认')
      assert.ok(domain.store.listOutbox('pending').some(m => m.text.includes('事件需重评授权')))
    } finally {
      domain.close()
    }
  })
})

test('W1-02: 三入口两执行池路由、共享 AGY CLI 池、显式跨池、禁止 agy-app 池、旧配置兼容与 sa:no-workspace 限制', async () => {
  await withTempDir(dir => {
    const legacySettingsPath = join(dir, 'settings.json')
    writeFileSync(
      legacySettingsPath,
      JSON.stringify({
        pools: {
          'agy-app': { adapter: 'agy-app', maxWorkers: 5, roles: { worker: { model: 'claude-sonnet-4' } } },
          'codex-cli': { adapter: 'codex-app-server', maxWorkers: 3, roles: { worker: { model: 'gpt-5.3-codex' } } },
        },
      }),
      'utf8',
    )
    const loaded = loadHostRoutingSettings(legacySettingsPath)
    assert.equal(loaded.pools['agy-cli']?.adapter, 'agy-cli')
    assert.equal(loaded.pools['agy-cli']?.maxWorkers, 5)
    assert.equal(loaded.pools['agy-app']?.adapter, 'agy-cli')
    assert.equal(loaded.pools['agy-cli']?.roles.worker.model, 'claude-sonnet-4')
    assert.equal(loaded.pools['codex-cli']?.roles.worker.model, 'gpt-5.3-codex')

    const repo = join(dir, 'repo')
    mkdirSync(repo, { recursive: true })
    const domain = new Domain({ dbPath: join(dir, 'state.sqlite'), settings: twoPoolSettings(2) })
    try {
      const [appT] = domain.submit({
        opId: 's-app',
        workspace: repo,
        message: 'from app',
        channel: { surface: 'agy-app', clientSessionId: 'app-win-1' },
        tasks: [{ title: 'AppRead', instructions: 'r', mode: 'live_read', role: 'worker' }],
      })
      const [cliT] = domain.submit({
        opId: 's-cli',
        workspace: repo,
        message: 'from cli',
        channel: { surface: 'agy-cli', clientSessionId: 'cli-win-1' },
        tasks: [{ title: 'CliRead', instructions: 'r', mode: 'live_read', role: 'worker' }],
      })
      const [codexT] = domain.submit({
        opId: 's-cx',
        workspace: repo,
        message: 'from codex',
        channel: { surface: 'codex-cli', clientSessionId: 'cx-win-1' },
        tasks: [{ title: 'CxWrite', instructions: 'w', mode: 'write', role: 'worker' }],
      })
      assert.equal(appT!.poolKey, 'agy-cli')
      assert.equal(appT!.surface, 'agy-app')
      assert.equal(cliT!.poolKey, 'agy-cli')
      assert.equal(codexT!.poolKey, 'codex-cli')

      assert.throws(
        () =>
          domain.submit({
            opId: 's-cross-rev',
            workspace: repo,
            message: 'codex dev + agy review forbidden',
            channel: { surface: 'codex-cli', clientSessionId: 'cx-win-1' },
            tasks: [{ title: 'AgyReview', instructions: 'rev', mode: 'live_read', role: 'reviewer', targetPool: 'agy-cli' }],
          }),
        /禁止跨体系混用/,
      )

      assert.throws(() =>
        domain.submit({
          opId: 's-bad-app',
          workspace: repo,
          message: 'bad targetPool',
          channel: { surface: 'agy-app', clientSessionId: 'app-win-1' },
          tasks: [{ title: 'Bad', instructions: 'x', mode: 'live_read', role: 'worker', targetPool: 'agy-app' as never }],
        }),
      )

      const [noWsAgy] = domain.submit({
        opId: 's-nows-agy',
        workspace: 'sa:no-workspace',
        message: 'no workspace read',
        channel: { surface: 'agy-app', clientSessionId: 'app-win-1' },
        tasks: [{ title: 'NoWs', instructions: 'read', mode: 'live_read', role: 'worker' }],
      })
      assert.equal(noWsAgy!.poolKey, 'agy-cli')

      assert.throws(
        () =>
          domain.submit({
            opId: 's-nows-cx',
            workspace: 'sa:no-workspace',
            message: 'codex no-workspace should fail',
            channel: { surface: 'codex-cli', clientSessionId: 'cx-win-1' },
            tasks: [{ title: 'NoWsCx', instructions: 'read', mode: 'live_read', role: 'worker' }],
          }),
        /AGY CLI 只读/,
      )
    } finally {
      domain.close()
    }
  })
})

test('W1-03: 历史 AGY App 在途单安全退场、重启续退场与自动卸载 Drain 通道', async () => {
  await withTempDir(async dir => {
    const repo = join(dir, 'repo')
    mkdirSync(repo, { recursive: true })
    const paths = resolvePaths({ homeDir: join(dir, 'home') })
    const dbPath = paths.dbPath
    const agyApp = new AgyAppAdapter()
    const nowIso = new Date().toISOString()

    await assert.rejects(
      () =>
        agyApp.startAssignment(
          {
            ticketId: 'T-1',
            assignmentId: 'a1',
            generation: 1,
            launchAttemptId: 'la-1',
            requirementsVersion: 1,
            role: 'worker',
            accessMode: 'live_read',
            workspaceDir: repo,
            repoCommonDir: repo,
            instructions: 'x',
            workerMcpUrl: 'http://127.0.0.1:0/mcp',
            workerTokenPath: join(dir, 'token'),
          },
          { model: 'gemini-2.5-pro' },
        ),
      /退出后台执行池/,
    )
    const deliverRes = await agyApp.deliverInput(
      {
        adapter: 'agy-app',
        assignmentId: 'legacy-a1',
        generation: 1,
        hostSessionId: 'exec-1',
        hostTurnId: null,
        pgid: null,
      },
      [{ id: 'in-1', ref: 'ref-1', attemptId: 'att-1', kind: 'follow', text: '追加' }],
    )
    assert.equal(deliverRes.accepted, false)
    assert.equal(deliverRes.unavailable, true)

    const d1 = new Domain({ dbPath })
    try {
      const [doneT, pausedT, queuedT, runningT, unknownT] = d1.submit({
        opId: 'seed-legacy',
        workspace: repo,
        message: 'seed legacy tickets',
        channel: { surface: 'agy-app', clientSessionId: 'app-legacy' },
        tasks: [
          { title: 'Done', instructions: '1', mode: 'live_read', role: 'worker' },
          { title: 'Paused', instructions: '2', mode: 'live_read', role: 'worker' },
          { title: 'Queued', instructions: '3', mode: 'live_read', role: 'worker' },
          { title: 'Running', instructions: '4', mode: 'write', role: 'worker' },
          { title: 'Unknown', instructions: '5', mode: 'write', role: 'worker' },
        ],
      })
      for (const t of [doneT!, pausedT!, queuedT!, runningT!, unknownT!]) {
        const row = d1.store.getTicketIndex(t.id)!
        d1.store.updateTicketIndex({ ...row, poolKey: 'agy-app' as never })
      }
      const doneRow = d1.store.getTicketIndex(doneT!.id)!
      d1.store.updateTicketIndex({ ...doneRow, status: 'completed' })
      const pausedRow = d1.store.getTicketIndex(pausedT!.id)!
      d1.store.updateTicketIndex({ ...pausedRow, status: 'paused' })
      const runningRow = d1.store.getTicketIndex(runningT!.id)!
      d1.store.updateTicketIndex({
        ...runningRow,
        status: 'running',
        activeAssignmentId: 'legacy-asgn-run-1',
        activeGeneration: 1,
      })
      d1.store.saveWorkerHandle({
        assignmentId: 'legacy-asgn-run-1',
        ticketId: runningT!.id,
        generation: 1,
        adapter: 'agy-app',
        hostSessionId: 'legacy-run-1',
        hostTurnId: null,
        pgid: null,
        launchAttemptId: 'la-run-1',
        requirementsVersion: 1,
        accessMode: 'write',
        workspaceDir: repo,
        dependencyReports: {},
        status: 'running',
        startedAt: nowIso,
        endedAt: null,
      })
      d1.store.acquireLease({
        ticketId: runningT!.id,
        workspaceDir: repo,
        repoCommonDir: repo,
        assignmentId: 'legacy-asgn-run-1',
        generation: 1,
        mode: 'write',
        dirty: false,
        acquiredAt: nowIso,
      })
      const unknownRow = d1.store.getTicketIndex(unknownT!.id)!
      d1.store.updateTicketIndex({
        ...unknownRow,
        status: 'needs_reconcile',
        activeAssignmentId: 'legacy-asgn-unk-1',
        activeGeneration: 1,
      })
      d1.store.saveWorkerHandle({
        assignmentId: 'legacy-asgn-unk-1',
        ticketId: unknownT!.id,
        generation: 1,
        adapter: 'agy-app',
        hostSessionId: 'legacy-unk-1',
        hostTurnId: null,
        pgid: null,
        launchAttemptId: 'la-unk-1',
        requirementsVersion: 1,
        accessMode: 'write',
        workspaceDir: repo,
        dependencyReports: {},
        status: 'running',
        startedAt: nowIso,
        endedAt: null,
      })
      d1.store.acquireLease({
        ticketId: unknownT!.id,
        workspaceDir: repo,
        repoCommonDir: repo,
        assignmentId: 'legacy-asgn-unk-1',
        generation: 1,
        mode: 'write',
        dirty: false,
        acquiredAt: nowIso,
      })
    } finally {
      d1.close()
    }

    const server1 = new CoordinatorServer({ paths, port: 0 })
    await server1.start()
    try {
      server1.syncLegacyAgyAppDrainAdapter()
      assert.equal(server1.hasLegacyAgyAppDrainChannel(), true, '存在历史在途 AGY App 单时保留退场通道')
      assert.equal(server1.domain.get(doneTId(server1, 'Done'))?.status, 'completed')
      assert.equal(server1.domain.get(doneTId(server1, 'Paused'))?.status, 'paused')
      assert.equal(server1.domain.get(doneTId(server1, 'Queued'))?.poolKey, 'agy-cli', 'queued 旧单迁移到 agy-cli')

      const pausedId = doneTId(server1, 'Paused')
      server1.domain.control({ opId: 'resume-paused-legacy', id: pausedId, action: 'resume' })
      assert.equal(server1.domain.get(pausedId)?.poolKey, 'agy-cli', 'paused 恢复后迁移到 agy-cli')
    } finally {
      await server1.stop()
    }

    const server2 = new CoordinatorServer({ paths, port: 0 })
    await server2.start()
    try {
      server2.syncLegacyAgyAppDrainAdapter()
      assert.equal(server2.hasLegacyAgyAppDrainChannel(), true, '重启后仍在途的旧 App 单继续受控退场')
      const runId = doneTId(server2, 'Running')
      const unkId = doneTId(server2, 'Unknown')
      const settledAppAdapter = Object.assign(new AgyAppAdapter(), {
        requestStop: async () => {},
        confirmQuiescence: async () => ({ quiescent: true as const }),
      })
      await server2.domain.reconcile({
        opId: 'rec-unk',
        id: unkId,
        action: 'cancel',
        adapters: { 'agy-app': settledAppAdapter },
        confirmNoActiveExecution: true,
      })
      server2.domain.control({ opId: 'cancel-run', id: runId, action: 'cancel' })
      await server2.domain.dispatchTick({ 'agy-app': settledAppAdapter })
      if (server2.domain.get(runId)?.status === 'needs_reconcile') {
        await server2.domain.reconcile({
          opId: 'rec-run',
          id: runId,
          action: 'cancel',
          adapters: { 'agy-app': settledAppAdapter },
          confirmNoActiveExecution: true,
        })
      }
      assert.equal(server2.domain.get(unkId)?.status, 'cancelled')
      assert.equal(server2.domain.get(runId)?.status, 'cancelled')
      server2.syncLegacyAgyAppDrainAdapter()
      assert.equal(server2.hasLegacyAgyAppDrainChannel(), false, '全部旧 App 在途单退场后自动卸载 drain 通道')
    } finally {
      await server2.stop()
    }
  })
})

function doneTId(server: CoordinatorServer, title: string): string {
  const found = server.domain.list().find(t => t.title === title)
  assert.ok(found, `missing ticket ${title}`)
  return found.id
}

test('W1-04: 模型与推理强度锁定、账号维度 429 冷却持久化、人工优先级与控制指令免等槽', async () => {
  await withTempDir(async dir => {
    const clock = makeClock()
    const repo = join(dir, 'repo')
    mkdirSync(repo, { recursive: true })
    const dbPath = join(dir, 'state.sqlite')
    const settings: HostRoutingSettings = {
      ...twoPoolSettings(1),
      pools: {
        ...twoPoolSettings(1).pools,
        'codex-cli': {
          ...DEFAULT_HOST_ROUTING_SETTINGS.pools['codex-cli'],
          maxWorkers: 1,
          account: 'acct-a',
        },
      },
    }

    const adapter = new InMemoryExecutorAdapter()
    const d1 = new Domain({ dbPath, settings, clock: clock.now, clockMs: clock.nowMs })
    try {
      const [tLocked] = d1.submit({
        opId: 's-locked',
        workspace: repo,
        message: '锁定模型与推理强度',
        channel: { surface: 'codex-cli', clientSessionId: 'cx-1' },
        tasks: [
          {
            title: 'Locked',
            instructions: 'work',
            mode: 'live_read',
            role: 'worker',
            model: 'gpt-5.3-codex',
            reasoningEffort: 'high',
            modelLocked: true,
          },
        ],
      })
      assert.equal(tLocked!.modelLocked, true)
      assert.equal(tLocked!.specifiedModel, 'gpt-5.3-codex')
      assert.equal(tLocked!.specifiedReasoningEffort, 'high')

      adapter.failNextStartWith429 = true
      await d1.dispatchTick({ memory: adapter })
      const after429 = d1.get(tLocked!.id)!
      assert.equal(after429.status, 'queued')
      assert.equal(after429.specifiedModel, 'gpt-5.3-codex', '锁定模型在 429 后禁止降级')
      assert.equal(after429.retryAtKnown, false)
      assert.equal(after429.retryAt ?? null, null)
    } finally {
      d1.close()
    }

    const d2 = new Domain({ dbPath, settings, clock: clock.now, clockMs: clock.nowMs })
    try {
      const t = d2.get('T-01')!
      assert.equal(t.specifiedModel, 'gpt-5.3-codex', '重启后仍保持锁定模型')

      const [tOtherAcct] = d2.submit({
        opId: 's-acct-b',
        workspace: repo,
        message: '另一账号不受 acct-a 冷却影响',
        channel: { surface: 'codex-cli', clientSessionId: 'cx-2' },
        tasks: [
          {
            title: 'OtherAcct',
            instructions: 'work',
            mode: 'live_read',
            role: 'worker',
            model: 'gpt-5.3-codex',
            account: 'acct-b',
          },
        ],
      })
      const tick = await d2.dispatchTick({ memory: adapter })
      assert.deepEqual(tick.launched, [tOtherAcct!.id], 'acct-a 冷却期间 acct-b 可立即启动')

      d2.control({ opId: 'pause-other', id: tOtherAcct!.id, action: 'pause' })
      await d2.dispatchTick({ memory: adapter })
      assert.equal(d2.get(tOtherAcct!.id)?.status, 'paused', '控制指令无需等待模型槽位')

      const [tNormal] = d2.submit({
        opId: 's-normal-q',
        workspace: repo,
        message: '普通排队单',
        channel: { surface: 'codex-cli', clientSessionId: 'cx-3' },
        tasks: [{ title: 'NormalQ', instructions: 'q', mode: 'live_read', role: 'worker', account: 'acct-b' }],
      })
      d2.follow({ opId: 'human-follow-t1', id: t.id, text: '人工优先追问' })
      clock.advanceMs(20_000)

      const origStart = adapter.startAssignment.bind(adapter)
      adapter.startAssignment = async (ctx, roleModel) => {
        const handle = await origStart(ctx, roleModel)
        if (ctx.ticketId === t.id) {
          return {
            ...handle,
            requestedModel: 'gpt-5.3-codex',
            confirmedModel: 'gpt-5.2-codex',
            modelConfirmed: true,
            modelMismatch: true,
          }
        }
        return handle
      }

      const prioTick = await d2.dispatchTick({ memory: adapter })
      assert.deepEqual(prioTick.launched, [t.id], '人工 follow 置顶后冷却结束优先调度于普通排队单')
      assert.equal(d2.get(tNormal!.id)?.status, 'queued')

      const tRunning = d2.get(t.id)!
      assert.equal(tRunning.modelMismatch, true)
      adapter.markExited(tRunning.assignmentId!)
      const compRes = await d2.complete(
        t.id,
        {
          assignmentId: tRunning.assignmentId!,
          generation: tRunning.generation,
          requirementsVersion: tRunning.requirementsVersion,
          accepted: true,
          summary: 'report',
        },
        adapter,
      )
      assert.equal(
        d2.get(t.id)?.status,
        'failed',
        `锁定模型与宿主确认不一致时阻断结单: compStatus=${compRes.status} summary=${d2.get(t.id)?.summary}`,
      )
    } finally {
      d2.close()
    }
  })
})

test('W1-05: 脏工作区并发隔离写、符号链接路径归一化、非 Git 串行、exclusive_exec 上限、权限不扩张与准备失败进 needs_reconcile', async () => {
  await withTempDir(async dir => {
    const repo = join(dir, 'git-repo')
    const repo2 = join(dir, 'git-repo-2')
    initGitRepo(repo, 'app.txt', 'committed\n')
    initGitRepo(repo2, 'other.txt', 'committed2\n')
    writeFileSync(join(repo, 'dirty.txt'), 'uncommitted-user-edit\n', 'utf8')
    const linkAlias = join(dir, 'repo-link')
    symlinkSync(repo, linkAlias)

    const nonGit = join(dir, 'plain-dir')
    const prepDir = join(dir, 'prep-dir')
    mkdirSync(nonGit, { recursive: true })
    mkdirSync(prepDir, { recursive: true })

    const workspaces = new WorkspaceManager({ paths: resolvePaths({ homeDir: join(dir, 'ws-home') }) })
    const settings: HostRoutingSettings = {
      ...twoPoolSettings(4),
      guardrails: { ...DEFAULT_HOST_ROUTING_SETTINGS.guardrails, maxExclusiveExec: 1 },
    }
    const domain = new Domain({ dbPath: join(dir, 'state.sqlite'), settings, workspaces })
    const adapter = new InMemoryExecutorAdapter()
    try {
      const [w1] = domain.submit({
        opId: 's-w1',
        workspace: repo,
        message: '写单 1',
        channel: { surface: 'codex-cli', clientSessionId: 'c1' },
        tasks: [{ title: 'W1', instructions: 'edit 1', mode: 'write', role: 'worker', isolateWorktree: true }],
      })
      const [w2] = domain.submit({
        opId: 's-w2',
        workspace: linkAlias,
        message: '经符号链接写同仓',
        channel: { surface: 'agy-cli', clientSessionId: 'c2' },
        tasks: [{ title: 'W2', instructions: 'edit 2', mode: 'write', role: 'worker', isolateWorktree: true }],
      })
      const [wOtherRepo] = domain.submit({
        opId: 's-w-other-repo',
        workspace: repo2,
        message: '另一仓库并发写',
        channel: { surface: 'codex-cli', clientSessionId: 'c2r' },
        tasks: [{ title: 'WOther', instructions: 'edit other', mode: 'write', role: 'worker', isolateWorktree: true }],
      })
      const [wAliasMissing] = domain.submit({
        opId: 's-w-missing',
        workspace: join(linkAlias, 'sub-missing'),
        message: '符号链接祖先与不存在子路径归一化',
        channel: { surface: 'agy-cli', clientSessionId: 'c2b' },
        tasks: [{ title: 'WMissing', instructions: 'read', mode: 'live_read', role: 'worker' }],
      })
      assert.equal(w2!.workspace, repo)
      assert.equal(wAliasMissing!.workspace, join(repo, 'sub-missing'), '符号链接祖先与不存在子路径均应归一化')

      const tick1 = await domain.dispatchTick({ memory: adapter })
      assert.equal(
        tick1.launched.filter(id => id === w1!.id || id === w2!.id || id === wOtherRepo!.id).length,
        3,
        `同仓脏工作树并发写单与不同仓库写单应同时启动: ${JSON.stringify(tick1)}`,
      )
      const dir1 = domain.store.getDoc<{ worktreePath: string }>('worktree', w1!.id)?.worktreePath
      const dir2 = domain.store.getDoc<{ worktreePath: string }>('worktree', w2!.id)?.worktreePath
      assert.ok(dir1 && dir2)
      assert.notEqual(dir1, repo)
      assert.notEqual(dir2, repo)
      assert.notEqual(dir1, dir2)
      writeFileSync(join(dir1, 'w1.txt'), 'from-w1\n', 'utf8')
      writeFileSync(join(dir2, 'w2.txt'), 'from-w2\n', 'utf8')
      assert.equal(readFileSync(join(repo, 'dirty.txt'), 'utf8'), 'uncommitted-user-edit\n', '主工作区未提交修改必须完整保留')

      const [ng1, ng2] = domain.submit({
        opId: 's-nongit',
        workspace: nonGit,
        message: '非 git 串行写',
        channel: { surface: 'codex-cli', clientSessionId: 'c3' },
        tasks: [
          { title: 'NG1', instructions: '1', mode: 'write', role: 'worker' },
          { title: 'NG2', instructions: '2', mode: 'write', role: 'worker' },
        ],
      })
      const tick2 = await domain.dispatchTick({ memory: adapter })
      assert.deepEqual(
        tick2.launched,
        [ng1!.id],
        `非 Git 同目录并发写单必须串行排队: ${JSON.stringify(tick2)} ng1=${domain.get(ng1!.id)?.waitReason}`,
      )
      assert.equal(domain.get(ng2!.id)?.status, 'queued')

      const [ex1, ex2] = domain.submit({
        opId: 's-excl',
        workspace: nonGit,
        message: 'exclusive_exec 上限测试',
        channel: { surface: 'codex-cli', clientSessionId: 'c3e' },
        tasks: [
          { title: 'EX1', instructions: '1', mode: 'exclusive_exec', role: 'worker' },
          { title: 'EX2', instructions: '2', mode: 'exclusive_exec', role: 'worker' },
        ],
      })
      const [exRepo2] = domain.submit({
        opId: 's-excl-r2',
        workspace: repo2,
        message: 'exclusive_exec 跨仓仍受全局上限约束',
        channel: { surface: 'agy-cli', clientSessionId: 'c3e2' },
        tasks: [{ title: 'EXR2', instructions: '3', mode: 'exclusive_exec', role: 'worker' }],
      })
      await domain.dispatchTick({ memory: adapter })
      const runningEx = [ex1!.id, ex2!.id, exRepo2!.id].filter(id => domain.get(id)?.status === 'running')
      assert.ok(runningEx.length <= 1, 'exclusive_exec 不得突破 maxExclusiveExec=1')

      const [roParent] = domain.submit({
        opId: 's-ro-parent',
        workspace: repo,
        message: '只读父单不能派生写子单',
        channel: { surface: 'agy-cli', clientSessionId: 'c4' },
        tasks: [{ title: 'RO', instructions: 'read', mode: 'live_read', role: 'worker' }],
      })
      await domain.dispatchTick({ memory: adapter })
      assert.throws(() =>
        domain.spawnChildTicket({
          opId: 'bad-child',
          parentTicketId: roParent!.id,
          title: 'ChildWrite',
          instructions: 'w',
          mode: 'write',
          role: 'worker',
        }),
      )

      const [prepFail] = domain.submit({
        opId: 's-prep-fail',
        workspace: prepDir,
        message: '工作区准备阶段故障',
        channel: { surface: 'codex-cli', clientSessionId: 'c5' },
        tasks: [{ title: 'PrepFail', instructions: 'x', mode: 'write', role: 'worker' }],
      })
      const launch = domain.beginLaunch(prepFail!.id)
      assert.ok(launch)
      const launchAttemptId = domain.store.getTicketIndex(prepFail!.id)!.launchAttemptId!
      domain.store.saveDoc('prepare_workspace_started', launchAttemptId, true)
      domain.abortLaunch({
        poolKey: launch.poolKey,
        ticketId: prepFail!.id,
        assignmentId: launch.ctx.assignmentId,
        generation: launch.ctx.generation,
        launchAttemptId,
        reason: '模拟准备阶段异常',
      })
      assert.equal(domain.get(prepFail!.id)?.status, 'needs_reconcile', '准备阶段失败不得盲目重试，应转入 needs_reconcile')
      await assert.rejects(
        () => domain.reconcile({ opId: 'rec-fail', id: prepFail!.id, action: 'retry', confirmNoActiveExecution: false }),
        /confirmNoActiveExecution/,
      )
      await domain.reconcile({ opId: 'rec-ok', id: prepFail!.id, action: 'retry', confirmNoActiveExecution: true })
      assert.equal(domain.get(prepFail!.id)?.status, 'queued')
    } finally {
      domain.close()
    }
  })
})
