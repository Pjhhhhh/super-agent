import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { chmodSync } from 'node:fs'
import { AgyCliAdapter, DEFAULT_AGY_CLI_ARGS, buildAgyCliWorkerPrompt } from '../src/adapters/agy-cli.ts'
import {
  SANDBOX_EXEC_PATH,
  buildCodexHostGuardProfile,
  buildSeatbeltProfile,
  execWithSeatbelt,
} from '../src/adapters/seatbelt.ts'
import { ensureIsolatedAgyWorkerGeminiDir } from '../src/adapters/agy-host.ts'
import { ensurePaths, resolvePaths, resolveShortSocketDir } from '../src/paths.ts'
import { evaluateAgyWorkerPermission } from '../src/workspace-guard.ts'

function withTempFixture<T>(run: (fx: {
  root: string
  home: string
  repo: string
  repoCommonDir: string
  outside: string
  isoGemini: string
  asgnTmp: string
  ownToken: string
  otherToken: string
}) => Promise<T>): Promise<T> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sa-sb-turbo-')))
  const home = join(root, 'sa-home')
  const repo = join(root, 'repo')
  const outside = join(root, 'outside')
  const isoGemini = join(home, 'agy-gemini')
  const asgnTmp = join(home, 'tmp', 'asgn-1-g1')
  mkdirSync(repo, { recursive: true })
  mkdirSync(outside, { recursive: true })
  mkdirSync(isoGemini, { recursive: true })
  mkdirSync(asgnTmp, { recursive: true })
  const paths = resolvePaths({ homeDir: home })
  ensurePaths(paths)
  mkdirSync(join(home, 'admin'), { recursive: true })
  mkdirSync(join(home, 'backups'), { recursive: true })
  mkdirSync(join(home, 'worker-tokens'), { recursive: true })
  writeFileSync(join(home, 'auth.token'), 'secret-auth-token\n', 'utf8')
  writeFileSync(join(home, 'admin', 'admin.token'), 'secret-admin-token\n', 'utf8')
  writeFileSync(join(home, 'backups', 'snap.txt'), 'secret-backup\n', 'utf8')
  writeFileSync(join(home, 'daemon.json'), '{"port":43123}\n', 'utf8')
  const ownToken = join(home, 'worker-tokens', 'own.token')
  const otherToken = join(home, 'worker-tokens', 'other.token')
  writeFileSync(ownToken, 'own-worker-token\n', 'utf8')
  writeFileSync(otherToken, 'other-worker-token\n', 'utf8')
  execFileSync('git', ['-C', repo, 'init', '-b', 'main'], { stdio: 'pipe' })
  writeFileSync(join(repo, 'README.md'), 'init\n', 'utf8')
  execFileSync('git', ['-C', repo, 'add', 'README.md'], { stdio: 'pipe' })
  execFileSync('git', ['-C', repo, '-c', 'user.email=t@example.invalid', '-c', 'user.name=T', 'commit', '-m', 'init'], { stdio: 'pipe' })
  const repoCommonDir = realpathSync(join(repo, '.git'))
  return run({ root, home, repo, repoCommonDir, outside, isoGemini, asgnTmp, ownToken, otherToken })
    .finally(() => rmSync(root, { recursive: true, force: true }))
}

test('Seatbelt live_read 允许写私有 TMPDIR 与隔离配置目录，内核拦截写工作区与读敏感凭据', { skip: process.platform !== 'darwin' || !existsSync(SANDBOX_EXEC_PATH) }, async () => {
  await withTempFixture(async fx => {
    const profile = buildSeatbeltProfile({
      accessMode: 'live_read',
      workspaceDir: fx.repo,
      repoCommonDir: fx.repoCommonDir,
      superAgentHome: fx.home,
      workerTokenPath: fx.ownToken,
      extraWritableDirs: [fx.isoGemini, fx.asgnTmp],
    })
    const okTmp = await execWithSeatbelt({
      profile,
      command: '/bin/sh',
      args: ['-c', `echo ok > "${join(fx.asgnTmp, 't.txt')}" && echo ok > "${join(fx.isoGemini, 'g.txt')}" && cat "${fx.ownToken}"`],
    })
    assert.equal(okTmp.code, 0, okTmp.stderr)
    assert.ok(okTmp.stdout.includes('own-worker-token'))

    const denyWsWrite = await execWithSeatbelt({
      profile,
      command: '/bin/sh',
      args: ['-c', `echo bad > "${join(fx.repo, 'blocked.txt')}"`],
    })
    assert.notEqual(denyWsWrite.code, 0)

    const denyAuth = await execWithSeatbelt({
      profile,
      command: '/bin/cat',
      args: [join(fx.home, 'auth.token')],
    })
    assert.notEqual(denyAuth.code, 0)

    const denyOtherTok = await execWithSeatbelt({
      profile,
      command: '/bin/cat',
      args: [fx.otherToken],
    })
    assert.notEqual(denyOtherTok.code, 0)
  })
})

test('Seatbelt write 允许管道重定向写工作树，内核拦截越界写、.git/hooks 与敏感目录', { skip: process.platform !== 'darwin' || !existsSync(SANDBOX_EXEC_PATH) }, async () => {
  await withTempFixture(async fx => {
    const profile = buildSeatbeltProfile({
      accessMode: 'write',
      workspaceDir: fx.repo,
      repoCommonDir: fx.repoCommonDir,
      superAgentHome: fx.home,
      workerTokenPath: fx.ownToken,
      extraWritableDirs: [fx.isoGemini, fx.asgnTmp],
    })
    const okWrite = await execWithSeatbelt({
      profile,
      command: '/bin/sh',
      args: ['-c', `printf 'a\\nb\\n' | grep a > "${join(fx.repo, 'out.txt')}" && echo tmp > "${join(fx.asgnTmp, 'tmp.txt')}"`],
    })
    assert.equal(okWrite.code, 0, okWrite.stderr)
    assert.equal(readFileSync(join(fx.repo, 'out.txt'), 'utf8'), 'a\n')

    const denyOutside = await execWithSeatbelt({
      profile,
      command: '/bin/sh',
      args: ['-c', `echo nope > "${join(fx.outside, 'escape.txt')}"`],
    })
    assert.notEqual(denyOutside.code, 0)

    const denyHook = await execWithSeatbelt({
      profile,
      command: '/bin/sh',
      args: ['-c', `echo evil > "${join(fx.repoCommonDir, 'hooks', 'pre-commit')}"`],
    })
    assert.notEqual(denyHook.code, 0)

    const denyAdmin = await execWithSeatbelt({
      profile,
      command: '/bin/cat',
      args: [join(fx.home, 'admin', 'admin.token')],
    })
    assert.notEqual(denyAdmin.code, 0)

    const denyBackups = await execWithSeatbelt({
      profile,
      command: '/bin/cat',
      args: [join(fx.home, 'backups', 'snap.txt')],
    })
    assert.notEqual(denyBackups.code, 0)
  })
})

test('Codex 宿主级 Seatbelt 单调只拒策略阻断读 auth.token 与写 daemon.json，放行普通写', { skip: process.platform !== 'darwin' || !existsSync(SANDBOX_EXEC_PATH) }, async () => {
  await withTempFixture(async fx => {
    const guard = buildCodexHostGuardProfile({
      superAgentHome: fx.home,
      authTokenPath: join(fx.home, 'auth.token'),
      adminTokenPath: join(fx.home, 'admin', 'admin.token'),
    })
    const run = (cmd: string) => {
      try {
        execFileSync(SANDBOX_EXEC_PATH, ['-p', guard.profileText, '/bin/sh', '-c', cmd], { stdio: 'pipe' })
        return 0
      } catch {
        return 1
      }
    }
    assert.equal(run(`echo ok > "${join(fx.repo, 'guard-ok.txt')}"`), 0)
    assert.equal(run(`cat "${join(fx.home, 'auth.token')}"`), 1)
    assert.equal(run(`cat "${join(fx.home, 'admin', 'admin.token')}"`), 1)
    assert.equal(run(`echo tamper > "${join(fx.home, 'daemon.json')}"`), 1)
  })
})

test('AGY Turbo 默认参数、提示词解除禁令及 sandboxedTurbo 结构护栏矩阵', async () => {
  await withTempFixture(async fx => {
    assert.ok(DEFAULT_AGY_CLI_ARGS.includes('--dangerously-skip-permissions'))
    const prompt = buildAgyCliWorkerPrompt({
      ticketId: 'T-01',
      assignmentId: 'a-1',
      generation: 1,
      launchAttemptId: 'l-1',
      role: 'worker',
      accessMode: 'write',
      repoCommonDir: fx.repoCommonDir,
      workspaceDir: fx.repo,
      instructions: 'fix bug',
      workerMcpUrl: 'http://127.0.0.1:1/mcp/worker',
      workerTokenPath: fx.ownToken,
    })
    assert.ok(prompt.includes('Turbo 全自动权限'))
    assert.ok(prompt.includes('sa_worker_progress'))
    assert.equal(prompt.includes('OS 内核沙箱'), false)
    assert.ok(!prompt.includes('禁止使用管道'))
    const sbPrompt = buildAgyCliWorkerPrompt({
      ticketId: 'T-01',
      assignmentId: 'a-1',
      generation: 1,
      launchAttemptId: 'l-1',
      role: 'worker',
      accessMode: 'write',
      repoCommonDir: fx.repoCommonDir,
      workspaceDir: fx.repo,
      instructions: 'fix bug',
      workerMcpUrl: 'http://127.0.0.1:1/mcp/worker',
      workerTokenPath: fx.ownToken,
    }, { useSeatbelt: true })
    assert.ok(sbPrompt.includes('OS 内核沙箱'))
    assert.ok(sbPrompt.includes('sa_worker_progress'))

    const paths = resolvePaths({ homeDir: fx.home })
    const evalTurbo = (cmd: string, extra?: { allowSubagents?: boolean; gitDeliveryMode?: 'local_only' | 'push_pr'; name?: string }) =>
      evaluateAgyWorkerPermission({
        params: { toolCall: { kind: extra?.name ? 'other' : 'exec', name: extra?.name ?? 'run_command', rawInput: { CommandLine: cmd } } },
        workspaceDir: fx.repo,
        accessMode: 'write',
        gitDeliveryMode: extra?.gitDeliveryMode ?? 'local_only',
        allowSubagents: extra?.allowSubagents ?? false,
        workerTokenPath: fx.ownToken,
        paths,
        effectiveHome: fx.home,
        hasAttentionBridge: true,
        sandboxedTurbo: true,
      })

    assert.equal(evalTurbo('cat a.txt | jq .foo > out.json').decision, 'allow')
    assert.equal(evalTurbo('curl -s https://example.com').decision, 'allow')
    assert.equal(evalTurbo(`cat "${join(fx.home, 'auth.token')}"`).decision, 'deny')
    assert.equal(evalTurbo('rm -rf temp').decision, 'deny')
    assert.equal(evalTurbo('git push origin main', { gitDeliveryMode: 'local_only' }).decision, 'deny')
    assert.equal(evalTurbo('git push origin main', { gitDeliveryMode: 'push_pr' }).decision, 'allow')
    assert.equal(evalTurbo('', { name: 'invoke_subagent', allowSubagents: false }).decision, 'deny')
    assert.equal(evalTurbo('', { name: 'invoke_subagent', allowSubagents: true }).decision, 'allow')
  })
})

test('Seatbelt 允许隔离 Orchestrator Worker 经 brain 软链写入共享转录目录，同时阻断 auth.token 与越界写', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sa-sb-brain-')))
  try {
    const paths = resolvePaths({ homeDir: join(dir, 'sa') })
    ensurePaths(paths)
    const ws = join(dir, 'ws')
    mkdirSync(ws, { recursive: true })
    writeFileSync(paths.authTokenPath, 'secret-auth-token\n', { mode: 0o600 })
    const workerGeminiDir = ensureIsolatedAgyWorkerGeminiDir(paths.homeDir, 'asgn-brain-1', 1, {
      source: 'agy-cli',
      planner: 'Gemini 4 Neon (High)',
      executor: 'Gemini Helium (High)',
      plannerSource: 'agy-cli-setting',
      executorSource: 'agy-cli-setting',
    })
    const brainLink = join(workerGeminiDir, 'antigravity-cli', 'brain')
    const brainTarget = realpathSync(brainLink)
    const profile = buildSeatbeltProfile({
      accessMode: 'live_read',
      workspaceDir: ws,
      superAgentHome: paths.homeDir,
      extraWritableDirs: [workerGeminiDir, brainTarget],
    })
    const transcriptDir = join(brainLink, 'conv-brain-1')
    const resOk = execFileSync(
      SANDBOX_EXEC_PATH,
      ['-p', profile.profileText, 'sh', '-c', 'mkdir -p "$1" && echo ok > "$1/transcript.jsonl"', '--', transcriptDir],
      { encoding: 'utf8' },
    )
    assert.equal(resOk, '')
    assert.equal(readFileSync(join(transcriptDir, 'transcript.jsonl'), 'utf8').trim(), 'ok')
    assert.throws(() => execFileSync(
      SANDBOX_EXEC_PATH,
      ['-p', profile.profileText, 'sh', '-c', 'cat "$1"', '--', paths.authTokenPath],
      { stdio: 'pipe' },
    ))
    assert.throws(() => execFileSync(
      SANDBOX_EXEC_PATH,
      ['-p', profile.profileText, 'sh', '-c', 'echo bad > "$1/nope.txt"', '--', ws],
      { stdio: 'pipe' },
    ))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('路线 B: AgyCliAdapter 默认关闭 Seatbelt 并保持 Turbo，显式开启时注入 ARCHIFY_CHROME_NO_SANDBOX 且封禁 socketDir', { skip: process.platform !== 'darwin' || !existsSync(SANDBOX_EXEC_PATH) }, async () => {
  await withTempFixture(async fx => {
    const paths = resolvePaths({ homeDir: fx.home })
    const fakeHome = join(fx.root, 'fake-home')
    const captureDefault = join(fx.repo, '.sa-env-default.json')
    const captureOptIn = join(fx.repo, '.sa-env-optin.json')
    mkdirSync(fakeHome, { recursive: true })
    const mockAgy = join(fx.root, 'mock-agy-env.mjs')
    writeFileSync(mockAgy, `#!/usr/bin/env node
import { writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const out = process.env.CAPTURE_ENV_FILE
if (out) writeFileSync(out, JSON.stringify({ archifyNoSandbox: process.env.ARCHIFY_CHROME_NO_SANDBOX ?? null }), 'utf8')
const rl = createInterface({ input: process.stdin })
rl.on('line', line => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n')
  else if (msg.method === 'session/new') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-env' } }) + '\\n')
  else if (msg.method === 'session/prompt') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\\n')
})
`, 'utf8')
    chmodSync(mockAgy, 0o755)
    process.env.CAPTURE_ENV_FILE = captureDefault
    const defaultAdapter = new AgyCliAdapter({ paths, agyBin: mockAgy, homeEnvDir: fakeHome, stopGraceMs: 400 })
    assert.equal(defaultAdapter.capabilities.isolation, 'process_group')
    try {
      const h = await defaultAdapter.startAssignment({
        ticketId: 'T-01', assignmentId: 'asg-default-no-sb', generation: 1, launchAttemptId: 'la-1',
        role: 'worker', accessMode: 'write', repoCommonDir: fx.repoCommonDir, workspaceDir: fx.repo,
        instructions: 'ok', workerMcpUrl: 'http://127.0.0.1:1/mcp/worker', workerTokenPath: fx.ownToken,
      }, { model: null })
      assert.equal(defaultAdapter.getSeatbeltProfile(h.assignmentId), undefined)
      const evalNoSb = evaluateAgyWorkerPermission({
        params: { toolCall: { kind: 'exec', name: 'run_command', rawInput: { CommandLine: 'echo ok | cat > out.txt' } } },
        workspaceDir: fx.repo, accessMode: 'write', gitDeliveryMode: 'local_only', allowSubagents: false,
        workerTokenPath: fx.ownToken, paths, effectiveHome: fx.home, hasAttentionBridge: true, sandboxedTurbo: true,
      })
      assert.equal(evalNoSb.decision, 'allow')
      await defaultAdapter.requestStop(h, 'done')
    } finally {
      defaultAdapter.close()
    }

    process.env.CAPTURE_ENV_FILE = captureOptIn
    const optInAdapter = new AgyCliAdapter({ paths, agyBin: mockAgy, homeEnvDir: fakeHome, stopGraceMs: 400, useSeatbelt: true, seatbeltFeatureEnabled: true })
    assert.equal(optInAdapter.capabilities.isolation, 'seatbelt')
    try {
      const h = await optInAdapter.startAssignment({
        ticketId: 'T-02', assignmentId: 'asg-optin-sb', generation: 1, launchAttemptId: 'la-2',
        role: 'worker', accessMode: 'write', repoCommonDir: fx.repoCommonDir, workspaceDir: fx.repo,
        instructions: 'ok', workerMcpUrl: 'http://127.0.0.1:1/mcp/worker', workerTokenPath: fx.ownToken,
      }, { model: null })
      const profile = optInAdapter.getSeatbeltProfile(h.assignmentId)
      assert.ok(profile)
      const captured = JSON.parse(readFileSync(captureOptIn, 'utf8')) as { archifyNoSandbox: string | null }
      assert.equal(captured.archifyNoSandbox, '1')

      const sockDir = resolveShortSocketDir(fx.home)
      mkdirSync(sockDir, { recursive: true })
      const sockProbeFile = join(sockDir, 'codex.sock')
      writeFileSync(sockProbeFile, 'secret-sock\n', 'utf8')
      const denySockRead = await execWithSeatbelt({
        profile,
        command: '/bin/cat',
        args: [sockProbeFile],
      })
      assert.notEqual(denySockRead.code, 0)
      const denySockWrite = await execWithSeatbelt({
        profile,
        command: '/bin/sh',
        args: ['-c', `echo x > "${join(sockDir, 'evil.sock')}"`],
      })
      assert.notEqual(denySockWrite.code, 0)
      const darwinTmp = realpathSync(tmpdir())
      if (darwinTmp.startsWith('/private/var/folders/')) {
        const chromeTmp = join(darwinTmp, `.org.chromium.Chromium.saProbe${process.pid}`)
        const okChrome = await execWithSeatbelt({
          profile,
          command: '/bin/sh',
          args: ['-c', `mkdir -p "${chromeTmp}" && rmdir "${chromeTmp}"`],
        })
        assert.equal(okChrome.code, 0, okChrome.stderr)
      }
      await optInAdapter.requestStop(h, 'done')
    } finally {
      delete process.env.CAPTURE_ENV_FILE
      optInAdapter.close()
    }
  })
})
