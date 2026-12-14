/** @author Pjh 真实入口端到端验收：CLI、HTTP、MCP、Hook 子进程与跨模块终态独立读回。 */
import assert from 'node:assert/strict'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import test from 'node:test'
import { DEFAULT_HOST_ROUTING_SETTINGS } from '../src/contracts.ts'
import { callDecisionMemory } from '../src/decision-memory.ts'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { InMemoryExecutorAdapter } from '../src/in-memory-adapter.ts'
import { ingestLocalSource } from '../src/local-source.ts'
import { resolvePaths } from '../src/paths.ts'
import { loadHostRoutingSettings } from '../src/settings.ts'

const exec = promisify(execFile)
const cliBin = resolve('bin/super-agent.mjs')
const hookBin = resolve('bin/auto-route-hook.mjs')

async function runCli(args: string[]) {
  const { stdout } = await exec(process.execPath, [cliBin, ...args], { timeout: 10_000, encoding: 'utf8' })
  return JSON.parse(stdout) as Record<string, any>
}

async function runHook(homeDir: string, workspace: string, sessionId: string, prompt: string) {
  const child = spawn(process.execPath, [hookBin, '--host', 'codex', '--home', homeDir, '--event', 'UserPromptSubmit'], {
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  child.stdin.end(JSON.stringify({ session_id: sessionId, cwd: workspace, prompt }))
  let out = ''
  for await (const chunk of child.stdout) out += chunk
  return JSON.parse(out).hookSpecificOutput?.additionalContext as string | undefined
}

test('真实入口验收 1：CLI spawn-subtask / status / 扩权拒绝 / 父取消级联 / Hook 诊断与恢复', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sa-acc-1-')))
  const workspace = join(root, 'repo')
  mkdirSync(workspace)
  const paths = resolvePaths({ homeDir: join(root, 'home') })
  const adapter = new InMemoryExecutorAdapter()
  const c = new CoordinatorServer({
    paths, port: 0, settings: DEFAULT_HOST_ROUTING_SETTINGS, adapters: { memory: adapter }, watchdogIntervalMs: null,
  })
  await c.start()
  t.after(() => c.stop())

  // 开启隔离环境 auto-route（不触碰正式策略）
  await exec(process.execPath, [cliBin, 'on', '--surface', 'codex-cli', '--home', paths.homeDir])

  const [parent] = c.domain.submit({
    opId: 'acc-p1', workspace,
    channel: { surface: 'codex-cli', clientSessionId: 'acc-s1' },
    message: 'parent',
    tasks: [{ title: '父任务', instructions: 'do', mode: 'exclusive_exec', role: 'worker', budgetTokens: 3000 }],
  })
  await c.runDispatchTick()

  // 真实 CLI 派生子工单
  const child = await runCli([
    'spawn-subtask', parent!.id, '--title', '子任务', '--text', 'read child',
    '--mode', 'live_read', '--role', 'reviewer', '--priority', '10', '--budget', '500',
    '--home', paths.homeDir, '--surface', 'codex-cli', '--session', 'acc-s1', '--revision', '0',
  ])
  assert.ok(child.id)
  assert.equal(child.parentTicketId, parent!.id)

  // 真实 CLI 扩权派生必须失败
  await assert.rejects(runCli([
    'spawn-subtask', parent!.id, '--title', '扩权', '--text', 'bad', '--mode', 'write',
    '--home', paths.homeDir, '--surface', 'codex-cli', '--session', 'acc-s1', '--revision', '0',
  ]))

  // 真实 HTTP /watchdog/explain + 真实 CLI watchdog --explain + 真实 Hook 为什么卡住
  const httpRes = await fetch(`http://127.0.0.1:${c.port}/watchdog/explain?ticket=${parent!.id}`, {
    headers: { Authorization: `Bearer ${c.authToken}` },
  })
  assert.equal(httpRes.status, 200)
  const httpExp = await httpRes.json() as Record<string, any>
  assert.equal(httpExp.ticketId, parent!.id)
  assert.equal(httpExp.found, true)

  const cliExp = await runCli(['watchdog', '--explain', parent!.id, '--home', paths.homeDir])
  assert.equal(cliExp.ticketId, parent!.id)
  const hookExp = await runHook(paths.homeDir, workspace, 'acc-s1', `为什么卡住 ${parent!.id}`)
  assert.match(hookExp ?? '', /诊断/)

  // 策略调整与回滚 CLI
  const v1 = await runCli(['watchdog', '--policy-apply', '--reason', '基线', '--hard-timeout', '500000', '--home', paths.homeDir])
  const v2 = await runCli(['watchdog', '--policy-apply', '--reason', '误改', '--hard-timeout', '100000', '--home', paths.homeDir])
  assert.equal(v1.version, 1)
  assert.equal(v2.version, 2)
  const rb = await runCli(['watchdog', '--rollback', '1', '--home', paths.homeDir])
  assert.equal(rb.hardTimeoutMs, 500000)

  // 父暂停 → 级联暂停子 → 未静默时 Hook 拒绝提前恢复 → 静默落定 paused 后 Hook 恢复父
  c.domain.control({ opId: 'pause-p1', id: parent!.id, action: 'pause' })
  assert.ok(['pause_requested', 'paused'].includes(c.domain.get(child.id)!.status))
  const hookResumePremature = await runHook(paths.homeDir, workspace, 'acc-s1', `恢复 ${parent!.id}`)
  assert.match(hookResumePremature ?? '', /未取得确认/)
  const parentPauseRow = c.domain.get(parent!.id)!
  if (parentPauseRow.assignmentId) adapter.markExited(parentPauseRow.assignmentId)
  const childPauseRow = c.domain.get(child.id)!
  if (childPauseRow.assignmentId) adapter.markExited(childPauseRow.assignmentId)
  await c.domain.dispatchStops({ memory: adapter })
  assert.equal(c.domain.get(parent!.id)!.status, 'paused')
  const hookResume = await runHook(paths.homeDir, workspace, 'acc-s1', `恢复 ${parent!.id}`)
  assert.match(hookResume ?? '', /操作编号|状态/)
  assert.ok(['queued', 'running'].includes(c.domain.get(parent!.id)!.status))
})

test('真实入口验收 2：CLI preauth + trial --preauth + 撤回拒绝', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sa-acc-2-')))
  const repo = join(root, 'repo')
  mkdirSync(repo)
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: 'pipe' }).trim()
  git('init', '-b', 'main')
  git('config', 'user.name', 'Test')
  git('config', 'user.email', 'test@example.invalid')
  writeFileSync(join(repo, 'file'), 'broken')
  git('add', 'file')
  git('commit', '-m', 'base')

  const command = [process.execPath, '-e', 'process.exit(0)']
  const paths = resolvePaths({ homeDir: join(root, 'home') })
  const adapter = new InMemoryExecutorAdapter()
  const c = new CoordinatorServer({
    paths, port: 0, watchdogIntervalMs: null, adapters: { memory: adapter },
    settings: { ...DEFAULT_HOST_ROUTING_SETTINGS, verification: { [repo]: [command] } },
  })
  await c.start()
  t.after(() => c.stop())

  const { eventRef } = c.domain.ingestEvent({
    opId: 'ev-pre', source: 'ci', workspace: repo, thread: 'ci:repo#1', text: 'fail',
  })
  const [review] = c.domain.submit({
    opId: 'rev-pre', eventRef, workspace: repo,
    channel: { surface: 'codex-cli', clientSessionId: 'pf1' },
    message: 'precheck', tasks: [{ title: 'review', instructions: 'read', role: 'reviewer', mode: 'live_read' }],
  })
  await c.runDispatchTick()
  const revRunning = c.domain.get(review!.id)!
  adapter.markExited(revRunning.assignmentId!)
  const revDone = await c.domain.complete(revRunning.id, {
    assignmentId: revRunning.assignmentId!, generation: revRunning.generation,
    requirementsVersion: revRunning.requirementsVersion, accepted: true, summary: 'reproduced',
  }, adapter)

  const granted = await runCli([
    'preauth', 'grant', '--id', 'acc-rule', '--workspace', repo, '--sources', 'ci',
    '--max-trials', '1', '--expires', '2027-06-01T00:00:00Z', '--home', paths.homeDir,
  ])
  assert.equal(granted.id, 'acc-rule')
  const list = await runCli(['preauth', 'list', '--home', paths.homeDir])
  assert.equal((list as any).length, 1)

  const trial = await runCli([
    'trial', revDone.id, '--preauth', 'acc-rule', '--report', revDone.refs.report!,
    '--text', 'fix only file', '--revision', '0',
    '--surface', 'codex-cli', '--session', 'pf1', '--workspace', repo, '--home', paths.homeDir,
  ])
  assert.equal(trial.mode, 'write')
  assert.equal(trial.gitDeliveryMode, 'local_only')

  await runCli(['preauth', 'revoke', 'acc-rule', '--home', paths.homeDir])
  const revokedList = await runCli(['preauth', 'list', '--home', paths.homeDir])
  assert.ok((revokedList as any)[0].revokedAt)
})

test('真实入口验收 3：CLI a2a 双实例完整闭环 + inbox 投递阶段审计 + 隐私防泄漏 + 预算阻断', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sa-acc-3-')))
  const homeA = join(root, 'homeA')
  const homeB = join(root, 'homeB')
  const ws = join(root, 'ws')
  mkdirSync(ws)
  const settingsPath = join(root, 'settings.json')
  writeFileSync(settingsPath, JSON.stringify({
    sources: { enabled: true, local: [{ kind: 'email', instance: 'm.test', account: 'u', workspace: ws, allowedAuthors: ['u'] }] },
  }))
  const adapterA = new InMemoryExecutorAdapter()
  const cA = new CoordinatorServer({
    paths: resolvePaths({ homeDir: homeA }), port: 0, adapters: { memory: adapterA },
    settings: loadHostRoutingSettings(settingsPath), watchdogIntervalMs: null, coalesceMs: 10,
  })
  const cB = new CoordinatorServer({
    paths: resolvePaths({ homeDir: homeB }), port: 0, adapters: {},
    settings: DEFAULT_HOST_ROUTING_SETTINGS, watchdogIntervalMs: null,
  })
  await cA.start()
  await cB.start()
  t.after(async () => { await cA.stop(); await cB.stop() })

  // 1. CLI a2a 全生命周期
  const dlg = await runCli([
    'a2a', 'delegate', '--home', homeA, '--to-home', homeB,
    '--id', 'acc-a2a-1', '--scope', '核对隔离测试报告', '--expires', '2027-06-01T00:00:00Z',
  ])
  assert.equal(dlg.status, 'offered')
  assert.equal((await runCli(['a2a', 'accept', '--home', homeB, '--to-home', homeA, '--id', dlg.id])).status, 'accepted')
  assert.equal((await runCli(['a2a', 'progress', '--home', homeB, '--to-home', homeA, '--id', dlg.id, '--progress', 'checking'])).status, 'running')
  assert.equal((await runCli(['a2a', 'attention', '--home', homeB, '--to-home', homeA, '--id', dlg.id, '--prompt', 'ok?'])).status, 'waiting')
  assert.equal((await runCli(['a2a', 'answer', '--home', homeA, '--to-home', homeB, '--id', dlg.id, '--answer', 'yes'])).status, 'running')
  assert.equal((await runCli(['a2a', 'complete', '--home', homeB, '--to-home', homeA, '--id', dlg.id, '--summary', 'done', '--report', 'report:1'])).status, 'completed')
  assert.ok(((await runCli(['a2a', 'audit', '--home', homeA])) as any).length >= 6)

  // 2. 隐私守卫真实联动：记忆强拦截 + 草稿自动脱敏
  const ev = ingestLocalSource(cA.domain, {
    source: 'email', instance: 'm.test', account: 'u', workspace: ws,
    actorId: 'u', eventId: 'mail-1', thread: 'th-1', text: 'check',
  })!
  const [tk] = cA.domain.submit({
    opId: 'mail-tk', workspace: ws, eventRef: ev.eventRef,
    channel: { surface: 'codex-cli', clientSessionId: 'mail-s' },
    message: 'draft', tasks: [{ title: 't', instructions: 'do', mode: 'live_read', role: 'reviewer' }],
  })
  assert.throws(() => callDecisionMemory(cA.domain, { workspace: ws, channel: { surface: 'codex-cli', clientSessionId: 'mail-s' } }, {
    action: 'record', topic: 'leak', opId: 'lk-1', sourceRef: tk!.id, text: 'key=SA_CANARY_SECRET_xyz99',
  }), /敏感凭据/)
  await cA.runDispatchTick()
  const running = cA.domain.get(tk!.id)!
  adapterA.markExited(running.assignmentId!)
  await cA.domain.complete(running.id, {
    assignmentId: running.assignmentId!, generation: running.generation,
    requirementsVersion: running.requirementsVersion, accepted: true, summary: '包含 SA_CANARY_SECRET_draft1',
  }, adapterA)
  const replayed = ingestLocalSource(cA.domain, {
    source: 'email', instance: 'm.test', account: 'u', workspace: ws,
    actorId: 'u', eventId: 'mail-1', thread: 'th-1', text: 'check', draftFor: running.id,
  })!
  assert.ok(!replayed.draft!.body.includes('SA_CANARY_SECRET_draft1'))
  assert.match(replayed.draft!.body, /\[REDACTED_SECRET\]/)

  // 3. inbox --once 上报投递阶段，HTTP /router/delivery-audit 独立读回（userReadAt 保持 null）
  const pendingId = cA.domain.store.listOutbox('pending')[0]!.id
  await exec(process.execPath, [
    cliBin, 'inbox', '--once', '--home', homeA, '--workspace', ws, '--surface', 'codex-cli', '--session', 'mail-s',
  ], { timeout: 8000 })
  const auditRes = await fetch(`http://127.0.0.1:${cA.port}/router/delivery-audit?outboxId=${encodeURIComponent(pendingId)}`, {
    headers: { Authorization: `Bearer ${cA.authToken}` },
  })
  assert.equal(auditRes.status, 200)
  const audit = await auditRes.json() as Record<string, any>
  assert.ok(audit.hostAcceptedAt)
  assert.equal(audit.nativeCompletedAt, null)
  assert.equal(audit.foregroundVisibleAt, null)
  assert.equal(audit.userReadAt, null)

  // 4. 预算超限真实阻断 beginLaunch
  const [budgeted] = cA.domain.submit({
    opId: 'budget-tk', workspace: ws,
    channel: { surface: 'codex-cli', clientSessionId: 'mail-s' },
    message: 'budget', tasks: [{ title: 'bt', instructions: 'do', mode: 'live_read', role: 'worker', budgetTokens: 100 }],
  })
  cA.domain.store.saveWorkerHandle({
    assignmentId: 'prev-a', ticketId: budgeted!.id, generation: 1, adapter: 'memory',
    hostSessionId: 's-prev', hostTurnId: null, pgid: null, launchAttemptId: 'la-prev',
    requirementsVersion: 1, accessMode: 'live_read', workspaceDir: ws, dependencyReports: {},
    tokenUsage: {
      totalTokens: 500, inputTokens: 400, cachedInputTokens: 0, cacheWriteInputTokens: 0,
      outputTokens: 100, reasoningOutputTokens: 0, source: 'worker-report', updatedAt: new Date().toISOString(),
    },
    status: 'failed', startedAt: new Date().toISOString(), endedAt: new Date().toISOString(),
  })
  assert.throws(() => cA.domain.beginLaunch(budgeted!.id), /预算/)
})
