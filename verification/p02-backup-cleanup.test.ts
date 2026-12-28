import assert from 'node:assert/strict'
import { execFile as execFileCb, execFileSync, spawn } from 'node:child_process'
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
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { promisify } from 'node:util'
import {
  createConsistencyBackup,
  listBackups,
  verifySqliteIntegrity,
} from '../src/backup.ts'
import { DEFAULT_HOST_ROUTING_SETTINGS, type HostRoutingSettings } from '../src/contracts.ts'
import { Domain } from '../src/domain.ts'
import { installHostHooks } from '../src/hooks-config.ts'
import { buildResidentRouterPrompt } from '../src/resident-router.ts'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { InMemoryExecutorAdapter } from './in-memory-adapter.ts'
import { withFeatures, writeFeaturesSettings } from './test-features.ts'
import { ensurePaths, resolvePaths, saveAutoRoutePolicyFile } from '../src/paths.ts'
import { Store } from '../src/store.ts'
import { WorkspaceManager, type AllocatedWorktree, type WorktreeCleanupResult } from '../src/workspace-manager.ts'

const execFile = promisify(execFileCb)
const REPO_ROOT = resolve(import.meta.dirname, '..')
const CLI_SCRIPT = realpathSync(join(REPO_ROOT, 'bin', 'super-agent.mjs'))
const HOOK_SCRIPT = realpathSync(join(REPO_ROOT, 'bin', 'auto-route-hook.mjs'))
const TRUSTED_NODE = realpathSync(process.execPath)

function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'super-agent-p02-')))
  return run(dir).finally(() => rmSync(dir, { recursive: true, force: true }))
}

function makeMemorySettings(): HostRoutingSettings {
  return {
    ...withFeatures(['codexSurface', 'agyCliSurface']),
    pools: {
      'agy-app': { ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-app'], maxWorkers: 4 },
      'agy-cli': { ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-cli'], maxWorkers: 4 },
      'codex-cli': { ...DEFAULT_HOST_ROUTING_SETTINGS.pools['codex-cli'], maxWorkers: 4 },
    },
  }
}

function makeMemoryAdapters(adapter = new InMemoryExecutorAdapter()) {
  return {
    'agy-cli': adapter,
    'codex-app-server': adapter,
    memory: adapter,
  }
}

function git(args: readonly string[], cwd: string): string {
  return execFileSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

function initGitRepo(repoDir: string): string {
  mkdirSync(repoDir, { recursive: true })
  git(['init', '-b', 'main'], repoDir)
  git(['config', 'user.name', 'P02 Test'], repoDir)
  git(['config', 'user.email', 'p02-test@example.invalid'], repoDir)
  writeFileSync(join(repoDir, '.gitignore'), '*.tmpbuild\n', 'utf8')
  writeFileSync(join(repoDir, 'README.md'), '# p02\n', 'utf8')
  git(['add', '.gitignore', 'README.md'], repoDir)
  git(['commit', '-m', 'chore: init p02 repo'], repoDir)
  return realpathSync(repoDir)
}

async function runHook(options: {
  readonly host: 'agy' | 'codex'
  readonly event: string
  readonly homeDir: string
  readonly payload: Record<string, unknown>
  readonly env?: Record<string, string | undefined>
}): Promise<Record<string, unknown>> {
  const cleanEnv: NodeJS.ProcessEnv = { ...process.env }
  delete cleanEnv.ANTIGRAVITY_LS_ADDRESS
  delete cleanEnv.SA_WORKER_HOST
  delete cleanEnv.SA_ASSIGNMENT_ID
  delete cleanEnv.SA_TICKET_ID
  delete cleanEnv.CODEX_SANDBOX
  for (const [k, v] of Object.entries(options.env ?? {})) {
    if (v === undefined) delete cleanEnv[k]
    else cleanEnv[k] = v
  }
  return await new Promise((resolveRun, rejectRun) => {
    const child = spawn(
      TRUSTED_NODE,
      [HOOK_SCRIPT, '--host', options.host, '--event', options.event, '--home', options.homeDir],
      { env: cleanEnv, stdio: ['pipe', 'pipe', 'pipe'] },
    )
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', rejectRun)
    child.on('close', code => {
      if (code !== 0) {
        rejectRun(new Error(`Hook 退出码非 0 (${String(code)}): ${stderr}`))
        return
      }
      const out = stdout.trim()
      resolveRun(out ? JSON.parse(out) as Record<string, unknown> : {})
    })
    child.stdin.end(JSON.stringify(options.payload))
  })
}

function readSnapshotStartupSha(snapshotDbPath: string): string | null {
  const ro = new DatabaseSync(snapshotDbPath, { readOnly: true })
  try {
    const row = ro
      .prepare("SELECT value FROM sa_aggregate WHERE kind = 'runtime_meta' AND id = 'startup_git_sha'")
      .get() as { value?: string } | undefined
    if (!row?.value) return null
    const parsed = JSON.parse(row.value) as { gitSha?: string }
    return parsed.gitSha ?? null
  } finally {
    ro.close()
  }
}

test('P0.2-1 升级前自动一致性备份: 存量首升与版本变化均在 Domain 初始化前备份，全新空库不误备份，失败中止启动', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'home')
    const paths = resolvePaths({ homeDir })
    const workspace = join(dir, 'repo')
    mkdirSync(workspace, { recursive: true })

    const s1 = new CoordinatorServer({
      paths,
      settings: makeMemorySettings(),
      adapters: makeMemoryAdapters(),
      port: 0,
      watchdogIntervalMs: null,
      gitShaOverride: 'sha-v1',
    })
    try {
      assert.equal(existsSync(paths.backupsDir), false, '全新空库首次启动不得生成无意义备份')
      assert.equal(readSnapshotStartupSha(paths.dbPath), 'sha-v1')
      s1.domain.submit({
        opId: 'p02-upgrade-seed',
        workspace,
        message: '验证升级前快照包含存量工单',
        channel: { surface: 'agy-cli', clientSessionId: 'win-up' },
        tasks: [{ title: '存量验证工单', instructions: '只读核查', mode: 'live_read', role: 'worker' }],
      })
      saveAutoRoutePolicyFile(paths.autoRoutePolicyPath, s1.domain.getAutoRoutePolicy())
    } finally {
      await s1.stop()
    }

    const s1RestartSame = new CoordinatorServer({
      paths,
      settings: makeMemorySettings(),
      adapters: makeMemoryAdapters(),
      port: 0,
      watchdogIntervalMs: null,
      gitShaOverride: 'sha-v1',
    })
    try {
      assert.equal(existsSync(paths.backupsDir), false, '同版本重启不得重复生成升级备份')
    } finally {
      await s1RestartSame.stop()
    }

    const rawDb = new DatabaseSync(paths.dbPath)
    try {
      rawDb.exec("DELETE FROM sa_aggregate WHERE kind = 'runtime_meta' AND id = 'startup_git_sha'")
    } finally {
      rawDb.close()
    }

    const s2FirstLegacy = new CoordinatorServer({
      paths,
      settings: makeMemorySettings(),
      adapters: makeMemoryAdapters(),
      port: 0,
      watchdogIntervalMs: null,
      gitShaOverride: 'sha-v2',
    })
    try {
      const backupsAfterLegacy = listBackups(paths.backupsDir)
      assert.equal(backupsAfterLegacy.length, 1, '存量库首次无 startup_git_sha 升级必须先生成备份')
      const entry = backupsAfterLegacy[0]!
      assert.equal(entry.reason, 'upgrade')
      assert.equal(entry.gitSha, 'sha-v2')
      assert.deepEqual([...entry.files].sort(), ['auto-route-policy.json', 'state.sqlite'])
      const bDir = join(paths.backupsDir, entry.backupId)
      assert.equal(statSync(paths.backupsDir).mode & 0o777, 0o700)
      assert.equal(statSync(bDir).mode & 0o777, 0o700)
      const snapDb = join(bDir, 'state.sqlite')
      assert.equal(statSync(snapDb).mode & 0o777, 0o600)
      assert.equal(statSync(join(bDir, 'auto-route-policy.json')).mode & 0o777, 0o600)
      assert.equal(verifySqliteIntegrity(snapDb), 'ok')
      assert.equal(readSnapshotStartupSha(snapDb), null, '快照必须在 Domain 初始化记录新 gitSha 之前生成')
      assert.equal(readSnapshotStartupSha(paths.dbPath), 'sha-v2')

      const snapConn = new DatabaseSync(snapDb, { readOnly: true })
      try {
        const rows = snapConn.prepare('SELECT id, title FROM sa_ticket_index').all() as Array<{ id: string; title: string }>
        assert.equal(rows.length, 1)
        assert.equal(rows[0]!.id, 'T-01')
      } finally {
        snapConn.close()
      }

      const rawNames = readdirSync(bDir)
      assert.equal(rawNames.some(n => n.includes('token') || n.includes('sha256') || n.includes('manifest')), false)
    } finally {
      await s2FirstLegacy.stop()
    }

    const s3Upgrade = new CoordinatorServer({
      paths,
      settings: makeMemorySettings(),
      adapters: makeMemoryAdapters(),
      port: 0,
      watchdogIntervalMs: null,
      gitShaOverride: 'sha-v3',
    })
    try {
      const backupsAfterV3 = listBackups(paths.backupsDir)
      assert.equal(backupsAfterV3.length, 2, '版本变化升级必须新增备份且不删除历史备份')
      const newestDir = join(paths.backupsDir, backupsAfterV3[0]!.backupId)
      assert.equal(readSnapshotStartupSha(join(newestDir, 'state.sqlite')), 'sha-v2', '升级快照须保存升级前的 sha-v2')
      assert.equal(readSnapshotStartupSha(paths.dbPath), 'sha-v3')
    } finally {
      await s3Upgrade.stop()
    }

    chmodSync(paths.backupsDir, 0o500)
    try {
      assert.throws(() => new CoordinatorServer({
        paths,
        settings: makeMemorySettings(),
        adapters: makeMemoryAdapters(),
        port: 0,
        watchdogIntervalMs: null,
        gitShaOverride: 'sha-v4',
      }))
      assert.equal(readSnapshotStartupSha(paths.dbPath), 'sha-v3', '升级备份失败必须中止启动且不得改写原库版本')
    } finally {
      chmodSync(paths.backupsDir, 0o700)
    }

    const crashedHome = join(dir, 'crashed-wal-home')
    const crashedPaths = resolvePaths({ homeDir: crashedHome })
    ensurePaths(crashedPaths)
    const liveWalDb = new DatabaseSync(paths.dbPath)
    try {
      liveWalDb.exec("INSERT OR REPLACE INTO sa_aggregate(kind, id, value) VALUES ('runtime_meta', 'startup_git_sha', '{\"gitSha\":\"sha-wal-old\"}')")
      copyFileSync(paths.dbPath, crashedPaths.dbPath)
      if (existsSync(`${paths.dbPath}-wal`)) {
        copyFileSync(`${paths.dbPath}-wal`, `${crashedPaths.dbPath}-wal`)
      }
    } finally {
      liveWalDb.close()
    }
    const sWal = new CoordinatorServer({
      paths: crashedPaths,
      settings: makeMemorySettings(),
      adapters: makeMemoryAdapters(),
      port: 0,
      watchdogIntervalMs: null,
      gitShaOverride: 'sha-wal-new',
    })
    try {
      const walBackups = listBackups(crashedPaths.backupsDir)
      assert.equal(walBackups.length, 1, '带残留 WAL 文件的存量库升级必须正常完成备份')
      assert.equal(readSnapshotStartupSha(join(crashedPaths.backupsDir, walBackups[0]!.backupId, 'state.sqlite')), 'sha-wal-old')
      assert.equal(readSnapshotStartupSha(crashedPaths.dbPath), 'sha-wal-new')
    } finally {
      await sWal.stop()
    }
  })
})

test('P0.2-2 install-hooks、/policy、/admin/reconcile-cancel 变更前自动备份与失败 100% 中止', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'home')
    const paths = resolvePaths({ homeDir })
    const workspace = join(dir, 'repo')
    mkdirSync(workspace, { recursive: true })
    const agyHooksPath = join(dir, 'custom-hooks', 'agy-hooks.json')
    const codexHooksPath = join(dir, 'custom-hooks', 'codex-hooks.json')
    mkdirSync(join(dir, 'custom-hooks'), { recursive: true })
    const initialAgyHook = JSON.stringify({ 'safety-guard': { PreToolUse: [] } }, null, 2)
    const initialCodexHook = JSON.stringify({ hooks: {} }, null, 2)
    writeFileSync(agyHooksPath, initialAgyHook, 'utf8')
    writeFileSync(codexHooksPath, initialCodexHook, 'utf8')

    const dryRes = installHostHooks({ agyHooksPath, codexHooksPath, homeDir, dryRun: true, codexSurfaceEnabled: true })
    assert.equal(dryRes.backup, null)
    assert.equal(existsSync(paths.backupsDir), false, 'install-hooks --dry-run 不得生成备份')
    assert.equal(readFileSync(agyHooksPath, 'utf8'), initialAgyHook)

    const isolatedCustomRes = installHostHooks({ agyHooksPath, codexHooksPath, codexSurfaceEnabled: true })
    assert.ok(isolatedCustomRes.backup)
    assert.equal(existsSync(join(dir, 'custom-hooks', '.super-agent-backups')), true, '未传 homeDir 的自定义 Hook 路径测试备份仅落入测试临时目录')
    assert.equal(existsSync(paths.backupsDir), false)

    const adapter = new InMemoryExecutorAdapter()
    const server = new CoordinatorServer({
      paths,
      settings: makeMemorySettings(),
      adapters: makeMemoryAdapters(adapter),
      port: 0,
      watchdogIntervalMs: null,
      gitShaOverride: 'sha-p02-2',
    })
    const port = await server.start()
    try {
      const cliHookRes = await execFile(
        TRUSTED_NODE,
        [CLI_SCRIPT, 'install-hooks', '--home', homeDir, '--agy-hooks', agyHooksPath, '--codex-hooks', codexHooksPath],
        { encoding: 'utf8' },
      )
      const parsedHook = JSON.parse(cliHookRes.stdout) as { backup?: { ok: boolean; files: string[] } }
      assert.equal(parsedHook.backup?.ok, true)
      assert.ok(parsedHook.backup?.files.includes('state.sqlite'))
      assert.ok(parsedHook.backup?.files.includes('agy-hooks.json'))
      assert.ok(parsedHook.backup?.files.includes('codex-hooks.json'))

      const countBeforePolicy = listBackups(paths.backupsDir).length
      const policyOkRes = await fetch(`http://127.0.0.1:${port}/policy`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${server.authToken}`,
        },
        body: JSON.stringify({ surface: 'agy-cli', mode: 'auto-route' }),
      })
      assert.equal(policyOkRes.status, 200)
      const policyOkBody = await policyOkRes.json() as {
        policy: { surfaces: Record<string, string> }
        backup: { ok: boolean; reason: string; integrityCheck: string; files: string[] }
      }
      assert.equal(policyOkBody.policy.surfaces['agy-cli'], 'auto-route')
      assert.equal(policyOkBody.backup.ok, true)
      assert.equal(policyOkBody.backup.reason, 'policy-change')
      assert.equal(policyOkBody.backup.integrityCheck, 'ok')
      assert.equal(listBackups(paths.backupsDir).length, countBeforePolicy + 1)

      chmodSync(paths.backupsDir, 0o500)
      try {
        const beforeHookRaw = readFileSync(agyHooksPath, 'utf8')
        assert.throws(() => installHostHooks({ agyHooksPath, codexHooksPath, homeDir, uninstall: true }))
        assert.equal(readFileSync(agyHooksPath, 'utf8'), beforeHookRaw, 'Hook 备份失败时目标 hooks.json 必须完全不变')

        const policyFailRes = await fetch(`http://127.0.0.1:${port}/policy`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${server.authToken}`,
          },
          body: JSON.stringify({ surface: 'agy-cli', mode: 'passthrough' }),
        })
        assert.equal(policyFailRes.status, 500)
        assert.equal(server.domain.getAutoRoutePolicy().surfaces['agy-cli'], 'auto-route', '策略备份失败必须中止改写')
      } finally {
        chmodSync(paths.backupsDir, 0o700)
      }

      server.domain.submit({
        opId: 'p02-admin-ticket',
        workspace,
        message: '构造待管理员核销工单',
        channel: { surface: 'agy-cli', clientSessionId: 'win-admin' },
        tasks: [{ title: '核销备份测试工单', instructions: '模拟未知执行', mode: 'write', role: 'worker' }],
      })
      await server.domain.dispatchTick(makeMemoryAdapters(adapter))
      const running = server.domain.get('T-01')!
      adapter.confirmQuiescence = async () => ({ quiescent: false, unknown: true, reason: '进程状态未知' })
      server.domain.control({ opId: 'req-cancel-t1', id: 'T-01', action: 'cancel' })
      server.domain.needsReconcile('T-01', '状态未知待核销', running.assignmentId!, running.generation)
      server.domain.store.markLeaseDirty('T-01', running.assignmentId!, running.generation, true)

      const countBeforeBadAdmin = listBackups(paths.backupsDir).length
      const unauthAdmin = await fetch(`http://127.0.0.1:${port}/admin/reconcile-cancel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${server.authToken}` },
        body: JSON.stringify({ id: 'T-01', confirmNoActiveExecution: true, assignmentId: running.assignmentId }),
      })
      assert.equal(unauthAdmin.status, 401)
      const badParamAdmin = await fetch(`http://127.0.0.1:${port}/admin/reconcile-cancel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${server.adminToken}` },
        body: JSON.stringify({ id: 'T-01', confirmNoActiveExecution: false }),
      })
      assert.equal(badParamAdmin.status, 400)
      const wrongAsgnAdmin = await fetch(`http://127.0.0.1:${port}/admin/reconcile-cancel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${server.adminToken}` },
        body: JSON.stringify({
          opId: 'admin-wrong-asgn',
          id: 'T-01',
          confirmNoActiveExecution: true,
          assignmentId: 'wrong-assignment-id',
          ackDirtyLease: true,
        }),
      })
      assert.equal(wrongAsgnAdmin.status, 409)
      const missingDirtyAckAdmin = await fetch(`http://127.0.0.1:${port}/admin/reconcile-cancel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${server.adminToken}` },
        body: JSON.stringify({
          opId: 'admin-missing-dirty-ack',
          id: 'T-01',
          confirmNoActiveExecution: true,
          assignmentId: running.assignmentId,
          ackDirtyLease: false,
        }),
      })
      assert.equal(missingDirtyAckAdmin.status, 409)
      adapter.confirmQuiescence = async () => ({ quiescent: false, remainingPids: [99999], reason: '执行仍活跃' })
      const activeProbeAdmin = await fetch(`http://127.0.0.1:${port}/admin/reconcile-cancel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${server.adminToken}` },
        body: JSON.stringify({
          opId: 'admin-active-probe',
          id: 'T-01',
          confirmNoActiveExecution: true,
          assignmentId: running.assignmentId,
          ackDirtyLease: true,
        }),
      })
      assert.equal(activeProbeAdmin.status, 409)
      adapter.confirmQuiescence = async () => ({ quiescent: false, unknown: true, reason: '进程状态未知' })
      assert.equal(listBackups(paths.backupsDir).length, countBeforeBadAdmin, '鉴权、参数、前置条件或静默活跃拒绝不得触发核销备份')

      chmodSync(paths.backupsDir, 0o500)
      try {
        const failAdmin = await fetch(`http://127.0.0.1:${port}/admin/reconcile-cancel`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${server.adminToken}` },
          body: JSON.stringify({
            opId: 'admin-cancel-fail-backup',
            id: 'T-01',
            confirmNoActiveExecution: true,
            assignmentId: running.assignmentId,
            ackDirtyLease: true,
          }),
        })
        assert.equal(failAdmin.status, 500)
        assert.equal(server.domain.get('T-01')?.status, 'needs_reconcile', '核销前备份失败必须中止核销')
        assert.equal(server.domain.store.listLeases().some(l => l.ticketId === 'T-01'), true)
        assert.equal(server.domain.getReconcileAudit('T-01').length, 0)
      } finally {
        chmodSync(paths.backupsDir, 0o700)
      }

      const countBeforeGoodAdmin = listBackups(paths.backupsDir).length
      const okAdmin = await fetch(`http://127.0.0.1:${port}/admin/reconcile-cancel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${server.adminToken}` },
        body: JSON.stringify({
          opId: 'admin-cancel-ok-op',
          id: 'T-01',
          confirmNoActiveExecution: true,
          assignmentId: running.assignmentId,
          ackDirtyLease: true,
        }),
      })
      assert.equal(okAdmin.status, 200)
      const okAdminBody = await okAdmin.json() as { ticket: { status: string }; backup?: { ok: boolean; backupId: string; reason: string } }
      assert.equal(okAdminBody.ticket.status, 'cancelled')
      assert.equal(okAdminBody.backup?.ok, true)
      assert.equal(okAdminBody.backup?.reason, 'admin-reconcile-cancel')
      assert.equal(listBackups(paths.backupsDir).length, countBeforeGoodAdmin + 1)

      const preCancelSnap = join(paths.backupsDir, okAdminBody.backup!.backupId, 'state.sqlite')
      const snapConn = new DatabaseSync(preCancelSnap, { readOnly: true })
      try {
        const preRow = snapConn.prepare("SELECT status FROM sa_ticket_index WHERE id = 'T-01'").get() as { status: string }
        assert.equal(preRow.status, 'needs_reconcile', '核销前备份快照必须保留核销前的 needs_reconcile 现场')
      } finally {
        snapConn.close()
      }

      const replayAdmin = await fetch(`http://127.0.0.1:${port}/admin/reconcile-cancel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${server.adminToken}` },
        body: JSON.stringify({
          opId: 'admin-cancel-ok-op',
          id: 'T-01',
          confirmNoActiveExecution: true,
          assignmentId: running.assignmentId,
          ackDirtyLease: true,
        }),
      })
      assert.equal(replayAdmin.status, 200)
      assert.equal(listBackups(paths.backupsDir).length, countBeforeGoodAdmin + 1, '同 opId 幂等重放不得重复备份')

      const mcpInit = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${server.authToken}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      })
      assert.equal(mcpInit.status, 200)
      const mcpSessionId = mcpInit.headers.get('mcp-session-id')
      assert.ok(mcpSessionId)
      const countBeforeMcpPolicy = listBackups(paths.backupsDir).length
      const mcpPolicyRes = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${server.authToken}`,
          'Mcp-Session-Id': mcpSessionId!,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'sa_policy', arguments: { action: 'set', surface: 'codex-cli', mode: 'auto-route' } },
        }),
      })
      assert.equal(mcpPolicyRes.status, 200)
      assert.equal(listBackups(paths.backupsDir).length, countBeforeMcpPolicy + 1, 'sa_policy set 必须先生成备份')

      chmodSync(paths.backupsDir, 0o500)
      try {
        const hookOnlineFail = await runHook({
          host: 'agy',
          event: 'PreInvocation',
          homeDir,
          payload: {
            conversationId: 'slash-fail-win',
            invocationNum: 0,
            workspacePaths: [workspace],
            lastUserInput: '/sa off',
          },
        })
        const failMsg = String((hookOnlineFail.injectSteps as Array<{ errorMessage?: { userMessage?: string }; systemMessage?: { metadata?: { user_markdown?: string } } }> | undefined)?.[0]?.errorMessage?.userMessage ?? (hookOnlineFail.injectSteps as Array<{ systemMessage?: { metadata?: { user_markdown?: string } } }> | undefined)?.[0]?.systemMessage?.metadata?.user_markdown ?? '')
        assert.match(failMsg, /策略切换失败/, '在线 /sa 切换遇备份 500 必须如实报失败')
        assert.match(failMsg, /重查确认当前生效策略/, '在线 /sa 遇 500 且可重查时应按重查实情汇报')
        assert.equal(failMsg.includes('已切换完成'), false)
      } finally {
        chmodSync(paths.backupsDir, 0o700)
      }

      const corruptFile = join(dir, 'corrupt.sqlite')
      writeFileSync(corruptFile, 'NOT-A-SQLITE-FILE-CORRUPTED-BYTES', 'utf8')
      assert.throws(() => verifySqliteIntegrity(corruptFile), /not a database|完整性校验失败/i)

      assert.throws(() => createConsistencyBackup({
        backupsDir: paths.backupsDir,
        reason: 'secret-leak-attempt',
        gitSha: 'sha-x',
        configFiles: [{ name: 'copied-admin.json', sourcePath: paths.adminTokenPath }],
      }), /禁止备份敏感文件/)
      assert.throws(() => createConsistencyBackup({
        backupsDir: paths.backupsDir,
        reason: 'secret-leak-attempt-2',
        gitSha: 'sha-x',
        configFiles: [{ name: 'auth.token', sourcePath: paths.authTokenPath }],
      }), /禁止将敏感令牌纳入备份/)

      const longDashMeta = createConsistencyBackup({
        backupsDir: paths.backupsDir,
        reason: 'a'.repeat(39) + '-tail',
        gitSha: 'sha-dash-check',
        db: server.domain.db,
      })
      const listedDash = listBackups(paths.backupsDir).find(b => b.backupId === longDashMeta.backupId)
      assert.ok(listedDash)
      assert.equal(listedDash!.gitSha, 'sha-dash-check')
      assert.equal(listedDash!.reason.startsWith('-'), false)
      assert.equal(listedDash!.reason.endsWith('-'), false)
    } finally {
      await server.stop()
    }
    writeFeaturesSettings(homeDir, ['codexSurface', 'agyCliSurface'])

    const offlinePolicyCountBefore = listBackups(paths.backupsDir).length
    await execFile(TRUSTED_NODE, [CLI_SCRIPT, 'policy', 'set', 'passthrough', '--home', homeDir], { encoding: 'utf8' })
    assert.equal(listBackups(paths.backupsDir).length, offlinePolicyCountBefore + 1, '离线 policy set 必须先备份')

    const hookOfflineCountBefore = listBackups(paths.backupsDir).length
    const hookOfflineOk = await runHook({
      host: 'codex',
      event: 'UserPromptSubmit',
      homeDir,
      payload: {
        session_id: 'slash-offline-codex',
        cwd: workspace,
        prompt: '/sa on',
      },
    })
    const offlineOkMsg = String(hookOfflineOk.reason ?? '')
    assert.match(offlineOkMsg, /已切换完成/)
    assert.equal(listBackups(paths.backupsDir).length, hookOfflineCountBefore + 1, '离线 Hook /sa on 必须先备份')

    chmodSync(paths.backupsDir, 0o500)
    try {
      const beforeOfflinePolicy = readFileSync(paths.autoRoutePolicyPath, 'utf8')
      await assert.rejects(
        () => execFile(TRUSTED_NODE, [CLI_SCRIPT, 'off', '--home', homeDir], { encoding: 'utf8' }),
      )
      assert.equal(readFileSync(paths.autoRoutePolicyPath, 'utf8'), beforeOfflinePolicy, '离线 cli off 备份失败必须中止改写')

      const hookOfflineFail = await runHook({
        host: 'codex',
        event: 'UserPromptSubmit',
        homeDir,
        payload: {
          session_id: 'slash-offline-codex-fail',
          cwd: workspace,
          prompt: '/sa off',
        },
      })
      const offlineFailMsg = String(hookOfflineFail.reason ?? '')
      assert.match(offlineFailMsg, /备份失败/)
      assert.equal(readFileSync(paths.autoRoutePolicyPath, 'utf8'), beforeOfflinePolicy, '离线 Hook /sa off 备份失败必须中止改写')
    } finally {
      chmodSync(paths.backupsDir, 0o700)
    }

    const beforeUnknownPolicy = readFileSync(paths.autoRoutePolicyPath, 'utf8')
    const countBeforeUnknown = listBackups(paths.backupsDir).length
    writeFileSync(paths.daemonInfoPath, '{invalid-json', { mode: 0o600 })
    try {
      for (const cliArgs of [
        [CLI_SCRIPT, 'on', '--home', homeDir],
        [CLI_SCRIPT, 'off', '--home', homeDir],
        [CLI_SCRIPT, 'policy', 'set', 'passthrough', '--home', homeDir],
      ]) {
        await assert.rejects(() => execFile(TRUSTED_NODE, cliArgs, { encoding: 'utf8' }), /禁止离线改写路由策略/)
      }
      const hookUnknown = await runHook({
        host: 'codex',
        event: 'UserPromptSubmit',
        homeDir,
        payload: { session_id: 'slash-unknown', cwd: workspace, prompt: '/sa off' },
      })
      const unknownMsg = String(hookUnknown.reason ?? '')
      assert.match(unknownMsg, /状态未知/)
      assert.match(unknownMsg, /已中止离线策略改写/)
      assert.equal(readFileSync(paths.autoRoutePolicyPath, 'utf8'), beforeUnknownPolicy)
      assert.equal(listBackups(paths.backupsDir).length, countBeforeUnknown)
    } finally {
      rmSync(paths.daemonInfoPath, { force: true })
    }

    const savedAuthForMissing = readFileSync(paths.authTokenPath, 'utf8')
    writeFileSync(paths.daemonInfoPath, JSON.stringify({ pid: process.pid, port: 43123 }), { mode: 0o600 })
    rmSync(paths.authTokenPath, { force: true })
    try {
      await assert.rejects(
        () => execFile(TRUSTED_NODE, [CLI_SCRIPT, 'on', '--home', homeDir], { encoding: 'utf8' }),
        /缺少 auth\.token.*禁止离线改写路由策略/,
      )
      const hookMissingToken = await runHook({
        host: 'agy',
        event: 'PreInvocation',
        homeDir,
        payload: { conversationId: 'slash-missing-tok', invocationNum: 0, workspacePaths: [workspace], lastUserInput: '/sa off' },
      })
      const missingTokMsg = String((hookMissingToken.injectSteps as Array<{ errorMessage?: { userMessage?: string }; systemMessage?: { metadata?: { user_markdown?: string } } }> | undefined)?.[0]?.errorMessage?.userMessage ?? (hookMissingToken.injectSteps as Array<{ systemMessage?: { metadata?: { user_markdown?: string } } }> | undefined)?.[0]?.systemMessage?.metadata?.user_markdown ?? '')
      assert.match(missingTokMsg, /状态未知/)
      assert.equal(readFileSync(paths.autoRoutePolicyPath, 'utf8'), beforeUnknownPolicy)
    } finally {
      writeFileSync(paths.authTokenPath, savedAuthForMissing, { mode: 0o600 })
      rmSync(paths.daemonInfoPath, { force: true })
    }

    const hangingPolicyServer = createServer(() => {})
    await new Promise<void>(resolveListen => hangingPolicyServer.listen(0, '127.0.0.1', () => resolveListen()))
    const hangPolicyAddr = hangingPolicyServer.address()
    assert.ok(hangPolicyAddr && typeof hangPolicyAddr !== 'string')
    writeFileSync(paths.daemonInfoPath, JSON.stringify({ pid: process.pid, port: hangPolicyAddr.port }), { mode: 0o600 })
    try {
      const hookTimeout = await runHook({
        host: 'codex',
        event: 'UserPromptSubmit',
        homeDir,
        env: { SA_HOOK_POLICY_TIMEOUT_MS: '150' },
        payload: { session_id: 'slash-timeout', cwd: workspace, prompt: '/sa off' },
      })
      const timeoutMsg = String(hookTimeout.reason ?? '')
      assert.match(timeoutMsg, /切换结果未知，请用 \/sa status 核实/)
      assert.equal(timeoutMsg.includes('原策略保持未改'), false, '无法重查确认时禁止无依据宣称原策略保持未改')
      assert.equal(timeoutMsg.includes('已切换完成'), false)
    } finally {
      hangingPolicyServer.close()
      rmSync(paths.daemonInfoPath, { force: true })
    }
  })
})

test('P0.2-3 super-agent backup 在线/离线边界、Origin 403、严禁离线回退与双端 Hook 权限隔离', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'home')
    const paths = resolvePaths({ homeDir })
    const workspace = join(dir, 'repo')
    mkdirSync(workspace, { recursive: true })

    const allowedLoopbackOrigin = 'http://127.0.0.1:43999'
    const server = new CoordinatorServer({
      paths,
      settings: makeMemorySettings(),
      adapters: makeMemoryAdapters(),
      allowOrigins: [allowedLoopbackOrigin],
      port: 0,
      watchdogIntervalMs: null,
      gitShaOverride: 'sha-backup-cli',
    })
    const port = await server.start()
    try {
      const originDenied = await fetch(`http://127.0.0.1:${port}/backup`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${server.authToken}`,
          Origin: allowedLoopbackOrigin,
        },
        body: JSON.stringify({ reason: 'browser-origin' }),
      })
      assert.equal(originDenied.status, 403)
      const originDeniedBody = await originDenied.json() as { error: string }
      assert.match(originDeniedBody.error, /备份端点禁止携带 Origin/, '白名单 Origin 也必须由 handleBackupEndpoint 显式 403 拒放')
      assert.equal(listBackups(paths.backupsDir).length, 0)

      const unauthDenied = await fetch(`http://127.0.0.1:${port}/backup`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer invalid-token',
        },
        body: JSON.stringify({ reason: 'bad-token' }),
      })
      assert.equal(unauthDenied.status, 401)
      assert.equal(listBackups(paths.backupsDir).length, 0)

      const onlineOut = await execFile(
        TRUSTED_NODE,
        [CLI_SCRIPT, 'backup', '--home', homeDir, '--reason', 'manual-online'],
        { encoding: 'utf8' },
      )
      const onlineJson = JSON.parse(onlineOut.stdout) as {
        ok: boolean
        backupId: string
        reason: string
        gitSha: string
        createdAt: string
        integrityCheck: string
        files: string[]
      }
      assert.equal(onlineJson.ok, true)
      assert.equal(onlineJson.reason, 'manual-online')
      assert.equal(onlineJson.gitSha, 'sha-backup-cli')
      assert.equal(onlineJson.integrityCheck, 'ok')
      assert.ok(onlineJson.files.includes('state.sqlite'))
      assert.equal(onlineOut.stdout.includes(server.authToken), false)
      assert.equal(onlineOut.stdout.includes(server.adminToken), false)

      const listOut = await execFile(
        TRUSTED_NODE,
        [CLI_SCRIPT, 'backup', '--list', '--home', homeDir],
        { encoding: 'utf8' },
      )
      const listJson = JSON.parse(listOut.stdout) as { ok: boolean; backups: Array<{ backupId: string }> }
      assert.equal(listJson.ok, true)
      assert.equal(listJson.backups.length, 1)
      assert.equal(listJson.backups[0]!.backupId, onlineJson.backupId)

      const realAuthToken = readFileSync(paths.authTokenPath, 'utf8')
      writeFileSync(paths.authTokenPath, 'wrong-auth-token-000000000000000000000000\n', { mode: 0o600 })
      try {
        await assert.rejects(
          () => execFile(TRUSTED_NODE, [CLI_SCRIPT, 'backup', '--home', homeDir, '--reason', 'must-not-fallback-auth'], { encoding: 'utf8' }),
          /HTTP 401/,
        )
        await assert.rejects(
          () => execFile(TRUSTED_NODE, [CLI_SCRIPT, 'backup', '--list', '--home', homeDir], { encoding: 'utf8' }),
          /HTTP 401/,
        )
        assert.equal(listBackups(paths.backupsDir).length, 1, '在线鉴权失败严禁离线本地回退')
      } finally {
        writeFileSync(paths.authTokenPath, realAuthToken, { mode: 0o600 })
      }

      await assert.rejects(
        () => execFile(TRUSTED_NODE, [CLI_SCRIPT, 'backup', '--home', '   '], { encoding: 'utf8' }),
        /--home 不能为空/,
      )

      chmodSync(paths.backupsDir, 0o500)
      try {
        await assert.rejects(
          () => execFile(TRUSTED_NODE, [CLI_SCRIPT, 'backup', '--home', homeDir, '--reason', 'must-not-fallback-500'], { encoding: 'utf8' }),
          /HTTP 500/,
        )
        assert.equal(listBackups(paths.backupsDir).length, 1, '在线 500 严禁离线本地回退')
      } finally {
        chmodSync(paths.backupsDir, 0o700)
      }

      const policySet = server.domain.setAutoRoutePolicy({ defaultMode: 'auto-route', resetSurfaces: true })
      saveAutoRoutePolicyFile(paths.autoRoutePolicyPath, policySet)

      const allowedRouterCmd = `${TRUSTED_NODE} ${CLI_SCRIPT} backup --reason pre-check --home ${homeDir}`
      const allowRouter = await runHook({
        host: 'agy',
        event: 'PreToolUse',
        homeDir,
        payload: {
          conversationId: 'router-win-1',
          workspacePaths: [workspace],
          toolCall: { name: 'run_command', args: { CommandLine: allowedRouterCmd, Cwd: workspace } },
        },
      })
      assert.equal(allowRouter.decision, 'allow')

      const allowRouterList = await runHook({
        host: 'codex',
        event: 'PreToolUse',
        homeDir,
        payload: {
          session_id: 'codex-router-1',
          cwd: workspace,
          tool_name: 'Bash',
          tool_input: { command: `${TRUSTED_NODE} ${CLI_SCRIPT} backup --list --home ${homeDir}` },
        },
      })
      assert.notEqual(allowRouterList.decision, 'block')

      const otherHome = join(dir, 'other-home')
      mkdirSync(otherHome, { recursive: true })
      const denyOtherHome = await runHook({
        host: 'agy',
        event: 'PreToolUse',
        homeDir,
        payload: {
          conversationId: 'router-win-1',
          workspacePaths: [workspace],
          toolCall: { name: 'run_command', args: { CommandLine: `${TRUSTED_NODE} ${CLI_SCRIPT} backup --home ${otherHome}`, Cwd: workspace } },
        },
      })
      assert.equal(denyOtherHome.decision, 'deny')

      const denyEnvPrefix = await runHook({
        host: 'agy',
        event: 'PreToolUse',
        homeDir,
        payload: {
          conversationId: 'router-win-1',
          workspacePaths: [workspace],
          toolCall: { name: 'run_command', args: { CommandLine: `SUPER_AGENT_HOME=${otherHome} ${TRUSTED_NODE} ${CLI_SCRIPT} backup`, Cwd: workspace } },
        },
      })
      assert.equal(denyEnvPrefix.decision, 'deny')

      const denyUntrustedCmd = await runHook({
        host: 'agy',
        event: 'PreToolUse',
        homeDir,
        payload: {
          conversationId: 'router-win-1',
          workspacePaths: [workspace],
          toolCall: { name: 'run_command', args: { CommandLine: 'super-agent backup --reason x', Cwd: workspace } },
        },
      })
      assert.equal(denyUntrustedCmd.decision, 'deny')

      for (const badRouterCmd of [
        `${TRUSTED_NODE} ${CLI_SCRIPT} backup --reason '*' --home ${homeDir}`,
        `${TRUSTED_NODE} ${CLI_SCRIPT} backup --reason '$VAR' --home ${homeDir}`,
        `${TRUSTED_NODE} ${CLI_SCRIPT} backup --output /tmp/out --home ${homeDir}`,
        `${TRUSTED_NODE} ${CLI_SCRIPT} backup --list --reason conflict --home ${homeDir}`,
      ]) {
        const res = await runHook({
          host: 'agy',
          event: 'PreToolUse',
          homeDir,
          payload: {
            conversationId: 'router-win-1',
            workspacePaths: [workspace],
            toolCall: { name: 'run_command', args: { CommandLine: badRouterCmd, Cwd: workspace } },
          },
        })
        assert.equal(res.decision, 'deny', `非法 Router backup 参数必须拒绝: ${badRouterCmd}`)
      }

      const denyWorkerAgy = await runHook({
        host: 'agy',
        event: 'PreToolUse',
        homeDir,
        env: { SA_WORKER_HOST: '1', SA_ASSIGNMENT_ID: 'A-worker-1' },
        payload: {
          conversationId: 'worker-win-1',
          workspacePaths: [workspace],
          toolCall: { name: 'run_command', args: { CommandLine: `${TRUSTED_NODE} ${CLI_SCRIPT} backup`, Cwd: workspace } },
        },
      })
      assert.equal(denyWorkerAgy.decision, 'deny')
      assert.match(String(denyWorkerAgy.reason ?? ''), /super-agent backup/)

      const denyWorkerRelCliTs = await runHook({
        host: 'codex',
        event: 'PreToolUse',
        homeDir,
        env: { SA_WORKER_HOST: '1', SA_ASSIGNMENT_ID: 'A-worker-2' },
        payload: {
          session_id: 'worker-codex-1',
          cwd: REPO_ROOT,
          tool_name: 'Bash',
          tool_input: { command: `${TRUSTED_NODE} --import tsx src/cli.ts backup` },
        },
      })
      assert.equal(denyWorkerRelCliTs.decision, 'block')
      assert.match(String(denyWorkerRelCliTs.reason ?? ''), /super-agent backup/)

      const denyWorkerTsx = await runHook({
        host: 'codex',
        event: 'PreToolUse',
        homeDir,
        env: { SA_WORKER_HOST: '1', SA_ASSIGNMENT_ID: 'A-worker-3' },
        payload: {
          session_id: 'worker-codex-2',
          cwd: REPO_ROOT,
          tool_name: 'Bash',
          tool_input: { command: 'tsx src/cli.ts backup --list' },
        },
      })
      assert.equal(denyWorkerTsx.decision, 'block')
      assert.match(String(denyWorkerTsx.reason ?? ''), /super-agent backup/)

      await assert.rejects(
        () => execFile(TRUSTED_NODE, [CLI_SCRIPT, 'backup', '--home', homeDir], {
          encoding: 'utf8',
          env: { ...process.env, SA_WORKER_HOST: '1' },
        }),
        /禁止后台 Worker/,
      )

      const codexSandboxHookAllow = await runHook({
        host: 'codex',
        event: 'PreToolUse',
        homeDir,
        env: { CODEX_SANDBOX: 'seatbelt' },
        payload: {
          session_id: 'codex-sandbox-router',
          cwd: workspace,
          tool_name: 'Bash',
          tool_input: { command: `${TRUSTED_NODE} ${CLI_SCRIPT} backup --reason codex-router-ok --home ${homeDir}` },
        },
      })
      assert.notEqual(codexSandboxHookAllow.decision, 'block', '前台 Codex Router 携带 CODEX_SANDBOX=seatbelt 时 Hook 必须放行可信 backup')

      const codexSandboxCliOut = await execFile(
        TRUSTED_NODE,
        [CLI_SCRIPT, 'backup', '--home', homeDir, '--reason', 'codex-sandbox-online'],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            CODEX_SANDBOX: 'seatbelt',
            SA_WORKER_HOST: '',
            SA_ASSIGNMENT_ID: '',
            SA_TICKET_ID: '',
          },
        },
      )
      const codexSandboxJson = JSON.parse(codexSandboxCliOut.stdout) as { ok: boolean; reason: string; integrityCheck: string }
      assert.equal(codexSandboxJson.ok, true, 'CODEX_SANDBOX=seatbelt 且无 SA_WORKER_* 时前台 Router 主动 backup 必须正常通过')
      assert.equal(codexSandboxJson.reason, 'codex-sandbox-online')
      assert.equal(codexSandboxJson.integrityCheck, 'ok')

      await assert.rejects(
        () => execFile(
          TRUSTED_NODE,
          [CLI_SCRIPT, 'cancel', 'T-01', '--confirm-no-active-execution', '--assignment', 'asgn-1', '--home', homeDir],
          {
            encoding: 'utf8',
            env: {
              ...process.env,
              CODEX_SANDBOX: 'seatbelt',
              SA_WORKER_HOST: '',
              SA_ASSIGNMENT_ID: '',
              SA_TICKET_ID: '',
            },
          },
        ),
        /CODEX_SANDBOX/,
        '人工核销管理员通道仍必须拦截 CODEX_SANDBOX',
      )

      for (const workerEnv of [
        { SA_WORKER_HOST: '1', SA_ASSIGNMENT_ID: '', SA_TICKET_ID: '' },
        { SA_WORKER_HOST: '', SA_ASSIGNMENT_ID: 'asgn-bg-1', SA_TICKET_ID: '' },
        { SA_WORKER_HOST: '', SA_ASSIGNMENT_ID: '', SA_TICKET_ID: 'T-01' },
      ]) {
        for (const cmdArgs of [
          [CLI_SCRIPT, 'backup', '--home', homeDir],
          [CLI_SCRIPT, 'on', '--home', homeDir],
          [CLI_SCRIPT, 'off', '--home', homeDir],
          [CLI_SCRIPT, 'policy', 'set', 'passthrough', '--home', homeDir],
          [CLI_SCRIPT, 'install-hooks', '--dry-run', '--home', homeDir],
        ]) {
          await assert.rejects(
            () => execFile(TRUSTED_NODE, cmdArgs, {
              encoding: 'utf8',
              env: { ...process.env, ...workerEnv },
            }),
            /禁止后台 Worker/,
          )
        }
      }

      const backupFileInside = join(paths.backupsDir, onlineJson.backupId, 'state.sqlite')
      const denyReadBackup = await runHook({
        host: 'agy',
        event: 'PreToolUse',
        homeDir,
        payload: {
          conversationId: 'router-win-1',
          workspacePaths: [workspace],
          toolCall: { name: 'read_file', args: { Path: backupFileInside } },
        },
      })
      assert.equal(denyReadBackup.decision, 'deny')

      const denyShellBackup = await runHook({
        host: 'codex',
        event: 'PreToolUse',
        homeDir,
        payload: {
          session_id: 'codex-router-1',
          cwd: workspace,
          tool_name: 'Bash',
          tool_input: { command: `ls -la ${paths.backupsDir}` },
        },
      })
      assert.equal(denyShellBackup.decision, 'block')
    } finally {
      await server.stop()
    }
    writeFeaturesSettings(homeDir, ['codexSurface', 'agyCliSurface'])

    const hangingServer = createServer(() => {})
    await new Promise<void>(resolveListen => hangingServer.listen(0, '127.0.0.1', () => resolveListen()))
    const hangAddr = hangingServer.address()
    assert.ok(hangAddr && typeof hangAddr !== 'string')
    writeFileSync(paths.daemonInfoPath, JSON.stringify({ pid: process.pid, port: hangAddr.port }), { mode: 0o600 })
    try {
      await assert.rejects(
        () => execFile(TRUSTED_NODE, [CLI_SCRIPT, 'backup', '--home', homeDir, '--reason', 'must-not-fallback-timeout'], {
          encoding: 'utf8',
          env: { ...process.env, SA_BACKUP_HTTP_TIMEOUT_MS: '150' },
        }),
      )
      await assert.rejects(
        () => execFile(TRUSTED_NODE, [CLI_SCRIPT, 'backup', '--list', '--home', homeDir], {
          encoding: 'utf8',
          env: { ...process.env, SA_BACKUP_HTTP_TIMEOUT_MS: '150' },
        }),
      )
      assert.equal(listBackups(paths.backupsDir).length, 2, '在线请求超时严禁离线本地回退')
    } finally {
      hangingServer.close()
      rmSync(paths.daemonInfoPath, { force: true })
    }

    writeFileSync(paths.daemonInfoPath, '{corrupt-json', { mode: 0o600 })
    try {
      await assert.rejects(
        () => execFile(TRUSTED_NODE, [CLI_SCRIPT, 'backup', '--home', homeDir, '--reason', 'corrupt-daemon'], { encoding: 'utf8' }),
        /daemon\.json 解析失败/,
      )
      assert.equal(listBackups(paths.backupsDir).length, 2, '损坏 daemon.json 禁止静默本地回退')
    } finally {
      rmSync(paths.daemonInfoPath, { force: true })
    }

    writeFileSync(paths.daemonInfoPath, JSON.stringify({ pid: 99999999, port: 43123 }), { mode: 0o600 })
    try {
      const deadPidOut = await execFile(
        TRUSTED_NODE,
        [CLI_SCRIPT, 'backup', '--home', homeDir, '--reason', 'dead-pid-offline'],
        { encoding: 'utf8' },
      )
      const deadPidJson = JSON.parse(deadPidOut.stdout) as { ok: boolean; reason: string; integrityCheck: string }
      assert.equal(deadPidJson.ok, true)
      assert.equal(deadPidJson.reason, 'dead-pid-offline')
      assert.equal(deadPidJson.integrityCheck, 'ok')
    } finally {
      rmSync(paths.daemonInfoPath, { force: true })
    }

    const offlineOut = await execFile(
      TRUSTED_NODE,
      [CLI_SCRIPT, 'backup', '--home', homeDir, '--reason', 'manual-offline'],
      { encoding: 'utf8' },
    )
    const offlineJson = JSON.parse(offlineOut.stdout) as { ok: boolean; reason: string; integrityCheck: string; files: string[] }
    assert.equal(offlineJson.ok, true)
    assert.equal(offlineJson.reason, 'manual-offline')
    assert.equal(offlineJson.integrityCheck, 'ok')
    assert.ok(offlineJson.files.includes('state.sqlite'))
    assert.equal(listBackups(paths.backupsDir).length, 4)
  })
})

test('P0.2-4 取消工单受管 worktree 与 -d 分支自动回收、保护矩阵及 Worker Token 精准清理', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'home')
    const paths = resolvePaths({ homeDir })
    ensurePaths(paths)
    const repoDir = initGitRepo(join(dir, 'repo'))
    const headCommit = git(['rev-parse', 'HEAD'], repoDir)

    const adapter = new InMemoryExecutorAdapter()
    const server = new CoordinatorServer({
      paths,
      settings: makeMemorySettings(),
      adapters: makeMemoryAdapters(adapter),
      port: 0,
      watchdogIntervalMs: null,
      gitShaOverride: 'sha-wt-cleanup',
    })
    const { domain } = server
    try {
      domain.submit({
        opId: 'wt-clean-cancel',
        workspace: repoDir,
        message: '干净取消工作树自动回收',
        channel: { surface: 'agy-cli', clientSessionId: 'win-wt' },
        tasks: [{ title: '干净取消单', instructions: '写工作树', mode: 'write', role: 'worker', isolateWorktree: true, gitDeliveryMode: 'local_only' }],
      })
      await domain.dispatchTick(makeMemoryAdapters(adapter))
      const t1 = domain.get('T-01')!
      const t1Tree = domain.store.getDoc<AllocatedWorktree>('worktree', 'T-01')!
      assert.ok(t1Tree)
      assert.equal(t1Tree.baseCommit, headCommit, 'allocateWorktree 必须记录不可变 baseCommit SHA')
      assert.equal(existsSync(t1Tree.worktreePath), true)
      const t1TokenPath = domain.workerTokenPathFor('T-01', t1.assignmentId!, t1.generation)
      assert.equal(existsSync(t1TokenPath), true, '运行代次应存在 Worker Token')

      domain.control({ opId: 'cancel-t1', id: 'T-01', action: 'cancel' })
      await domain.dispatchTick(makeMemoryAdapters(adapter))
      assert.equal(domain.get('T-01')?.status, 'cancelled')
      assert.equal(existsSync(t1TokenPath), false, '代次取消结束后旧 Worker Token 必须被精确清理')
      assert.equal(existsSync(t1Tree.worktreePath), false, '干净且无新提交的已取消 worktree 必须自动回收')
      assert.equal(domain.store.getDoc('worktree', 'T-01'), undefined)
      const t1Cleanup = domain.store.getDoc<WorktreeCleanupResult>('worktree_cleanup', 'T-01')
      assert.equal(t1Cleanup?.removed, true)
      assert.equal(t1Cleanup?.branchDeleted, true)
      assert.throws(() => git(['show-ref', '--verify', `refs/heads/${t1Tree.branchName}`], repoDir))

      domain.submit({
        opId: 'wt-dirty-cancel',
        workspace: repoDir,
        message: '未提交改动保留',
        channel: { surface: 'agy-cli', clientSessionId: 'win-wt' },
        tasks: [{ title: '脏改动取消单', instructions: '写工作树', mode: 'write', role: 'worker', isolateWorktree: true, gitDeliveryMode: 'local_only' }],
      })
      await domain.dispatchTick(makeMemoryAdapters(adapter))
      const t2Tree = domain.store.getDoc<AllocatedWorktree>('worktree', 'T-02')!
      writeFileSync(join(t2Tree.worktreePath, 'wip.txt'), 'uncommitted\n', 'utf8')
      domain.control({ opId: 'cancel-t2', id: 'T-02', action: 'cancel' })
      await domain.dispatchTick(makeMemoryAdapters(adapter))
      assert.equal(domain.get('T-02')?.status, 'cancelled')
      assert.equal(existsSync(t2Tree.worktreePath), true, '含未提交改动的已取消 worktree 必须保留')
      assert.equal(domain.store.getDoc<WorktreeCleanupResult>('worktree_cleanup', 'T-02')?.preserved, true)

      domain.submit({
        opId: 'wt-ignored-cancel',
        workspace: repoDir,
        message: '被忽略文件保留',
        channel: { surface: 'agy-cli', clientSessionId: 'win-wt' },
        tasks: [{ title: '忽略文件取消单', instructions: '写工作树', mode: 'write', role: 'worker', isolateWorktree: true, gitDeliveryMode: 'local_only' }],
      })
      await domain.dispatchTick(makeMemoryAdapters(adapter))
      const t3Tree = domain.store.getDoc<AllocatedWorktree>('worktree', 'T-03')!
      writeFileSync(join(t3Tree.worktreePath, 'local.tmpbuild'), 'ignored-artifact\n', 'utf8')
      domain.control({ opId: 'cancel-t3', id: 'T-03', action: 'cancel' })
      await domain.dispatchTick(makeMemoryAdapters(adapter))
      assert.equal(domain.get('T-03')?.status, 'cancelled')
      assert.equal(existsSync(t3Tree.worktreePath), true, '含被忽略文件的已取消 worktree 必须保留')
      assert.equal(domain.store.getDoc<WorktreeCleanupResult>('worktree_cleanup', 'T-03')?.dirty, true)

      domain.submit({
        opId: 'wt-committed-cancel',
        workspace: repoDir,
        message: '含新提交保留',
        channel: { surface: 'agy-cli', clientSessionId: 'win-wt' },
        tasks: [{ title: '新提交取消单', instructions: '写工作树', mode: 'write', role: 'worker', isolateWorktree: true, gitDeliveryMode: 'local_only' }],
      })
      await domain.dispatchTick(makeMemoryAdapters(adapter))
      const t4Tree = domain.store.getDoc<AllocatedWorktree>('worktree', 'T-04')!
      writeFileSync(join(t4Tree.worktreePath, 'deliver.txt'), 'new commit\n', 'utf8')
      git(['add', 'deliver.txt'], t4Tree.worktreePath)
      git(['commit', '-m', 'feat: work in progress'], t4Tree.worktreePath)
      domain.control({ opId: 'cancel-t4', id: 'T-04', action: 'cancel' })
      await domain.dispatchTick(makeMemoryAdapters(adapter))
      assert.equal(domain.get('T-04')?.status, 'cancelled')
      assert.equal(existsSync(t4Tree.worktreePath), true, '含新提交的已取消 worktree 必须保留')
      assert.ok(git(['show-ref', '--verify', `refs/heads/${t4Tree.branchName}`], repoDir))

      domain.submit({
        opId: 'wt-wrong-branch-cancel',
        workspace: repoDir,
        message: '分支不符保留',
        channel: { surface: 'agy-cli', clientSessionId: 'win-wt' },
        tasks: [{ title: '切换分支取消单', instructions: '写工作树', mode: 'write', role: 'worker', isolateWorktree: true, gitDeliveryMode: 'local_only' }],
      })
      await domain.dispatchTick(makeMemoryAdapters(adapter))
      const t5Tree = domain.store.getDoc<AllocatedWorktree>('worktree', 'T-05')!
      git(['checkout', '-b', 'feat/manual-other-branch'], t5Tree.worktreePath)
      domain.control({ opId: 'cancel-t5', id: 'T-05', action: 'cancel' })
      await domain.dispatchTick(makeMemoryAdapters(adapter))
      assert.equal(existsSync(t5Tree.worktreePath), true, '当前检出分支与记录不符的 worktree 必须保留')

      domain.submit({
        opId: 'wt-no-basecommit-cancel',
        workspace: repoDir,
        message: '无 baseCommit 历史记录保留',
        channel: { surface: 'agy-cli', clientSessionId: 'win-wt' },
        tasks: [{ title: '无基线历史取消单', instructions: '写工作树', mode: 'write', role: 'worker', isolateWorktree: true, gitDeliveryMode: 'local_only' }],
      })
      await domain.dispatchTick(makeMemoryAdapters(adapter))
      const t6Tree = domain.store.getDoc<AllocatedWorktree>('worktree', 'T-06')!
      const legacyTree: AllocatedWorktree = {
        repoCommonDir: t6Tree.repoCommonDir,
        worktreePath: t6Tree.worktreePath,
        branchName: t6Tree.branchName,
        baseRef: t6Tree.baseRef,
        ticketId: t6Tree.ticketId,
        generation: t6Tree.generation,
      }
      domain.store.saveDoc('worktree', 'T-06', legacyTree)
      domain.control({ opId: 'cancel-t6', id: 'T-06', action: 'cancel' })
      await domain.dispatchTick(makeMemoryAdapters(adapter))
      assert.equal(existsSync(t6Tree.worktreePath), true, '缺少 baseCommit 的历史 worktree 必须保留')

      domain.submit({
        opId: 'wt-completed-preserve',
        workspace: repoDir,
        message: '完工工作树保留且 Token 回收',
        channel: { surface: 'agy-cli', clientSessionId: 'win-wt' },
        tasks: [{ title: '完工保留单', instructions: '写工作树', mode: 'write', role: 'worker', isolateWorktree: true, gitDeliveryMode: 'local_only' }],
      })
      await domain.dispatchTick(makeMemoryAdapters(adapter))
      const t7 = domain.get('T-07')!
      const t7Tree = domain.store.getDoc<AllocatedWorktree>('worktree', 'T-07')!
      const t7TokenPath = domain.workerTokenPathFor('T-07', t7.assignmentId!, t7.generation)
      assert.equal(existsSync(t7TokenPath), true)
      writeFileSync(join(t7Tree.worktreePath, 'done.txt'), 'done\n', 'utf8')
      git(['add', 'done.txt'], t7Tree.worktreePath)
      git(['commit', '-m', 'feat: done'], t7Tree.worktreePath)
      adapter.markExited(t7.assignmentId!)
      const t7Done = await domain.verifyAndComplete('T-07', {
        assignmentId: t7.assignmentId!,
        generation: t7.generation,
        requirementsVersion: t7.requirementsVersion,
        summary: '本地提交完成',
        accepted: true,
      }, makeMemoryAdapters(adapter))
      assert.equal(t7Done.status, 'completed')
      assert.equal(existsSync(t7Tree.worktreePath), true, 'completed 工作树必须保留')
      assert.equal(existsSync(t7TokenPath), false, 'completed 后旧代次 Worker Token 必须回收')

      domain.submit({
        opId: 'wt-failed-reconcile-preserve',
        workspace: repoDir,
        message: '失败与待核对工作树保留',
        channel: { surface: 'agy-cli', clientSessionId: 'win-wt' },
        tasks: [
          { title: '失败保留单', instructions: '写工作树', mode: 'write', role: 'worker', isolateWorktree: true, gitDeliveryMode: 'local_only' },
          { title: '待核对保留单', instructions: '写工作树', mode: 'write', role: 'worker', isolateWorktree: true, gitDeliveryMode: 'local_only' },
        ],
      })
      await domain.dispatchTick(makeMemoryAdapters(adapter))
      const t8 = domain.get('T-08')!
      const t9 = domain.get('T-09')!
      const t8Tree = domain.store.getDoc<AllocatedWorktree>('worktree', 'T-08')!
      const t9Tree = domain.store.getDoc<AllocatedWorktree>('worktree', 'T-09')!
      const t8TokenPath = domain.workerTokenPathFor('T-08', t8.assignmentId!, t8.generation)
      adapter.markExited(t8.assignmentId!)
      const t8Failed = await domain.verifyAndComplete('T-08', {
        assignmentId: t8.assignmentId!,
        generation: t8.generation,
        requirementsVersion: t8.requirementsVersion,
        summary: '验证失败退出',
        accepted: false,
      }, makeMemoryAdapters(adapter))
      domain.needsReconcile('T-09', '模拟核对现场', t9.assignmentId!, t9.generation)
      assert.equal(t8Failed.status, 'failed')
      assert.equal(domain.get('T-08')?.status, 'failed')
      assert.equal(existsSync(t8Tree.worktreePath), true, 'failed 工作树必须保留')
      assert.equal(existsSync(t8TokenPath), false, 'failed 后旧代次 Worker Token 必须回收')
      assert.equal(domain.get('T-09')?.status, 'needs_reconcile')
      assert.equal(existsSync(t9Tree.worktreePath), true, 'needs_reconcile 工作树必须保留')

      domain.submit({
        opId: 'wt-multigen-reuse-cancel',
        workspace: repoDir,
        message: '多代复用后取消自动回收',
        channel: { surface: 'agy-cli', clientSessionId: 'win-wt' },
        tasks: [{ title: '多代复用取消单', instructions: '写工作树', mode: 'write', role: 'worker', isolateWorktree: true, gitDeliveryMode: 'local_only' }],
      })
      await domain.dispatchTick(makeMemoryAdapters(adapter))
      const t10Tree = domain.store.getDoc<AllocatedWorktree>('worktree', 'T-10')!
      domain.control({ opId: 'pause-t10', id: 'T-10', action: 'pause' })
      await domain.dispatchTick(makeMemoryAdapters(adapter))
      assert.equal(domain.get('T-10')?.status, 'paused')
      domain.control({ opId: 'resume-t10', id: 'T-10', action: 'resume' })
      await domain.dispatchTick(makeMemoryAdapters(adapter))
      assert.equal(domain.get('T-10')?.generation, 2)
      domain.control({ opId: 'cancel-t10-g2', id: 'T-10', action: 'cancel' })
      await domain.dispatchTick(makeMemoryAdapters(adapter))
      assert.equal(domain.get('T-10')?.status, 'cancelled')
      assert.equal(existsSync(t10Tree.worktreePath), false, '多代复用的干净取消 worktree 必须能自动回收')

      domain.submit({
        opId: 'wt-subdir-occupied-cancel',
        workspace: repoDir,
        message: '子目录被他单占用保留',
        channel: { surface: 'agy-cli', clientSessionId: 'win-wt' },
        tasks: [{ title: '子目录占用单', instructions: '写工作树', mode: 'write', role: 'worker', isolateWorktree: true, gitDeliveryMode: 'local_only' }],
      })
      await domain.dispatchTick(makeMemoryAdapters(adapter))
      const t11Tree = domain.store.getDoc<AllocatedWorktree>('worktree', 'T-11')!
      const subDirInsideWt = join(t11Tree.worktreePath, 'packages', 'sub')
      mkdirSync(subDirInsideWt, { recursive: true })
      domain.submit({
        opId: 'wt-subdir-other-ticket',
        workspace: subDirInsideWt,
        message: '他单占用该工作树子目录',
        channel: { surface: 'agy-cli', clientSessionId: 'win-wt-2' },
        tasks: [{ title: '子目录只读单', instructions: '只读核查', mode: 'live_read', role: 'worker' }],
      })
      domain.control({ opId: 'cancel-t11', id: 'T-11', action: 'cancel' })
      await domain.dispatchTick(makeMemoryAdapters(adapter))
      assert.equal(existsSync(t11Tree.worktreePath), true, '工作树子目录被其他非终态工单占用时必须保留')
      assert.equal(domain.store.getDoc<WorktreeCleanupResult>('worktree_cleanup', 'T-11')?.preserved, true)

      const t9CleanReconcile = domain.get('T-09')!
      adapter.markExited(t9CleanReconcile.assignmentId!)
      await domain.reconcile({
        opId: 'reconcile-cancel-t9',
        id: 'T-09',
        action: 'cancel',
        adapters: makeMemoryAdapters(adapter),
      })
      assert.equal(domain.get('T-09')?.status, 'cancelled')
      assert.equal(existsSync(t9Tree.worktreePath), false, 'reconcile 取消干净工作树后必须自动回收')

      domain.submit({
        opId: 'wt-confirm-interrupted-cancel',
        workspace: repoDir,
        message: '外层事务 confirmInterrupted 取消后提交冲刷回收',
        channel: { surface: 'agy-cli', clientSessionId: 'win-wt' },
        tasks: [{ title: '中断取消单', instructions: '写工作树', mode: 'write', role: 'worker', isolateWorktree: true, gitDeliveryMode: 'local_only' }],
      })
      await domain.dispatchTick(makeMemoryAdapters(adapter))
      const t13 = domain.get('T-13')!
      const t13Tree = domain.store.getDoc<AllocatedWorktree>('worktree', 'T-13')!
      domain.control({ opId: 'cancel-t13-req', id: 'T-13', action: 'cancel' })
      domain.confirmInterrupted('T-13', t13.assignmentId!, t13.generation, '宿主中断退出')
      assert.equal(domain.get('T-13')?.status, 'cancelled')
      assert.equal(existsSync(t13Tree.worktreePath), false, 'confirmInterrupted 外层事务提交后必须自动回收干净取消 worktree')

      const orphanRepo = initGitRepo(join(dir, 'orphan-repo'))
      const wm = new WorkspaceManager({ paths })
      const orphanTree = wm.allocateWorktree(orphanRepo, {
        ticketId: 'T-99',
        generation: 1,
        branchType: 'feat',
        slug: 'orphan-branch-check',
      })
      git(['checkout', '--orphan', 'isolated-main'], orphanRepo)
      git(['rm', '-rf', '.'], orphanRepo)
      writeFileSync(join(orphanRepo, 'ORPHAN.md'), 'orphan\n', 'utf8')
      git(['add', 'ORPHAN.md'], orphanRepo)
      git(['commit', '-m', 'chore: orphan head'], orphanRepo)
      const orphanReclaim = wm.reclaimCancelledWorktree({
        tree: orphanTree,
        ticketId: 'T-99',
        repoCommonDir: orphanTree.repoCommonDir,
        expectedGeneration: 1,
      })
      assert.equal(orphanReclaim.removed, true)
      assert.equal(orphanReclaim.branchDeleted, false, 'git branch -d 失败时禁止使用 -D 强制删除分支')
      assert.ok(orphanReclaim.branchDeleteError && orphanReclaim.branchDeleteError.length > 0)
      assert.ok(git(['show-ref', '--verify', `refs/heads/${orphanTree.branchName}`], orphanRepo), 'branch -d 失败后原分支必须保留')

      const pruneGuardRepo = initGitRepo(join(dir, 'prune-guard-repo'))
      const externalWt = join(dir, 'external-offline-wt')
      git(['worktree', 'add', '-b', 'feat/external-offline', externalWt, 'HEAD'], pruneGuardRepo)
      const pruneGuardGitDir = git(['rev-parse', '--path-format=absolute', '--git-common-dir'], pruneGuardRepo)
      const externalAdminName = readdirSync(join(pruneGuardGitDir, 'worktrees')).find(n => n.includes('external-offline'))!
      assert.ok(externalAdminName)
      rmSync(externalWt, { recursive: true, force: true })
      const pruneManagedTree = wm.allocateWorktree(pruneGuardRepo, {
        ticketId: 'T-95',
        generation: 1,
        branchType: 'feat',
        slug: 'no-repo-prune',
      })
      const pruneReclaim = wm.reclaimCancelledWorktree({
        tree: pruneManagedTree,
        ticketId: 'T-95',
        repoCommonDir: pruneManagedTree.repoCommonDir,
        expectedGeneration: 1,
      })
      assert.equal(pruneReclaim.removed, true)
      assert.equal(existsSync(join(pruneGuardGitDir, 'worktrees', externalAdminName)), true, 'reclaimCancelledWorktree 禁止执行仓库级 git worktree prune')

      const pruneCleanupTree = wm.allocateWorktree(pruneGuardRepo, {
        ticketId: 'T-96',
        generation: 1,
        branchType: 'feat',
        slug: 'no-repo-prune-cleanup',
      })
      const pruneCleanupRes = wm.cleanupWorktree(pruneCleanupTree.worktreePath, { outcome: 'cancelled', deleteBranch: true })
      assert.equal(pruneCleanupRes.removed, true)
      assert.equal(existsSync(join(pruneGuardGitDir, 'worktrees', externalAdminName)), true, 'cleanupWorktree 禁止执行仓库级 git worktree prune')

      const cfgRepo = initGitRepo(join(dir, 'show-untracked-no-repo'))
      git(['config', 'status.showUntrackedFiles', 'no'], cfgRepo)
      const cfgUntrackedTree = wm.allocateWorktree(cfgRepo, {
        ticketId: 'T-97',
        generation: 1,
        branchType: 'feat',
        slug: 'cfg-untracked',
      })
      writeFileSync(join(cfgUntrackedTree.worktreePath, 'untracked-secret.txt'), 'keep\n', 'utf8')
      const cfgUntrackedReclaim = wm.reclaimCancelledWorktree({
        tree: cfgUntrackedTree,
        ticketId: 'T-97',
        repoCommonDir: cfgUntrackedTree.repoCommonDir,
        expectedGeneration: 1,
      })
      assert.equal(cfgUntrackedReclaim.removed, false)
      assert.equal(cfgUntrackedReclaim.preserved, true)
      assert.equal(cfgUntrackedReclaim.dirty, true, 'status.showUntrackedFiles=no 下未跟踪文件仍须阻止自动回收')
      assert.equal(existsSync(cfgUntrackedTree.worktreePath), true)
      const cfgUntrackedCleanup = wm.cleanupWorktree(cfgUntrackedTree.worktreePath, { outcome: 'completed' })
      assert.equal(cfgUntrackedCleanup.removed, false)
      assert.equal(cfgUntrackedCleanup.dirty, true, 'status.showUntrackedFiles=no 下 cleanupWorktree 亦须检出未跟踪文件')

      const cfgIgnoredTree = wm.allocateWorktree(cfgRepo, {
        ticketId: 'T-98',
        generation: 1,
        branchType: 'feat',
        slug: 'cfg-ignored',
      })
      writeFileSync(join(cfgIgnoredTree.worktreePath, 'cache.tmpbuild'), 'keep-ignored\n', 'utf8')
      const cfgIgnoredReclaim = wm.reclaimCancelledWorktree({
        tree: cfgIgnoredTree,
        ticketId: 'T-98',
        repoCommonDir: cfgIgnoredTree.repoCommonDir,
        expectedGeneration: 1,
      })
      assert.equal(cfgIgnoredReclaim.removed, false)
      assert.equal(cfgIgnoredReclaim.preserved, true)
      assert.equal(cfgIgnoredReclaim.dirty, true, 'status.showUntrackedFiles=no 下被忽略文件仍须阻止自动回收')
      assert.equal(existsSync(cfgIgnoredTree.worktreePath), true)

      const errCountBefore = domain.store.listAfterCommitErrors().length
      assert.doesNotThrow(() => {
        domain.store.onAfterCommit(() => {
          throw new Error('immediate-after-commit-error')
        })
      })
      assert.ok(domain.store.listAfterCommitErrors().some(e => e.message === 'immediate-after-commit-error'))

      let secondCallbackRan = false
      const txVal = domain.store.atomic(() => {
        domain.store.onAfterCommit(() => {
          throw new Error('batch-first-callback-error')
        })
        domain.store.onAfterCommit(() => {
          secondCallbackRan = true
        })
        return 'committed-ok'
      })
      assert.equal(txVal, 'committed-ok', '提交后回调异常不得导致已提交业务返回值抛错')
      assert.equal(secondCallbackRan, true, '首回调抛错不得阻断同一事务后续清理回调执行')
      assert.ok(domain.store.listAfterCommitErrors().length >= errCountBefore + 2)
      assert.ok(domain.store.listAfterCommitErrors().some(e => e.message === 'batch-first-callback-error'))

      const wtPort = await server.start()
      domain.submit({
        opId: 'wt-token-rollback-safety',
        workspace: repoDir,
        message: '验证事务回滚后 Worker Token 在内存与磁盘均完好保留',
        channel: { surface: 'agy-cli', clientSessionId: 'win-wt-rollback' },
        tasks: [{ title: '令牌回滚保护单', instructions: '只读核查', mode: 'live_read', role: 'worker' }],
      })
      await domain.dispatchTick(makeMemoryAdapters(adapter))
      const tTok = domain.get('T-14')!
      const tTokPath = domain.workerTokenPathFor('T-14', tTok.assignmentId!, tTok.generation)
      assert.equal(existsSync(tTokPath), true)
      const rawWorkerToken = readFileSync(tTokPath, 'utf8').trim()

      assert.throws(() => {
        domain.store.atomic(() => {
          domain.needsReconcile('T-14', '模拟事务中途失败回滚', tTok.assignmentId!, tTok.generation)
          throw new Error('force-outer-tx-rollback')
        })
      }, /force-outer-tx-rollback/)
      assert.equal(domain.get('T-14')?.status, 'running', '回滚后工单须保持 running')
      assert.equal(existsSync(tTokPath), true, '事务回滚后磁盘 Worker Token 必须完好保留')

      const progressAfterRollback = await fetch(`http://127.0.0.1:${wtPort}/mcp/worker`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${rawWorkerToken}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'sa_worker_progress', arguments: { checkpoint: '回滚后令牌仍有效' } },
        }),
      })
      assert.equal(progressAfterRollback.status, 200, '事务回滚后内存 Worker Token 仍须可正常鉴权')

      domain.control({ opId: 'cancel-t14-commit', id: 'T-14', action: 'cancel' })
      await domain.dispatchTick(makeMemoryAdapters(adapter))
      assert.equal(domain.get('T-14')?.status, 'cancelled')
      assert.equal(existsSync(tTokPath), false, '事务真实提交后磁盘 Worker Token 必须清理')
      const progressAfterCommit = await fetch(`http://127.0.0.1:${wtPort}/mcp/worker`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${rawWorkerToken}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'sa_worker_progress', arguments: { checkpoint: '提交后令牌应失效' } },
        }),
      })
      assert.equal(progressAfterCommit.status, 401, '事务真实提交后内存 Worker Token 必须失效')
    } finally {
      await server.stop()
    }
    writeFeaturesSettings(homeDir, ['codexSurface', 'agyCliSurface'])
  })
})

test('P0.2-5 Router 与 Worker 按宿主对齐临时/隔离目录及用户显式删除授权指令', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'home')
    const paths = resolvePaths({ homeDir })
    const workspace = join(dir, 'repo')
    mkdirSync(workspace, { recursive: true })

    const server = new CoordinatorServer({
      paths,
      settings: makeMemorySettings(),
      adapters: makeMemoryAdapters(),
      port: 0,
      watchdogIntervalMs: null,
      gitShaOverride: 'sha-directive',
      residentRouterHandler: async () => ({ reply: '已收到' }),
    })
    await server.start()
    try {
      const policy = server.domain.setAutoRoutePolicy({ defaultMode: 'auto-route', resetSurfaces: true })
      saveAutoRoutePolicyFile(paths.autoRoutePolicyPath, policy)

      const agyHookOut = await runHook({
        host: 'agy',
        event: 'PreInvocation',
        homeDir,
        payload: {
          conversationId: 'agy-router-dir',
          invocationNum: 0,
          workspacePaths: [workspace],
          lastUserInput: '请帮我整理临时产物',
        },
      })
      assert.equal(agyHookOut.terminationBehavior, 'terminate')
      assert.ok(String((agyHookOut.injectSteps as Array<{ errorMessage?: { userMessage?: string }; systemMessage?: { metadata?: { user_markdown?: string } } }> | undefined)?.[0]?.errorMessage?.userMessage ?? (agyHookOut.injectSteps as Array<{ systemMessage?: { metadata?: { user_markdown?: string } } }> | undefined)?.[0]?.systemMessage?.metadata?.user_markdown ?? '').includes('已收到'))

      const agyRouterPrompt = buildResidentRouterPrompt({
        envelope: { kind: 'window', surface: 'agy-app', clientSessionId: 'agy-router-dir', workspace, workspaces: [workspace] },
        items: [{ triggerId: 'trg-agy', text: '请帮我整理临时产物' }],
        snapshot: { activeTickets: [], recentTerminalTickets: [], pendingAttentions: [] },
      })
      assert.ok(agyRouterPrompt.includes('.gemini/tmp/<ticketId>/'))
      assert.ok(agyRouterPrompt.includes('.gemini/quarantine/'))
      assert.equal(agyRouterPrompt.includes('.codex/tmp/<ticketId>/'), false)
      assert.ok(agyRouterPrompt.includes('无需重复发起 sa_worker_attention 反问'))
      assert.ok(agyRouterPrompt.includes('admin/'))
      assert.ok(agyRouterPrompt.includes('backups/'))

      const codexRouterPrompt = buildResidentRouterPrompt({
        envelope: { kind: 'window', surface: 'codex-cli', clientSessionId: 'codex-router-dir', workspace, workspaces: [workspace] },
        items: [{ triggerId: 'trg-codex', text: '请帮我整理临时产物' }],
        snapshot: { activeTickets: [], recentTerminalTickets: [], pendingAttentions: [] },
      })
      assert.ok(codexRouterPrompt.includes('.codex/tmp/<ticketId>/'))
      assert.ok(codexRouterPrompt.includes('.codex/quarantine/'))
      assert.equal(codexRouterPrompt.includes('.gemini/tmp/<ticketId>/'), false)
      assert.ok(codexRouterPrompt.includes('无需重复发起 sa_worker_attention 反问'))
      assert.ok(codexRouterPrompt.includes('admin/'))
      assert.ok(codexRouterPrompt.includes('backups/'))

      const codexHookOut = await runHook({
        host: 'codex',
        event: 'UserPromptSubmit',
        homeDir,
        payload: {
          session_id: 'codex-router-dir',
          cwd: workspace,
          prompt: '请帮我整理临时产物',
        },
      })
      assert.equal(codexHookOut.decision, 'block')
      assert.ok(String(codexHookOut.reason ?? '').includes('已收到'))

      const domain = new Domain({ dbPath: ':memory:', settings: makeMemorySettings() })
      try {
        domain.submit({
          opId: 'worker-agy-dir',
          workspace,
          message: 'AGY 宿主指令检查',
          channel: { surface: 'agy-cli', clientSessionId: 'win-a' },
          tasks: [{ title: 'AGY 工单', instructions: '清理指定旧草稿', mode: 'live_read', role: 'worker' }],
        })
        domain.submit({
          opId: 'worker-codex-dir',
          workspace,
          message: 'Codex 宿主指令检查',
          channel: { surface: 'codex-cli', clientSessionId: 'win-c' },
          tasks: [{ title: 'Codex 工单', instructions: '清理指定旧草稿', mode: 'live_read', role: 'worker' }],
        })
        const agyPlan = domain.beginLaunch('T-01')!
        const codexPlan = domain.beginLaunch('T-02')!
        assert.ok(agyPlan.ctx.instructions.includes('.gemini/tmp/T-01/'))
        assert.ok(agyPlan.ctx.instructions.includes('.gemini/quarantine/'))
        assert.equal(agyPlan.ctx.instructions.includes('.codex/tmp/T-01/'), false)
        assert.equal(agyPlan.ctx.instructions.includes('.codex/quarantine/'), false)
        assert.ok(agyPlan.ctx.instructions.includes('无需重复发起 sa_worker_attention 反问'))
        assert.ok(agyPlan.ctx.instructions.includes('严禁递归永久删除'))

        assert.ok(codexPlan.ctx.instructions.includes('.codex/tmp/T-02/'))
        assert.ok(codexPlan.ctx.instructions.includes('.codex/quarantine/'))
        assert.equal(codexPlan.ctx.instructions.includes('.gemini/tmp/T-02/'), false)
        assert.equal(codexPlan.ctx.instructions.includes('.gemini/quarantine/'), false)
        assert.ok(codexPlan.ctx.instructions.includes('无需重复发起 sa_worker_attention 反问'))
        assert.ok(codexPlan.ctx.instructions.includes('严禁递归永久删除'))
      } finally {
        domain.close()
      }
    } finally {
      await server.stop()
    }
    writeFeaturesSettings(homeDir, ['codexSurface', 'agyCliSurface'])
  })
})

test('P0.2-6 越界 PID 三态、纯只读 policy status、跨重启错误唯一有序与端到端真实备份恢复闭环', async () => {
  await withTempDir(async dir => {
    const emptyReadOnlyHome = join(dir, 'nonexistent-readonly-home')
    const agyEndpointEnv = {
      ...process.env,
      ANTIGRAVITY_LS_ADDRESS: 'http://127.0.0.1:43998',
      ANTIGRAVITY_CSRF_TOKEN: 'test-csrf',
    }
    const emptyStatusOut = await execFile(
      TRUSTED_NODE,
      [CLI_SCRIPT, 'policy', 'status', '--home', emptyReadOnlyHome],
      { encoding: 'utf8', env: agyEndpointEnv },
    )
    const emptyStatusJson = JSON.parse(emptyStatusOut.stdout) as {
      offline?: boolean
      daemonState?: string
      policy: { defaultMode: string }
    }
    assert.equal(emptyStatusJson.offline, true)
    assert.equal(emptyStatusJson.daemonState, 'confirmed_offline')
    assert.equal(emptyStatusJson.policy.defaultMode, 'passthrough')
    assert.equal(existsSync(emptyReadOnlyHome), false, '无策略文件无库时 policy status 严禁创建目录、数据库或持久化文件')

    const barePolicyOut = await execFile(
      TRUSTED_NODE,
      [CLI_SCRIPT, 'policy', '--home', emptyReadOnlyHome],
      { encoding: 'utf8', env: agyEndpointEnv },
    )
    const barePolicyJson = JSON.parse(barePolicyOut.stdout) as { offline?: boolean; daemonState?: string }
    assert.equal(barePolicyJson.offline, true)
    assert.equal(barePolicyJson.daemonState, 'confirmed_offline')
    assert.equal(existsSync(emptyReadOnlyHome), false, '无策略文件无库时 policy 严禁产生任何文件系统变化')

    const dbOnlyHome = join(dir, 'db-only-readonly-home')
    const dbOnlyPaths = resolvePaths({ homeDir: dbOnlyHome })
    ensurePaths(dbOnlyPaths)
    const seedDbDomain = new Domain({ dbPath: dbOnlyPaths.dbPath })
    try {
      seedDbDomain.setAutoRoutePolicy({ defaultMode: 'auto-route' })
    } finally {
      seedDbDomain.close()
    }
    const dbOnlyBefore = readdirSync(dbOnlyHome).sort()
    assert.equal(dbOnlyBefore.includes('state.sqlite-wal'), false)
    assert.equal(dbOnlyBefore.includes('state.sqlite-shm'), false)
    const dbOnlyStatusOut = await execFile(
      TRUSTED_NODE,
      [CLI_SCRIPT, 'policy', 'status', '--home', dbOnlyHome],
      { encoding: 'utf8' },
    )
    const dbOnlyStatusJson = JSON.parse(dbOnlyStatusOut.stdout) as { policy: { defaultMode: string }; offline?: boolean }
    assert.equal(dbOnlyStatusJson.offline, true)
    assert.equal(dbOnlyStatusJson.policy.defaultMode, 'auto-route')
    assert.deepEqual(readdirSync(dbOnlyHome).sort(), dbOnlyBefore, '只读查询已关闭 SQLite 严禁生成 WAL/SHM 副产品')

    const pidHome = join(dir, 'pid-guard-home')
    mkdirSync(pidHome, { recursive: true })
    writeFeaturesSettings(pidHome, ['codexSurface', 'agyCliSurface'])
    const pidPaths = resolvePaths({ homeDir: pidHome })
    const pidWorkspace = join(dir, 'pid-repo')
    mkdirSync(pidWorkspace, { recursive: true })
    for (const invalidPid of [5_000_000_000, -1, 0, true] as unknown[]) {
      writeFileSync(pidPaths.daemonInfoPath, JSON.stringify({ pid: invalidPid, port: 43123 }), { mode: 0o600 })
      const filesBefore = readdirSync(pidHome).sort()
      const statusOut = await execFile(
        TRUSTED_NODE,
        [CLI_SCRIPT, 'policy', 'status', '--home', pidHome],
        { encoding: 'utf8' },
      )
      const statusJson = JSON.parse(statusOut.stdout) as {
        offline?: boolean
        unknown?: boolean
        daemonState?: string
        daemonReason?: string
      }
      assert.equal(statusJson.offline, false, `非法 PID ${String(invalidPid)} 下 policy status 不得标记 offline: true`)
      assert.equal(statusJson.unknown, true)
      assert.equal(statusJson.daemonState, 'unknown')
      assert.ok(statusJson.daemonReason && statusJson.daemonReason.length > 0)
      assert.deepEqual(readdirSync(pidHome).sort(), filesBefore, `非法 PID ${String(invalidPid)} 下只读 policy status 必须保持文件系统零变化`)

      for (const mutArgs of [
        [CLI_SCRIPT, 'backup', '--home', pidHome, '--reason', 'invalid-pid-check'],
        [CLI_SCRIPT, 'on', '--home', pidHome],
        [CLI_SCRIPT, 'off', '--home', pidHome],
        [CLI_SCRIPT, 'policy', 'set', 'passthrough', '--home', pidHome],
        [CLI_SCRIPT, 'cancel', 'T-99', '--confirm-no-active-execution', '--assignment', 'asgn-x', '--home', pidHome],
      ]) {
        await assert.rejects(() => execFile(TRUSTED_NODE, mutArgs, { encoding: 'utf8' }), /pid 无效|禁止/)
      }
      for (const slashCmd of ['/sa on', '/sa off']) {
        const codexHookRes = await runHook({
          host: 'codex',
          event: 'UserPromptSubmit',
          homeDir: pidHome,
          payload: { session_id: `invalid-pid-codex-${String(invalidPid)}`, cwd: pidWorkspace, prompt: slashCmd },
        })
        const codexCtx = String(codexHookRes.reason ?? '')
        assert.match(codexCtx, /状态未知/)
        assert.match(codexCtx, /已中止离线策略改写/)

        const agyHookRes = await runHook({
          host: 'agy',
          event: 'PreInvocation',
          homeDir: pidHome,
          payload: { conversationId: `invalid-pid-agy-${String(invalidPid)}`, invocationNum: 0, workspacePaths: [pidWorkspace], lastUserInput: slashCmd },
        })
        const agyCtx = String((agyHookRes.injectSteps as Array<{ errorMessage?: { userMessage?: string }; systemMessage?: { metadata?: { user_markdown?: string } } }> | undefined)?.[0]?.errorMessage?.userMessage ?? (agyHookRes.injectSteps as Array<{ systemMessage?: { metadata?: { user_markdown?: string } } }> | undefined)?.[0]?.systemMessage?.metadata?.user_markdown ?? '')
        assert.match(agyCtx, /状态未知/)
        assert.match(agyCtx, /已中止离线策略改写/)
      }
      assert.deepEqual(readdirSync(pidHome).sort(), filesBefore, `非法 PID ${String(invalidPid)} 下任何离线写入或备份均不得落盘`)
    }

    const errDbPath = join(dir, 'after-commit-restart.sqlite')
    let clockSeq = Date.parse('2026-12-19T05:00:00.000Z')
    const nextIso = () => new Date(++clockSeq).toISOString()
    const store1 = new Store(errDbPath, nextIso)
    try {
      store1.onAfterCommit(() => { throw new Error('run1-err-a') })
      store1.atomic(() => {
        store1.onAfterCommit(() => { throw new Error('run1-err-b') })
      })
    } finally {
      store1.db.close()
    }
    const store2 = new Store(errDbPath, nextIso)
    try {
      store2.onAfterCommit(() => { throw new Error('run2-err-a') })
      store2.atomic(() => {
        store2.onAfterCommit(() => { throw new Error('run2-err-b') })
      })
      const errors = store2.listAfterCommitErrors()
      assert.equal(errors.length, 4, '跨重启提交后错误记录不得互相覆写')
      assert.equal(new Set(errors.map(e => e.id)).size, 4, '跨重启错误记录 ID 必须全局唯一')
      assert.deepEqual(
        errors.map(e => e.message),
        ['run1-err-a', 'run1-err-b', 'run2-err-a', 'run2-err-b'],
        'listAfterCommitErrors 必须按时间与编号稳定升序返回',
      )
    } finally {
      store2.db.close()
    }

    const restoreHome = join(dir, 'restore-home')
    const restorePaths = resolvePaths({ homeDir: restoreHome })
    const restoreWorkspaceRaw = join(dir, 'restore-workspace')
    mkdirSync(restoreWorkspaceRaw, { recursive: true })
    const restoreWorkspace = realpathSync(restoreWorkspaceRaw)
    const agyHooksPath = join(dir, 'restore-hooks', 'agy-hooks.json')
    const codexHooksPath = join(dir, 'restore-hooks', 'codex-hooks.json')
    mkdirSync(join(dir, 'restore-hooks'), { recursive: true })
    writeFileSync(agyHooksPath, JSON.stringify({ 'safety-guard': { PreToolUse: [] } }, null, 2), 'utf8')
    writeFileSync(codexHooksPath, JSON.stringify({ hooks: {} }, null, 2), 'utf8')

    const sharedAdapter = new InMemoryExecutorAdapter()
    const server1 = new CoordinatorServer({
      paths: restorePaths,
      settings: makeMemorySettings(),
      adapters: makeMemoryAdapters(sharedAdapter),
      port: 0,
      watchdogIntervalMs: null,
      gitShaOverride: 'sha-restore-v1',
    })
    const port1 = await server1.start()
    let backupId = ''
    let originalPolicyRaw = ''
    let originalAgyHooksRaw = ''
    let originalCodexHooksRaw = ''
    let t2BeforeAsgn = ''
    let t2BeforeGen = 0
    let pendingOutboxIdBefore = ''
    let spawnCountAtBackup = 0
    let deliverCountAtBackup = 0

    try {
      const p1 = await fetch(`http://127.0.0.1:${port1}/policy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${server1.authToken}` },
        body: JSON.stringify({ defaultMode: 'passthrough', resetSurfaces: true }),
      })
      assert.equal(p1.status, 200)
      const p2 = await fetch(`http://127.0.0.1:${port1}/policy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${server1.authToken}` },
        body: JSON.stringify({ surface: 'agy-cli', mode: 'auto-route' }),
      })
      assert.equal(p2.status, 200)
      const p3 = await fetch(`http://127.0.0.1:${port1}/policy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${server1.authToken}` },
        body: JSON.stringify({ surface: 'codex-cli', mode: 'auto-route' }),
      })
      assert.equal(p3.status, 200)

      await execFile(
        TRUSTED_NODE,
        [CLI_SCRIPT, 'install-hooks', '--home', restoreHome, '--agy-hooks', agyHooksPath, '--codex-hooks', codexHooksPath],
        { encoding: 'utf8' },
      )

      server1.domain.submit({
        opId: 'restore-seed-completed',
        workspace: restoreWorkspace,
        message: '已完工且保留未消费回执',
        channel: { surface: 'agy-cli', clientSessionId: 'win-restore-1' },
        tasks: [{ title: '完工待收回执单', instructions: '只读核查', mode: 'live_read', role: 'worker' }],
      })
      await server1.domain.dispatchTick(makeMemoryAdapters(sharedAdapter))
      const t1Run = server1.domain.get('T-01')!
      sharedAdapter.markExited(t1Run.assignmentId!)
      const t1Done = await server1.domain.verifyAndComplete('T-01', {
        assignmentId: t1Run.assignmentId!,
        generation: t1Run.generation,
        requirementsVersion: t1Run.requirementsVersion,
        summary: 'T-01 真实完工报告，等待原窗查收',
        accepted: true,
      }, makeMemoryAdapters(sharedAdapter))
      assert.equal(t1Done.status, 'completed')

      server1.domain.submit({
        opId: 'restore-seed-active-and-queued',
        workspace: restoreWorkspace,
        message: '活跃写单持锁并阻塞排队写单',
        channel: { surface: 'codex-cli', clientSessionId: 'win-restore-2' },
        tasks: [
          { title: '运行中持锁写单', instructions: '持主目录写租约', mode: 'write', role: 'worker', gitDeliveryMode: 'local_only' },
          { title: '排队等待写单', instructions: '等待前序写租约释放', mode: 'write', role: 'worker', gitDeliveryMode: 'local_only' },
        ],
      })
      await server1.domain.dispatchTick(makeMemoryAdapters(sharedAdapter))
      server1.domain.follow({ opId: 'restore-follow-t2', id: 'T-02', text: '追加一次热投递核验输入' })
      await server1.domain.dispatchTick(makeMemoryAdapters(sharedAdapter))
      const t2Running = server1.domain.get('T-02')!
      const t3Queued = server1.domain.get('T-03')!
      assert.equal(t2Running.status, 'running')
      assert.equal(t3Queued.status, 'queued', '非 Git 目录同仓排他写租约应阻塞后续写单 T-03')
      t2BeforeAsgn = t2Running.assignmentId!
      t2BeforeGen = t2Running.generation
      const leasesBefore = server1.domain.store.listLeases()
      assert.equal(leasesBefore.length, 1)
      assert.equal(leasesBefore[0]!.ticketId, 'T-02')
      assert.equal(leasesBefore[0]!.workspaceDir, restoreWorkspace)
      const pendingOutboxBefore = server1.domain.store.listOutbox('pending').filter(
        o => o.kind === 'reply' && o.text.includes('T-01 真实完工报告'),
      )
      assert.equal(pendingOutboxBefore.length, 1)
      pendingOutboxIdBefore = pendingOutboxBefore[0]!.id
      spawnCountAtBackup = sharedAdapter.spawnCount
      deliverCountAtBackup = sharedAdapter.deliverCount
      assert.equal(spawnCountAtBackup, 2)
      assert.equal(deliverCountAtBackup, 1)

      originalPolicyRaw = readFileSync(restorePaths.autoRoutePolicyPath, 'utf8')
      originalAgyHooksRaw = readFileSync(agyHooksPath, 'utf8')
      originalCodexHooksRaw = readFileSync(codexHooksPath, 'utf8')

      const realHookBackupOut = await execFile(
        TRUSTED_NODE,
        [CLI_SCRIPT, 'install-hooks', '--home', restoreHome, '--agy-hooks', agyHooksPath, '--codex-hooks', codexHooksPath],
        { encoding: 'utf8' },
      )
      const realHookBackup = JSON.parse(realHookBackupOut.stdout) as {
        backup?: { ok: boolean; backupId: string; integrityCheck: string; files: string[] }
      }
      assert.equal(realHookBackup.backup?.ok, true)
      assert.equal(realHookBackup.backup?.integrityCheck, 'ok')
      backupId = realHookBackup.backup!.backupId
      assert.deepEqual(
        [...realHookBackup.backup!.files].sort(),
        ['agy-hooks.json', 'auto-route-policy.json', 'codex-hooks.json', 'state.sqlite'],
      )

      const walCrashHome = join(dir, 'wal-crash-restore-home')
      const walCrashPaths = resolvePaths({ homeDir: walCrashHome })
      ensurePaths(walCrashPaths)
      copyFileSync(restorePaths.dbPath, walCrashPaths.dbPath)
      assert.equal(existsSync(`${restorePaths.dbPath}-wal`), true, '在线库应存在未合并 WAL 残留供离线 WAL 备份验收')
      copyFileSync(`${restorePaths.dbPath}-wal`, `${walCrashPaths.dbPath}-wal`)
      copyFileSync(restorePaths.autoRoutePolicyPath, walCrashPaths.autoRoutePolicyPath)
      const walOfflineBackupOut = await execFile(
        TRUSTED_NODE,
        [CLI_SCRIPT, 'backup', '--home', walCrashHome, '--reason', 'wal-crash-snapshot'],
        { encoding: 'utf8' },
      )
      const walOfflineBackup = JSON.parse(walOfflineBackupOut.stdout) as { ok: boolean; backupId: string; integrityCheck: string }
      assert.equal(walOfflineBackup.ok, true)
      assert.equal(walOfflineBackup.integrityCheck, 'ok')
      writeFileSync(walCrashPaths.dbPath, 'CORRUPTED-WAL-CRASH-DB', 'utf8')
      writeFileSync(`${walCrashPaths.dbPath}-wal`, 'CORRUPTED-WAL-BYTES', 'utf8')
      rmSync(`${walCrashPaths.dbPath}-wal`, { force: true })
      rmSync(`${walCrashPaths.dbPath}-shm`, { force: true })
      copyFileSync(join(walCrashPaths.backupsDir, walOfflineBackup.backupId, 'state.sqlite'), walCrashPaths.dbPath)
      assert.equal(verifySqliteIntegrity(walCrashPaths.dbPath), 'ok')
      const walRestoredRo = new DatabaseSync(walCrashPaths.dbPath, { readOnly: true })
      try {
        const walTickets = walRestoredRo.prepare('SELECT id, status FROM sa_ticket_index ORDER BY seq ASC').all() as Array<{ id: string; status: string }>
        assert.deepEqual(walTickets.map(r => ({ ...r })), [
          { id: 'T-01', status: 'completed' },
          { id: 'T-02', status: 'running' },
          { id: 'T-03', status: 'queued' },
        ])
      } finally {
        walRestoredRo.close()
      }

      const coldAdapter = new InMemoryExecutorAdapter()
      const walServer = new CoordinatorServer({
        paths: walCrashPaths,
        settings: makeMemorySettings(),
        adapters: makeMemoryAdapters(coldAdapter),
        port: 0,
        watchdogIntervalMs: null,
        gitShaOverride: 'sha-restore-v1',
      })
      await walServer.start()
      try {
        await walServer.domain.reconcileStartup(makeMemoryAdapters(coldAdapter))
        await walServer.domain.dispatchTick(makeMemoryAdapters(coldAdapter))
        assert.equal(walServer.domain.get('T-01')?.status, 'completed')
        assert.equal(walServer.domain.get('T-02')?.status, 'running', 'WAL 恢复后已确权的 running 工单应保持合法运行态与原代次')
        assert.equal(walServer.domain.get('T-02')?.assignmentId, t2BeforeAsgn)
        assert.equal(walServer.domain.get('T-02')?.generation, t2BeforeGen)
        assert.equal(walServer.domain.get('T-03')?.status, 'queued', 'WAL 恢复保留 T-02 写租约，排队写单 T-03 不得提前抢占')
        assert.equal(walServer.domain.store.listLeases().length, 1)
        assert.equal(walServer.domain.store.listLeases()[0]!.ticketId, 'T-02')
        assert.equal(walServer.domain.store.listLeases()[0]!.assignmentId, t2BeforeAsgn)
        assert.equal(coldAdapter.spawnCount, 0, 'WAL 恢复重启不得重复派发工单')
        assert.equal(coldAdapter.deliverCount, 0, 'WAL 恢复重启不得重复交付历史输入')
        const walOutbox = walServer.domain.store.listOutbox('pending').filter(o => o.id === pendingOutboxIdBefore)
        assert.equal(walOutbox.length, 1, 'WAL 恢复重启不得误消费原待收回执')
      } finally {
        await walServer.stop()
      }
    } finally {
      await server1.stop()
    }

    writeFileSync(restorePaths.dbPath, 'CORRUPTED-PRIMARY-SQLITE', 'utf8')
    writeFileSync(`${restorePaths.dbPath}-wal`, 'STALE-CORRUPT-WAL', 'utf8')
    writeFileSync(`${restorePaths.dbPath}-shm`, 'STALE-CORRUPT-SHM', 'utf8')
    writeFileSync(restorePaths.autoRoutePolicyPath, '{"broken":true}\n', 'utf8')
    writeFileSync(agyHooksPath, 'BROKEN-AGY-HOOKS', 'utf8')
    writeFileSync(codexHooksPath, 'BROKEN-CODEX-HOOKS', 'utf8')

    const backupDir = join(restorePaths.backupsDir, backupId)
    assert.equal(verifySqliteIntegrity(join(backupDir, 'state.sqlite')), 'ok')
    rmSync(`${restorePaths.dbPath}-wal`, { force: true })
    rmSync(`${restorePaths.dbPath}-shm`, { force: true })
    copyFileSync(join(backupDir, 'state.sqlite'), restorePaths.dbPath)
    copyFileSync(join(backupDir, 'auto-route-policy.json'), restorePaths.autoRoutePolicyPath)
    copyFileSync(join(backupDir, 'agy-hooks.json'), agyHooksPath)
    copyFileSync(join(backupDir, 'codex-hooks.json'), codexHooksPath)

    assert.equal(verifySqliteIntegrity(restorePaths.dbPath), 'ok')
    assert.equal(readFileSync(restorePaths.autoRoutePolicyPath, 'utf8'), originalPolicyRaw)
    assert.equal(readFileSync(agyHooksPath, 'utf8'), originalAgyHooksRaw)
    assert.equal(readFileSync(codexHooksPath, 'utf8'), originalCodexHooksRaw)
    const preBootRo = new DatabaseSync(restorePaths.dbPath, { readOnly: true })
    try {
      const preTickets = preBootRo.prepare('SELECT id, status, active_assignment_id, active_generation FROM sa_ticket_index ORDER BY seq ASC').all() as Array<{
        id: string
        status: string
        active_assignment_id: string | null
        active_generation: number
      }>
      assert.deepEqual(preTickets.map(r => [r.id, r.status]), [
        ['T-01', 'completed'],
        ['T-02', 'running'],
        ['T-03', 'queued'],
      ])
      assert.equal(preTickets[1]!.active_assignment_id, t2BeforeAsgn)
      assert.equal(preTickets[1]!.active_generation, t2BeforeGen)
      const preLeases = preBootRo.prepare('SELECT ticket_id, assignment_id, mode FROM sa_lease').all() as Array<{
        ticket_id: string
        assignment_id: string
        mode: string
      }>
      assert.deepEqual(preLeases.map(r => ({ ...r })), [{ ticket_id: 'T-02', assignment_id: t2BeforeAsgn, mode: 'write' }])
      const preOutbox = preBootRo.prepare('SELECT id, status FROM sa_outbox WHERE id = ?').all(pendingOutboxIdBefore) as Array<{
        id: string
        status: string
      }>
      assert.deepEqual(preOutbox.map(r => ({ ...r })), [{ id: pendingOutboxIdBefore, status: 'pending' }])
    } finally {
      preBootRo.close()
    }

    const server2 = new CoordinatorServer({
      paths: restorePaths,
      settings: makeMemorySettings(),
      adapters: makeMemoryAdapters(sharedAdapter),
      port: 0,
      watchdogIntervalMs: null,
      gitShaOverride: 'sha-restore-v1',
    })
    await server2.start()
    try {
      await server2.domain.reconcileStartup(makeMemoryAdapters(sharedAdapter))
      await server2.domain.dispatchTick(makeMemoryAdapters(sharedAdapter))

      assert.equal(server2.domain.get('T-01')?.status, 'completed')
      assert.equal(server2.domain.get('T-02')?.status, 'running')
      assert.equal(server2.domain.get('T-02')?.assignmentId, t2BeforeAsgn)
      assert.equal(server2.domain.get('T-02')?.generation, t2BeforeGen)
      assert.equal(server2.domain.get('T-03')?.status, 'queued', 'T-02 租约未被误释放，排队写单 T-03 不得并发抢占')

      const leasesAfter = server2.domain.store.listLeases()
      assert.equal(leasesAfter.length, 1)
      assert.equal(leasesAfter[0]!.ticketId, 'T-02')
      assert.equal(leasesAfter[0]!.assignmentId, t2BeforeAsgn)

      const pendingOutboxAfter = server2.domain.store.listOutbox('pending').filter(
        o => o.kind === 'reply' && o.text.includes('T-01 真实完工报告'),
      )
      assert.equal(pendingOutboxAfter.length, 1, '恢复重启后原待收回执不得被误消费或重复入队')
      assert.equal(pendingOutboxAfter[0]!.id, pendingOutboxIdBefore)

      assert.equal(sharedAdapter.spawnCount, spawnCountAtBackup, '恢复重启后活跃工单与被阻塞写单不得重复派发')
      assert.equal(sharedAdapter.deliverCount, deliverCountAtBackup, '恢复重启后不得重复交付输入')

      const restoredPolicy = server2.domain.getAutoRoutePolicy()
      assert.equal(restoredPolicy.defaultMode, 'passthrough')
      assert.equal(restoredPolicy.surfaces['agy-cli'], 'auto-route')
      assert.equal(restoredPolicy.surfaces['codex-cli'], 'auto-route')
      assert.equal(readFileSync(agyHooksPath, 'utf8'), originalAgyHooksRaw)
      assert.equal(readFileSync(codexHooksPath, 'utf8'), originalCodexHooksRaw)
    } finally {
      await server2.stop()
    }
  })
})
