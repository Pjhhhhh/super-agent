import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { DEFAULT_HOST_ROUTING_SETTINGS, type LaunchContext, type TaskInput } from '../src/contracts.ts'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { InMemoryExecutorAdapter } from './in-memory-adapter.ts'
import { resolvePaths } from '../src/paths.ts'
import { getTicketMeta } from '../src/subtasks.ts'

const REPO_ROOT = resolve(import.meta.dirname, '..')

function initGitRepo(repoDir: string): string {
  mkdirSync(repoDir, { recursive: true })
  const git = (...args: string[]) => execFileSync('git', ['-C', repoDir, ...args], { stdio: 'pipe' })
  git('init', '-b', 'main')
  writeFileSync(join(repoDir, 'README.md'), 'base\n', 'utf8')
  git('add', 'README.md')
  git('-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', 'commit', '-m', 'base')
  return realpathSync(repoDir)
}

async function withIsolatedServer(
  run: (server: CoordinatorServer, adapter: InMemoryExecutorAdapter, repoDir: string, homeDir: string) => Promise<void>,
): Promise<void> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sa-l0-')))
  const repoDir = initGitRepo(join(root, 'repo'))
  const homeDir = join(root, 'state')
  const adapter = new InMemoryExecutorAdapter()
  const server = new CoordinatorServer({
    paths: resolvePaths({ homeDir }),
    settings: DEFAULT_HOST_ROUTING_SETTINGS,
    port: 0,
    adapters: { memory: adapter },
    watchdogIntervalMs: null,
  })
  try {
    await server.start()
    await run(server, adapter, repoDir, homeDir)
  } finally {
    await server.stop()
    rmSync(root, { recursive: true, force: true })
  }
}

async function callMcp(
  port: number,
  authToken: string,
  method: string,
  params: unknown,
  headers: Record<string, string> = {},
): Promise<{ readonly status: number; readonly sessionId: string | null; readonly body: Record<string, unknown> }> {
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${authToken}`,
      'Content-Type': 'application/json',
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  return {
    status: res.status,
    sessionId: res.headers.get('mcp-session-id'),
    body: await res.json() as Record<string, unknown>,
  }
}

test('L0-1: 同仓普通只读与默认写工单无需审核参数即可并发执行且原工作树保持干净', async () => {
  await withIsolatedServer(async (server, adapter, repoDir, homeDir) => {
    const tasks: TaskInput[] = [
      { title: '只读分析 A', instructions: '读取仓库说明', mode: 'live_read', role: 'worker' },
      { title: '开发写入 B', instructions: '在隔离工作树修改文件', mode: 'write', role: 'worker', gitDeliveryMode: 'local_only' },
    ]
    const submitted = server.domain.submit({
      opId: 'l0-read-write-concurrent',
      workspace: repoDir,
      message: '并发只读与写',
      channel: { surface: 'agy-cli', clientSessionId: 'l0-win-1' },
      tasks,
    })
    assert.equal(submitted.length, 2)
    const [readTicket, writeTicket] = submitted

    await server.runDispatchTick()
    const readRunning = server.domain.get(readTicket!.id)!
    const writeRunning = server.domain.get(writeTicket!.id)!
    assert.equal(readRunning.status, 'running')
    assert.equal(writeRunning.status, 'running')

    const readLease = server.domain.store.listLeases().find(l => l.ticketId === readTicket!.id)
    const writeLease = server.domain.store.listLeases().find(l => l.ticketId === writeTicket!.id)
    assert.ok(readLease)
    assert.ok(writeLease)
    assert.equal(readLease.workspaceDir, repoDir)
    assert.notEqual(writeLease.workspaceDir, repoDir)
    assert.ok(writeLease.workspaceDir.startsWith(realpathSync(resolvePaths({ homeDir }).worktreeDir)))

    writeFileSync(join(writeLease.workspaceDir, 'feature.txt'), 'isolated change\n', 'utf8')
    execFileSync('git', ['-C', writeLease.workspaceDir, 'add', 'feature.txt'], { stdio: 'pipe' })
    execFileSync('git', ['-C', writeLease.workspaceDir, '-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', 'commit', '-m', 'feat'], { stdio: 'pipe' })

    adapter.markExited(readRunning.assignmentId!)
    adapter.markExited(writeRunning.assignmentId!)
    const readDone = await server.domain.verifyAndComplete(readRunning.id, {
      assignmentId: readRunning.assignmentId!,
      generation: readRunning.generation,
      requirementsVersion: 1,
      summary: '只读分析完成',
      accepted: true,
    }, { memory: adapter })
    const writeDone = await server.domain.verifyAndComplete(writeRunning.id, {
      assignmentId: writeRunning.assignmentId!,
      generation: writeRunning.generation,
      requirementsVersion: 1,
      summary: '隔离写完成',
      accepted: true,
    }, { memory: adapter })
    assert.equal(readDone.status, 'completed')
    assert.equal(writeDone.status, 'completed')

    const mainStatus = execFileSync('git', ['-C', repoDir, 'status', '--porcelain'], { encoding: 'utf8' }).trim()
    assert.equal(mainStatus, '')
    assert.equal(server.domain.store.listTicketIndices().length, 2)
    assert.equal(server.domain.store.listDocs('review_batch').length, 0)
    assert.equal(server.domain.store.listDocs('review_settlement').length, 0)
    assert.equal(server.domain.store.listDocs('pending_review').length, 0)
  })
})

test('L0-2: 非 Git 目录写单遇读租约占用时排队且释放后在原目录启动', async () => {
  await withIsolatedServer(async (server, adapter, _repoDir, homeDir) => {
    const repoDir = join(homeDir, 'plain-dir')
    mkdirSync(repoDir, { recursive: true })
    const [readTicket] = server.domain.submit({
      opId: 'l0-read-holder',
      workspace: repoDir,
      message: '持有读租约',
      channel: { surface: 'agy-cli', clientSessionId: 'l0-win-2' },
      tasks: [{ title: '只读占用 A', instructions: '读取仓库', mode: 'live_read', role: 'worker' }],
    })
    await server.runDispatchTick()
    assert.equal(server.domain.get(readTicket!.id)?.status, 'running')

    const [writeTicket] = server.domain.submit({
      opId: 'l0-write-no-isolate',
      workspace: repoDir,
      message: '禁用自动隔离写入',
      channel: { surface: 'agy-cli', clientSessionId: 'l0-win-2' },
      tasks: [{
        title: '原目录写 C',
        instructions: '禁止自动 worktree',
        mode: 'write',
        role: 'worker',
        isolateWorktree: false,
        gitDeliveryMode: 'local_only',
      }],
    })
    await server.runDispatchTick()

    const queuedWrite = server.domain.get(writeTicket!.id)!
    assert.equal(queuedWrite.status, 'queued')
    assert.equal(server.domain.store.getDoc('worktree', writeTicket!.id), undefined)
    assert.match(queuedWrite.queueReason ?? '', /租约占用/)

    const readRunning = server.domain.get(readTicket!.id)!
    adapter.markExited(readRunning.assignmentId!)
    const readDone = await server.domain.verifyAndComplete(readRunning.id, {
      assignmentId: readRunning.assignmentId!,
      generation: readRunning.generation,
      requirementsVersion: 1,
      summary: '只读释放',
      accepted: true,
    }, { memory: adapter })
    assert.equal(readDone.status, 'completed')

    await server.runDispatchTick()
    const writeRunning = server.domain.get(writeTicket!.id)!
    assert.equal(writeRunning.status, 'running')
    assert.equal(server.domain.store.getDoc('worktree', writeTicket!.id), undefined)
    const writeLease = server.domain.store.listLeases().find(l => l.ticketId === writeTicket!.id)
    assert.equal(writeLease?.workspaceDir, repoDir)
  })
})

test('L0-3: 用户显式提交两张相反意见的普通只读审查单时各自独立完结且不触发系统裁决或改码', async () => {
  await withIsolatedServer(async (server, adapter, repoDir, homeDir) => {
    const submitted = server.domain.submit({
      opId: 'l0-two-independent-reviewers',
      workspace: repoDir,
      message: '分别用两个模型独立审查',
      channel: { surface: 'agy-cli', clientSessionId: 'l0-win-3' },
      tasks: [
        { title: '审查一', instructions: '从安全性审查', mode: 'live_read', role: 'reviewer', model: 'model-a' },
        { title: '审查二', instructions: '从可维护性审查', mode: 'live_read', role: 'reviewer', model: 'model-b' },
      ],
    })
    assert.equal(submitted.length, 2)
    await server.runDispatchTick()

    const r1 = server.domain.get(submitted[0]!.id)!
    const r2 = server.domain.get(submitted[1]!.id)!
    assert.equal(r1.status, 'running')
    assert.equal(r2.status, 'running')
    assert.equal(r1.specifiedModel, 'model-a')
    assert.equal(r2.specifiedModel, 'model-b')

    adapter.markExited(r1.assignmentId!)
    adapter.markExited(r2.assignmentId!)
    const r1Done = await server.domain.verifyAndComplete(r1.id, {
      assignmentId: r1.assignmentId!,
      generation: r1.generation,
      requirementsVersion: 1,
      summary: '意见：建议通过',
      accepted: true,
    }, { memory: adapter })
    const r2Done = await server.domain.verifyAndComplete(r2.id, {
      assignmentId: r2.assignmentId!,
      generation: r2.generation,
      requirementsVersion: 1,
      summary: '意见：建议退回重做',
      accepted: true,
    }, { memory: adapter })

    assert.equal(r1Done.status, 'completed')
    assert.equal(r2Done.status, 'completed')
    assert.equal(server.domain.store.listTicketIndices().length, 2)
    assert.equal(server.domain.store.listDocs('review_batch').length, 0)
    assert.equal(server.domain.store.listDocs('review_settlement').length, 0)
    assert.equal(server.domain.store.listDocs('ticket_review').length, 0)
  })
})

test('L0-4: MCP sa_submit 与 CLI submit 明确拒绝已移除的双审参数', async () => {
  await withIsolatedServer(async (server, _adapter, repoDir, homeDir) => {
    const initRes = await callMcp(server.port, server.authToken, 'initialize', {}, {
      'x-super-agent-surface': 'agy-cli',
      'x-super-agent-client-session': 'l0-win-4',
      'x-super-agent-workspace': repoDir,
    })
    assert.equal(initRes.status, 200)
    assert.ok(initRes.sessionId)

    const toolsRes = await callMcp(server.port, server.authToken, 'tools/list', {}, { 'Mcp-Session-Id': initRes.sessionId })
    const tools = (toolsRes.body.result as { tools: Array<{ name: string; inputSchema: { properties: { tasks?: { items?: { properties?: Record<string, unknown> } } } } }> }).tools
    const submitTool = tools.find(t => t.name === 'sa_submit')!
    const taskProps = submitTool.inputSchema.properties.tasks?.items?.properties ?? {}
    assert.equal('autoReview' in taskProps, false)
    assert.equal('reviewerCount' in taskProps, false)
    assert.equal('maxReworkRounds' in taskProps, false)

    for (const removedField of [
      { autoReview: true },
      { autoReview: false },
      { reviewerCount: 2 },
      { maxReworkRounds: 3 },
      { reviewRequired: true },
      { reviewTargetTicketId: 'T-01' },
    ]) {
      const rejectRes = await callMcp(server.port, server.authToken, 'tools/call', {
        name: 'sa_submit',
        arguments: {
          opId: `reject-${Object.keys(removedField)[0]}-${String(Object.values(removedField)[0])}`,
          workspace: repoDir,
          message: '拒绝旧参数',
          tasks: [{ title: '拒绝旧参数', instructions: 'x', mode: 'write', role: 'worker', ...removedField }],
        },
      }, { 'Mcp-Session-Id': initRes.sessionId })
      const errMsg = String((rejectRes.body.error as { message?: string } | undefined)?.message ?? '')
      assert.match(errMsg, /已移除/)
    }

    for (const flag of ['--auto-review', '--no-auto-review', '--reviewer-count', '--max-rework-rounds']) {
      const args = flag === '--reviewer-count' || flag === '--max-rework-rounds'
        ? ['--import', 'tsx', 'src/cli.ts', 'submit', '--home', homeDir, '--workspace', repoDir, '--title', 't', '--message', 'm', flag, '2']
        : ['--import', 'tsx', 'src/cli.ts', 'submit', '--home', homeDir, '--workspace', repoDir, '--title', 't', '--message', 'm', flag]
      let capturedStderr = ''
      try {
        execFileSync(process.execPath, args, { cwd: REPO_ROOT, stdio: 'pipe', encoding: 'utf8' })
        assert.fail(`预期 CLI 拒绝参数 ${flag}`)
      } catch (err) {
        const execErr = err as { status?: number | null; stderr?: string | Buffer }
        assert.notEqual(execErr.status, 0)
        capturedStderr = String(execErr.stderr ?? '')
      }
      assert.match(capturedStderr, new RegExp(`未知选项.*${flag}|${flag}`))
    }

    const [parentTicket] = server.domain.submit({
      opId: 'l0-spawn-parent',
      workspace: repoDir,
      message: '父工单',
      channel: { surface: 'agy-cli', clientSessionId: 'l0-win-4' },
      tasks: [{ title: '父工单', instructions: '测试 sa_spawn_subtask 拒绝双审参数', mode: 'write', role: 'worker', gitDeliveryMode: 'local_only' }],
    })
    for (const removedField of [
      { autoReview: true },
      { reviewerCount: 2 },
      { maxReworkRounds: 3 },
      { reviewRequired: true },
      { reviewTargetTicketId: 'T-01' },
    ]) {
      const spawnReject = await callMcp(server.port, server.authToken, 'tools/call', {
        name: 'sa_spawn_subtask',
        arguments: {
          opId: `spawn-reject-${Object.keys(removedField)[0]}`,
          parentTicketId: parentTicket!.id,
          title: '拒绝子单旧参数',
          instructions: 'x',
          mode: 'write',
          role: 'worker',
          ...removedField,
        },
      }, { 'Mcp-Session-Id': initRes.sessionId })
      const errMsg = String((spawnReject.body.error as { message?: string } | undefined)?.message ?? '')
      assert.match(errMsg, /已移除/)
    }

    server.domain.store.saveDoc('ticket_meta', 'T-LEGACY', {
      priority: 5,
      reviewRequired: true,
      reviewTargetTicketId: 't-01',
      autoReview: true,
      reviewerCount: 3,
      maxReworkRounds: 2,
      autoReviewBatchId: 'review-batch:legacy',
    })
    const legacyMeta = getTicketMeta(server.domain.store, 'T-LEGACY')
    assert.equal(legacyMeta.priority, 5)
    assert.equal('reviewRequired' in (legacyMeta as unknown as Record<string, unknown>), false)
    assert.equal('reviewTargetTicketId' in (legacyMeta as unknown as Record<string, unknown>), false)
    assert.equal('autoReview' in (legacyMeta as unknown as Record<string, unknown>), false)
    assert.equal('reviewerCount' in (legacyMeta as unknown as Record<string, unknown>), false)
    assert.equal('maxReworkRounds' in (legacyMeta as unknown as Record<string, unknown>), false)
  })
})

test('L0-5: beginLaunch 持有 sa:worktree-pending 虚拟租约后即使原占用释放且新只读抢占原目录，prepareExecution 仍固化独立 worktree 防双持', async () => {
  await withIsolatedServer(async (server, adapter, repoDir, homeDir) => {
    const [readA, writeB] = server.domain.submit({
      opId: 'l0-5-ab',
      workspace: repoDir,
      message: '制造 TOCTOU 竞态窗口',
      channel: { surface: 'agy-cli', clientSessionId: 'l0-win-5' },
      tasks: [
        { title: '只读 A', instructions: '初始占用', mode: 'live_read', role: 'worker' },
        { title: '默认写 B', instructions: '未显式指定 isolateWorktree', mode: 'write', role: 'worker', gitDeliveryMode: 'local_only' },
      ],
    })
    const planA = server.domain.beginLaunch(readA!.id)!
    const handleA = await adapter.startAssignment(planA.ctx, planA.roleModel)
    server.domain.recordWorkerHandle(handleA, planA.ctx)
    server.domain.confirmLaunch({
      ticketId: planA.ticketId,
      assignmentId: planA.ctx.assignmentId,
      generation: planA.ctx.generation,
      launchAttemptId: planA.ctx.launchAttemptId,
      handle: handleA,
    })

    const planB = server.domain.beginLaunch(writeB!.id)!
    assert.ok(
      server.domain.store.listLeases().some(l => l.ticketId === writeB!.id && l.workspaceDir === `sa:worktree-pending:${writeB!.id}`),
    )

    adapter.markExited(handleA.assignmentId)
    const doneA = await server.domain.verifyAndComplete(readA!.id, {
      assignmentId: handleA.assignmentId,
      generation: handleA.generation,
      requirementsVersion: 1,
      summary: 'A 提前完工释放租约',
      accepted: true,
    }, { memory: adapter })
    assert.equal(doneA.status, 'completed')

    const [readD] = server.domain.submit({
      opId: 'l0-5-d',
      workspace: repoDir,
      message: '并发抢占原目录读租约',
      channel: { surface: 'agy-cli', clientSessionId: 'l0-win-5b' },
      tasks: [{ title: '只读 D', instructions: '抢占原目录读租约', mode: 'live_read', role: 'worker' }],
    })
    const planD = server.domain.beginLaunch(readD!.id)!
    const handleD = await adapter.startAssignment(planD.ctx, planD.roleModel)
    server.domain.recordWorkerHandle(handleD, planD.ctx)
    server.domain.confirmLaunch({
      ticketId: planD.ticketId,
      assignmentId: planD.ctx.assignmentId,
      generation: planD.ctx.generation,
      launchAttemptId: planD.ctx.launchAttemptId,
      handle: handleD,
    })
    assert.ok(server.domain.store.listLeases().some(l => l.ticketId === readD!.id && l.workspaceDir === repoDir))

    const prepareExecution = (server.domain as unknown as {
      prepareExecution: (ctx: LaunchContext, row: NonNullable<ReturnType<typeof server.domain.store.getTicketIndex>>) => Promise<LaunchContext>
    }).prepareExecution.bind(server.domain)
    const rowB = server.domain.store.getTicketIndex(writeB!.id)!
    const preparedCtx = await prepareExecution(planB.ctx, rowB)

    assert.notEqual(preparedCtx.workspaceDir, repoDir)
    assert.ok(preparedCtx.workspaceDir.startsWith(realpathSync(resolvePaths({ homeDir }).worktreeDir)))
    const leases = server.domain.store.listLeases()
    const leaseB = leases.find(l => l.ticketId === writeB!.id)
    const leaseD = leases.find(l => l.ticketId === readD!.id)
    assert.ok(leaseB)
    assert.ok(leaseD)
    assert.equal(leaseB.workspaceDir, preparedCtx.workspaceDir)
    assert.equal(leaseD.workspaceDir, repoDir)
    assert.notEqual(leaseB.workspaceDir, leaseD.workspaceDir)
  })
})
