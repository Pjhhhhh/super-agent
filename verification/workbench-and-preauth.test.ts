/** @author Pjh 目标 05/08/11/12：VPS 工作台/SSH 映射与接管、事件撤回乱序、单次审批与预授权规则。 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DEFAULT_HOST_ROUTING_SETTINGS } from '../src/contracts.ts'
import { Domain } from '../src/domain.ts'
import { buildWorkbenchSystemTurn, resolveMappedWorkspace, takeOverWorkbenchForeground } from '../src/foreground-workbench.ts'
import { InMemoryExecutorAdapter } from '../src/in-memory-adapter.ts'
import { ingestLocalSource } from '../src/local-source.ts'
import { loadHostRoutingSettings } from '../src/settings.ts'
import { consumeTrialPreauth, grantTrialPreauth, listTrialPreauths, revokeTrialPreauth } from '../src/trial-preauth.ts'

test('目标 12：VPS 工作台/SSH 目录映射、非人工系统事件标记与交错接管', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sa-wb-')))
  const proj = join(root, 'app')
  mkdirSync(proj)
  const mappings = [{
    accountId: 'acct-1',
    executionLocation: 'vps-local',
    hostRoot: root,
    containerRoot: '/workspace',
  }]

  const ws = resolveMappedWorkspace({
    accountId: 'acct-1', executionLocation: 'vps-local',
    hostWorkspace: proj, containerWorkspace: '/workspace/app',
    entry: 'web-workbench', surface: 'agy-app', clientSessionId: 'web-1',
  }, mappings)
  assert.equal(ws, proj)

  assert.throws(() => resolveMappedWorkspace({
    accountId: 'acct-wrong', executionLocation: 'vps-local',
    hostWorkspace: proj, entry: 'ssh-terminal', surface: 'agy-app', clientSessionId: 'ssh-1',
  }, mappings), /未在项目映射/)

  assert.throws(() => resolveMappedWorkspace({
    accountId: 'acct-1', executionLocation: 'vps-local',
    hostWorkspace: proj, containerWorkspace: '/etc/passwd',
    entry: 'web-workbench', surface: 'agy-app', clientSessionId: 'web-1',
  }, mappings), /超出映射根目录/)

  const turn = buildWorkbenchSystemTurn({ eventId: 'evt-1', ticketId: 't-01', summary: '完成核对', foregroundRevision: 2 })
  assert.equal(turn.human, false)
  assert.equal(turn.authorizesNewWork, false)
  assert.match(turn.text, /\[Super Agent System Event\]/)

  const domain = new Domain({ dbPath: ':memory:', settings: DEFAULT_HOST_ROUTING_SETTINGS })
  try {
    const [t] = domain.submit({
      opId: 'wb-1', workspace: proj,
      channel: { surface: 'agy-app', clientSessionId: 'web-1' },
      message: 'check',
      tasks: [{ title: 't', instructions: 'do', mode: 'live_read', role: 'worker' }],
    })
    const toSsh = takeOverWorkbenchForeground(domain.store, mappings, {
      ticketId: t!.id,
      identity: {
        accountId: 'acct-1', executionLocation: 'vps-local', hostWorkspace: proj,
        entry: 'ssh-terminal', surface: 'agy-app', clientSessionId: 'ssh-1',
      },
      expectedRevision: 0,
    })
    assert.equal(toSsh.revision, 1)
    assert.throws(() => takeOverWorkbenchForeground(domain.store, mappings, {
      ticketId: t!.id,
      identity: {
        accountId: 'acct-1', executionLocation: 'vps-local', hostWorkspace: proj,
        entry: 'web-workbench', surface: 'agy-app', clientSessionId: 'web-1',
      },
      expectedRevision: 0,
    }), /版本/)
  } finally {
    domain.close()
  }
})

test('目标 05/08/11：事件乱序/撤回、CI 摘要、once 单次审批与预授权规则生命周期', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sa-preauth-')))
  const repo = join(root, 'repo')
  mkdirSync(repo)
  const settingsPath = join(root, 'settings.json')
  writeFileSync(settingsPath, JSON.stringify({
    sources: {
      enabled: true,
      local: [{ kind: 'ci', instance: 'local.test', account: 'dev', workspace: repo, allowedAuthors: ['runner'], precheck: true }],
    },
  }))
  const domain = new Domain({ dbPath: ':memory:', settings: loadHostRoutingSettings(settingsPath) })
  const adapter = new InMemoryExecutorAdapter()
  try {
    // 乱序检测与 CI 摘要
    const e1 = ingestLocalSource(domain, {
      source: 'ci', instance: 'local.test', account: 'dev', workspace: repo,
      actorId: 'runner', eventId: 'ci-1', thread: 'run-1', text: 'new failure',
      occurredAt: '2026-12-13T10:00:00Z', command: 'npm test', exitCode: 1,
    })!
    assert.equal((e1 as any).outOfOrder, undefined)
    const e2 = ingestLocalSource(domain, {
      source: 'ci', instance: 'local.test', account: 'dev', workspace: repo,
      actorId: 'runner', eventId: 'ci-2', thread: 'run-1', text: 'older failure',
      occurredAt: '2026-12-13T09:00:00Z', command: 'npm test', exitCode: 2,
    })!
    assert.equal((e2 as any).outOfOrder, true)

    // 撤回
    const retracted = ingestLocalSource(domain, {
      source: 'ci', instance: 'local.test', account: 'dev', workspace: repo,
      actorId: 'runner', eventId: 'ci-1', thread: 'run-1', text: 'new failure', retracted: true,
    })!
    assert.equal(retracted.route, 'retracted')

    // once 单次审批
    const [t] = domain.submit({
      opId: 'once-t', workspace: repo,
      channel: { surface: 'codex-cli', clientSessionId: 'c1' },
      message: 'approve-once',
      tasks: [{ title: 'w', instructions: 'do', mode: 'write', role: 'worker' }],
    })
    await domain.dispatchTick({ memory: adapter })
    const r = domain.get(t!.id)!
    const att = domain.raiseAttention({
      id: r.id, assignmentId: r.assignmentId!, generation: r.generation,
      kind: 'approval', prompt: 'run once',
    })
    domain.resolveAttention({ opId: 'ans-1', attentionId: att.id, allow: true, scope: 'once' })
    assert.equal(domain.store.getAttention(att.id)?.status, 'resolved')
    assert.throws(() => domain.resolveAttention({ opId: 'ans-2', attentionId: att.id, allow: true, scope: 'once' }), /无法重复处理/)
    assert.ok(domain.store.getDoc('approval_once', att.id))

    // 预授权规则：授予、消费、超次拒绝、撤回拒绝、越界拒绝
    const now = '2026-12-13T10:00:00.000Z'
    const rule = grantTrialPreauth(domain.store, {
      id: 'rule-1', workspace: repo, allowedSources: ['ci'], maxTrials: 1,
      expiresAt: '2027-01-01T00:00:00Z',
    }, now)
    assert.equal(listTrialPreauths(domain.store).length, 1)
    assert.throws(() => consumeTrialPreauth(domain.store, { id: rule.id, workspace: root, source: 'ci' }, now), /超出/)
    assert.throws(() => consumeTrialPreauth(domain.store, { id: rule.id, workspace: repo, source: 'email' }, now), /未在/)
    consumeTrialPreauth(domain.store, { id: rule.id, workspace: repo, source: 'ci' }, now)
    assert.throws(() => consumeTrialPreauth(domain.store, { id: rule.id, workspace: repo, source: 'ci' }, now), /最大试修次数/)
    revokeTrialPreauth(domain.store, rule.id, now)
    assert.throws(() => consumeTrialPreauth(domain.store, { id: rule.id, workspace: repo, source: 'ci' }, now), /已撤回/)
  } finally {
    domain.close()
  }
})
