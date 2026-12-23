import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  DEFAULT_HOST_ROUTING_SETTINGS,
  type HostRoutingSettings,
  type LandingGateContext,
  type LandingGateResult,
} from '../src/contracts.ts'
import { Domain } from '../src/domain.ts'
import { ForgeChannel } from '../src/forge-channel.ts'
import { InMemoryExecutorAdapter } from '../src/in-memory-adapter.ts'
import { WorkspaceManager } from '../src/workspace-manager.ts'

function withTempDir<T>(run: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sa-w2-')))
  return Promise.resolve().then(() => run(dir)).finally(() => rmSync(dir, { recursive: true, force: true }))
}

function makeClock(start = Date.parse('2026-12-15T06:00:00.000Z')) {
  let ms = start
  return {
    now: () => new Date(++ms).toISOString(),
    nowMs: () => ms,
    advanceMs: (delta: number) => {
      ms += delta
    },
  }
}

function makeSettings(maxWorkers = 4): HostRoutingSettings {
  return {
    ...DEFAULT_HOST_ROUTING_SETTINGS,
    guardrails: { maxExclusiveExec: 4 },
    pools: {
      'agy-app': { ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-app'], maxWorkers },
      'agy-cli': { ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-cli'], maxWorkers },
      'codex-cli': { ...DEFAULT_HOST_ROUTING_SETTINGS.pools['codex-cli'], maxWorkers },
    },
  }
}

function initGitRepo(repoDir: string, remoteUrl?: string): { commit: string } {
  mkdirSync(repoDir, { recursive: true })
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'sa-test@example.com'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'SA Test'], { cwd: repoDir, stdio: 'ignore' })
  writeFileSync(join(repoDir, 'README.md'), 'init\n', 'utf8')
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' })
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim()
  if (remoteUrl) {
    execFileSync('git', ['remote', 'add', 'origin', remoteUrl], { cwd: repoDir, stdio: 'ignore' })
  }
  return { commit }
}

function commitFile(repoDir: string, relPath: string, content: string, message: string): string {
  writeFileSync(join(repoDir, relPath), content, 'utf8')
  execFileSync('git', ['add', relPath], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', message], { cwd: repoDir, stdio: 'ignore' })
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim()
}

test('W2-06 统一验收与漏报补收：只读与写任务漏报补收通过，截断进度播报进入 needs_reconcile，并发竞态不重复回执', async () => {
  await withTempDir(async dir => {
    const clock = makeClock()
    const wsRead = join(dir, 'ws-read')
    const wsWrite = join(dir, 'ws-write')
    mkdirSync(wsRead, { recursive: true })
    initGitRepo(wsWrite)

    const workspaces = new WorkspaceManager()
    const gateCalls: string[] = []
    const domain = new Domain({
      dbPath: join(dir, 'db.sqlite'),
      settings: makeSettings(4),
      workspaces,
      clock: clock.now,
      clockMs: clock.nowMs,
      landingGate: async (ctx: LandingGateContext): Promise<LandingGateResult> => {
        gateCalls.push(`${ctx.ticketId}:${ctx.assignmentId}:${ctx.generation}`)
        if (ctx.accessMode === 'live_read') {
          return { passed: true, satisfied: ['只读验证通过'] }
        }
        return {
          passed: true,
          summary: '写任务统一验收通过',
          verifiedCommit: workspaces.currentCommit(ctx.workspaceDir),
          satisfied: ['工作区变更已提交', '统一验收门通过'],
          evidence: [{ gate: 'w2-test' }],
        }
      },
    })

    const adapter = new InMemoryExecutorAdapter({
      capabilities: { canCollectMissedResult: true },
    })
    const adapters = { memory: adapter }

    try {
      const [readTicket] = domain.submit({
        opId: 'w2-06-r1',
        workspace: wsRead,
        channel: { surface: 'agy-cli', clientSessionId: 'sess-06' },
        message: '只读漏报补收',
        tasks: [{
          key: 'r1',
          title: '只读漏报补收',
          instructions: '读取仓库说明',
          mode: 'live_read',
          role: 'worker',
        }],
      })
      const [writeTicket] = domain.submit({
        opId: 'w2-06-w1',
        workspace: wsWrite,
        channel: { surface: 'agy-cli', clientSessionId: 'sess-06' },
        message: '写任务漏报补收',
        tasks: [{
          key: 'w1',
          title: '写任务漏报补收',
          instructions: '修改文件并提交',
          mode: 'write',
          role: 'worker',
          gitDeliveryMode: 'local_only',
        }],
      })
      const [truncatedTicket] = domain.submit({
        opId: 'w2-06-t1',
        workspace: wsRead,
        channel: { surface: 'agy-cli', clientSessionId: 'sess-06' },
        message: '截断进度播报',
        tasks: [{
          key: 't1',
          title: '截断进度播报',
          instructions: '检查并汇报',
          mode: 'live_read',
          role: 'worker',
        }],
      })

      await domain.dispatchLaunches(adapters)

      const rView = domain.get(readTicket.id)!
      const wView = domain.get(writeTicket.id)!
      const tView = domain.get(truncatedTicket.id)!
      const readCoreId = domain.store.getTicketIndex(readTicket.id)!.coreId
      const truncatedCoreId = domain.store.getTicketIndex(truncatedTicket.id)!.coreId
      adapter.markExited(rView.assignmentId!)
      adapter.markExited(wView.assignmentId!)
      adapter.markExited(tView.assignmentId!)

      const [r1, r2] = await Promise.all([
        domain.verifyMissedResult(readTicket.id, {
          assignmentId: rView.assignmentId!,
          generation: rView.generation,
          requirementsVersion: rView.requirementsVersion,
          threadId: rView.threadId!,
          summary: '已核对 README.md，结论完整明确。',
          accepted: true,
          evidence: [{ recovered: true }],
        }, adapters),
        domain.verifyMissedResult(readTicket.id, {
          assignmentId: rView.assignmentId!,
          generation: rView.generation,
          requirementsVersion: rView.requirementsVersion,
          threadId: rView.threadId!,
          summary: '已核对 README.md，结论完整明确。',
          accepted: true,
          evidence: [{ recovered: true }],
        }, adapters),
      ])
      assert.equal(r1.status, 'completed')
      assert.ok(r2.status === 'verifying' || r2.status === 'completed')
      assert.equal(domain.get(readTicket.id)!.status, 'completed')
      assert.equal(
        domain.store.listOutbox().filter(m => m.ticketId === readTicket.id || m.ticketId === readCoreId).length,
        1,
      )

      const wDone = await domain.verifyMissedResult(writeTicket.id, {
        assignmentId: wView.assignmentId!,
        generation: wView.generation,
        requirementsVersion: wView.requirementsVersion,
        threadId: wView.threadId!,
        summary: '已完成写入修改并通过本地自检。',
        accepted: true,
        evidence: [{ recovered: true }],
      }, adapters)
      assert.equal(wDone.status, 'completed')
      assert.equal(wDone.verification?.passed, true)
      assert.ok(gateCalls.some(c => c.startsWith(`${writeTicket.id}:`)))

      const tBlocked = await domain.verifyMissedResult(truncatedTicket.id, {
        assignmentId: tView.assignmentId!,
        generation: tView.generation,
        requirementsVersion: tView.requirementsVersion,
        threadId: tView.threadId!,
        summary: '正在处理中，稍后回报',
        accepted: true,
        evidence: [{ recovered: true }],
      }, adapters)
      assert.equal(tBlocked.status, 'needs_reconcile')
      assert.equal(tBlocked.deliveryStage, 'needs_reconcile')
      assert.equal(tBlocked.verification?.passed, false)
      assert.ok((tBlocked.verification?.missing?.length ?? 0) > 0)
      assert.equal(
        domain.store.listOutbox().filter(
          m => (m.ticketId === truncatedTicket.id || m.ticketId === truncatedCoreId) && m.kind === 'reply',
        ).length,
        0,
      )

      const staleRes = await domain.verifyMissedResult(readTicket.id, {
        assignmentId: rView.assignmentId!,
        generation: rView.generation + 99,
        requirementsVersion: rView.requirementsVersion,
        threadId: rView.threadId!,
        summary: '旧代次或过期候选',
        accepted: true,
        evidence: [{ recovered: true }],
      }, adapters)
      assert.equal(staleRes.status, 'completed')
      assert.equal(
        domain.store.listOutbox().filter(m => m.ticketId === readTicket.id || m.ticketId === readCoreId).length,
        1,
      )
    } finally {
      domain.close()
    }
  })
})

test('W2-07 父子工单汇聚与资源释放：maxWorkers=1 同仓不死锁、保护父工作区、阻塞传播、防成环、自动续验零重复交付', async () => {
  await withTempDir(async dir => {
    const clock = makeClock()
    const repoDir = join(dir, 'repo')
    initGitRepo(repoDir)
    const repoDir2 = join(dir, 'repo2')
    initGitRepo(repoDir2)

    const workspaces = new WorkspaceManager()
    let remoteDeliverCount = 0
    const domain = new Domain({
      dbPath: join(dir, 'db.sqlite'),
      settings: makeSettings(1),
      workspaces,
      clock: clock.now,
      clockMs: clock.nowMs,
      landingGate: async ctx => {
        if (ctx.accessMode === 'live_read') return { passed: true, satisfied: ['只读通过'] }
        if (!ctx.skipRemoteDelivery) remoteDeliverCount += 1
        return {
          passed: true,
          summary: ctx.skipRemoteDelivery ? '本地验收通过' : '远程交付完成',
          verifiedCommit: workspaces.currentCommit(ctx.workspaceDir),
          satisfied: ['验收通过'],
          evidence: [{ ok: true }],
        }
      },
    })

    const adapter = new InMemoryExecutorAdapter()
    const adapters = { memory: adapter }

    try {
      const [parent] = domain.submit({
        opId: 'w2-07-parent',
        workspace: repoDir,
        channel: { surface: 'agy-cli', clientSessionId: 'sess-07' },
        message: '父工单聚合任务',
        tasks: [{
          key: 'p1',
          title: '父工单聚合任务',
          instructions: '等待子工单完成后统一交付',
          mode: 'write',
          role: 'worker',
          gitDeliveryMode: 'push_pr',
        }],
      })

      assert.throws(() => {
        domain.submit({
          opId: 'w2-07-cycle',
          workspace: repoDir,
          channel: { surface: 'agy-cli', clientSessionId: 'sess-07' },
          message: '成环测试',
          tasks: [
            { key: 'a', title: 'A', instructions: 'A', mode: 'live_read', role: 'worker', dependencies: ['b'] },
            { key: 'b', title: 'B', instructions: 'B', mode: 'live_read', role: 'worker', dependencies: ['a'] },
          ],
        })
      }, /环|cycle|依赖/i)

      await domain.dispatchLaunches(adapters)
      const parentRunning = domain.get(parent.id)!
      adapter.markExited(parentRunning.assignmentId!)

      const child = domain.spawnChildTicket({
        opId: 'w2-07-child',
        parentTicketId: parent.id,
        title: '同仓子工单',
        instructions: '执行子任务检查',
        mode: 'live_read',
        role: 'worker',
      })

      const parentReport = {
        assignmentId: parentRunning.assignmentId!,
        generation: parentRunning.generation,
        requirementsVersion: parentRunning.requirementsVersion,
        threadId: parentRunning.threadId!,
        summary: '父工单本地改动已就绪，等待子工单完成',
        accepted: true,
        evidence: [{ local: true }],
      }
      const prepParent = domain.prepareVerification(parent.id, parentReport)
      const parentWaiting = await domain.finishVerification(prepParent, parentReport, adapters)
      assert.equal(parentWaiting.status, 'verifying')
      assert.equal(parentWaiting.holdsSlot, false)
      assert.ok((parentWaiting.childBlockers?.length ?? 0) > 0)

      const [unrelatedWrite] = domain.submit({
        opId: 'w2-07-unrelated',
        workspace: repoDir,
        channel: { surface: 'agy-cli', clientSessionId: 'sess-07' },
        message: '无关同仓写工单',
        tasks: [{
          key: 'u1',
          title: '无关同仓写工单',
          instructions: '尝试写入同一工作区',
          mode: 'write',
          role: 'worker',
          gitDeliveryMode: 'local_only',
        }],
      })

      const dispatch1 = await domain.dispatchLaunches(adapters)
      assert.ok(dispatch1.launched.includes(child.id))
      assert.equal(domain.get(child.id)!.status, 'running')
      assert.equal(domain.get(unrelatedWrite.id)!.status, 'queued')

      const childRunning = domain.get(child.id)!
      adapter.markExited(childRunning.assignmentId!)
      const childReport = {
        assignmentId: childRunning.assignmentId!,
        generation: childRunning.generation,
        requirementsVersion: childRunning.requirementsVersion,
        threadId: childRunning.threadId!,
        summary: '子工单已完成检查',
        accepted: true,
        evidence: [{ child: true }],
      }
      const prepChild = domain.prepareVerification(child.id, childReport)
      const childDone = await domain.finishVerification(prepChild, childReport, adapters)
      assert.equal(childDone.status, 'completed')

      const readyParents = domain.listReadyWaitingParents()
      assert.deepEqual(readyParents, [parent.id])

      await domain.resumeVerification(parent.id, adapters)
      const parentFinal = domain.get(parent.id)!
      assert.equal(parentFinal.status, 'completed')
      assert.equal(parentFinal.deliveryStage, 'delivered')
      assert.equal(remoteDeliverCount, 1)

      await domain.resumeVerification(parent.id, adapters)
      assert.equal(remoteDeliverCount, 1)

      domain.control({ opId: 'w2-07-cancel-unrelated', id: unrelatedWrite.id, action: 'cancel' })

      const [parentFailCase] = domain.submit({
        opId: 'w2-07-fail-parent',
        workspace: repoDir2,
        channel: { surface: 'agy-cli', clientSessionId: 'sess-07b' },
        message: '子工单失败阻塞测试',
        tasks: [{
          key: 'pf',
          title: '子工单失败阻塞测试',
          instructions: '等待子工单',
          mode: 'write',
          role: 'worker',
          gitDeliveryMode: 'local_only',
        }],
      })
      await domain.dispatchLaunches(adapters)
      const pfRunning = domain.get(parentFailCase.id)!
      adapter.markExited(pfRunning.assignmentId!)
      const childFail = domain.spawnChildTicket({
        opId: 'w2-07-fail-child',
        parentTicketId: parentFailCase.id,
        title: '失败子工单',
        instructions: '模拟失败',
        mode: 'live_read',
      })
      const pfReport = {
        assignmentId: pfRunning.assignmentId!,
        generation: pfRunning.generation,
        requirementsVersion: pfRunning.requirementsVersion,
        threadId: pfRunning.threadId!,
        summary: '等待子工单',
        accepted: true,
        evidence: [{ ok: true }],
      }
      await domain.finishVerification(domain.prepareVerification(parentFailCase.id, pfReport), pfReport, adapters)
      domain.control({ opId: 'w2-07-cancel-child', id: childFail.id, action: 'cancel' })
      await domain.resumeVerification(parentFailCase.id, adapters)
      const pfAfterCancel = domain.get(parentFailCase.id)!
      assert.equal(pfAfterCancel.status, 'needs_reconcile')
      assert.equal(pfAfterCancel.deliveryStage, 'needs_reconcile')
      assert.ok(pfAfterCancel.childBlockers?.some(b => b.id === childFail.id && b.status === 'cancelled'))
      assert.equal(pfAfterCancel.verification?.passed, false)
      assert.ok((pfAfterCancel.verification?.missing?.length ?? 0) > 0)
    } finally {
      domain.close()
    }
  })
})

test('W2-08 最终版本复核绑定、版本/提交变更作废、local_only 零远端写入及 ForgeChannel PR 复用与崩溃对账', async () => {
  await withTempDir(async dir => {
    const clock = makeClock()
    const fakeBin = join(dir, 'fake-bin')
    mkdirSync(fakeBin, { recursive: true })
    const logPath = join(dir, 'forge-calls.log')
    const prsPath = join(dir, 'fake-prs.json')
    writeFileSync(prsPath, JSON.stringify([]), 'utf8')

    const ghPath = join(fakeBin, 'gh')
    const ghScript = `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logPath)}, 'gh ' + args.join(' ') + '\\n');
const prs = JSON.parse(fs.readFileSync(${JSON.stringify(prsPath)}, 'utf8'));
if (args[0] === 'pr' && args[1] === 'list') {
  const headIdx = args.indexOf('--head');
  const head = headIdx >= 0 ? args[headIdx + 1] : '';
  const matched = prs.filter(p => !head || p.headRefName === head);
  process.stdout.write(JSON.stringify(matched));
  process.exit(0);
}
if (args[0] === 'pr' && args[1] === 'view') {
  const num = Number(args[2]);
  const found = prs.find(p => p.number === num) || prs[0];
  if (!found) process.exit(1);
  process.stdout.write(JSON.stringify(found));
  process.exit(0);
}
if (args[0] === 'pr' && args[1] === 'create') {
  const headIdx = args.indexOf('--head');
  const baseIdx = args.indexOf('--base');
  const headRefName = headIdx >= 0 ? args[headIdx + 1] : 'feat/test';
  const baseRefName = baseIdx >= 0 ? args[baseIdx + 1] : 'main';
  if (prs.some(p => p.headRefName === headRefName && p.baseRefName === baseRefName)) {
    process.stderr.write('a pull request for branch "' + headRefName + '" already exists\\n');
    process.exit(1);
  }
  const nextNum = prs.length + 1;
  const pr = {
    number: nextNum,
    url: 'https://github.com/acme/repo/pull/' + nextNum,
    state: 'OPEN',
    isCrossRepository: false,
    headRefName,
    baseRefName,
    headRefOid: process.env.FAKE_HEAD_SHA || ''
  };
  prs.push(pr);
  fs.writeFileSync(${JSON.stringify(prsPath)}, JSON.stringify(prs));
  process.stdout.write(pr.url + '\\n');
  process.exit(0);
}
process.exit(0);
`
    writeFileSync(ghPath, ghScript, 'utf8')
    chmodSync(ghPath, 0o755)

    const teaPath = join(fakeBin, 'tea')
    const teaScript = `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logPath)}, 'tea ' + args.join(' ') + '\\n');
if (args[0] === 'pulls' && args[1] === 'list') {
  process.stdout.write(JSON.stringify([{ number: 77, url: 'https://gitea.example.com/acme/repo/pulls/77', state: 'open', head: { ref: 'feat/tea', sha: process.env.FAKE_HEAD_SHA || '' }, base: { ref: 'main' } }]));
  process.exit(0);
}
process.exit(0);
`
    writeFileSync(teaPath, teaScript, 'utf8')
    chmodSync(teaPath, 0o755)

    const bareRepo = join(dir, 'origin.git')
    execFileSync('git', ['init', '--bare', bareRepo], { stdio: 'ignore' })
    const workRepo = join(dir, 'work-repo')
    initGitRepo(workRepo, 'https://github.com/acme/repo.git')
    execFileSync('git', ['remote', 'set-url', '--push', 'origin', bareRepo], { cwd: workRepo, stdio: 'ignore' })
    execFileSync('git', ['push', '-u', 'origin', 'main'], { cwd: workRepo, stdio: 'ignore' })
    execFileSync('git', ['checkout', '-b', 'feat/w2-test'], { cwd: workRepo, stdio: 'ignore' })
    const sha1 = commitFile(workRepo, 'feature.txt', 'v1\n', 'feat v1')

    const prevFakeSha = process.env.FAKE_HEAD_SHA
    process.env.FAKE_HEAD_SHA = sha1

    const workspaces = new WorkspaceManager()
    const forge = new ForgeChannel({
      workspaceManager: workspaces,
      ghBin: ghPath,
      teaBin: teaPath,
      giteaHosts: ['gitea.example.com'],
      env: { ...process.env, GITEA_TOKEN: 'test-gitea-token' },
      fetchImpl: async () => new Response(
        JSON.stringify([{
          number: 77,
          html_url: 'https://gitea.example.com/acme/repo/pulls/77',
          merged: false,
          state: 'open',
          head: { ref: 'feat/tea', sha: process.env.FAKE_HEAD_SHA || '', repo: { full_name: 'acme/repo' } },
          base: { ref: 'main' },
        }]),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    })

    try {
      const ghReconcileMissing = await forge.reconcileExistingDelivery({
        workspaceDir: workRepo,
        gitDeliveryMode: 'push_pr',
        branchName: 'feat/w2-test',
        baseBranch: 'main',
        expectedCommit: sha1,
      })
      assert.equal(ghReconcileMissing.found, false)
      assert.equal(ghReconcileMissing.uncertain, true)

      const pr1 = await forge.deliver({
        workspaceDir: workRepo,
        title: 'W2 交付测试',
        body: '测试 body',
        gitDeliveryMode: 'push_pr',
        branchName: 'feat/w2-test',
        baseBranch: 'main',
        expectedCommit: sha1,
      })
      assert.equal(pr1.prCreated, true)
      assert.equal(pr1.prNumber, 1)

      const prReused = await forge.deliver({
        workspaceDir: workRepo,
        title: 'W2 交付测试重复',
        body: '测试 body 重复',
        gitDeliveryMode: 'push_pr',
        branchName: 'feat/w2-test',
        baseBranch: 'main',
        expectedCommit: sha1,
      })
      assert.equal(prReused.prNumber, 1)
      const createdPrs = JSON.parse(readFileSync(prsPath, 'utf8')) as unknown[]
      assert.equal(createdPrs.length, 1)

      const ghReconcileFound = await forge.reconcileExistingDelivery({
        workspaceDir: workRepo,
        gitDeliveryMode: 'push_pr',
        branchName: 'feat/w2-test',
        baseBranch: 'main',
        expectedCommit: sha1,
      })
      assert.equal(ghReconcileFound.found, true)
      assert.equal(ghReconcileFound.result?.prNumber, 1)

      const teaRepo = join(dir, 'tea-repo')
      initGitRepo(teaRepo, 'https://gitea.example.com/acme/repo.git')
      execFileSync('git', ['checkout', '-b', 'feat/tea'], { cwd: teaRepo, stdio: 'ignore' })
      const teaSha = commitFile(teaRepo, 'tea.txt', 'tea\n', 'tea feat')
      process.env.FAKE_HEAD_SHA = teaSha
      const teaReconciled = await forge.reconcileExistingDelivery({
        workspaceDir: teaRepo,
        gitDeliveryMode: 'push_pr',
        branchName: 'feat/tea',
        baseBranch: 'main',
        expectedCommit: teaSha,
      })
      assert.equal(teaReconciled.found, true)
      assert.equal(teaReconciled.result?.platform, 'gitea')
      assert.equal(teaReconciled.result?.prNumber, 77)
    } finally {
      if (prevFakeSha === undefined) delete process.env.FAKE_HEAD_SHA
      else process.env.FAKE_HEAD_SHA = prevFakeSha
    }

    let remoteCalledForLocalOnly = 0
    let remoteDeliverCalled = 0
    const localRepo = join(dir, 'local-only-repo')
    initGitRepo(localRepo)
    const reviewRepo = join(dir, 'review-repo')
    initGitRepo(reviewRepo)

    const domain = new Domain({
      dbPath: join(dir, 'domain-08.sqlite'),
      settings: makeSettings(4),
      workspaces,
      clock: clock.now,
      clockMs: clock.nowMs,
      landingGate: async ctx => {
        if (ctx.accessMode === 'live_read') return { passed: true, satisfied: ['只读通过'] }
        const commit = workspaces.currentCommit(ctx.workspaceDir)
        if (ctx.gitDeliveryMode !== 'local_only' && !ctx.skipRemoteDelivery) {
          remoteDeliverCalled += 1
        }
        return {
          passed: true,
          summary: ctx.skipRemoteDelivery || ctx.gitDeliveryMode === 'local_only' ? '本地验收通过' : '远端交付完成',
          verifiedCommit: commit,
          satisfied: ['本地测试通过'],
          evidence: [{ commit }],
        }
      },
    })
    const adapter = new InMemoryExecutorAdapter()
    const adapters = { memory: adapter }

    try {
      const [localTicket] = domain.submit({
        opId: 'w2-08-l1',
        workspace: localRepo,
        channel: { surface: 'agy-cli', clientSessionId: 'sess-08' },
        message: 'local_only 零远端写入',
        tasks: [{
          key: 'l1',
          title: 'local_only 零远端写入',
          instructions: '仅本地修改',
          mode: 'write',
          role: 'worker',
          gitDeliveryMode: 'local_only',
        }],
      })
      const [reviewTicket] = domain.submit({
        opId: 'w2-08-rv1',
        workspace: reviewRepo,
        channel: { surface: 'agy-cli', clientSessionId: 'sess-08' },
        message: '需要最终版本复核的交付',
        tasks: [{
          key: 'rv1',
          title: '需要最终版本复核的交付',
          instructions: '修改代码并经复核后交付',
          mode: 'write',
          role: 'worker',
          isolateWorktree: false,
          gitDeliveryMode: 'push_pr',
          reviewRequired: true,
        }],
      })

      await domain.dispatchLaunches(adapters)
      const lView = domain.get(localTicket.id)!
      const rvView = domain.get(reviewTicket.id)!
      adapter.markExited(lView.assignmentId!)
      adapter.markExited(rvView.assignmentId!)

      const lReport = {
        assignmentId: lView.assignmentId!,
        generation: lView.generation,
        requirementsVersion: lView.requirementsVersion,
        threadId: lView.threadId!,
        summary: '本地修改已完成',
        accepted: true,
        evidence: [{ ok: true }],
      }
      const lDone = await domain.finishVerification(domain.prepareVerification(localTicket.id, lReport), lReport, adapters)
      assert.equal(lDone.status, 'completed')
      assert.equal(lDone.deliveryStage, 'delivered')
      assert.equal(remoteCalledForLocalOnly, 0)
      assert.equal(remoteDeliverCalled, 0)

      const digestV1 = workspaces.currentCommit(reviewRepo)
      const rvReport = {
        assignmentId: rvView.assignmentId!,
        generation: rvView.generation,
        requirementsVersion: rvView.requirementsVersion,
        threadId: rvView.threadId!,
        summary: 'v1 本地修改完成，等待复核',
        accepted: true,
        evidence: [{ commit: digestV1 }],
      }
      const rvPending = await domain.finishVerification(domain.prepareVerification(reviewTicket.id, rvReport), rvReport, adapters)
      assert.equal(rvPending.status, 'verifying')
      assert.equal(rvPending.deliveryStage, 'pending_review')
      assert.equal(rvPending.reviewStatus, 'pending_review')
      assert.equal(remoteDeliverCalled, 0)

      domain.recordReviewVerdict({
        opId: 'w2-08-approve-v1',
        targetTicketId: reviewTicket.id,
        requirementsVersion: rvView.requirementsVersion,
        artifactDigest: digestV1,
        approved: true,
        summary: 'v1 复核通过',
      })

      const digestV2 = commitFile(reviewRepo, 'next.txt', 'v2\n', 'v2 change')
      const rvStaleView = domain.get(reviewTicket.id)!
      assert.equal(rvStaleView.reviewStatus, 'stale')
      assert.equal(rvStaleView.deliveryStage, 'pending_review')
      assert.equal(domain.listReadyWaitingParents().includes(reviewTicket.id), false)

      domain.recordReviewVerdict({
        opId: 'w2-08-approve-v2',
        targetTicketId: reviewTicket.id,
        requirementsVersion: rvView.requirementsVersion,
        artifactDigest: digestV2,
        approved: true,
        summary: 'v2 最终版本复核通过',
      })
      assert.equal(domain.listReadyWaitingParents().includes(reviewTicket.id), true)

      await domain.resumeVerification(reviewTicket.id, adapters)
      const rvFinal = domain.get(reviewTicket.id)!
      assert.equal(rvFinal.status, 'completed')
      assert.equal(rvFinal.deliveryStage, 'delivered')
      assert.equal(rvFinal.reviewStatus, 'approved')
      assert.equal(remoteDeliverCalled, 1)
    } finally {
      domain.close()
    }
  })
})
