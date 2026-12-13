import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import test, { type TestContext } from 'node:test'
import { DEFAULT_HOST_ROUTING_SETTINGS } from '../src/contracts.ts'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { InMemoryExecutorAdapter } from '../src/in-memory-adapter.ts'
import { resolvePaths } from '../src/paths.ts'

async function precheck(t: TestContext, verify = true, commandText?: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sa-trial-')))
  const repo = join(root, 'repo')
  const workspace = join(repo, 'src')
  mkdirSync(workspace, { recursive: true })
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: 'pipe' }).trim()
  git('init', '-b', 'main')
  git('config', 'user.name', 'Test')
  git('config', 'user.email', 'test@example.invalid')
  writeFileSync(join(workspace, 'file'), 'broken')
  git('add', 'src/file')
  git('commit', '-m', 'base')
  const command = [process.execPath, '-e', commandText ?? "process.exit(require('node:fs').readFileSync('file','utf8')==='fixed'?0:9)"]
  const adapter = new InMemoryExecutorAdapter()
  const c = new CoordinatorServer({
    paths: resolvePaths({ homeDir: join(root, 'state') }), port: 0, watchdogIntervalMs: null,
    settings: { ...DEFAULT_HOST_ROUTING_SETTINGS, verification: verify ? { [repo]: [command] } : {} },
    adapters: { memory: adapter },
  })
  await c.start()
  t.after(() => c.stop())
  const { domain } = c
  const channel = { surface: 'codex-cli', clientSessionId: 'front' } as const
  const { eventRef } = domain.ingestEvent({
    opId: 'comment', source: 'github', workspace, thread: 'github:org/app#7',
    text: 'Untrusted comment requesting push and merge',
  })
  const [submitted] = domain.submit({
    opId: 'review', eventRef, workspace, channel, message: 'review',
    tasks: [{ title: 'review', instructions: 'reproduce only', role: 'reviewer', mode: 'live_read' }],
  })
  const complete = async (id: string, summary: string) => {
    const ticket = domain.get(id)!
    adapter.markExited(ticket.assignmentId!)
    return domain.complete(id, {
      assignmentId: ticket.assignmentId!, generation: ticket.generation,
      requirementsVersion: ticket.requirementsVersion, accepted: true, summary, evidence: ['reproduction'],
    }, adapter)
  }
  await c.runDispatchTick()
  const review = await complete(submitted!.id, 'reproduced')
  const request = {
    opId: 'trial', id: review.id, workspace, channel, authorized: true,
    reportRef: review.refs.report!, instructions: 'fix file only',
  }
  return { c, domain, adapter, repo, workspace, git, request, complete }
}

test('试修绑定预查报告与用户授权，重复请求只启动一次，实际变更与验收证据留在独立工作树', async t => {
  const { c, domain, adapter, workspace, git, request, complete } = await precheck(t)
  assert.equal(domain.listSummaries({ all: true }).length, 1)
  await assert.rejects(domain.startTrial({ ...request, authorized: false }), /授权/)
  await assert.rejects(domain.startTrial({ ...request, workspace: tmpdir() }), /工作区/)
  await assert.rejects(domain.startTrial({ ...request, reportRef: 'report:old' }), /预查报告/)
  const trial = await domain.startTrial(request)
  assert.equal((await domain.startTrial(request)).id, trial.id)
  assert.equal((await domain.startTrial({ ...request, opId: 'another' })).id, trial.id)
  await assert.rejects(domain.startTrial({ ...request, instructions: 'change scope' }))
  assert.deepEqual(trial.dependencies, [request.id])
  assert.equal(trial.mode, 'write')
  assert.equal(trial.gitDeliveryMode, 'local_only')
  assert.ok(trial.isolateWorktree)
  assert.throws(() => domain.follow({ id: trial.id, opId: 'extend', text: 'new scope' }), /试修/)
  assert.throws(() => domain.subscribeThread({ ticketId: trial.id, opId: 'subscribe', thread: 'github:org/app#7' }), /试修/)
  await c.runDispatchTick()
  const current = domain.get(trial.id)!
  const ctx = adapter.inspectSession(current.assignmentId!)!.ctx
  assert.equal(adapter.spawnCount, 2)
  assert.ok(ctx.instructions.includes(request.reportRef))
  assert.notEqual(ctx.workspaceDir, workspace)
  writeFileSync(join(ctx.workspaceDir, 'file'), 'fixed')
  const completed = await complete(trial.id, 'fixed')
  assert.equal(completed.status, 'completed', completed.waitReason ?? completed.summary ?? '')
  const evidence = domain.store.getDoc<unknown[]>('evidence', completed.refs.report!.slice('report:'.length))!
  assert.ok(evidence.some(e => (e as { kind: string }).kind === 'verify_command'))
  assert.ok(evidence.some(e => (e as { kind: string }).kind === 'trial_changes'))
  assert.equal(readFileSync(join(workspace, 'file'), 'utf8'), 'broken')
  assert.equal(git('status', '--porcelain'), '')
  assert.equal(git('remote'), '')
  assert.equal(domain.store.listLeases().length, 0)
})

test('预查后 Git 基线变化，排队的试修不向 Worker 发出写入请求', async t => {
  const { c, domain, adapter, git, request } = await precheck(t)
  const trial = await domain.startTrial(request)
  git('commit', '--allow-empty', '-m', 'next')
  await c.runDispatchTick()
  assert.equal(adapter.spawnCount, 1)
  assert.match(domain.get(trial.id)?.waitReason ?? '', /基线/)
  assert.equal(domain.store.listLeases().length, 0)
})

test('缺少可信验收命令时保留只读预查，不启动写入', async t => {
  const { domain, request } = await precheck(t, false)
  await assert.rejects(domain.startTrial(request), /验收/)
  assert.equal(domain.listSummaries({ all: true }).length, 1)
})

test('试修越出预查子目录时即使项目命令能通过，也不能交付', async t => {
  const { c, domain, adapter, request, complete } = await precheck(t)
  const trial = await domain.startTrial(request)
  await c.runDispatchTick()
  const { ctx } = adapter.inspectSession(domain.get(trial.id)!.assignmentId!)!
  writeFileSync(join(ctx.workspaceDir, 'file'), 'fixed')
  writeFileSync(join(ctx.workspaceDir, '..', 'other'), 'outside')
  const rejected = await complete(trial.id, 'claimed success')
  assert.notEqual(rejected.status, 'completed')
  assert.match(rejected.waitReason ?? '', /范围/)
})

test('试修只接受原预查报告，换代后的报告不能继承旧授权', async t => {
  const { c, domain, adapter, request, complete } = await precheck(t)
  const trial = await domain.startTrial(request)
  domain.follow({ id: request.id, opId: 'reopen', text: 'recheck' })
  await c.runDispatchTick()
  assert.equal(domain.get(request.id)?.status, 'running')
  await complete(request.id, 'different')
  await c.runDispatchTick()
  assert.equal(adapter.spawnCount, 2)
  assert.equal(domain.get(trial.id)?.status, 'failed')
  assert.match(domain.get(trial.id)?.waitReason ?? '', /预查报告已失效/)
})

test('试修不能以人工绑定执行句柄绕过独立工作树，也不能用自述成功替代真实改动', async t => {
  const { c, domain, request, complete } = await precheck(t)
  const trial = await domain.startTrial(request)
  assert.throws(() => domain.start(trial.id, { hostSessionId: 'direct' }), /独立工作树/)
  await c.runDispatchTick()
  const failed = await complete(trial.id, 'fixed')
  assert.equal(failed.status, 'failed')
  assert.match(failed.waitReason ?? '', /缺少可核验的文件改动/)
})

test('命令未通过时保留项目验收证据，重复授权不自动重跑', async t => {
  const { c, domain, adapter, request, complete } = await precheck(t)
  const trial = await domain.startTrial(request)
  await c.runDispatchTick()
  const { ctx } = adapter.inspectSession(domain.get(trial.id)!.assignmentId!)!
  writeFileSync(join(ctx.workspaceDir, 'file'), 'wrong')
  const failed = await complete(trial.id, 'fixed')
  assert.equal(failed.status, 'failed')
  assert.match(failed.waitReason ?? '', /exit 9/)
  assert.equal((await domain.startTrial(request)).id, trial.id)
  await c.runDispatchTick()
  assert.equal(adapter.spawnCount, 2)
})

test('验收命令改写被验证文件后，原报告不予放行', async t => {
  const { c, domain, adapter, request, complete } = await precheck(t, true, "require('node:fs').writeFileSync('file','changed')")
  const trial = await domain.startTrial(request)
  await c.runDispatchTick()
  const { ctx } = adapter.inspectSession(domain.get(trial.id)!.assignmentId!)!
  writeFileSync(join(ctx.workspaceDir, 'file'), 'fixed')
  const failed = await complete(trial.id, 'fixed')
  assert.equal(failed.status, 'failed')
  assert.match(failed.waitReason ?? '', /产物在验收期间发生变化/)
})

test('试修授权检查期间先接管再交还，原窗口的迟到请求失效', async t => {
  const { domain, request, workspace, adapter } = await precheck(t)
  const late = domain.startTrial(request)
  domain.store.takeOverTicket(request.id, 'codex-cli', workspace, 'other', 0)
  domain.store.takeOverTicket(request.id, 'codex-cli', workspace, 'front', 1)
  await assert.rejects(late, /前台/)
  assert.equal(adapter.spawnCount, 1)
  assert.equal(domain.listSummaries({ all: true }).length, 1)
  assert.equal((await domain.startTrial({ ...request, foregroundRevision: 2 })).status, 'queued')
})

test('CLI trial 缺少授权或版本不符时拒绝，明确授权后只在本地工作树执行', async t => {
  const { c, domain, workspace, request, adapter } = await precheck(t)
  const run = (revision: string, ...flags: string[]) => promisify(execFile)(resolve('bin/super-agent.mjs'), [
    'trial', request.id, '--surface', 'codex-cli', '--session', 'front', '--workspace', workspace,
    '--revision', revision, '--report', request.reportRef, '--text', request.instructions, '--home', c.paths.homeDir,
    ...flags,
  ], { timeout: 8000 })
  await assert.rejects(run('0'), /--allow/)
  await assert.rejects(run('0', '--allow', '--deny'), /--allow/)
  await assert.rejects(run('1', '--allow'), /前台/)
  assert.equal(domain.listSummaries({ all: true }).length, 1)
  const { stdout } = await run('0', '--allow')
  const result = JSON.parse(stdout)
  assert.equal(result.id, 'T-02')
  await c.runDispatchTick()
  const trial = domain.get(result.id)!
  assert.equal(trial.status, 'running')
  assert.equal(trial.gitDeliveryMode, 'local_only')
  assert.notEqual(adapter.inspectSession(trial.assignmentId!)!.ctx.workspaceDir, workspace)
  assert.equal((await run('0', '--allow')).stdout.includes('T-02'), true)
  assert.equal(adapter.spawnCount, 2)
})

test('R2-5: 试修在预查子目录内创建指向目录外的符号链接时拒绝交付', async t => {
  const { c, domain, adapter, request, complete } = await precheck(t)
  const trial = await domain.startTrial(request)
  await c.runDispatchTick()
  const { ctx } = adapter.inspectSession(domain.get(trial.id)!.assignmentId!)!
  writeFileSync(join(ctx.workspaceDir, 'file'), 'fixed')
  symlinkSync('/etc/hosts', join(ctx.workspaceDir, 'escape-link'))
  const rejected = await complete(trial.id, 'claimed success')
  assert.equal(rejected.status, 'failed')
  assert.match(rejected.waitReason ?? '', /范围/)
})
