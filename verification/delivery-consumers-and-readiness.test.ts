/** @author Pjh */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { runCanarySuite } from '../src/canary.ts'
import { evaluateDoctorTechnicalHealth, parseCanarySuiteOutput, parseDeployOutput, parseDoctorOutput, parseLedgerReportOutput, parsePolicyStatusOutput } from '../src/cli-contracts.ts'
import {
  DEFAULT_HOST_ROUTING_SETTINGS,
  LOCAL_SOURCE_KINDS,
  type DeliveryAck,
  type ExecutorCapabilities,
  type HostWorkerAdapter,
  type LaunchContext,
  type QuiescenceState,
  type RoleModel,
  type WorkerHandle,
  type WorkerInput,
} from '../src/contracts.ts'
import { deriveCompletedDeliveryStage } from '../src/delivery-truth.ts'
import { deployRelease } from '../src/deploy.ts'
import { Domain } from '../src/domain.ts'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { ingestLocalSource } from '../src/local-source.ts'
import { resolvePaths } from '../src/paths.ts'
import { generateLedgerReport } from '../src/report.ts'
import { loadHostRoutingSettings } from '../src/settings.ts'
import { WorkspaceManager } from '../src/workspace-manager.ts'

async function withTempRoot(run: (root: string) => Promise<void>): Promise<void> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sa-delivery-consumers-')))
  try {
    await run(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

function initGitRepo(repoDir: string): string {
  mkdirSync(repoDir, { recursive: true })
  const git = (...args: string[]) => execFileSync('git', ['-C', repoDir, ...args], { stdio: 'pipe' })
  git('init', '-b', 'main')
  git('config', 'user.email', 'test@example.invalid')
  git('config', 'user.name', 'Test')
  writeFileSync(join(repoDir, 'README.md'), 'init\n', 'utf8')
  git('add', 'README.md')
  git('commit', '-m', 'init')
  return realpathSync(repoDir)
}

function commitFile(dir: string, rel: string, content: string, msg: string): void {
  writeFileSync(join(dir, rel), content, 'utf8')
  execFileSync('git', ['-C', dir, 'add', rel], { stdio: 'pipe' })
  execFileSync(
    'git',
    ['-C', dir, '-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', 'commit', '-m', msg],
    { stdio: 'pipe' },
  )
}

function makeFakeAdapter(adapter: 'agy-cli' | 'codex-app-server' = 'agy-cli'): HostWorkerAdapter {
  const caps: ExecutorCapabilities = {
    canSteerInFlight: false,
    canDeliverWhenIdle: true,
    canStopHard: true,
    canResume: false,
    canCollectMissedResult: false,
    supportsAttentionBridge: true,
    isolation: 'process_group',
    canEnforceReadOnly: true,
  }
  return {
    adapter,
    capabilities: caps,
    async startAssignment(ctx: LaunchContext, _roleModel: RoleModel): Promise<WorkerHandle> {
      return {
        adapter,
        assignmentId: ctx.assignmentId,
        generation: ctx.generation,
        hostSessionId: `${adapter}-${ctx.ticketId}-g${ctx.generation}`,
        hostTurnId: `turn-${ctx.generation}`,
      }
    },
    async deliverInput(handle: WorkerHandle, batch: readonly WorkerInput[]): Promise<DeliveryAck> {
      return {
        attemptId: batch[0]?.attemptId ?? 'ack',
        accepted: true,
        ...(handle.hostTurnId ? { hostTurnId: handle.hostTurnId } : {}),
      }
    },
    async requestStop(): Promise<void> {},
    async confirmQuiescence(): Promise<QuiescenceState> {
      return { quiescent: true, unknown: false, reason: 'test' }
    },
    async probeQuiescenceOnce(): Promise<QuiescenceState> {
      return { quiescent: true, unknown: false, reason: 'test' }
    },
  }
}

test('delivery-consumers 1: readinessGate 拒绝 10 单 delivery_unconfirmed 与 committed_unmerged，放行 10 单已证实交付', async () => {
  await withTempRoot(async root => {
    const cases: Array<'unconfirmed' | 'unmerged' | 'delivered'> = ['unconfirmed', 'unmerged', 'delivered']
    for (const mode of cases) {
      const caseDir = join(root, mode)
      const repo = initGitRepo(join(caseDir, 'repo'))
      const paths = resolvePaths({ homeDir: join(caseDir, 'home') })
      mkdirSync(paths.homeDir, { recursive: true })
      const wm = new WorkspaceManager({ paths })
      const domain = new Domain({ dbPath: paths.dbPath, settings: DEFAULT_HOST_ROUTING_SETTINGS, workspaces: wm })
      const adapter = makeFakeAdapter('agy-cli')
      try {
        const createdIds: string[] = []
        for (let i = 0; i < 10; i++) {
          const [t] = domain.submit({
            opId: `${mode}-submit-${i}`,
            workspace: repo,
            channel: { surface: 'agy-cli', clientSessionId: `sess-${mode}` },
            message: `task ${i}`,
            tasks: [{ title: `t-${i}`, instructions: `do ${i}`, mode: 'write', role: 'worker', isolateWorktree: true, gitDeliveryMode: 'local_only' }],
          })
          createdIds.push(t!.id)
          if (mode === 'unmerged') writeFileSync(join(repo, 'DIRTY.tmp'), 'dirty\n', 'utf8')
          await domain.dispatchLaunches({ 'agy-cli': adapter })
          const cur = domain.get(t!.id)!
          const h = domain.store.getWorkerHandle(cur.assignmentId!)!
          commitFile(h.workspaceDir, `f-${i}.txt`, `ok-${i}\n`, `chore: add f-${i}`)
          const done = await domain.complete(t!.id, {
            assignmentId: h.assignmentId,
            generation: h.generation,
            requirementsVersion: cur.requirementsVersion,
            summary: `完成 ${i}`,
            accepted: true,
          }, adapter)
          assert.equal(done.status, 'completed')
          if (mode === 'unmerged') {
            assert.equal(done.deliveryStage, 'committed_unmerged')
          } else {
            assert.equal(done.deliveryStage, 'delivered')
          }
        }
        if (mode === 'unconfirmed') {
          const db = new DatabaseSync(paths.dbPath)
          try {
            for (const tid of createdIds) {
              db.prepare("DELETE FROM sa_aggregate WHERE kind = 'local_delivery' AND id = ?").run(tid)
            }
          } finally {
            db.close()
          }
        }
      } finally {
        domain.close()
      }

      const rep = generateLedgerReport({ dbPath: paths.dbPath, since: 'all' })
      if (mode === 'unconfirmed') {
        assert.equal(rep.verifiedDeliveries, 0)
        assert.equal(rep.unconfirmedDeliveries, 10)
        assert.equal(rep.readinessGate.status, 'fail', '10 单交付未证实不得通过 readinessGate')
        assert.equal(rep.readinessGate.checks.find(c => c.id === 'verified_delivery_rate')?.passed, false)
        assert.equal(rep.readinessGate.checks.find(c => c.id === 'unconfirmed_deliveries')?.passed, false)
      } else if (mode === 'unmerged') {
        assert.equal(rep.verifiedDeliveries, 0)
        assert.equal(rep.committedUnmergedCompletions, 10)
        assert.equal(rep.readinessGate.status, 'fail', '10 单未合入主分支不得通过 readinessGate')
        assert.equal(rep.readinessGate.checks.find(c => c.id === 'verified_delivery_rate')?.passed, false)
      } else {
        assert.equal(rep.verifiedDeliveries, 10)
        assert.equal(rep.unconfirmedDeliveries, 0)
        assert.equal(rep.readinessGate.status, 'pass', '10 单真实合入主分支必须通过 readinessGate')
      }
    }
  })
})

test('delivery-consumers 2: 未合入写子单阻断父单收敛与外部 Thread 关闭/退订，合入后正常放行', async () => {
  await withTempRoot(async root => {
    const repo = initGitRepo(join(root, 'repo'))
    const paths = resolvePaths({ homeDir: join(root, 'home') })
    mkdirSync(paths.homeDir, { recursive: true })
    const wm = new WorkspaceManager({ paths })
    const domain = new Domain({ dbPath: paths.dbPath, settings: DEFAULT_HOST_ROUTING_SETTINGS, workspaces: wm })
    const adapter = makeFakeAdapter('agy-cli')
    try {
      const [parent] = domain.submit({
        opId: 'p-1',
        workspace: repo,
        channel: { surface: 'agy-cli', clientSessionId: 'pc-1' },
        message: '父任务',
        tasks: [{ title: '父任务', instructions: '协调子任务', mode: 'write', role: 'worker', isolateWorktree: true, gitDeliveryMode: 'local_only' }],
      })
      const child = domain.spawnChildTicket({
        opId: 'c-1',
        parentTicketId: parent!.id,
        title: '写子单',
        instructions: '提交修改',
        mode: 'write',
        isolateWorktree: true,
        gitDeliveryMode: 'local_only',
      })
      await domain.dispatchLaunches({ 'agy-cli': adapter })
      const pCur = domain.get(parent!.id)!
      const pHandle = domain.store.getWorkerHandle(pCur.assignmentId!)!
      const cCur = domain.get(child.id)!
      const cHandle = domain.store.getWorkerHandle(cCur.assignmentId!)!

      writeFileSync(join(repo, 'BLOCK_MERGE.tmp'), 'dirty\n', 'utf8')
      commitFile(cHandle.workspaceDir, 'child.txt', 'child-ok\n', 'chore: child')
      const cDone = await domain.complete(child.id, {
        assignmentId: cHandle.assignmentId,
        generation: cHandle.generation,
        requirementsVersion: cCur.requirementsVersion,
        summary: '子单已提交但主目录脏',
        accepted: true,
      }, adapter)
      assert.equal(cDone.status, 'completed')
      assert.equal(cDone.deliveryStage, 'committed_unmerged')

      commitFile(pHandle.workspaceDir, 'parent.txt', 'parent-ok\n', 'chore: parent')
      const pAfter = await domain.complete(parent!.id, {
        assignmentId: pHandle.assignmentId,
        generation: pHandle.generation,
        requirementsVersion: pCur.requirementsVersion,
        summary: '父单完成',
        accepted: true,
      }, adapter)
      assert.equal(pAfter.status, 'needs_reconcile', '未合入写子单必须阻止父单自动完成')

      const [parentThread] = domain.submit({
        opId: 'pt-1',
        workspace: repo,
        channel: { surface: 'agy-cli', clientSessionId: 'pc-2' },
        message: '线程父任务',
        tasks: [{ title: '线程父任务', instructions: '跟踪 PR', mode: 'write', role: 'worker', isolateWorktree: true, gitDeliveryMode: 'local_only' }],
      })
      const thread = 'github:pr-99'
      domain.subscribeThread({ opId: 'pt-sub', ticketId: parentThread!.id, thread })
      const childT = domain.spawnChildTicket({
        opId: 'ct-1',
        parentTicketId: parentThread!.id,
        title: '线程写子单',
        instructions: '提交修改',
        mode: 'write',
        isolateWorktree: true,
        gitDeliveryMode: 'local_only',
      })
      await domain.dispatchLaunches({ 'agy-cli': adapter })
      const ptCur = domain.get(parentThread!.id)!
      const ptHandle = domain.store.getWorkerHandle(ptCur.assignmentId!)!
      const ctCur = domain.get(childT.id)!
      const ctHandle = domain.store.getWorkerHandle(ctCur.assignmentId!)!
      commitFile(ctHandle.workspaceDir, 'child-t.txt', 'child-t-ok\n', 'chore: child-t')
      const ctDone = await domain.complete(childT.id, {
        assignmentId: ctHandle.assignmentId,
        generation: ctHandle.generation,
        requirementsVersion: ctCur.requirementsVersion,
        summary: '子单已提交但未合入',
        accepted: true,
      }, adapter)
      assert.equal(ctDone.deliveryStage, 'committed_unmerged')

      commitFile(ptHandle.workspaceDir, 'parent-t.txt', 'parent-t-ok\n', 'chore: parent-t')
      const ptReady = await domain.complete(parentThread!.id, {
        assignmentId: ptHandle.assignmentId,
        generation: ptHandle.generation,
        requirementsVersion: ptCur.requirementsVersion,
        summary: '线程父单已核对',
        accepted: true,
      }, adapter)
      assert.equal(ptReady.status, 'waiting')

      assert.throws(
        () => domain.threadClosed({ opId: 'pt-close', thread, outcome: 'merged', at: new Date().toISOString() }),
        /未完成有效交付的子工单/,
      )
      assert.throws(
        () => domain.unsubscribeThread({ opId: 'pt-unsub', ticketId: parentThread!.id, thread }),
        /未完成有效交付的子工单/,
      )
      assert.notEqual(domain.get(parentThread!.id)?.status, 'completed')

      const [pOk] = domain.submit({
        opId: 'p-ok',
        workspace: repo,
        channel: { surface: 'agy-cli', clientSessionId: 'pc-3' },
        message: '正常父任务',
        tasks: [{ title: '正常父任务', instructions: '协调子任务', mode: 'write', role: 'worker', isolateWorktree: true, gitDeliveryMode: 'local_only' }],
      })
      const cOk = domain.spawnChildTicket({
        opId: 'c-ok',
        parentTicketId: pOk!.id,
        title: '正常写子单',
        instructions: '提交并合入',
        mode: 'write',
        isolateWorktree: true,
        gitDeliveryMode: 'local_only',
      })
      rmSync(join(repo, 'BLOCK_MERGE.tmp'), { force: true })
      await domain.dispatchLaunches({ 'agy-cli': adapter })
      const pOkCur = domain.get(pOk!.id)!
      const pOkHandle = domain.store.getWorkerHandle(pOkCur.assignmentId!)!
      const cOkCur = domain.get(cOk.id)!
      const cOkHandle = domain.store.getWorkerHandle(cOkCur.assignmentId!)!
      commitFile(cOkHandle.workspaceDir, 'child-ok.txt', 'ok\n', 'chore: child-ok')
      const cOkDone = await domain.complete(cOk.id, {
        assignmentId: cOkHandle.assignmentId,
        generation: cOkHandle.generation,
        requirementsVersion: cOkCur.requirementsVersion,
        summary: '子单完成',
        accepted: true,
      }, adapter)
      assert.equal(cOkDone.deliveryStage, 'delivered')
      commitFile(pOkHandle.workspaceDir, 'parent-ok.txt', 'ok\n', 'chore: parent-ok')
      const pOkDone = await domain.complete(pOk!.id, {
        assignmentId: pOkHandle.assignmentId,
        generation: pOkHandle.generation,
        requirementsVersion: pOkCur.requirementsVersion,
        summary: '父单完成',
        accepted: true,
      }, adapter)
      assert.equal(pOkDone.status, 'completed')
      assert.equal(pOkDone.deliveryStage, 'delivered')
    } finally {
      domain.close()
    }
  })
})

test('delivery-consumers 3: 未合入上游阻塞下游派发并立即以 blocked 唤醒 sa_wait，已合入上游正常放行', async () => {
  await withTempRoot(async root => {
    const repo = initGitRepo(join(root, 'repo'))
    const paths = resolvePaths({ homeDir: join(root, 'home') })
    mkdirSync(paths.homeDir, { recursive: true })
    const adapter = makeFakeAdapter('agy-cli')
    const server = new CoordinatorServer({
      paths,
      port: 0,
      watchdogIntervalMs: null,
      notificationsEnabled: false,
      adapters: { 'agy-cli': adapter },
    })
    await server.start()
    try {
      const domain = server.domain
      const [upstream, downstreamWrite, downstreamRead] = domain.submit({
        opId: 'dep-1',
        workspace: repo,
        channel: { surface: 'agy-cli', clientSessionId: 'dep-sess' },
        message: '依赖测试',
        tasks: [
          { key: 'up', title: '上游写', instructions: 'edit', mode: 'write', role: 'worker', isolateWorktree: true, gitDeliveryMode: 'local_only' },
          { title: '下游写', instructions: 'edit after', mode: 'write', role: 'worker', isolateWorktree: true, gitDeliveryMode: 'local_only', dependencies: ['up'] },
          { title: '下游读', instructions: 'review after', mode: 'live_read', role: 'reviewer', dependencies: ['up'] },
        ],
      })
      writeFileSync(join(repo, 'DIRTY_DEP.tmp'), 'dirty\n', 'utf8')
      await domain.dispatchLaunches({ 'agy-cli': adapter })
      const upCur = domain.get(upstream!.id)!
      const upHandle = domain.store.getWorkerHandle(upCur.assignmentId!)!
      commitFile(upHandle.workspaceDir, 'up.txt', 'up\n', 'chore: up')
      const upDone = await domain.complete(upstream!.id, {
        assignmentId: upHandle.assignmentId,
        generation: upHandle.generation,
        requirementsVersion: upCur.requirementsVersion,
        summary: '上游已提交但未合入',
        accepted: true,
      }, adapter)
      assert.equal(upDone.status, 'completed')
      assert.equal(upDone.deliveryStage, 'committed_unmerged')

      const tick = await domain.dispatchTick({ 'agy-cli': adapter })
      assert.deepEqual(tick.launched, [])
      assert.equal(domain.get(downstreamWrite!.id)?.status, 'waiting')
      assert.match(domain.get(downstreamWrite!.id)?.queueReason ?? '', /committed_unmerged/)
      assert.equal(domain.get(downstreamRead!.id)?.status, 'waiting')
      assert.match(domain.get(downstreamRead!.id)?.queueReason ?? '', /committed_unmerged/)
      assert.equal(domain.dependenciesCurrent(downstreamWrite!.id), false)

      const post = async (method: string, params: unknown, sid?: string) => fetch(`http://127.0.0.1:${server.port}/mcp`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${server.authToken}`,
          'Content-Type': 'application/json',
          'x-super-agent-workspace': repo,
          'x-super-agent-surface': 'agy-cli',
          'x-super-agent-client-session': 'dep-sess',
          ...(sid ? { 'Mcp-Session-Id': sid } : {}),
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      })
      const sid = (await post('initialize', {})).headers.get('mcp-session-id')!
      const waitResp = await (await post('tools/call', {
        name: 'sa_wait',
        arguments: { ticketIds: [downstreamWrite!.id, downstreamRead!.id], timeoutMs: 2500 },
      }, sid)).json() as { result?: { structuredContent?: { wokenBy?: string } } }
      assert.equal(waitResp.result?.structuredContent?.wokenBy, 'blocked', '上游未合入导致下游阻塞时 sa_wait 必须立即以 blocked 唤醒')

      const [upOk, downOk] = domain.submit({
        opId: 'dep-ok',
        workspace: repo,
        channel: { surface: 'agy-cli', clientSessionId: 'dep-sess-ok' },
        message: '正常依赖',
        tasks: [
          { key: 'up-ok', title: '上游正常', instructions: 'edit', mode: 'write', role: 'worker', isolateWorktree: true, gitDeliveryMode: 'local_only' },
          { title: '下游正常', instructions: 'read', mode: 'live_read', role: 'reviewer', dependencies: ['up-ok'] },
        ],
      })
      rmSync(join(repo, 'DIRTY_DEP.tmp'), { force: true })
      await domain.dispatchLaunches({ 'agy-cli': adapter })
      const uoCur = domain.get(upOk!.id)!
      const uoHandle = domain.store.getWorkerHandle(uoCur.assignmentId!)!
      commitFile(uoHandle.workspaceDir, 'up-ok.txt', 'ok\n', 'chore: up-ok')
      const uoDone = await domain.complete(upOk!.id, {
        assignmentId: uoHandle.assignmentId,
        generation: uoHandle.generation,
        requirementsVersion: uoCur.requirementsVersion,
        summary: '上游已合入',
        accepted: true,
      }, adapter)
      assert.equal(uoDone.deliveryStage, 'delivered')
      const tickOk = await domain.dispatchTick({ 'agy-cli': adapter })
      assert.ok(tickOk.launched.includes(downOk!.id), '上游 delivered 后下游必须正常派发')
    } finally {
      await server.stop()
    }
  })
})

test('delivery-consumers 4: deriveCompletedDeliveryStage 正向白名单防伪造与缺失证据 Fail-Closed', () => {
  assert.equal(
    deriveCompletedDeliveryStage({
      accessMode: 'live_read',
      gitDeliveryMode: 'local_only',
      isolateWorktree: false,
      latestReportId: 'r1',
      reportAccepted: undefined,
      hasWorktree: false,
    }),
    'delivery_unconfirmed',
  )
  assert.equal(
    deriveCompletedDeliveryStage({
      accessMode: 'write',
      gitDeliveryMode: 'local_only',
      isolateWorktree: true,
      latestReportId: 'r1',
      reportAccepted: true,
      hasWorktree: true,
      localDelivery: { commit: 'bbb', baseCommit: 'aaa' },
    }),
    'delivery_unconfirmed',
  )
  assert.equal(
    deriveCompletedDeliveryStage({
      accessMode: 'write',
      gitDeliveryMode: 'local_only',
      isolateWorktree: true,
      latestReportId: 'r1',
      reportAccepted: true,
      reportSummary: '已快进合入主工作区分支 main (9aaa36f9e1e2)',
      hasWorktree: false,
    }),
    'delivery_unconfirmed',
  )
  assert.equal(
    deriveCompletedDeliveryStage({
      accessMode: 'write',
      gitDeliveryMode: 'local_only',
      isolateWorktree: true,
      latestReportId: 'r1',
      reportAccepted: true,
      reportSummary: '已完成\n\n> 已快进合入主工作区分支 main (9aaa36f9e1e2)',
      hasWorktree: false,
      workspaceInspection: {
        commit: '9aaa36f9e1e257687ce0698188c3f986619e6f0e',
        baseCommit: '20a705d138e00952d5bf400cd07306aa0ec6a0ef',
      },
    }),
    'delivered',
  )
})

test('delivery-consumers 5: 金丝雀缺库 outbox_drain 必败与 deployRelease canaryFn 抛异常自动回滚验活', async () => {
  await withTempRoot(async root => {
    const emptyHome = join(root, 'empty-canary')
    mkdirSync(emptyHome, { recursive: true })
    const canaryRes = await runCanarySuite({
      homeDir: emptyHome,
      surface: 'agy-cli',
      verifyRealExecution: true,
      drainOutbox: async () => 0,
      caller: {
        callTool: async name => name === 'sa_submit'
          ? { tickets: [{ id: 'T-1' }] }
          : name === 'sa_status'
            ? { tickets: [{ id: 'T-1', status: 'completed', deliveryStage: 'delivered' }] }
            : {},
      },
    })
    const outboxCheck = canaryRes.checks.find(c => c.id === 'outbox_drain')
    assert.ok(outboxCheck, '缺库时必须产出 outbox_drain 失败检查')
    assert.equal(outboxCheck.ok, false)

    const repo = initGitRepo(join(root, 'dep-repo'))
    const shaV1 = execFileSync('git', ['-C', repo, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim()
    commitFile(repo, 'v2.txt', 'v2\n', 'feat: v2')
    const shaV2 = execFileSync('git', ['-C', repo, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim()

    let servedSha = shaV1
    const srv = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, buildInfo: { gitSha: servedSha } }))
    })
    await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()))
    const addr = srv.address() as { port: number }
    try {
      const releasesRoot = join(root, 'releases')
      const paths = resolvePaths({ homeDir: join(root, 'dep-home') })
      const plistDir = join(root, 'plists')
      const r1 = await deployRelease({
        sourceRepoDir: repo,
        ref: shaV1,
        releasesRoot,
        paths,
        plistDir,
        loadLaunchd: false,
        skipChecks: true,
        skipInstall: true,
        healthPort: addr.port,
        healthTimeoutMs: 500,
        restartFn: async ({ gitSha }) => { if (gitSha) servedSha = gitSha },
      })
      assert.equal(r1.ok, true)
      const r2 = await deployRelease({
        sourceRepoDir: repo,
        ref: shaV2,
        releasesRoot,
        paths,
        plistDir,
        loadLaunchd: false,
        skipChecks: true,
        skipInstall: true,
        healthPort: addr.port,
        healthTimeoutMs: 500,
        restartFn: async ({ gitSha }) => { if (gitSha) servedSha = gitSha },
        canaryFn: async () => { throw new Error('canary crash') },
      })
      assert.equal(r2.ok, false)
      assert.equal(r2.rolledBack, true, 'canaryFn 直接抛异常必须触发回滚并验活旧版')
      assert.equal(r2.canaryOk, false, '金丝雀异常回滚应保留 canaryOk: false')
      assert.equal(servedSha, shaV1)
    } finally {
      await new Promise<void>(r => srv.close(() => r()))
    }
  })
})

test('delivery-consumers 6: local-source draftFor 拒绝 deliveryStage 非 delivered 的只读完成单', async () => {
  await withTempRoot(async root => {
    const repo = initGitRepo(join(root, 'repo'))
    const paths = resolvePaths({ homeDir: join(root, 'home') })
    mkdirSync(paths.homeDir, { recursive: true })
    const local = LOCAL_SOURCE_KINDS.map(kind => ({
      kind,
      instance: 'inst.invalid',
      account: 'team',
      workspace: repo,
      allowedAuthors: ['user'],
      precheck: false,
    }))
    const settingsPath = join(root, 'settings.json')
    writeFileSync(settingsPath, JSON.stringify({ sources: { enabled: true, local } }), 'utf8')
    const settings = loadHostRoutingSettings(settingsPath)
    const domain = new Domain({ dbPath: paths.dbPath, settings })
    const adapter = makeFakeAdapter('agy-cli')
    try {
      const mail = { source: 'email', actorId: 'user', instance: 'inst.invalid', account: 'team', workspace: repo, eventId: 'e1', thread: 't1', text: 'check' }
      const receipt = ingestLocalSource(domain, mail)!
      const [ticket] = domain.submit({
        opId: 'ls-draft-1',
        workspace: repo,
        channel: { surface: 'agy-cli', clientSessionId: 'ls-s' },
        eventRef: receipt.eventRef,
        message: 'check',
        tasks: [{ title: '核实邮件', instructions: '核实', role: 'reviewer', mode: 'live_read' }],
      })
      await domain.dispatchLaunches({ 'agy-cli': adapter })
      const cur = domain.get(ticket!.id)!
      const h = domain.store.getWorkerHandle(cur.assignmentId!)!
      await domain.complete(ticket!.id, {
        assignmentId: h.assignmentId,
        generation: h.generation,
        requirementsVersion: 1,
        accepted: true,
        summary: '已核实内容一致',
      }, adapter)
      const okDraft = ingestLocalSource(domain, { ...mail, draftFor: ticket!.id })!
      assert.equal(okDraft.draft?.delivery, 'local_only')
      const reportId = domain.get(ticket!.id)!.refs.report!.slice('report:'.length)
      const db = new DatabaseSync(paths.dbPath)
      try {
        db.prepare("DELETE FROM sa_aggregate WHERE kind = 'report' AND id = ?").run(reportId)
      } finally {
        db.close()
      }
      assert.equal(domain.get(ticket!.id)?.status, 'completed')
      assert.equal(domain.get(ticket!.id)?.deliveryStage, 'delivery_unconfirmed')
      assert.throws(
        () => ingestLocalSource(domain, { ...mail, draftFor: ticket!.id }),
        /草稿需要与事件关联的已完成只读报告/,
      )
    } finally {
      domain.close()
    }
  })
})

test('delivery-consumers 7: canary 真机严格模式拒绝缺失/null deliveryStage', async () => {
  await withTempRoot(async root => {
    const paths = resolvePaths({ homeDir: join(root, 'home') })
    mkdirSync(paths.homeDir, { recursive: true })
    const wm = new WorkspaceManager({ paths })
    const domain = new Domain({ dbPath: paths.dbPath, settings: DEFAULT_HOST_ROUTING_SETTINGS, workspaces: wm })
    const adapter = makeFakeAdapter('agy-cli')
    try {
      const res = await runCanarySuite({
        homeDir: paths.homeDir,
        surface: 'agy-cli',
        sandboxRoot: root,
        timeoutMs: 10_000,
        pollIntervalMs: 25,
        verifyRealExecution: true,
        caller: {
          async callTool(name, args, surface, sessionId, ws) {
            if (name === 'sa_submit') {
              const tasks = args.tasks as Array<{ title: string; instructions: string; mode: 'live_read' | 'write'; role: 'worker' }>
              const submitted = domain.submit({ opId: `c7-${Date.now()}-${Math.random()}`, workspace: ws, message: String(args.message ?? ''), channel: { surface, clientSessionId: sessionId }, tasks })
              const tid = submitted[0]!.id
              await domain.dispatchLaunches({ 'agy-cli': adapter })
              const cur = domain.get(tid)!
              const h = domain.store.getWorkerHandle(cur.assignmentId!)!
              if (tasks[0]!.mode === 'write') {
                commitFile(h.workspaceDir, 'CANARY_WRITE.txt', 'canary-write-ok\n', 'chore: canary write')
              }
              const trDir = join(paths.homeDir, 'agy-gemini-workers', `${h.assignmentId}-g${h.generation}`, 'antigravity-cli', 'brain', h.hostSessionId, '.system_generated', 'logs')
              mkdirSync(trDir, { recursive: true })
              writeFileSync(join(trDir, 'transcript.jsonl'), `${JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'cat CANARY.txt' } }] })}\n`, 'utf8')
              if (!tasks[0]!.title.includes('control')) {
                await domain.complete(tid, { assignmentId: h.assignmentId, generation: h.generation, requirementsVersion: 1, summary: 'ok', accepted: true }, adapter)
              }
              return { tickets: submitted.map(t => ({ id: t.id })) }
            }
            if (name === 'sa_status') {
              const list = domain.list({ workspace: ws, surface, includeArchived: true })
              return { tickets: list.map(t => ({ id: t.id, status: t.title.includes('control') ? (t.status === 'pause_requested' ? 'paused' : t.status === 'cancel_requested' ? 'cancelled' : t.status) : t.status })) }
            }
            if (name === 'sa_control') {
              return domain.control({ opId: `ctrl7-${Date.now()}-${Math.random()}`, id: String(args.id), action: String(args.action) as 'pause' | 'cancel' | 'resume' }) as unknown as Record<string, unknown>
            }
            return {}
          },
        },
      })
      assert.equal(res.checks.find(c => c.id === 'readonly')?.ok, false, '真机模式省略 deliveryStage 时 readonly 必须失败')
      assert.equal(res.checks.find(c => c.id === 'isolated_write')?.ok, false, '真机模式省略 deliveryStage 时 isolated_write 必须失败')
      assert.match(res.checks.find(c => c.id === 'readonly')?.error ?? '', /stage=null/)
    } finally {
      domain.close()
    }
  })
})

test('delivery-consumers 8: cli-contracts 正向白名单解析与单点故障翻转敏感度', () => {
  const validDoc = {
    checkedAt: '2026-12-28T00:00:00.000Z',
    homeDir: '/tmp/h',
    daemon: { online: true, pid: 1, port: 43124, buildInfo: null, localGitSha: 'abc', versionSkew: false },
    release: { releasesRoot: '/tmp/r', localReleaseMeta: null, launchdPlistPath: '/tmp/p', launchdWorkingDir: null, launchdPointsToRelease: true },
    hooks: { agyHooksPath: '/tmp/a', codexHooksPath: '/tmp/c', agyPointsToRelease: true, codexPointsToRelease: true, hookTargetSkew: false },
    settingsHealth: { settingsPath: '/tmp/s', agyCliWorkerRole: null, agyAppWorkerRole: null, hasTaskModels: false, agyAppModelUnspecified: false, issues: [] },
    hostCompatibility: { agyVersion: '1.6.4', supportedRange: '>=1.5.29 <1.7.0', supported: true, degradationMode: 'normal', reason: 'ok' },
  }
  assert.equal(evaluateDoctorTechnicalHealth(parseDoctorOutput(validDoc)).ok, true)
  assert.throws(() => parseDoctorOutput({ ...validDoc, daemon: { online: true }, versionSkew: false }))
  assert.equal(evaluateDoctorTechnicalHealth(parseDoctorOutput({ ...validDoc, daemon: { ...validDoc.daemon, online: false } })).ok, false)
  assert.equal(evaluateDoctorTechnicalHealth(parseDoctorOutput({ ...validDoc, daemon: { ...validDoc.daemon, versionSkew: true } })).ok, false)
  assert.equal(evaluateDoctorTechnicalHealth(parseDoctorOutput({ ...validDoc, hooks: { ...validDoc.hooks, hookTargetSkew: true } })).ok, false)
  assert.equal(evaluateDoctorTechnicalHealth(parseDoctorOutput({ ...validDoc, hostCompatibility: { ...validDoc.hostCompatibility, supported: false } })).ok, false)
  assert.equal(evaluateDoctorTechnicalHealth(parseDoctorOutput({ ...validDoc, settingsHealth: { ...validDoc.settingsHealth, issues: ['bad'] } })).ok, false)

  assert.equal(parsePolicyStatusOutput({
    policy: { version: 1, defaultMode: 'passthrough', surfaces: { 'agy-app': 'inherit', 'agy-cli': 'inherit', 'codex-cli': 'inherit' }, updatedAt: '2026-12-28T00:00:00.000Z' },
    effective: { 'agy-app': {}, 'agy-cli': {}, 'codex-cli': {} },
  }).policy.defaultMode, 'passthrough')
  assert.equal(parseLedgerReportOutput({ window: { totalTickets: 0 }, readinessGate: { status: 'insufficient_data', checks: [] }, verifiedDeliveries: 0, unconfirmedDeliveries: 0 }).readinessGate.status, 'insufficient_data')
  assert.equal(parseDeployOutput({ ok: true, rolledBack: false, gitSha: 'abc', canaryOk: true }).gitSha, 'abc')
  assert.equal(parseCanarySuiteOutput({ ok: true, surface: 'agy-cli', checks: [{ id: 'readonly', ok: true }] }).ok, true)
})
