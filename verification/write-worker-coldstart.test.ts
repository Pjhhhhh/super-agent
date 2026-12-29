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

const EXPECTED_WRITE_AGENT_NAME = 'super-agent-write-worker'
const EXPECTED_READONLY_AGENT_NAME = 'super-agent-readonly-worker'

const ALLOWED_WRITE_TOOLS = [
  'read_file',
  'write_file',
  'edit_file',
  'run_command',
  'manage_task',
  'search_web',
] as const

const FORBIDDEN_WRITE_TOOLS = [
  'invoke_subagent',
  'define_subagent',
  'manage_subagents',
  'send_message',
  'swarm',
  'run_workflow',
  'ask_question',
  'schedule',
  'update_steps',
] as const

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
        sessionId: 'fake-write-session-1',
        models: {
          currentModelId: 'gemini-4-neon-high',
          availableModels: [
            { modelId: 'gemini-4-neon-high', name: 'Gemini Neon (High)' },
            { modelId: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
          ],
        },
      },
    }) + '\\n')
    return
  }
  if (msg.method === 'session/set_model') {
    const modelId = msg.params?.modelId
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { update: { sessionUpdate: 'current_model_update', currentModelId: modelId } },
    }) + '\\n')
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true, currentModelId: modelId, modelId } }) + '\\n')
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
    ticketId: 'T-02',
    assignmentId: 'asg-write-1',
    generation: 1,
    launchAttemptId: 'la-write-1',
    role: 'worker',
    accessMode: 'write',
    repoCommonDir: fx.workspaceDir,
    workspaceDir: fx.workspaceDir,
    instructions: '编写 summarize.mjs 并运行测试后提交',
    workerMcpUrl: 'http://127.0.0.1:1/mcp/worker',
    workerTokenPath: fx.tokenPath,
    ...overrides,
  }
}

test('write-worker-coldstart: write 与 exclusive_exec 默认落盘写单瘦身 agent.md 并传 slim 参数且幂等', async () => {
  const fx = makeFixture('sa-wr-slim-pos-')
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
    for (const [idx, accessMode] of (['write', 'exclusive_exec'] as const).entries()) {
      const handle = await adapter.startAssignment(makeLaunchCtx(fx, {
        assignmentId: `asg-wr-${idx}`,
        accessMode,
      }), { model: null })
      await adapter.requestStop(handle, 'test_done')
      await adapter.confirmQuiescence(handle, { forVerification: true })
    }

    const invocations = readArgvLog(fx.argvLogPath)
    assert.equal(invocations.length, 2)
    for (const [idx, args] of invocations.entries()) {
      assert.ok(args.includes('--include-default-customizations=false'), `用例 ${idx} 预期包含 --include-default-customizations=false: ${args.join(' ')}`)
      const agentFlagIdx = args.indexOf('--agent')
      assert.ok(agentFlagIdx >= 0 && args[agentFlagIdx + 1] === EXPECTED_WRITE_AGENT_NAME, `用例 ${idx} 预期包含 --agent ${EXPECTED_WRITE_AGENT_NAME}: ${args.join(' ')}`)
    }

    const isolatedGeminiDir = join(fx.paths.homeDir, 'agy-gemini')
    const agentFile = join(isolatedGeminiDir, 'config', 'agents', EXPECTED_WRITE_AGENT_NAME, 'agent.md')
    assert.ok(existsSync(agentFile), `预期存在 ${agentFile}`)
    assert.equal(statSync(agentFile).mode & 0o777, 0o600)

    const content = readFileSync(agentFile, 'utf8')
    assert.match(content, /^name:\s*super-agent-write-worker$/m)
    assert.match(content, /^mainAgent:\s*true$/m)
    for (const allowedTool of ALLOWED_WRITE_TOOLS) {
      assert.ok(content.includes(`- ${allowedTool}`), `预期写单 agent 允许 ${allowedTool}`)
    }
    const toolLines = content.split('\n').filter(line => /^\s*-\s+/.test(line))
    assert.equal(toolLines.length, ALLOWED_WRITE_TOOLS.length, `预期精确 6 个工具，实际: ${toolLines.join(', ')}`)
    for (const forbiddenTool of FORBIDDEN_WRITE_TOOLS) {
      assert.ok(!content.includes(forbiddenTool), `写单 agent 不得包含 ${forbiddenTool}`)
    }

    const ensureFn = (agyCliHelpers as Record<string, unknown>).ensureIsolatedAgyWriteWorkerAgent
    assert.equal(typeof ensureFn, 'function', '应导出 ensureIsolatedAgyWriteWorkerAgent')
    const secondCallName = (ensureFn as (dir: string) => string)(isolatedGeminiDir)
    assert.equal(secondCallName, EXPECTED_WRITE_AGENT_NAME)
    assert.equal(statSync(agentFile).mode & 0o777, 0o600)
    assert.equal(readFileSync(agentFile, 'utf8'), content)
  } finally {
    adapter.close()
    fx.cleanup()
  }
})

test('write-worker-coldstart: allowSubagents 与 Orchestrator 模型豁免瘦身且 live_read 仍用只读 agent', async () => {
  const fx = makeFixture('sa-wr-slim-neg-')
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
    const exemptCases: Array<{ readonly overrides: Partial<LaunchContext>; readonly model: string | null }> = [
      { overrides: { assignmentId: 'asg-sub-wr', accessMode: 'write', allowSubagents: true }, model: null },
      { overrides: { assignmentId: 'asg-sub-ex', accessMode: 'exclusive_exec', allowSubagents: true }, model: null },
      { overrides: { assignmentId: 'asg-sub-ro', accessMode: 'live_read', allowSubagents: true }, model: null },
      { overrides: { assignmentId: 'asg-orch-wr', accessMode: 'write' }, model: 'Orchestrator (Neon)' },
    ]
    for (const item of exemptCases) {
      const handle = await adapter.startAssignment(makeLaunchCtx(fx, item.overrides), { model: item.model })
      await adapter.requestStop(handle, 'test_done')
      await adapter.confirmQuiescence(handle, { forVerification: true })
    }
    const roHandle = await adapter.startAssignment(makeLaunchCtx(fx, {
      assignmentId: 'asg-ro-check',
      accessMode: 'live_read',
    }), { model: null })
    await adapter.requestStop(roHandle, 'test_done')
    await adapter.confirmQuiescence(roHandle, { forVerification: true })

    const invocations = readArgvLog(fx.argvLogPath)
    assert.equal(invocations.length, 5)
    for (let idx = 0; idx < exemptCases.length; idx++) {
      const args = invocations[idx]!
      assert.ok(!args.includes('--include-default-customizations=false'), `豁免用例 ${idx} 不得包含 --include-default-customizations=false: ${args.join(' ')}`)
      assert.ok(!args.includes('--agent'), `豁免用例 ${idx} 不得包含 --agent: ${args.join(' ')}`)
    }
    const roArgs = invocations[4]!
    assert.ok(roArgs.includes('--include-default-customizations=false'))
    const agentFlagIdx = roArgs.indexOf('--agent')
    assert.ok(agentFlagIdx >= 0 && roArgs[agentFlagIdx + 1] === EXPECTED_READONLY_AGENT_NAME, `live_read 必须仍使用 ${EXPECTED_READONLY_AGENT_NAME}: ${roArgs.join(' ')}`)
    assert.ok(!roArgs.includes(EXPECTED_WRITE_AGENT_NAME))
  } finally {
    adapter.close()
    fx.cleanup()
  }
})

test('write-worker-coldstart: 旧版 AGY CLI 报 unknown flag 时自动降级并记忆到 write 与 live_read', async () => {
  const fx = makeFixture('sa-wr-slim-fb-')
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
    const h1 = await adapter.startAssignment(makeLaunchCtx(fx, { assignmentId: 'asg-fb-w1', accessMode: 'write' }), { model: null })
    await adapter.requestStop(h1, 'test_done')
    await adapter.confirmQuiescence(h1, { forVerification: true })

    const afterFirst = readArgvLog(fx.argvLogPath)
    assert.equal(afterFirst.length, 2, '首次 write 应尝试瘦身参数失败后降级重试 1 次')
    assert.ok(afterFirst[0]!.includes('--include-default-customizations=false'))
    assert.ok(!afterFirst[1]!.includes('--include-default-customizations=false'))
    assert.ok(!afterFirst[1]!.includes('--agent'))

    const h2 = await adapter.startAssignment(makeLaunchCtx(fx, { assignmentId: 'asg-fb-w2', accessMode: 'write' }), { model: null })
    await adapter.requestStop(h2, 'test_done')
    await adapter.confirmQuiescence(h2, { forVerification: true })

    const h3 = await adapter.startAssignment(makeLaunchCtx(fx, { assignmentId: 'asg-fb-r1', accessMode: 'live_read' }), { model: null })
    await adapter.requestStop(h3, 'test_done')
    await adapter.confirmQuiescence(h3, { forVerification: true })

    const afterAll = readArgvLog(fx.argvLogPath)
    assert.equal(afterAll.length, 4, '降级状态应记住并作用于后续 write 与 live_read')
    for (const idx of [2, 3] as const) {
      assert.ok(!afterAll[idx]!.includes('--include-default-customizations=false'))
      assert.ok(!afterAll[idx]!.includes('--agent'))
    }
  } finally {
    adapter.close()
    fx.cleanup()
  }
})

test('write-worker-coldstart: write 提示词精简 (<850 chars) 且保留全部护栏锚点', () => {
  const baseCtx: LaunchContext = {
    ticketId: 'T-02',
    assignmentId: 'asg-prompt-w1',
    generation: 1,
    launchAttemptId: 'la-pw-1',
    role: 'worker',
    accessMode: 'write',
    repoCommonDir: '/tmp/repo',
    workspaceDir: '/tmp/repo',
    instructions: 'fix bug',
    workerMcpUrl: 'http://127.0.0.1:1/mcp/worker',
    workerTokenPath: '/tmp/tok',
  }
  const writePrompt = buildAgyCliWorkerPrompt(baseCtx)
  const writeSeatbeltPrompt = buildAgyCliWorkerPrompt(baseCtx, { useSeatbelt: true })
  const writeSubagentPrompt = buildAgyCliWorkerPrompt({ ...baseCtx, allowSubagents: true })
  const roPrompt = buildAgyCliWorkerPrompt({ ...baseCtx, accessMode: 'live_read' })

  for (const [label, prompt] of [
    ['write', writePrompt],
    ['write+seatbelt', writeSeatbeltPrompt],
  ] as const) {
    assert.ok(prompt.length < 850, `${label} 提示词长度应小于 850 字符，实际 ${prompt.length}`)
    assert.ok(prompt.length > roPrompt.length, `${label} 长度应严格长于 live_read (${prompt.length} vs ${roPrompt.length})`)
    assert.ok(!prompt.includes('禁止使用管道'), `${label} 不得包含旧禁令`)
    for (const needle of [
      'Turbo 全自动权限',
      'sa_worker_progress',
      'sa_worker_attention',
      'sa_worker_report',
      '无需先读 schema',
      'requirementsVersion',
      '禁止调用 invoke_subagent',
      '精确 git add',
      'git commit',
      'git add -A',
      'git push',
    ]) {
      assert.ok(prompt.includes(needle), `${label} 提示词应保留锚点: ${needle}`)
    }
  }
  assert.equal(writePrompt.includes('OS 内核沙箱'), false)
  assert.ok(writeSeatbeltPrompt.includes('OS 内核沙箱'))
  assert.ok(writeSubagentPrompt.includes('已按用户要求显式授权子代理'))
  assert.ok(!writeSubagentPrompt.includes('禁止调用 invoke_subagent'))
})
