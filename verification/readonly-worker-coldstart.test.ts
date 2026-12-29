/** @author Pjh */
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AgyCliAdapter, buildAgyCliWorkerPrompt } from '../src/adapters/agy-cli.ts'
import * as agyCliHelpers from '../src/adapters/agy-cli-helpers.ts'
import type { LaunchContext } from '../src/contracts.ts'
import { ensurePaths, resolvePaths } from '../src/paths.ts'

const EXPECTED_AGENT_NAME = 'super-agent-readonly-worker'

function createFakeAgyBinary(dir: string, argvLogPath: string, opts?: { readonly failSlimFlag?: boolean }): string {
  const scriptPath = join(dir, 'fake-agy.mjs')
  const failSlimFlag = opts?.failSlimFlag === true
  const source = `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const args = process.argv.slice(2)
appendFileSync(${JSON.stringify(argvLogPath)}, JSON.stringify(args) + '\\n')

if (${JSON.stringify(failSlimFlag)} && args.includes('--include-default-customizations=false')) {
  process.stderr.write('unknown flag: --include-default-customizations\\n')
  process.exit(2)
}

const rl = createInterface({ input: process.stdin })
rl.on('line', line => {
  if (!line.trim()) return
  let msg
  try { msg = JSON.parse(line) } catch { return }
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n')
    return
  }
  if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'fake-ro-session-1',
        models: { currentModelId: 'gemini-helium-high', availableModels: [{ modelId: 'gemini-helium-high', name: 'Gemini Helium (High)' }] },
      },
    }) + '\\n')
    return
  }
  if (msg.method === 'session/set_model') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }) + '\\n')
    return
  }
  if (msg.method === 'session/prompt') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\\n')
  }
})
`
  writeFileSync(scriptPath, source, { mode: 0o755 })
  chmodSync(scriptPath, 0o755)
  return scriptPath
}

function readArgvLog(argvLogPath: string): string[][] {
  if (!existsSync(argvLogPath)) return []
  return readFileSync(argvLogPath, 'utf8')
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => JSON.parse(line) as string[])
}

function makeFixture(prefix: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  const homeDir = join(root, 'sa-home')
  const workspaceDir = join(root, 'repo')
  const tokenPath = join(root, 'worker.token')
  const argvLogPath = join(root, 'argv.jsonl')
  mkdirSync(workspaceDir, { recursive: true })
  writeFileSync(tokenPath, 'fake-worker-token-value\n', { mode: 0o600 })
  const paths = resolvePaths({ homeDir })
  ensurePaths(paths)
  return {
    root,
    paths,
    workspaceDir,
    tokenPath,
    argvLogPath,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

function makeLaunchCtx(fx: ReturnType<typeof makeFixture>, overrides?: Partial<LaunchContext>): LaunchContext {
  return {
    ticketId: 'T-01',
    assignmentId: 'asg-ro-1',
    generation: 1,
    launchAttemptId: 'la-ro-1',
    role: 'worker',
    accessMode: 'live_read',
    repoCommonDir: fx.workspaceDir,
    workspaceDir: fx.workspaceDir,
    instructions: '统计 orders.csv 各颜色数量，只读不要修改任何文件',
    workerMcpUrl: 'http://127.0.0.1:1/mcp/worker',
    workerTokenPath: fx.tokenPath,
    ...overrides,
  }
}

test('readonly-worker-coldstart: live_read 默认落盘只读瘦身 agent.md 并传递 slim 参数且幂等', async () => {
  const fx = makeFixture('sa-ro-slim-pos-')
  const fakeAgy = createFakeAgyBinary(fx.root, fx.argvLogPath)
  const adapter = new AgyCliAdapter({
    paths: fx.paths,
    agyBin: fakeAgy,
    homeEnvDir: fx.root,
    idleKeepAliveMs: 0,
    handshakeTimeoutMs: 5_000,
    stopGraceMs: 500,
  })
  try {
    const handle = await adapter.startAssignment(makeLaunchCtx(fx), { model: null })
    await adapter.requestStop(handle, 'test_done')
    await adapter.confirmQuiescence(handle, { forVerification: true })

    const invocations = readArgvLog(fx.argvLogPath)
    assert.equal(invocations.length, 1)
    const args = invocations[0]!
    assert.ok(args.includes('--include-default-customizations=false'), `预期包含 --include-default-customizations=false，实际: ${args.join(' ')}`)
    const agentFlagIdx = args.indexOf('--agent')
    assert.ok(agentFlagIdx >= 0 && args[agentFlagIdx + 1] === EXPECTED_AGENT_NAME, `预期包含 --agent ${EXPECTED_AGENT_NAME}，实际: ${args.join(' ')}`)

    const isolatedGeminiDir = join(fx.paths.homeDir, 'agy-gemini')
    const agentFile = join(isolatedGeminiDir, 'config', 'agents', EXPECTED_AGENT_NAME, 'agent.md')
    assert.ok(existsSync(agentFile), `预期存在 ${agentFile}`)
    assert.equal(statSync(agentFile).mode & 0o777, 0o600)

    const content = readFileSync(agentFile, 'utf8')
    assert.match(content, /^name:\s*super-agent-readonly-worker$/m)
    assert.match(content, /^mainAgent:\s*true$/m)
    for (const allowedTool of ['read_file', 'run_command', 'search_web']) {
      assert.ok(content.includes(`- ${allowedTool}`), `预期只读 agent 允许 ${allowedTool}`)
    }
    for (const forbiddenTool of ['write_file', 'edit_file', 'invoke_subagent', 'define_subagent', 'swarm', 'run_workflow']) {
      assert.ok(!content.includes(forbiddenTool), `只读 agent 不得包含 ${forbiddenTool}`)
    }

    const ensureFn = (agyCliHelpers as Record<string, unknown>).ensureIsolatedAgyReadOnlyWorkerAgent
    assert.equal(typeof ensureFn, 'function', '应导出 ensureIsolatedAgyReadOnlyWorkerAgent')
    const secondCallName = (ensureFn as (dir: string) => string)(isolatedGeminiDir)
    assert.equal(secondCallName, EXPECTED_AGENT_NAME)
    assert.equal(statSync(agentFile).mode & 0o777, 0o600)
    assert.equal(readFileSync(agentFile, 'utf8'), content)
  } finally {
    adapter.close()
    fx.cleanup()
  }
})

test('readonly-worker-coldstart: write / exclusive_exec 不误用只读 agent 且 live_read+allowSubagents 豁免瘦身', async () => {
  const fx = makeFixture('sa-ro-slim-neg-')
  const fakeAgy = createFakeAgyBinary(fx.root, fx.argvLogPath)
  const adapter = new AgyCliAdapter({
    paths: fx.paths,
    agyBin: fakeAgy,
    homeEnvDir: fx.root,
    idleKeepAliveMs: 0,
    handshakeTimeoutMs: 5_000,
    stopGraceMs: 500,
  })
  try {
    const cases: Array<Partial<LaunchContext>> = [
      { assignmentId: 'asg-write-1', accessMode: 'write' },
      { assignmentId: 'asg-excl-1', accessMode: 'exclusive_exec' },
      { assignmentId: 'asg-sub-1', accessMode: 'live_read', allowSubagents: true },
    ]
    for (const overrides of cases) {
      const handle = await adapter.startAssignment(makeLaunchCtx(fx, overrides), { model: null })
      await adapter.requestStop(handle, 'test_done')
      await adapter.confirmQuiescence(handle, { forVerification: true })
    }
    const invocations = readArgvLog(fx.argvLogPath)
    assert.equal(invocations.length, 3)
    for (const idx of [0, 1] as const) {
      const args = invocations[idx]!
      assert.ok(args.includes('--include-default-customizations=false'), `用例 ${idx} 应启用写单瘦身: ${args.join(' ')}`)
      const agentIdx = args.indexOf('--agent')
      assert.ok(agentIdx >= 0 && args[agentIdx + 1] === 'super-agent-write-worker', `用例 ${idx} 应使用 super-agent-write-worker: ${args.join(' ')}`)
      assert.ok(!args.includes(EXPECTED_AGENT_NAME), `用例 ${idx} 严禁误用只读 agent: ${args.join(' ')}`)
    }
    const subArgs = invocations[2]!
    assert.ok(!subArgs.includes('--include-default-customizations=false'), `live_read+allowSubagents 不得包含 --include-default-customizations=false: ${subArgs.join(' ')}`)
    assert.ok(!subArgs.includes('--agent'), `live_read+allowSubagents 不得包含 --agent: ${subArgs.join(' ')}`)
  } finally {
    adapter.close()
    fx.cleanup()
  }
})

test('readonly-worker-coldstart: 旧版 AGY CLI 报 unknown flag 时自动降级并记住降级状态', async () => {
  const fx = makeFixture('sa-ro-slim-fallback-')
  const fakeAgy = createFakeAgyBinary(fx.root, fx.argvLogPath, { failSlimFlag: true })
  const adapter = new AgyCliAdapter({
    paths: fx.paths,
    agyBin: fakeAgy,
    homeEnvDir: fx.root,
    idleKeepAliveMs: 0,
    handshakeTimeoutMs: 5_000,
    stopGraceMs: 500,
  })
  try {
    const h1 = await adapter.startAssignment(makeLaunchCtx(fx, { assignmentId: 'asg-fb-1' }), { model: null })
    await adapter.requestStop(h1, 'test_done')
    await adapter.confirmQuiescence(h1, { forVerification: true })

    const afterFirst = readArgvLog(fx.argvLogPath)
    assert.equal(afterFirst.length, 2, '首次应先尝试瘦身参数，失败后降级重试 1 次')
    assert.ok(afterFirst[0]!.includes('--include-default-customizations=false'))
    assert.ok(!afterFirst[1]!.includes('--include-default-customizations=false'))
    assert.ok(!afterFirst[1]!.includes('--agent'))

    const h2 = await adapter.startAssignment(makeLaunchCtx(fx, { assignmentId: 'asg-fb-2' }), { model: null })
    await adapter.requestStop(h2, 'test_done')
    await adapter.confirmQuiescence(h2, { forVerification: true })

    const afterSecond = readArgvLog(fx.argvLogPath)
    assert.equal(afterSecond.length, 3, '后续启动应记住降级状态并一次成功')
    assert.ok(!afterSecond[2]!.includes('--include-default-customizations=false'))
    assert.ok(!afterSecond[2]!.includes('--agent'))
  } finally {
    adapter.close()
    fx.cleanup()
  }
})

test('readonly-worker-coldstart: live_read 提示词精简且保留全部护栏锚点', () => {
  const baseCtx: LaunchContext = {
    ticketId: 'T-01',
    assignmentId: 'asg-prompt-1',
    generation: 1,
    launchAttemptId: 'la-p-1',
    role: 'worker',
    accessMode: 'live_read',
    repoCommonDir: '/tmp/repo',
    workspaceDir: '/tmp/repo',
    instructions: 'check orders.csv',
    workerMcpUrl: 'http://127.0.0.1:1/mcp/worker',
    workerTokenPath: '/tmp/tok',
  }
  const writePrompt = buildAgyCliWorkerPrompt({ ...baseCtx, accessMode: 'write' })
  const roPrompt = buildAgyCliWorkerPrompt(baseCtx)
  const roSeatbeltPrompt = buildAgyCliWorkerPrompt(baseCtx, { useSeatbelt: true })
  const roNoWsPrompt = buildAgyCliWorkerPrompt({
    ...baseCtx,
    workspaceDir: 'sa:no-workspace',
    repoCommonDir: 'sa:no-workspace',
  })
  const roSubagentPrompt = buildAgyCliWorkerPrompt({ ...baseCtx, allowSubagents: true })

  for (const [label, prompt] of [
    ['live_read', roPrompt],
    ['live_read+seatbelt', roSeatbeltPrompt],
    ['live_read+no-workspace', roNoWsPrompt],
  ] as const) {
    assert.ok(prompt.length < writePrompt.length, `${label} 长度应严格短于 write (${prompt.length} vs ${writePrompt.length})`)
    assert.ok(prompt.length < 650, `${label} 长度应小于 650 字符，实际 ${prompt.length}`)
  }

  for (const needle of [
    '只读检查命令',
    '禁止调用 invoke_subagent',
    '无需先读 schema',
    'sa_worker_report',
    'sa_worker_attention',
    'sa_worker_progress',
    'Turbo 全自动权限',
  ]) {
    assert.ok(roPrompt.includes(needle), `live_read 提示词应保留锚点: ${needle}`)
  }
  assert.ok(roSeatbeltPrompt.includes('OS 内核沙箱'))
  assert.ok(roNoWsPrompt.includes('禁止修改任何本地文件'))
  assert.ok(roSubagentPrompt.includes('allowSubagents=true'))
  assert.ok(!roSubagentPrompt.includes('禁止调用 invoke_subagent'))
})
