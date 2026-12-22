import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { buildCodexHostGuardProfile, buildSeatbeltProfile } from '../src/adapters/seatbelt.ts'
import { resolvePaths } from '../src/paths.ts'
import {
  buildCodexSensitiveFilesystemMap,
  canonicalizePath,
  evaluateAgyWorkerPermission,
  isRouterPermissionAllowed,
  SENSITIVE_STATE_FILE_NAMES,
} from '../src/workspace-guard.ts'

function withTempFixture(fn: (ctx: {
  readonly dir: string
  readonly home: string
  readonly repo: string
  readonly outside: string
  readonly ownToken: string
  readonly otherToken: string
  readonly paths: ReturnType<typeof resolvePaths>
}) => void): void {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sa-wg-')))
  const home = join(dir, 'sa-home')
  const repo = join(dir, 'repo')
  const outside = join(dir, 'outside')
  const paths = resolvePaths({ homeDir: home })
  mkdirSync(repo, { recursive: true })
  mkdirSync(join(repo, '.git'), { recursive: true })
  writeFileSync(join(repo, '.git', 'config'), '[core]\n')
  mkdirSync(outside, { recursive: true })
  mkdirSync(paths.workerTokenDir, { recursive: true })
  mkdirSync(paths.adminDir, { recursive: true })
  const ownToken = join(paths.workerTokenDir, 'own.token')
  const otherToken = join(paths.workerTokenDir, 'other.token')
  writeFileSync(ownToken, 'own')
  writeFileSync(otherToken, 'other')
  writeFileSync(paths.authTokenPath, 'auth')
  writeFileSync(paths.adminTokenPath, 'admin')
  for (const name of SENSITIVE_STATE_FILE_NAMES) {
    writeFileSync(join(home, name), '{}')
  }
  try {
    fn({ dir, home, repo, outside, ownToken, otherToken, paths })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('workspace-guard: 全部敏感文件在五端守卫一致拦截，仅放行本 Worker token 读取', () => {
  withTempFixture(({ home, repo, ownToken, otherToken, paths }) => {
    const fsMap = buildCodexSensitiveFilesystemMap({
      homeDir: home,
      authTokenPath: paths.authTokenPath,
      adminTokenPath: paths.adminTokenPath,
      workerTokenPath: ownToken,
      allowReadLogDirs: true,
    })
    const seatbelt = buildSeatbeltProfile({
      accessMode: 'write',
      workspaceDir: repo,
      superAgentHome: home,
      authTokenPath: paths.authTokenPath,
      adminTokenPath: paths.adminTokenPath,
      workerTokenPath: ownToken,
    })
    const hostGuard = buildCodexHostGuardProfile({
      superAgentHome: home,
      authTokenPath: paths.authTokenPath,
      adminTokenPath: paths.adminTokenPath,
    })

    for (const name of SENSITIVE_STATE_FILE_NAMES) {
      const target = join(home, name)
      const agyVerdict = evaluateAgyWorkerPermission({
        params: { toolCall: { kind: 'read', name: 'read_file', rawInput: { Path: target } } },
        workspaceDir: repo,
        accessMode: 'write',
        workerTokenPath: ownToken,
        paths,
        effectiveHome: home,
        hasAttentionBridge: true,
      })
      assert.equal(agyVerdict.decision, 'deny', `AGY 应拦截 ${name}`)
      assert.equal(
        isRouterPermissionAllowed({ toolCall: { name: 'sa_read', rawInput: { path: name } } }, home),
        false,
        `Router 应拦截 ${name}`,
      )
      assert.equal(fsMap[canonicalizePath(target, name)], 'none', `Codex fsMap 应拦截 ${name}`)
      assert.ok(seatbelt.profileText.includes(`(deny file-read* file-write* (literal "${canonicalizePath(target, name)}"))`), `Seatbelt 应拦截 ${name}`)
      assert.ok(hostGuard.profileText.includes(`(deny file-read* file-write* (literal "${canonicalizePath(target, name)}"))`), `HostGuard 应拦截 ${name}`)
    }

    assert.equal(fsMap[canonicalizePath(ownToken, 'ownToken')], 'read')
    assert.equal(fsMap[canonicalizePath(paths.workerTokenDir, 'workerTokenDir')], 'none')
    assert.ok(seatbelt.profileText.includes(`(allow file-read* (literal "${canonicalizePath(ownToken, 'ownToken')}"))`))
    const otherVerdict = evaluateAgyWorkerPermission({
      params: { toolCall: { kind: 'read', name: 'read_file', rawInput: { Path: otherToken } } },
      workspaceDir: repo,
      accessMode: 'write',
      workerTokenPath: ownToken,
      paths,
      effectiveHome: home,
      hasAttentionBridge: true,
    })
    assert.equal(otherVerdict.decision, 'deny')
  })
})

test('workspace-guard: 拦截路径穿越、符号链接越界、.git 直写与不支持的 Shell 语法且不冻入审批', () => {
  withTempFixture(({ home, repo, outside, ownToken, paths }) => {
    const outsideFile = join(outside, 'secret.txt')
    writeFileSync(outsideFile, 'nope')
    const linkInRepo = join(repo, 'escape-link')
    symlinkSync(outsideFile, linkInRepo)

    const cases: Record<string, unknown>[] = [
      { toolCall: { kind: 'write', name: 'write_file', rawInput: { Path: join(repo, '..', 'outside', 'x.txt') } } },
      { toolCall: { kind: 'write', name: 'write_file', rawInput: { Path: `${repo}/%2e%2e/outside/x.txt` } } },
      { toolCall: { kind: 'write', name: 'write_file', rawInput: { Path: linkInRepo } } },
      { toolCall: { kind: 'write', name: 'write_file', rawInput: { Path: join(repo, '.git', 'config') } } },
      { toolCall: { kind: 'exec', name: 'run_command', rawInput: { CommandLine: 'cat a.txt | grep foo' } } },
      { toolCall: { kind: 'exec', name: 'run_command', rawInput: { CommandLine: 'echo hi > out.txt' } } },
      { toolCall: { kind: 'exec', name: 'run_command', rawInput: { CommandLine: 'ls; id' } } },
      { toolCall: { kind: 'exec', name: 'run_command', rawInput: { CommandLine: 'echo $(whoami)' } } },
    ]

    for (const params of cases) {
      const verdict = evaluateAgyWorkerPermission({
        params,
        workspaceDir: repo,
        accessMode: 'write',
        workerTokenPath: ownToken,
        paths,
        effectiveHome: home,
        hasAttentionBridge: true,
      })
      assert.equal(verdict.decision, 'deny', `应直接拒绝而非 ask_attention: ${JSON.stringify(params)}`)
    }
  })
})

test('workspace-guard: Access Mode、合法工作树命令、Subagent 授权与 Router 白名单矩阵', () => {
  withTempFixture(({ home, repo, ownToken, paths }) => {
    const safeWrite = { toolCall: { kind: 'write', name: 'write_file', rawInput: { Path: join(repo, 'src', 'app.ts'), Content: 'export const x = 1' } } }
    assert.equal(evaluateAgyWorkerPermission({
      params: safeWrite, workspaceDir: repo, accessMode: 'write', workerTokenPath: ownToken, paths, effectiveHome: home, hasAttentionBridge: true,
    }).decision, 'allow')
    assert.equal(evaluateAgyWorkerPermission({
      params: safeWrite, workspaceDir: repo, accessMode: 'live_read', workerTokenPath: ownToken, paths, effectiveHome: home, hasAttentionBridge: true,
    }).decision, 'deny')

    for (const cmd of ['git status -sb', 'ls -la']) {
      assert.equal(evaluateAgyWorkerPermission({
        params: { toolCall: { kind: 'exec', name: 'run_command', rawInput: { CommandLine: cmd } } },
        workspaceDir: repo, accessMode: 'live_read', workerTokenPath: ownToken, paths, effectiveHome: home, hasAttentionBridge: true,
      }).decision, 'allow')
    }
    for (const cmd of ['git commit -am "ok"', 'node --test', 'python3 -m unittest discover -v']) {
      assert.equal(evaluateAgyWorkerPermission({
        params: { toolCall: { kind: 'exec', name: 'run_command', rawInput: { CommandLine: cmd } } },
        workspaceDir: repo, accessMode: 'write', workerTokenPath: ownToken, paths, effectiveHome: home, hasAttentionBridge: true,
      }).decision, 'allow')
      assert.equal(evaluateAgyWorkerPermission({
        params: { toolCall: { kind: 'exec', name: 'run_command', rawInput: { CommandLine: cmd } } },
        workspaceDir: repo, accessMode: 'live_read', workerTokenPath: ownToken, paths, effectiveHome: home, hasAttentionBridge: true,
      }).decision, 'deny')
    }

    const invokeSub = { toolCall: { kind: 'other', name: 'invoke_subagent', rawInput: { Role: 'helper', Prompt: 'check' } } }
    const swarmCall = { toolCall: { kind: 'other', name: 'swarm', rawInput: { action: 'status' } } }
    const workflowCall = { toolCall: { kind: 'other', name: 'run_workflow', rawInput: { Description: 'x' } } }
    assert.equal(evaluateAgyWorkerPermission({
      params: invokeSub, workspaceDir: repo, accessMode: 'write', allowSubagents: false, workerTokenPath: ownToken, paths, effectiveHome: home, hasAttentionBridge: true,
    }).decision, 'deny')
    assert.equal(evaluateAgyWorkerPermission({
      params: invokeSub, workspaceDir: repo, accessMode: 'write', allowSubagents: true, workerTokenPath: ownToken, paths, effectiveHome: home, hasAttentionBridge: true,
    }).decision, 'allow')
    assert.equal(evaluateAgyWorkerPermission({
      params: swarmCall, workspaceDir: repo, accessMode: 'write', allowSubagents: true, workerTokenPath: ownToken, paths, effectiveHome: home, hasAttentionBridge: true,
    }).decision, 'deny')
    assert.equal(evaluateAgyWorkerPermission({
      params: workflowCall, workspaceDir: repo, accessMode: 'write', allowSubagents: true, workerTokenPath: ownToken, paths, effectiveHome: home, hasAttentionBridge: true,
    }).decision, 'deny')

    assert.equal(isRouterPermissionAllowed({ toolCall: { name: 'call_mcp_tool', rawInput: { ServerName: 'super-agent-router', ToolName: 'sa_status' } } }, home), true)
    assert.equal(isRouterPermissionAllowed({ toolCall: { name: 'call_mcp_tool', rawInput: { ServerName: 'super-agent-router', ToolName: 'sa_policy' } } }, home), false)
    assert.equal(isRouterPermissionAllowed({ toolCall: { name: 'read_file', rawInput: { Path: join(repo, 'README.md') } } }, home), false)
    assert.equal(isRouterPermissionAllowed({ toolCall: { name: 'run_command', rawInput: { CommandLine: 'ls' } } }, home), false)
  })
})
