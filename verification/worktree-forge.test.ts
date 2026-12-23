/** @author Pjh */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { DEFAULT_HOST_ROUTING_SETTINGS, type LeaseRecord } from '../src/contracts.ts'
import { extractLatestReportDraftFromTranscript } from '../src/adapters/agy-cli.ts'
import { Domain } from '../src/domain.ts'
import { InMemoryExecutorAdapter } from '../src/in-memory-adapter.ts'
import { ForgeChannel, parseTeaConfigYaml, resolveDefaultTeaConfigPath } from '../src/forge-channel.ts'
import { ensurePaths, resolvePaths } from '../src/paths.ts'
import {
  createWorkspaceLandingGate,
  isNoWorkspace,
  NO_WORKSPACE_SCOPE,
  WorkspaceManager,
  type LeaseMirrorSnapshot,
} from '../src/workspace-manager.ts'

function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'super-agent-t06-')))
  return run(dir).finally(() => rmSync(dir, { recursive: true, force: true }))
}

function git(args: readonly string[], cwd?: string): string {
  return execFileSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

function initGitRepo(repoDir: string): string {
  mkdirSync(repoDir, { recursive: true })
  git(['init', '-b', 'main'], repoDir)
  git(['config', 'user.name', 'Test Bot'], repoDir)
  git(['config', 'user.email', 'test-bot@example.invalid'], repoDir)
  writeFileSync(join(repoDir, 'README.md'), '# demo\n', 'utf8')
  git(['add', 'README.md'], repoDir)
  git(['commit', '-m', 'chore: init repo'], repoDir)
  return realpathSync(repoDir)
}

function createCliShim(dir: string, name: string, scriptBody: string): string {
  const shimPath = join(dir, name)
  writeFileSync(shimPath, `#!${process.execPath}\n${scriptBody}\n`, { mode: 0o755 })
  chmodSync(shimPath, 0o755)
  return shimPath
}

function readJsonl<T>(filePath: string): T[] {
  if (!existsSync(filePath)) return []
  return readFileSync(filePath, 'utf8')
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => JSON.parse(line) as T)
}

test('1. sa:no-workspace 全链路短路（跳过 fs / git / 镜像 / worktree / LandingGate / ForgeChannel）', async () => {
  await withTempDir(async dir => {
    const paths = resolvePaths({ homeDir: join(dir, 'home') })
    ensurePaths(paths)
    const manager = new WorkspaceManager({
      paths,
      gitBin: '/nonexistent/git-must-not-be-invoked',
    })

    assert.equal(NO_WORKSPACE_SCOPE, 'sa:no-workspace')
    assert.equal(isNoWorkspace('sa:no-workspace'), true)
    assert.equal(isNoWorkspace('/tmp/repo'), false)
    assert.equal(isNoWorkspace(null), false)

    const inspection = manager.inspectWorkspace('sa:no-workspace')
    assert.deepEqual(inspection, {
      isNoWorkspace: true,
      isGitRepo: false,
      repoCommonDir: 'sa:no-workspace',
      workspaceDir: 'sa:no-workspace',
    })

    const fakeLease: LeaseRecord = {
      workspaceDir: 'sa:no-workspace',
      ticketId: 'T-01',
      repoCommonDir: 'sa:no-workspace',
      assignmentId: 'A-01',
      generation: 1,
      mode: 'live_read',
      dirty: false,
      acquiredAt: '2026-01-01T00:00:00.000Z',
    }
    assert.equal(manager.writeLeaseMirror('sa:no-workspace', [fakeLease]), null)
    assert.equal(manager.removeLeaseMirror('sa:no-workspace'), false)
    assert.deepEqual(readdirSync(paths.leaseDir), [])

    assert.equal(
      manager.shouldIsolateWorktree({
        workspaceDir: 'sa:no-workspace',
        accessMode: 'write',
        isolateWorktree: true,
        activeWriteTicketsOnRepo: 5,
      }),
      false,
    )

    assert.throws(
      () => manager.allocateWorktree('sa:no-workspace', { ticketId: 'T-01', generation: 1 }),
      /无目录工单禁止分配 git worktree/,
    )

    const gate = createWorkspaceLandingGate({
      workspaceManager: manager,
      requireCleanWorktree: true,
      verifyCommands: [['/nonexistent/verify-must-not-run']],
    })
    const gateRes = await gate({
      ticketId: 'T-01',
      assignmentId: 'A-01',
      generation: 1,
      accessMode: 'live_read',
      gitDeliveryMode: 'local_only',
      repoCommonDir: 'sa:no-workspace',
      workspaceDir: 'sa:no-workspace',
      summary: '无目录调研完成',
      evidence: [],
    })
    assert.deepEqual(gateRes, { passed: true })

    const channel = new ForgeChannel({
      workspaceManager: manager,
      gitBin: '/nonexistent/git-must-not-be-invoked',
      ghBin: '/nonexistent/gh-must-not-be-invoked',
      teaBin: '/nonexistent/tea-must-not-be-invoked',
    })
    const localResult = await channel.deliver({
      workspaceDir: 'sa:no-workspace',
      gitDeliveryMode: 'local_only',
      title: 'no-ws',
      body: 'summary',
    })
    assert.equal(localResult.status, 'local_only')
    assert.equal(localResult.platform, 'none')
    assert.equal(localResult.pushed, false)
    assert.equal(localResult.prCreated, false)
    assert.equal(localResult.merged, false)

    await assert.rejects(
      () => channel.deliver({
        workspaceDir: 'sa:no-workspace',
        gitDeliveryMode: 'push_pr',
        title: 'no-ws',
        body: 'summary',
      }),
      /无目录工单仅支持 local_only/,
    )
  })
})

test('2. 真实派生 git worktree 规避 .git ENOTDIR 与单向只读 sa-lease.json / leases/*.json 原子写出', async () => {
  await withTempDir(async dir => {
    const paths = resolvePaths({ homeDir: join(dir, 'home') })
    ensurePaths(paths)
    const manager = new WorkspaceManager({
      paths,
      clock: () => '2026-06-01T12:00:00.000Z',
    })

    const repoDir = initGitRepo(join(dir, 'repo'))
    const linkedWtDir = join(dir, 'linked-wt')
    git(['worktree', 'add', '-b', 'feat/linked-probe', linkedWtDir, 'HEAD'], repoDir)
    const realLinkedWtDir = realpathSync(linkedWtDir)

    assert.equal(statSync(join(realLinkedWtDir, '.git')).isFile(), true, '派生 worktree 中 .git 应为文本文件')

    const mainInspection = manager.inspectWorkspace(repoDir)
    const linkedInspection = manager.inspectWorkspace(realLinkedWtDir)
    assert.equal(mainInspection.isGitRepo, true)
    assert.equal(mainInspection.isLinkedWorktree, false)
    assert.equal(linkedInspection.isGitRepo, true)
    assert.equal(linkedInspection.isLinkedWorktree, true)
    assert.equal(linkedInspection.repoCommonDir, mainInspection.repoCommonDir)

    const lease: LeaseRecord = {
      workspaceDir: realLinkedWtDir,
      ticketId: 'T-02',
      repoCommonDir: linkedInspection.repoCommonDir,
      assignmentId: 'A-02',
      generation: 1,
      mode: 'write',
      dirty: false,
      acquiredAt: '2026-06-01T12:00:00.000Z',
    }
    const mirrorPath = manager.writeLeaseMirror(realLinkedWtDir, [lease])
    assert.equal(mirrorPath, join(mainInspection.repoCommonDir, 'sa-lease.json'))
    assert.equal(existsSync(mirrorPath!), true)

    const parsedMirror = JSON.parse(readFileSync(mirrorPath!, 'utf8')) as LeaseMirrorSnapshot
    assert.equal(parsedMirror.readOnlyMirror, true)
    assert.equal(parsedMirror.authority, 'sqlite:sa_lease')
    assert.equal(parsedMirror.repoCommonDir, mainInspection.repoCommonDir)
    assert.equal(parsedMirror.leases.length, 1)
    assert.equal(parsedMirror.leases[0]!.ticketId, 'T-02')
    assert.equal(
      readdirSync(mainInspection.repoCommonDir).some(name => name.startsWith('.sa-tmp-')),
      false,
      '原子重命名后不得残留临时文件',
    )

    assert.equal(manager.removeLeaseMirror(realLinkedWtDir), true)
    assert.equal(existsSync(mirrorPath!), false)
    assert.equal(manager.removeLeaseMirror(realLinkedWtDir), false)

    const plainDir = join(dir, 'plain-dir')
    mkdirSync(plainDir, { recursive: true })
    const realPlainDir = realpathSync(plainDir)
    const plainInspection = manager.inspectWorkspace(realPlainDir)
    assert.equal(plainInspection.isNoWorkspace, false)
    assert.equal(plainInspection.isGitRepo, false)
    assert.equal(plainInspection.repoCommonDir, realPlainDir)

    const plainLease: LeaseRecord = {
      workspaceDir: realPlainDir,
      ticketId: 'T-03',
      repoCommonDir: realPlainDir,
      assignmentId: 'A-03',
      generation: 1,
      mode: 'exclusive_exec',
      dirty: false,
      acquiredAt: '2026-06-01T12:00:00.000Z',
    }
    const expectedHash = createHash('sha256').update(realPlainDir).digest('hex')
    const plainMirrorPath = manager.writeLeaseMirror(realPlainDir, [plainLease])
    assert.equal(plainMirrorPath, join(paths.leaseDir, `${expectedHash}.json`))
    const parsedPlainMirror = JSON.parse(readFileSync(plainMirrorPath!, 'utf8')) as LeaseMirrorSnapshot
    assert.equal(parsedPlainMirror.isGitRepo, false)
    assert.equal(parsedPlainMirror.leases.length, 1)
    assert.equal(manager.removeLeaseMirror(realPlainDir), true)
    assert.equal(existsSync(plainMirrorPath!), false)
  })
})

test('3. 同仓并发写自动分配多 worktree、LandingGate 核验与干净回收 vs 脏现场/needs_reconcile 保留', async () => {
  await withTempDir(async dir => {
    const paths = resolvePaths({ homeDir: join(dir, 'home') })
    ensurePaths(paths)
    const manager = new WorkspaceManager({ paths })
    const repoDir = initGitRepo(join(dir, 'repo'))
    const repoInspection = manager.inspectWorkspace(repoDir)

    assert.equal(
      manager.shouldIsolateWorktree({
        workspaceDir: repoDir,
        accessMode: 'write',
        isolateWorktree: false,
        ticketId: 'T-01',
        activeTickets: [{ id: 'T-01', repoCommonDir: repoInspection.repoCommonDir, accessMode: 'write', status: 'queued' }],
      }),
      false,
    )
    assert.equal(
      manager.shouldIsolateWorktree({
        workspaceDir: repoDir,
        accessMode: 'live_read',
        isolateWorktree: true,
      }),
      true,
    )
    assert.equal(
      manager.shouldIsolateWorktree({
        workspaceDir: repoDir,
        accessMode: 'write',
        isolateWorktree: false,
        ticketId: 'T-02',
        activeTickets: [
          { id: 'T-01', repoCommonDir: repoInspection.repoCommonDir, accessMode: 'write', status: 'running' },
          { id: 'T-02', repoCommonDir: repoInspection.repoCommonDir, accessMode: 'write', status: 'queued' },
        ],
      }),
      false,
    )
    assert.equal(
      manager.shouldIsolateWorktree({
        workspaceDir: repoDir,
        accessMode: 'write',
        ticketId: 'T-02',
        activeTickets: [
          { id: 'T-01', repoCommonDir: repoInspection.repoCommonDir, accessMode: 'write', status: 'running' },
          { id: 'T-02', repoCommonDir: repoInspection.repoCommonDir, accessMode: 'write', status: 'queued' },
        ],
      }),
      true,
    )
    assert.equal(
      manager.shouldIsolateWorktree({
        workspaceDir: repoDir,
        accessMode: 'write',
        ticketId: 'T-02',
        activeTickets: [
          { id: 'T-01', repoCommonDir: repoInspection.repoCommonDir, accessMode: 'live_read', status: 'running' },
          { id: 'T-02', repoCommonDir: repoInspection.repoCommonDir, accessMode: 'write', status: 'queued' },
        ],
      }),
      true,
    )

    const wt1 = manager.allocateWorktree(repoDir, {
      ticketId: 'T-01',
      generation: 1,
      branchType: 'feat',
      slug: 'alpha',
    })
    const wt2 = manager.allocateWorktree(repoDir, {
      ticketId: 'T-02',
      generation: 1,
      branchType: 'fix',
      slug: 'beta',
    })
    const expectedRepoHash8 = createHash('sha256').update(repoInspection.repoCommonDir).digest('hex').slice(0, 8)
    assert.equal(wt1.worktreePath, join(realpathSync(paths.worktreeDir), expectedRepoHash8, 'T-01-g1'))
    assert.equal(wt2.worktreePath, join(realpathSync(paths.worktreeDir), expectedRepoHash8, 'T-02-g1'))
    assert.equal(wt1.branchName, 'feat/alpha')
    assert.equal(wt2.branchName, 'fix/beta')
    assert.equal(wt1.repoCommonDir, repoInspection.repoCommonDir)
    assert.equal(wt2.repoCommonDir, repoInspection.repoCommonDir)

    writeFileSync(join(wt1.worktreePath, 'alpha.txt'), 'done\n', 'utf8')
    git(['add', 'alpha.txt'], wt1.worktreePath)
    git(['commit', '-m', 'feat: add alpha'], wt1.worktreePath)

    const gate = createWorkspaceLandingGate({
      workspaceManager: manager,
      verifyCommands: [[process.execPath, '-e', 'process.exit(0)']],
    })
    const wt1GateRes = await gate({
      ticketId: 'T-01',
      assignmentId: 'A-01',
      generation: 1,
      accessMode: 'write',
      gitDeliveryMode: 'push_pr',
      repoCommonDir: wt1.repoCommonDir,
      workspaceDir: wt1.worktreePath,
      summary: 'alpha ready',
      evidence: [],
    })
    assert.equal(wt1GateRes.passed, true)

    const failingGate = createWorkspaceLandingGate({
      workspaceManager: manager,
      verifyCommands: [[process.execPath, '-e', 'process.stderr.write("boom"); process.exit(2)']],
    })
    const failedGateRes = await failingGate({
      ticketId: 'T-01',
      assignmentId: 'A-01',
      generation: 1,
      accessMode: 'write',
      gitDeliveryMode: 'push_pr',
      repoCommonDir: wt1.repoCommonDir,
      workspaceDir: wt1.worktreePath,
      summary: 'failing check',
      evidence: [],
    })
    assert.equal(failedGateRes.passed, false)
    assert.match(failedGateRes.summary ?? '', /exit 2/)

    const preserveOnReconcile = manager.cleanupWorktree(wt1.worktreePath, { outcome: 'needs_reconcile' })
    assert.equal(preserveOnReconcile.removed, false)
    assert.equal(preserveOnReconcile.preserved, true)
    assert.equal(existsSync(wt1.worktreePath), true)

    const cleanRemove = manager.cleanupWorktree(wt1.worktreePath, { outcome: 'completed' })
    assert.equal(cleanRemove.removed, true)
    assert.equal(cleanRemove.preserved, false)
    assert.equal(existsSync(wt1.worktreePath), false)

    writeFileSync(join(wt2.worktreePath, 'uncommitted.txt'), 'wip\n', 'utf8')
    const dirtyGateRes = await gate({
      ticketId: 'T-02',
      assignmentId: 'A-02',
      generation: 1,
      accessMode: 'write',
      gitDeliveryMode: 'push_pr',
      repoCommonDir: wt2.repoCommonDir,
      workspaceDir: wt2.worktreePath,
      summary: 'wip',
      evidence: [],
    })
    assert.equal(dirtyGateRes.passed, false)
    assert.match(dirtyGateRes.summary ?? '', /工作树不干净/)

    const preserveDirty = manager.cleanupWorktree(wt2.worktreePath, { outcome: 'completed' })
    assert.equal(preserveDirty.removed, false)
    assert.equal(preserveDirty.preserved, true)
    assert.equal(preserveDirty.dirty, true)
    assert.equal(existsSync(join(wt2.worktreePath, 'uncommitted.txt')), true)

    rmSync(join(wt2.worktreePath, 'uncommitted.txt'))
    const cancelCleanup = manager.cleanupWorktree(wt2.worktreePath, { outcome: 'cancelled', deleteBranch: true })
    assert.equal(cancelCleanup.removed, true)
    assert.equal(existsSync(wt2.worktreePath), false)

    assert.throws(
      () => manager.cleanupWorktree(repoDir, { outcome: 'completed' }),
      /拒绝回收非受管 worktree 目录/,
    )
  })
})

test('4. GitHub (gh shim) + 本地 bare 远端 + gitDeliveryMode 与按 repoCommonDir 禁用自动合并', async () => {
  await withTempDir(async dir => {
    const bareRemote = join(dir, 'origin.git')
    git(['init', '--bare', bareRemote])

    const repoDir = initGitRepo(join(dir, 'repo'))
    const remoteUrl = 'https://github.com/acme/demo-repo.git'
    git(['remote', 'add', 'origin', remoteUrl], repoDir)
    git(['remote', 'set-url', '--push', 'origin', bareRemote], repoDir)
    git(['push', '-u', 'origin', 'main'], repoDir)
    git(['checkout', '-b', 'feat/github-delivery'], repoDir)
    writeFileSync(join(repoDir, 'feature.txt'), 'hello\n', 'utf8')
    git(['add', 'feature.txt'], repoDir)
    git(['commit', '-m', 'feat: add feature'], repoDir)

    const logFile = join(dir, 'gh-calls.jsonl')
    const ghShim = createCliShim(
      dir,
      'gh-shim',
      `
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n');
if (args[0] === 'pr' && args[1] === 'create') {
  console.log('https://github.com/acme/demo-repo/pull/42');
  process.exit(0);
}
if (args[0] === 'pr' && args[1] === 'merge') {
  console.log('Merged pull request #42');
  process.exit(0);
}
process.exit(1);
`,
    )

    const manager = new WorkspaceManager({ paths: resolvePaths({ homeDir: join(dir, 'home') }) })
    const repoCommonDir = manager.inspectWorkspace(repoDir).repoCommonDir
    const channel = new ForgeChannel({
      workspaceManager: manager,
      ghBin: ghShim,
      teaConfigPath: join(dir, 'missing-tea.yml'),
    })

    const target = await channel.detectForgeTarget(repoDir)
    assert.equal(target.kind, 'github')
    if (target.kind === 'github') {
      assert.equal(target.owner, 'acme')
      assert.equal(target.repo, 'demo-repo')
    }

    const localOnlyRes = await channel.deliver({
      workspaceDir: repoDir,
      gitDeliveryMode: 'local_only',
      title: 'feat: local only',
      body: 'body',
    })
    assert.equal(localOnlyRes.status, 'local_only')
    assert.equal(localOnlyRes.pushed, false)
    assert.equal(localOnlyRes.prCreated, false)
    assert.equal(localOnlyRes.merged, false)
    assert.equal(readJsonl<string[]>(logFile).length, 0)
    assert.throws(() => git(['--git-dir', bareRemote, 'show-ref', '--verify', 'refs/heads/feat/github-delivery']))

    const pushPrRes = await channel.deliver({
      workspaceDir: repoDir,
      gitDeliveryMode: 'push_pr',
      title: 'feat: add feature',
      body: 'summary',
    })
    assert.equal(pushPrRes.status, 'pr_created')
    assert.equal(pushPrRes.platform, 'github')
    assert.equal(pushPrRes.via, 'gh')
    assert.equal(pushPrRes.pushed, true)
    assert.equal(pushPrRes.prCreated, true)
    assert.equal(pushPrRes.merged, false)
    assert.equal(pushPrRes.prNumber, 42)
    assert.equal(pushPrRes.prUrl, 'https://github.com/acme/demo-repo/pull/42')
    assert.ok(git(['--git-dir', bareRemote, 'show-ref', '--verify', 'refs/heads/feat/github-delivery']))

    let ghCalls = readJsonl<string[]>(logFile)
    assert.equal(ghCalls.length, 1)
    assert.equal(ghCalls[0]![0], 'pr')
    assert.equal(ghCalls[0]![1], 'create')

    channel.disableAutoMergeForRepo(repoCommonDir)
    const blockedMergeRes = await channel.deliver({
      workspaceDir: repoDir,
      gitDeliveryMode: 'auto_merge_authorized',
      title: 'feat: blocked auto merge',
      body: 'summary',
    })
    assert.equal(blockedMergeRes.status, 'pr_created')
    assert.equal(blockedMergeRes.merged, false)
    assert.equal(blockedMergeRes.autoMergeBlocked, true)
    ghCalls = readJsonl<string[]>(logFile)
    assert.equal(ghCalls.some(call => call[1] === 'merge'), false, '禁用 auto-merge 的仓库严禁调用 gh pr merge')

    channel.allowAutoMergeForRepo(repoCommonDir)
    const mergedRes = await channel.deliver({
      workspaceDir: repoDir,
      gitDeliveryMode: 'auto_merge_authorized',
      title: 'feat: authorized auto merge',
      body: 'summary',
    })
    assert.equal(mergedRes.status, 'merged')
    assert.equal(mergedRes.merged, true)
    assert.equal(mergedRes.prNumber, 42)
    ghCalls = readJsonl<string[]>(logFile)
    const mergeCall = ghCalls.find(call => call[0] === 'pr' && call[1] === 'merge')
    assert.deepEqual(mergeCall, ['pr', 'merge', '42', '--squash', '--delete-branch'])

      const sshRepo = initGitRepo(join(dir, 'ssh-github-repo'))
      git(['remote', 'add', 'origin', 'git@github.com:acme/ssh-demo.git'], sshRepo)
      const sshTarget = await channel.detectForgeTarget(sshRepo)
      assert.equal(sshTarget.kind, 'github')
      if (sshTarget.kind === 'github') {
        assert.equal(sshTarget.owner, 'acme')
        assert.equal(sshTarget.repo, 'ssh-demo')
      }

      const pureLocalRepo = initGitRepo(join(dir, 'pure-local'))
    const pureLocalRes = await channel.deliver({
      workspaceDir: pureLocalRepo,
      gitDeliveryMode: 'local_only',
      title: 'local',
      body: 'local',
    })
    assert.equal(pureLocalRes.status, 'local_only')
    assert.equal(pureLocalRes.platform, 'local')

    await assert.rejects(
      () => channel.deliver({
        workspaceDir: pureLocalRepo,
        gitDeliveryMode: 'push_pr',
        title: 'local',
        body: 'local',
      }),
      /未配置 GitHub 或 Gitea 远端/,
    )
  })
})

test('5. Gitea (tea shim + ~/.config/tea/config.yml / GITEA_TOKEN 回退本地环回 REST 服务)', async () => {
  await withTempDir(async dir => {
    let closedUnmergedPrHeadSha = ''
    const restRequests: Array<{
      method: string
      url: string
      auth: string | undefined
      body: Record<string, unknown>
    }> = []

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
        restRequests.push({
          method: req.method ?? '',
          url: req.url ?? '',
          auth: req.headers.authorization,
          body,
        })

        if (req.method === 'GET' && req.url === '/api/v1/repos/team/service/pulls?state=all') {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify([
            null,
            {
              number: 109,
              html_url: `http://127.0.0.1:${port}/team/service/pulls/109`,
              state: 'closed',
              merged: false,
              head: {
                ref: 'feat/gitea-flow',
                sha: closedUnmergedPrHeadSha,
                repo: { full_name: 'team/service' },
              },
              base: { ref: 'main' },
            },
          ]))
          return
        }

        if (req.method === 'POST' && req.url === '/api/v1/repos/team/service/pulls') {
          const nextNum = 100 + restRequests.filter(item => item.url.endsWith('/pulls')).length
          res.writeHead(201, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({
            number: nextNum,
            html_url: `http://127.0.0.1:${port}/team/service/pulls/${nextNum}`,
          }))
          return
        }

        if (req.method === 'POST' && /^\/api\/v1\/repos\/team\/service\/pulls\/\d+\/merge$/.test(req.url ?? '')) {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ merged: true }))
          return
        }

        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ message: 'not found' }))
      })
    })

    await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', () => resolveListen()))
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const port = address.port
    const giteaBaseUrl = `http://127.0.0.1:${port}`

    try {
      const bareRemote = join(dir, 'gitea-origin.git')
      git(['init', '--bare', bareRemote])

      const repoDir = initGitRepo(join(dir, 'gitea-repo'))
      const remoteUrl = `${giteaBaseUrl}/team/service.git`
      git(['remote', 'add', 'origin', remoteUrl], repoDir)
      git(['remote', 'set-url', '--push', 'origin', bareRemote], repoDir)
      git(['push', '-u', 'origin', 'main'], repoDir)
      git(['checkout', '-b', 'feat/gitea-flow'], repoDir)
      writeFileSync(join(repoDir, 'gitea.txt'), 'ok\n', 'utf8')
      git(['add', 'gitea.txt'], repoDir)
      git(['commit', '-m', 'feat: gitea change'], repoDir)
      closedUnmergedPrHeadSha = git(['rev-parse', 'HEAD'], repoDir)

      const teaConfigPath = join(dir, 'tea-config.yml')
      const teaYaml = `
logins:
  - name: local-gitea
    url: "${giteaBaseUrl}"
    token: "cfg-token-xyz"
    default: true
    ssh_host: 127.0.0.1
    user: dev
`
      writeFileSync(teaConfigPath, teaYaml, 'utf8')
      const parsedLogins = parseTeaConfigYaml(teaYaml)
      assert.equal(parsedLogins.length, 1)
      assert.equal(parsedLogins[0]!.token, 'cfg-token-xyz')
      assert.equal(parsedLogins[0]!.url, giteaBaseUrl)

      const teaLogFile = join(dir, 'tea-calls.jsonl')
      const teaOkShim = createCliShim(
        dir,
        'tea-ok',
        `
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(teaLogFile)}, JSON.stringify(args) + '\\n');
if (args[0] === 'pulls' && args[1] === 'create') {
  console.log(${JSON.stringify(`${giteaBaseUrl}/team/service/pulls/77`)});
  process.exit(0);
}
if (args[0] === 'pulls' && args[1] === 'merge') {
  console.log('Merged #77');
  process.exit(0);
}
process.exit(1);
`,
      )

      const teaUnauthedShim = createCliShim(
        dir,
        'tea-unauthed',
        `
console.error('No logins configured, run tea login add');
process.exit(1);
`,
      )

      const manager = new WorkspaceManager({ paths: resolvePaths({ homeDir: join(dir, 'home') }) })
      const repoCommonDir = manager.inspectWorkspace(repoDir).repoCommonDir
      const settingsWithGitea = {
        ...DEFAULT_HOST_ROUTING_SETTINGS,
        gitea: { baseUrl: giteaBaseUrl },
      }

      const teaChannel = new ForgeChannel({
        settings: settingsWithGitea,
        workspaceManager: manager,
        teaBin: teaOkShim,
        teaConfigPath,
        env: { GITEA_TOKEN: '' },
      })
      const teaPrRes = await teaChannel.deliver({
        workspaceDir: repoDir,
        gitDeliveryMode: 'push_pr',
        title: 'feat: via tea',
        body: 'desc',
      })
      assert.equal(teaPrRes.status, 'pr_created')
      assert.equal(teaPrRes.platform, 'gitea')
      assert.equal(teaPrRes.via, 'tea')
      assert.equal(teaPrRes.prNumber, 77)
      assert.equal(teaPrRes.merged, false)
      assert.equal(restRequests.length, 0)

      const teaMergeRes = await teaChannel.deliver({
        workspaceDir: repoDir,
        gitDeliveryMode: 'auto_merge_authorized',
        title: 'feat: via tea merge',
        body: 'desc',
      })
      assert.equal(teaMergeRes.status, 'merged')
      assert.equal(teaMergeRes.via, 'tea')
      assert.equal(teaMergeRes.merged, true)
      assert.equal(teaMergeRes.prNumber, 77)
      const teaCalls = readJsonl<string[]>(teaLogFile)
      assert.equal(teaCalls.some(call => call[0] === 'pulls' && call[1] === 'merge'), true)

      const restFromConfigChannel = new ForgeChannel({
        settings: settingsWithGitea,
        workspaceManager: manager,
        teaBin: teaUnauthedShim,
        teaConfigPath,
        env: { GITEA_TOKEN: '' },
      })
      const restConfigRes = await restFromConfigChannel.deliver({
        workspaceDir: repoDir,
        gitDeliveryMode: 'push_pr',
        title: 'feat: rest via tea config',
        body: 'rest body',
      })
      assert.equal(restConfigRes.status, 'pr_created')
      assert.equal(restConfigRes.platform, 'gitea')
      assert.equal(restConfigRes.via, 'gitea-rest')
      assert.equal(restConfigRes.prNumber, 101)
      assert.equal(restConfigRes.merged, false)
      assert.equal(restRequests.length, 1)
      assert.equal(restRequests[0]!.auth, 'token cfg-token-xyz')
      assert.equal(restRequests[0]!.body.head, 'feat/gitea-flow')
      assert.equal(restRequests[0]!.body.base, 'main')

      const restBlockedChannel = new ForgeChannel({
        settings: settingsWithGitea,
        workspaceManager: manager,
        teaBin: '/nonexistent/tea',
        teaConfigPath: join(dir, 'no-tea.yml'),
        env: { GITEA_TOKEN: 'env-token-999' },
        autoMergePolicy: { deniedRepoCommonDirs: [repoCommonDir] },
      })
      const restBlockedRes = await restBlockedChannel.deliver({
        workspaceDir: repoDir,
        gitDeliveryMode: 'auto_merge_authorized',
        title: 'feat: blocked rest merge',
        body: 'body',
      })
      assert.equal(restBlockedRes.status, 'pr_created')
      assert.equal(restBlockedRes.via, 'gitea-rest')
      assert.equal(restBlockedRes.merged, false)
      assert.equal(restBlockedRes.autoMergeBlocked, true)
      assert.equal(restRequests.some(req => req.url.endsWith('/merge')), false)

      const restMergeChannel = new ForgeChannel({
        settings: settingsWithGitea,
        workspaceManager: manager,
        teaBin: '/nonexistent/tea',
        teaConfigPath: join(dir, 'no-tea.yml'),
        env: { GITEA_TOKEN: 'env-token-999' },
      })
      const restMergedRes = await restMergeChannel.deliver({
        workspaceDir: repoDir,
        gitDeliveryMode: 'auto_merge_authorized',
        title: 'feat: rest merge',
        body: 'merge body',
      })
      assert.equal(restMergedRes.status, 'merged')
      assert.equal(restMergedRes.platform, 'gitea')
      assert.equal(restMergedRes.via, 'gitea-rest')
      assert.equal(restMergedRes.merged, true)
      assert.equal(restMergedRes.prNumber, 103)

      const mergeReq = restRequests.find(req => req.url === '/api/v1/repos/team/service/pulls/103/merge')
      assert.ok(mergeReq, '应调用 Gitea REST 合并接口')
      assert.equal(mergeReq!.auth, 'token env-token-999')
      assert.equal(mergeReq!.body.Do, 'squash')
      assert.equal(mergeReq!.body.delete_branch_after_merge, true)

      const otherHostTeaConfigPath = join(dir, 'other-host-tea-config.yml')
      writeFileSync(
        otherHostTeaConfigPath,
        `logins:\n  - name: other-gitea\n    url: "https://other-gitea.example.invalid"\n    token: "secret-other-host-token"\n    default: true\n`,
        'utf8',
      )
      const crossHostChannel = new ForgeChannel({
        settings: settingsWithGitea,
        workspaceManager: manager,
        teaBin: teaUnauthedShim,
        teaConfigPath: otherHostTeaConfigPath,
        env: { GITEA_TOKEN: '' },
      })
      const reqCountBeforeCrossHost = restRequests.length
      await assert.rejects(
        () => crossHostChannel.deliver({
          workspaceDir: repoDir,
          gitDeliveryMode: 'push_pr',
          title: 'feat: cross host leak guard',
          body: 'must reject',
        }),
        /缺少认证令牌/,
      )
      assert.equal(restRequests.length, reqCountBeforeCrossHost, '不匹配主机的 default 登录令牌严禁发送至目标远端')
      assert.equal(
        restRequests.some(req => req.auth === 'token secret-other-host-token'),
        false,
        '严禁将其他主机 default 令牌泄露到当前远端',
      )

      const envOnlyGiteaChannel = new ForgeChannel({
        settings: DEFAULT_HOST_ROUTING_SETTINGS,
        workspaceManager: manager,
        teaBin: '/nonexistent/tea',
        teaConfigPath: join(dir, 'no-tea.yml'),
        env: { GITEA_TOKEN: 'env-only-token-777' },
      })
      const envOnlyTarget = await envOnlyGiteaChannel.detectForgeTarget(repoDir)
      assert.equal(envOnlyTarget.kind, 'gitea')
      const envOnlyRes = await envOnlyGiteaChannel.deliver({
        workspaceDir: repoDir,
        gitDeliveryMode: 'push_pr',
        title: 'feat: env token without settings baseUrl',
        body: 'auto detected',
      })
      assert.equal(envOnlyRes.status, 'pr_created')
      assert.equal(envOnlyRes.platform, 'gitea')
      assert.equal(envOnlyRes.via, 'gitea-rest')
      assert.equal(envOnlyRes.merged, false)
      assert.equal(restRequests[restRequests.length - 1]!.auth, 'token env-only-token-777')

      const mismatchedBaseChannel = new ForgeChannel({
        settings: {
          ...DEFAULT_HOST_ROUTING_SETTINGS,
          gitea: { baseUrl: 'https://other-gitea.example.invalid' },
        },
        workspaceManager: manager,
        teaBin: teaUnauthedShim,
        teaConfigPath,
        env: { GITEA_TOKEN: '' },
      })
      const mismatchedBaseRes = await mismatchedBaseChannel.deliver({
        workspaceDir: repoDir,
        gitDeliveryMode: 'push_pr',
        title: 'feat: host matched baseUrl guard',
        body: 'must use 127.0.0.1 not mismatched settings.gitea.baseUrl',
      })
      assert.equal(mismatchedBaseRes.status, 'pr_created')
      assert.equal(mismatchedBaseRes.via, 'gitea-rest')
      assert.ok(mismatchedBaseRes.prUrl?.startsWith(giteaBaseUrl))
      assert.equal(restRequests[restRequests.length - 1]!.auth, 'token cfg-token-xyz')

      const reconciledPushPr = await restFromConfigChannel.reconcileExistingDelivery({
        workspaceDir: repoDir,
        gitDeliveryMode: 'push_pr',
        expectedCommit: closedUnmergedPrHeadSha,
      })
      assert.equal(reconciledPushPr.found, true)
      assert.equal(reconciledPushPr.result?.prNumber, 109)
      assert.equal(reconciledPushPr.result?.merged, false)
      assert.equal(reconciledPushPr.result?.status, 'pr_created')

      const reconciledAutoMerge = await restFromConfigChannel.reconcileExistingDelivery({
        workspaceDir: repoDir,
        gitDeliveryMode: 'auto_merge_authorized',
        expectedCommit: closedUnmergedPrHeadSha,
      })
      assert.notEqual(reconciledAutoMerge.result?.merged, true, 'closed 且未合并的 PR 绝不能误报 merged: true')
    } finally {
      await new Promise<void>(resolveClose => server.close(() => resolveClose()))
    }
  })
})

test('6. resolveDefaultTeaConfigPath 兼容 macOS 默认 tea 配置路径并保持 XDG/.config 优先', async () => {
  await withTempDir(async dir => {
    const xdgDir = join(dir, 'xdg')
    const xdgConfig = join(xdgDir, 'tea', 'config.yml')
    const dotConfig = join(dir, '.config', 'tea', 'config.yml')
    const macConfig = join(dir, 'Library', 'Application Support', 'tea', 'config.yml')

    assert.equal(resolveDefaultTeaConfigPath(dir, {}), dotConfig)

    mkdirSync(join(dir, 'Library', 'Application Support', 'tea'), { recursive: true })
    writeFileSync(macConfig, 'logins: []\n', 'utf8')
    assert.equal(resolveDefaultTeaConfigPath(dir, {}), macConfig)

    mkdirSync(join(dir, '.config', 'tea'), { recursive: true })
    writeFileSync(dotConfig, 'logins: []\n', 'utf8')
    assert.equal(resolveDefaultTeaConfigPath(dir, {}), dotConfig)

    mkdirSync(join(xdgDir, 'tea'), { recursive: true })
    writeFileSync(xdgConfig, 'logins: []\n', 'utf8')
    assert.equal(resolveDefaultTeaConfigPath(dir, { XDG_CONFIG_HOME: xdgDir }), xdgConfig)
  })
})

test('7. P0-5/P0-8/P1-3: local_only 快进合入、干净写工作树释放租约、report_draft 保留与前代交接摘要', async () => {
  await withTempDir(async dir => {
    const repoDir = join(dir, 'repo-ff')
    initGitRepo(repoDir)
    const paths = resolvePaths({ homeDir: join(dir, 'sa-home') })
    ensurePaths(paths)
    const manager = new WorkspaceManager({ paths })
    const wtClean = manager.allocateWorktree(repoDir, { ticketId: 'T-01', generation: 1 })
    writeFileSync(join(wtClean.worktreePath, 'added.txt'), 'ok\n', 'utf8')
    git(['add', 'added.txt'], wtClean.worktreePath)
    git(['commit', '-m', 'add file'], wtClean.worktreePath)
    const ffOk = manager.tryFastForwardLocalOnly(repoDir, wtClean)
    assert.equal(ffOk.merged, true)
    assert.equal(readFileSync(join(repoDir, 'added.txt'), 'utf8'), 'ok\n')

    const wtDirtyMain = manager.allocateWorktree(repoDir, { ticketId: 'T-02', generation: 1 })
    writeFileSync(join(wtDirtyMain.worktreePath, 'branch-only.txt'), 'b\n', 'utf8')
    git(['add', 'branch-only.txt'], wtDirtyMain.worktreePath)
    git(['commit', '-m', 'branch commit'], wtDirtyMain.worktreePath)
    writeFileSync(join(repoDir, 'uncommitted.txt'), 'dirty\n', 'utf8')
    const ffBlocked = manager.tryFastForwardLocalOnly(repoDir, wtDirtyMain)
    assert.equal(ffBlocked.merged, false)
    assert.ok(ffBlocked.hintCommand?.includes(wtDirtyMain.branchName))
    rmSync(join(repoDir, 'uncommitted.txt'))

    const brainDir = join(dir, 'brain')
    const logDir = join(brainDir, 'sess-draft-1', '.system_generated', 'logs')
    mkdirSync(logDir, { recursive: true })
    copyFileSync(
      resolve(process.cwd(), 'verification/fixtures/t36-real-transcript-full.jsonl'),
      join(logDir, 'transcript_full.jsonl'),
    )
    copyFileSync(
      resolve(process.cwd(), 'verification/fixtures/t36-real-transcript.jsonl'),
      join(logDir, 'transcript.jsonl'),
    )
    const draft = extractLatestReportDraftFromTranscript([brainDir], 'sess-draft-1')
    assert.equal(draft?.summary.length, 8099)
    assert.ok(draft?.deniedReason?.includes('sa_worker_report'))

    const domain = new Domain({
      dbPath: paths.dbPath,
      workspaces: manager,
      agyBrainDirs: [brainDir],
      settings: {
        ...DEFAULT_HOST_ROUTING_SETTINGS,
        pools: {
          ...DEFAULT_HOST_ROUTING_SETTINGS.pools,
          'agy-cli': {
            ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-cli'],
            roles: {
              ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-cli'].roles,
              worker: { model: 'gemini-helium-low' },
            },
          },
        },
      },
    })
    try {
      const [tClean] = domain.submit({
        opId: 'reconcile-clean-1',
        workspace: repoDir,
        message: '干净写工作树释放租约',
        channel: { surface: 'agy-cli', clientSessionId: 'win-wt' },
        tasks: [{ title: '写任务', instructions: '运行', mode: 'write', role: 'worker', targetPool: 'agy-cli', gitDeliveryMode: 'local_only' }],
      })
      const mem = new InMemoryExecutorAdapter()
      const fakeAgy = {
        ...mem,
        adapter: 'agy-cli' as const,
        startAssignment: async (ctx: Parameters<typeof mem.startAssignment>[0], rm: Parameters<typeof mem.startAssignment>[1]) => {
          const h = await mem.startAssignment(ctx, rm)
          return { ...h, adapter: 'agy-cli' as const, hostSessionId: 'sess-draft-1' }
        },
        deliverInput: mem.deliverInput.bind(mem),
        requestStop: mem.requestStop.bind(mem),
        confirmQuiescence: mem.confirmQuiescence.bind(mem),
      }
      await domain.dispatchLaunches({ 'agy-cli': fakeAgy })
      const launched = domain.get(tClean!.id)!
      domain.observeWorkerEvent({
        kind: 'error',
        ticketId: launched.id,
        assignmentId: launched.assignmentId!,
        generation: launched.generation,
        message: 'permission denied on sa_worker_report',
      })
      assert.equal(domain.get(launched.id)!.status, 'needs_reconcile')
      const desc = domain.read(launched.ref)
      assert.ok(desc)
      const draftItem = (desc.items as Array<{ kind?: string; ref?: string; totalChars?: number; truncated?: boolean; status?: string; verified?: boolean }>).find(i => i.kind === 'report_draft')
      assert.equal(draftItem?.ref, `report-draft:${launched.id}`)
      assert.equal(draftItem?.status, 'unverified_draft')
      assert.equal(draftItem?.verified, false)
      assert.equal(draftItem?.totalChars, 8099)
      assert.equal(draftItem?.truncated, true)
      const fullChunks: string[] = []
      let offset: number | null = 0
      while (offset !== null) {
        const page = domain.read(`report-draft:${launched.id}`, { offset, limit: 50 })
        assert.ok(page)
        for (const item of page.items as Array<{ kind?: string; text?: string }>) {
          if (item.kind === 'text' && typeof item.text === 'string') fullChunks.push(item.text)
        }
        offset = page.nextOffset
      }
      assert.equal(fullChunks.join(''), draft!.summary)
      const activeHandle = domain.store.getWorkerHandle(launched.assignmentId!)!
      await fakeAgy.requestStop(activeHandle, 'permission_denied')
      const retried = await domain.reconcile({
        opId: 'reconcile-handoff-1',
        id: launched.id,
        action: 'retry',
        adapters: { 'agy-cli': fakeAgy },
      })
      assert.equal(retried.status, 'queued')
      const nextHandle = domain.beginLaunch(launched.id)
      assert.ok(nextHandle?.ctx.instructions.includes('[前代交接摘要]'))
      assert.ok(nextHandle?.ctx.instructions.includes(draft!.summary.slice(0, 60)))
    } finally {
      domain.close()
    }
  })
})
