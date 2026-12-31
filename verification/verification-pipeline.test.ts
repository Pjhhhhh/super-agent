import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { withFeatures, writeFeaturesSettings } from './test-features.ts'
import { CodexAppServerAdapter } from '../src/adapters/codex-app-server.ts'
import { drainCanaryOutboxViaInbox, inspectDoctorDiagnostics, runCanarySuite } from '../src/canary.ts'
import type { HostWorkerAdapter, LaunchContext, RoleModel, WorkerHandle } from '../src/contracts.ts'
import { deployRelease, rollbackRelease } from '../src/deploy.ts'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { ensureIsolatedAgyGeminiDir, ensureIsolatedAgyWorkerGeminiDir } from '../src/adapters/agy-host.ts'
import { resolvePaths } from '../src/paths.ts'
import { generateLedgerReport } from '../src/report.ts'
import { buildCodexSensitiveFilesystemMap, canonicalizePath } from '../src/workspace-guard.ts'
import { InMemoryExecutorAdapter } from './in-memory-adapter.ts'

const REPO_ROOT = resolve(import.meta.dirname, '..')

function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'sa-verify-pipeline-'))
  return run(dir).finally(() => rmSync(dir, { recursive: true, force: true }))
}

function initGitRepo(repoDir: string, message: string): void {
  mkdirSync(repoDir, { recursive: true })
  const git = (...args: string[]) => execFileSync('git', ['-C', repoDir, ...args], { stdio: 'pipe' })
  git('init', '-b', 'main')
  writeFileSync(join(repoDir, 'README.md'), `${message}\n`, 'utf8')
  git('add', 'README.md')
  git('-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', 'commit', '-m', message)
}

function writeFakeTranscript(homeDir: string, assignmentId: string, generation: number, sessionId: string, lines: readonly string[]): string {
  const dir = join(homeDir, 'agy-gemini-workers', `${assignmentId}-g${generation}`, 'antigravity-cli', 'brain', sessionId, '.system_generated', 'logs')
  mkdirSync(dir, { recursive: true })
  const filePath = join(dir, 'transcript.jsonl')
  writeFileSync(filePath, `${lines.join('\n')}\n`, 'utf8')
  return filePath
}

test('canary rejects completed tickets whose transcript contains PTY errors', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'home')
    const paths = resolvePaths({ homeDir })
    const adapter = new InMemoryExecutorAdapter()
    const server = new CoordinatorServer({
      paths,
      port: 0,
      settings: withFeatures(['canaryGate', 'codexSurface']),
      watchdogIntervalMs: null,
      notificationsEnabled: false,
      adapters: { memory: adapter },
    })
    await server.start()
    try {
      const done = new Set<string>()
      const pump = setInterval(() => {
        void (async () => {
          await server.runDispatchTick()
          for (const t of server.domain.list({ all: true })) {
            if (t.status === 'running' && t.assignmentId && !done.has(t.id) && !t.title.includes('control')) {
              done.add(t.id)
              const handle = server.domain.store.getWorkerHandle(t.assignmentId)
              if (t.title.includes('read') && handle) {
                writeFakeTranscript(homeDir, t.assignmentId, t.generation, handle.hostSessionId, [
                  JSON.stringify({ type: 'tool_result', content: 'Command failed to run: failed to create PTY: operation not permitted' }),
                ])
              }
              adapter.markExited(t.assignmentId)
              await server.domain.verifyAndComplete(t.id, {
                assignmentId: t.assignmentId,
                generation: t.generation,
                requirementsVersion: 1,
                summary: 'ok',
                accepted: true,
              }, { memory: adapter })
            }
          }
        })()
      }, 25)
      try {
        const res = await runCanarySuite({
          homeDir,
          surface: 'agy-cli',
          sandboxRoot: dir,
          timeoutMs: 10_000,
          pollIntervalMs: 25,
          verifyRealExecution: true,
          caller: {
            async callTool(toolName, args, surface, sessionId, workspace) {
              if (toolName === 'sa_submit') {
                const tasks = args.tasks as Array<{ title: string; instructions: string; mode: 'live_read' | 'write'; role: 'worker' }>
                const submitted = server.domain.submit({
                  opId: `op-${Date.now()}-${Math.random()}`,
                  workspace,
                  message: String(args.message ?? ''),
                  channel: { surface, clientSessionId: sessionId },
                  tasks,
                })
                return { ticketIds: submitted.map(t => t.id), tickets: submitted }
              }
              if (toolName === 'sa_status') {
                return { tickets: server.domain.list({ workspace, surface, includeArchived: true }) }
              }
              if (toolName === 'sa_control') {
                return server.domain.control({
                  opId: `ctrl-${Date.now()}-${Math.random()}`,
                  id: String(args.id),
                  action: String(args.action) as 'pause' | 'cancel' | 'resume',
                }) as unknown as Record<string, unknown>
              }
              throw new Error(`unexpected tool: ${toolName}`)
            },
          },
        })
        assert.equal(res.ok, false)
        const readCheck = res.checks.find(c => c.id === 'readonly')
        assert.equal(readCheck?.ok, false)
        assert.ok((readCheck?.ptyErrorCount ?? 0) >= 1)
      } finally {
        clearInterval(pump)
      }
    } finally {
      await server.stop()
    }
  })
})

test('canary strict mode requires worktree artifact and invokes drainOutbox', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'home')
    const paths = resolvePaths({ homeDir })
    const adapter = new InMemoryExecutorAdapter()
    const server = new CoordinatorServer({
      paths,
      port: 0,
      settings: withFeatures(['canaryGate', 'codexSurface']),
      watchdogIntervalMs: null,
      notificationsEnabled: false,
      adapters: { memory: adapter },
    })
    await server.start()
    try {
      let writeArtifact = false
      const runOnce = async () => {
        const done = new Set<string>()
        const pump = setInterval(() => {
          void (async () => {
            await server.runDispatchTick()
            for (const t of server.domain.list({ all: true })) {
              const dk = `${t.id}:${t.generation}`
              if (t.status === 'running' && t.assignmentId && !done.has(dk) && !t.title.includes('control')) {
                done.add(dk)
                const handle = server.domain.store.getWorkerHandle(t.assignmentId)
                if (handle) {
                  writeFakeTranscript(homeDir, t.assignmentId, t.generation, handle.hostSessionId, [
                    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'cat CANARY.txt' } }] }),
                  ])
                  if (t.title.includes('write') && writeArtifact) {
                    mkdirSync(handle.workspaceDir, { recursive: true })
                    writeFileSync(join(handle.workspaceDir, 'CANARY_WRITE.txt'), 'canary-write-ok\n', 'utf8')
                    execFileSync('git', ['-C', handle.workspaceDir, 'add', 'CANARY_WRITE.txt'], { stdio: 'pipe' })
                    execFileSync('git', ['-C', handle.workspaceDir, '-c', 'user.email=t@local', '-c', 'user.name=T', 'commit', '-m', 'canary'], { stdio: 'pipe' })
                  }
                }
                adapter.markExited(t.assignmentId)
                await server.domain.verifyAndComplete(t.id, {
                  assignmentId: t.assignmentId,
                  generation: t.generation,
                  requirementsVersion: 1,
                  summary: 'ok',
                  accepted: true,
                }, { memory: adapter })
              }
            }
          })()
        }, 25)
        try {
          return await runCanarySuite({
            homeDir,
            surface: 'agy-cli',
            sandboxRoot: dir,
            timeoutMs: 10_000,
            pollIntervalMs: 25,
            verifyRealExecution: true,
            drainOutbox: async args => {
              const authToken = readFileSync(paths.authTokenPath, 'utf8').trim()
              return drainCanaryOutboxViaInbox({ port: server.port, authToken }, args)
            },
            caller: {
              async callTool(toolName, args, surface, sessionId, workspace) {
                if (toolName === 'sa_submit') {
                  const tasks = args.tasks as Array<{ title: string; instructions: string; mode: 'live_read' | 'write'; role: 'worker' }>
                  const submitted = server.domain.submit({
                    opId: `op-${Date.now()}-${Math.random()}`,
                    workspace,
                    message: String(args.message ?? ''),
                    channel: { surface, clientSessionId: sessionId },
                    tasks,
                  })
                  return { ticketIds: submitted.map(t => t.id), tickets: submitted }
                }
                if (toolName === 'sa_status') {
                  return { tickets: server.domain.list({ workspace, surface, includeArchived: true }) }
                }
                if (toolName === 'sa_control') {
                  return server.domain.control({
                    opId: `ctrl-${Date.now()}-${Math.random()}`,
                    id: String(args.id),
                    action: String(args.action) as 'pause' | 'cancel' | 'resume',
                  }) as unknown as Record<string, unknown>
                }
                throw new Error(`unexpected tool: ${toolName}`)
              },
            },
          })
        } finally {
          clearInterval(pump)
        }
      }

      const missingArtifact = await runOnce()
      assert.equal(missingArtifact.ok, false)
      assert.equal(missingArtifact.checks.find(c => c.id === 'isolated_write')?.writeArtifactVerified, false)
      assert.equal(missingArtifact.outboxDrained, 2)

      writeArtifact = true
      const passed = await runOnce()
      assert.equal(passed.ok, true, JSON.stringify(passed.checks))
      assert.equal(passed.checks.find(c => c.id === 'isolated_write')?.writeArtifactVerified, true)
      assert.equal(passed.checks.find(c => c.id === 'readonly')?.shellExecuted, true)
      assert.equal(passed.outboxDrained, 2)
    } finally {
      await server.stop()
    }
  })
})

test('report excludes canary tickets and their outbox rows by default', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'home')
    const paths = resolvePaths({ homeDir })
    const adapter = new InMemoryExecutorAdapter()
    const server = new CoordinatorServer({
      paths,
      port: 0,
      settings: withFeatures(['canaryGate', 'codexSurface']),
      watchdogIntervalMs: null,
      notificationsEnabled: false,
      adapters: { memory: adapter },
    })
    await server.start()
    try {
      const [realTicket] = server.domain.submit({
        opId: 'real-1',
        workspace: join(dir, 'real-repo'),
        message: 'real user work',
        channel: { surface: 'agy-cli', clientSessionId: 'user-win-1' },
        tasks: [{ title: 'Real', instructions: 'do work', mode: 'live_read', role: 'worker' }],
      })
      const [canaryBySession] = server.domain.submit({
        opId: 'canary-1',
        workspace: join(dir, 'any-repo'),
        message: 'canary by session',
        channel: { surface: 'agy-cli', clientSessionId: 'canary-123' },
        tasks: [{ title: 'Canary 1', instructions: 'probe', mode: 'live_read', role: 'worker' }],
      })
      const [canaryByPath] = server.domain.submit({
        opId: 'canary-2',
        workspace: join(dir, 'sa-canary-xyz', 'repo'),
        message: 'canary by workspace',
        channel: { surface: 'agy-cli', clientSessionId: 'other-session' },
        tasks: [{ title: 'Canary 2', instructions: 'probe', mode: 'live_read', role: 'worker' }],
      })
      await server.runDispatchTick()
      const runningCanary = server.domain.get(canaryBySession!.id)
      assert.equal(runningCanary?.status, 'running')
      assert.ok(runningCanary?.assignmentId)
      adapter.markExited(runningCanary.assignmentId)
      await server.domain.verifyAndComplete(canaryBySession!.id, {
        assignmentId: runningCanary.assignmentId,
        generation: runningCanary.generation,
        requirementsVersion: 1,
        summary: 'canary done',
        accepted: true,
      }, { memory: adapter })
      const canaryCoreRow = server.domain.store.getTicketIndex(canaryBySession!.id)
      assert.ok(canaryCoreRow?.coreId)
      const outboxAfterComplete = server.domain.store.listOutbox()
      assert.ok(outboxAfterComplete.some(row => row.ticketId === canaryCoreRow.coreId))
      server.domain.store.enqueueOutbox({
        id: 'ob-canary-2',
        channel: {
          source: 'local:agy-cli',
          thread: 'other-session',
          address: { surface: 'agy-cli', clientSessionId: 'other-session', workspace: canaryByPath!.workspace },
        },
        kind: 'reply',
        ticketId: canaryByPath!.id,
        text: 'canary outbox 2',
      }, false)
      assert.ok(realTicket)

      const filtered = generateLedgerReport({ dbPath: paths.dbPath, since: 'all' })
      assert.equal(filtered.window.totalTickets, 1)
      assert.equal(filtered.hygiene.excludedCanaryTickets, 2)
      assert.equal(filtered.outbox.pendingCount, 0)

      const included = generateLedgerReport({ dbPath: paths.dbPath, since: 'all', includeCanary: true })
      assert.equal(included.window.totalTickets, 3)
      assert.equal(included.hygiene.excludedCanaryTickets, 0)
      assert.ok(included.outbox.pendingCount >= 2)
    } finally {
      await server.stop()
    }
  })
})

test('deploy and rollback sync host hooks to current symlink when enabled', async () => {
  await withTempDir(async dir => {
    const repoDir = join(dir, 'repo')
    initGitRepo(repoDir, 'v1')
    writeFileSync(join(repoDir, 'v2.txt'), 'v2\n', 'utf8')
    execFileSync('git', ['-C', repoDir, 'add', 'v2.txt'], { stdio: 'pipe' })
    execFileSync('git', ['-C', repoDir, '-c', 'user.email=t@e.invalid', '-c', 'user.name=T', 'commit', '-m', 'v2'], { stdio: 'pipe' })

    const releasesRoot = join(dir, 'releases-root')
    const plistDir = join(dir, 'plists')
    const agyHooksPath = join(dir, 'agy', 'hooks.json')
    const codexHooksPath = join(dir, 'codex', 'hooks.json')
    const paths = resolvePaths({ homeDir: join(dir, 'home') })
    writeFeaturesSettings(paths.homeDir, ['codexSurface'])

    const first = await deployRelease({
      sourceRepoDir: repoDir,
      ref: 'HEAD~1',
      releasesRoot,
      paths,
      plistDir,
      loadLaunchd: false,
      syncHooks: true,
      agyHooksPath,
      codexHooksPath,
      skipChecks: true,
      skipInstall: true,
    })
    assert.equal(first.ok, true)
    assert.equal(first.hooksSynced, true)
    const expectedHook = join(releasesRoot, 'current', 'bin', 'auto-route-hook.mjs')
    assert.ok(existsSync(agyHooksPath))
    assert.ok(existsSync(codexHooksPath))
    assert.ok(readFileSync(agyHooksPath, 'utf8').includes(expectedHook))
    assert.ok(readFileSync(codexHooksPath, 'utf8').includes(expectedHook))

    const second = await deployRelease({
      sourceRepoDir: repoDir,
      ref: 'HEAD',
      releasesRoot,
      paths,
      plistDir,
      loadLaunchd: false,
      syncHooks: true,
      agyHooksPath,
      codexHooksPath,
      skipChecks: true,
      skipInstall: true,
    })
    assert.equal(second.ok, true)
    const rolled = await rollbackRelease({
      releasesRoot,
      paths,
      plistDir,
      loadLaunchd: false,
      syncHooks: true,
      agyHooksPath,
      codexHooksPath,
    })
    assert.equal(rolled.ok, true)
    assert.equal(rolled.hooksSynced, true)
    assert.ok(readFileSync(agyHooksPath, 'utf8').includes(expectedHook))
    assert.ok(readFileSync(codexHooksPath, 'utf8').includes(expectedHook))
  })
})

test('CLI blocks connecting to forbidden official port in isolated mode', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'iso-home')
    mkdirSync(homeDir, { recursive: true })
    writeFileSync(join(homeDir, 'auth.token'), 'test-token-1234567890123456789012\n', { mode: 0o600 })
    writeFileSync(join(homeDir, 'daemon.json'), JSON.stringify({
      pid: process.pid,
      port: 43123,
      socketDir: dir,
      startedAt: new Date().toISOString(),
    }))
    const res = spawnSync(process.execPath, [join(REPO_ROOT, 'bin', 'super-agent.mjs'), 'status', '--home', homeDir], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: {
        ...process.env,
        SA_ISOLATED_TEST: '1',
        SA_FORBID_OFFICIAL_PORT: '43123',
        SUPER_AGENT_HOME: homeDir,
      },
    })
    assert.notEqual(res.status, 0)
    assert.match(`${res.stdout}\n${res.stderr}`, /隔离测试禁止连接正式端口 43123/)
  })
})

test('isolated AGY gemini dirs symlink host oauth token when present', async () => {
  await withTempDir(async dir => {
    const fakeHostHome = join(dir, 'fake-host-home')
    const hostTokenDir = join(fakeHostHome, '.gemini', 'antigravity-cli')
    const hostTokenPath = join(hostTokenDir, 'antigravity-oauth-token')
    mkdirSync(hostTokenDir, { recursive: true })
    writeFileSync(hostTokenPath, '{"token":"fake"}\n', { mode: 0o600 })
    const prevHome = process.env.HOME
    process.env.HOME = fakeHostHome
    try {
      const saHome = join(dir, 'sa-home')
      const sharedGeminiDir = ensureIsolatedAgyGeminiDir(saHome)
      const sharedToken = join(sharedGeminiDir, 'antigravity-cli', 'antigravity-oauth-token')
      assert.equal(lstatSync(sharedToken).isSymbolicLink(), true)
      assert.equal(readlinkSync(sharedToken), hostTokenPath)

      const workerGeminiDir = ensureIsolatedAgyWorkerGeminiDir(saHome, 'asg-oauth-1', 1, null)
      const workerToken = join(workerGeminiDir, 'antigravity-cli', 'antigravity-oauth-token')
      assert.equal(lstatSync(workerToken).isSymbolicLink(), true)
      assert.equal(readlinkSync(workerToken), hostTokenPath)
    } finally {
      if (prevHome === undefined) delete process.env.HOME
      else process.env.HOME = prevHome
    }
  })
})

test('CodexAppServerAdapter defaults useHostSeatbelt to false while preserving sensitive fs map', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'sa-home')
    const authTokenPath = join(homeDir, 'auth.token')
    const adminTokenPath = join(homeDir, 'admin', 'admin.token')
    const workerTokenPath = join(homeDir, 'worker-tokens', 'w1.token')
    const adapter = new CodexAppServerAdapter({
      superAgentHome: homeDir,
      authTokenPath,
      adminTokenPath,
      codexSocketPath: join('/tmp', `sa-c-${process.pid}.sock`),
      autoSpawn: false,
      discoverConfigMcpServers: false,
    })
    assert.equal((adapter as unknown as { useHostSeatbelt: boolean }).useHostSeatbelt, false)
    const fsMap = buildCodexSensitiveFilesystemMap({
      homeDir,
      authTokenPath,
      adminTokenPath,
      workerTokenPath,
      allowReadLogDirs: true,
    })
    assert.equal(fsMap[canonicalizePath(authTokenPath, 'authTokenPath')], 'none')
    assert.equal(fsMap[canonicalizePath(adminTokenPath, 'adminTokenPath')], 'none')
    assert.equal(fsMap[canonicalizePath(workerTokenPath, 'workerTokenPath')], 'read')
    await adapter.close()
  })
})

function writeFakeCodexRollout(codexHomeDir: string, threadId: string, lines: readonly string[]): string {
  const dir = join(codexHomeDir, 'sessions', '2026', '12', '24')
  mkdirSync(dir, { recursive: true })
  const filePath = join(dir, `rollout-2026-12-24-${threadId}.jsonl`)
  writeFileSync(filePath, `${lines.join('\n')}\n`, 'utf8')
  return filePath
}

test('canary resolves Codex rollout transcripts and detects shell execution and PTY errors', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'home')
    const codexHomeDir = join(dir, 'codex-home')
    const paths = resolvePaths({ homeDir })
    const inner = new InMemoryExecutorAdapter()
    const codexAdapter: HostWorkerAdapter = {
      adapter: 'codex-app-server',
      capabilities: inner.capabilities,
      async startAssignment(ctx: LaunchContext, roleModel: RoleModel): Promise<WorkerHandle> {
        const handle = await inner.startAssignment(ctx, roleModel)
        return { ...handle, adapter: 'codex-app-server' }
      },
      deliverInput: (handle, input) => inner.deliverInput(handle, input),
      requestStop: (handle, reason) => inner.requestStop(handle, reason),
      confirmQuiescence: handle => inner.confirmQuiescence(handle),
    }
    const server = new CoordinatorServer({
      paths,
      port: 0,
      settings: withFeatures(['canaryGate', 'codexSurface']),
      watchdogIntervalMs: null,
      notificationsEnabled: false,
      adapters: { 'codex-app-server': codexAdapter, memory: inner },
    })
    await server.start()
    try {
      const runCase = async (injectPtyError: boolean) => {
        const done = new Set<string>()
        const pump = setInterval(() => {
          void (async () => {
            await server.runDispatchTick()
            for (const t of server.domain.list({ all: true })) {
              if (t.status === 'running' && t.assignmentId && !done.has(t.id) && !t.title.includes('control')) {
                done.add(t.id)
                const handle = server.domain.store.getWorkerHandle(t.assignmentId)
                if (handle) {
                  const lines = [
                    JSON.stringify({
                      type: 'response_item',
                      payload: {
                        type: 'custom_tool_call',
                        name: 'exec',
                        input: 'text(await tools.exec_command({cmd:"cat CANARY.txt"}))',
                      },
                    }),
                  ]
                  if (injectPtyError && t.title.includes('read')) {
                    lines.push(JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', output: 'failed to create PTY: operation not permitted' } }))
                  }
                  writeFakeCodexRollout(codexHomeDir, handle.hostSessionId, lines)
                  if (t.title.includes('write')) {
                    mkdirSync(handle.workspaceDir, { recursive: true })
                    writeFileSync(join(handle.workspaceDir, 'CANARY_WRITE.txt'), 'canary-write-ok\n', 'utf8')
                    execFileSync('git', ['-C', handle.workspaceDir, 'add', 'CANARY_WRITE.txt'], { stdio: 'pipe' })
                    execFileSync('git', ['-C', handle.workspaceDir, '-c', 'user.email=t@local', '-c', 'user.name=T', 'commit', '-m', 'canary'], { stdio: 'pipe' })
                  }
                }
                inner.markExited(t.assignmentId)
                await server.domain.verifyAndComplete(t.id, {
                  assignmentId: t.assignmentId,
                  generation: t.generation,
                  requirementsVersion: 1,
                  summary: 'ok',
                  accepted: true,
                }, { 'codex-app-server': codexAdapter, memory: inner })
              }
            }
          })()
        }, 25)
        try {
          return await runCanarySuite({
            homeDir,
            surface: 'codex-cli',
            codexHomeDir,
            sandboxRoot: dir,
            timeoutMs: 10_000,
            pollIntervalMs: 25,
            verifyRealExecution: true,
            caller: {
              async callTool(toolName, args, surface, sessionId, workspace) {
                if (toolName === 'sa_submit') {
                  const tasks = args.tasks as Array<{ title: string; instructions: string; mode: 'live_read' | 'write'; role: 'worker' }>
                  const submitted = server.domain.submit({
                    opId: `op-${Date.now()}-${Math.random()}`,
                    workspace,
                    message: String(args.message ?? ''),
                    channel: { surface, clientSessionId: sessionId },
                    tasks: tasks.map(t => ({ ...t, targetPool: 'codex-cli' })),
                  })
                  return { ticketIds: submitted.map(t => t.id), tickets: submitted }
                }
                if (toolName === 'sa_status') {
                  return { tickets: server.domain.list({ workspace, surface, includeArchived: true }) }
                }
                if (toolName === 'sa_control') {
                  return server.domain.control({
                    opId: `ctrl-${Date.now()}-${Math.random()}`,
                    id: String(args.id),
                    action: String(args.action) as 'pause' | 'cancel' | 'resume',
                  }) as unknown as Record<string, unknown>
                }
                throw new Error(`unexpected tool: ${toolName}`)
              },
            },
          })
        } finally {
          clearInterval(pump)
        }
      }

      const clean = await runCase(false)
      assert.equal(clean.ok, true, JSON.stringify(clean.checks))
      const cleanRead = clean.checks.find(c => c.id === 'readonly')
      assert.ok(cleanRead?.transcriptPath?.includes('rollout-2026-12-24-'))
      assert.equal(cleanRead?.shellExecuted, true)
      assert.equal(cleanRead?.ptyErrorCount, 0)

      const poisoned = await runCase(true)
      assert.equal(poisoned.ok, false)
      const poisonedRead = poisoned.checks.find(c => c.id === 'readonly')
      assert.equal(poisonedRead?.ok, false)
      assert.ok((poisonedRead?.ptyErrorCount ?? 0) >= 1)
    } finally {
      await server.stop()
    }
  })
})

test('doctor diagnostics suppresses MODEL_UNSPECIFIED warning when pools do not use AGY App orchestrator', async () => {
  await withTempDir(async dir => {
    const agyHooksPath = join(dir, 'agy-hooks.json')
    const codexHooksPath = join(dir, 'codex-hooks.json')
    const agyAppConfigPath = join(dir, 'config.json')
    const singleSettingsPath = join(dir, 'single-settings.json')
    const orchSettingsPath = join(dir, 'orch-settings.json')
    writeFileSync(agyAppConfigPath, JSON.stringify({ orchestratorModel: 'MODEL_UNSPECIFIED' }), 'utf8')
    writeFileSync(singleSettingsPath, JSON.stringify({
      pools: {
        'agy-app': { roles: { worker: { model: 'gemini-4-neon-high' } }, taskModels: { simple: { model: 'gemini-helium-high' } } },
        'agy-cli': { roles: { worker: { model: 'gemini-4-neon-high' } }, taskModels: { simple: { model: 'gemini-helium-high' } } },
      },
    }), 'utf8')
    writeFileSync(orchSettingsPath, JSON.stringify({
      pools: {
        'agy-app': { roles: { worker: { model: 'gemini-pro-orchestrator-neon', orchestrator: { source: 'agy-app' } } } },
      },
    }), 'utf8')

    const single = inspectDoctorDiagnostics({
      agyHooksPath,
      codexHooksPath,
      settingsFile: singleSettingsPath,
      launchdPointsToRelease: false,
      agyAppConfigPath,
    })
    assert.equal(single.settingsHealth.agyAppModelUnspecified, true)
    assert.equal((single.settingsHealth.issues as string[]).some(x => x.includes('MODEL_UNSPECIFIED')), false)

    const orch = inspectDoctorDiagnostics({
      agyHooksPath,
      codexHooksPath,
      settingsFile: orchSettingsPath,
      launchdPointsToRelease: false,
      agyAppConfigPath,
    })
    assert.equal(orch.settingsHealth.agyAppModelUnspecified, true)
    assert.equal((orch.settingsHealth.issues as string[]).some(x => x.includes('MODEL_UNSPECIFIED')), true)
  })
})
