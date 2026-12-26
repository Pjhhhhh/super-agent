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
      { toolCall: { kind: 'exec', name: 'run_command', rawInput: { CommandLine: 'cat a.txt | tee evil.txt' } } },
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

test('workspace-guard: 引号感知语法检查、Worker 回调免误伤、git -C 与写模式测试命令白名单', () => {
  withTempFixture(({ home, repo, ownToken, paths }) => {
    const check = (params: Record<string, unknown>, accessMode: 'live_read' | 'write' | 'exclusive_exec') =>
      evaluateAgyWorkerPermission({
        params,
        workspaceDir: repo,
        accessMode,
        workerTokenPath: ownToken,
        paths,
        effectiveHome: home,
        hasAttentionBridge: true,
      })

    for (const cmd of [
      'rg -n -F -e "mermaid" -e \'```text\' README.md docs',
      'rg -n -F -e "a|b" src',
      `git -C ${repo} log -n 40 --oneline`,
      'git log -n 10 --oneline src/workspace-guard.ts',
    ]) {
      assert.equal(check({ toolCall: { kind: 'exec', name: 'run_command', rawInput: { CommandLine: cmd } } }, 'live_read').decision, 'allow', `live_read 应放行: ${cmd}`)
      assert.equal(check({ toolCall: { kind: 'exec', name: 'run_command', rawInput: { CommandLine: cmd } } }, 'write').decision, 'allow', `write 应放行: ${cmd}`)
    }

    assert.equal(check({ toolCall: { kind: 'exec', name: 'run_command', rawInput: { CommandLine: 'git -C /tmp log -n 5' } } }, 'live_read').decision, 'deny')

    const badCmd = 'rg -n -F -e "```text" README.md'
    const badVerdict = check({ toolCall: { kind: 'exec', name: 'run_command', title: `run_command ${badCmd}`, rawInput: { CommandLine: badCmd } } }, 'write')
    assert.equal(badVerdict.decision, 'deny')
    if (badVerdict.decision === 'deny') {
      assert.ok(badVerdict.reason.includes('单引号'))
      const firstIdx = badVerdict.denialSummary.indexOf('rg -n -F')
      assert.ok(firstIdx >= 0)
      assert.equal(badVerdict.denialSummary.indexOf('rg -n -F', firstIdx + 1), -1, 'denialSummary 不应重复拼接命令')
    }

    for (const cmd of [
      'npm run typecheck && node --import tsx --test verification/repo-invariants.test.ts',
      'npm run verify:isolated',
      'rm temp.txt',
    ]) {
      assert.equal(check({ toolCall: { kind: 'exec', name: 'run_command', rawInput: { CommandLine: cmd } } }, 'write').decision, 'allow', `write 应放行: ${cmd}`)
    }
    assert.equal(check({ toolCall: { kind: 'exec', name: 'run_command', rawInput: { CommandLine: 'rm -rf temp' } } }, 'write').decision, 'deny')

    const reportCall = {
      toolCall: {
        kind: 'other',
        name: 'call_mcp_tool',
        rawInput: {
          ServerName: 'super-agent-worker',
          ToolName: 'sa_worker_report',
          Arguments: {
            accepted: true,
            summary: '已排查 settings.json、auto-route-policy.json 和 auth.token 隔离规则',
          },
        },
      },
    }
    assert.equal(check(reportCall, 'live_read').decision, 'allow')
    assert.equal(check(reportCall, 'write').decision, 'allow')

    for (const cmd of [
      'rg -S pattern',
      'rg -S pattern 2>&1',
      'sed -n \'1,20p\' README.md',
    ]) {
      assert.equal(check({ toolCall: { kind: 'exec', name: 'run_command', rawInput: { CommandLine: cmd } } }, 'live_read').decision, 'allow', `live_read 应放行: ${cmd}`)
    }
    for (const cmd of [
      'npm run typecheck 2>&1',
      'node -e "console.log(1)"',
      'node --input-type=module -e "console.log(1)"',
      'npm test -- test/a.test.ts',
      'npx tsc -p tsconfig.json',
      'git switch -c feat/daily',
      'git checkout -b feat/daily-2',
    ]) {
      assert.equal(check({ toolCall: { kind: 'exec', name: 'run_command', rawInput: { CommandLine: cmd } } }, 'write').decision, 'allow', `write 应放行: ${cmd}`)
    }
    assert.notEqual(check({ toolCall: { kind: 'exec', name: 'run_command', rawInput: { CommandLine: 'node -e "console.log(process.env)"' } } }, 'write').decision, 'allow')
    assert.equal(check({ toolCall: { kind: 'read', name: 'read_file', rawInput: { Path: join(repo, 'settings.json') } } }, 'live_read').decision, 'allow')
    assert.equal(check({ toolCall: { kind: 'read', name: 'read_file', rawInput: { Path: join(home, 'settings.json') } } }, 'live_read').decision, 'deny')
  })
})
