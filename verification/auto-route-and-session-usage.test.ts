/** @author Pjh */
import assert from 'node:assert/strict'
import { execFile as execFileCb, spawn } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { promisify } from 'node:util'
import { readAgyTranscriptUsage } from '../src/adapters/agy-transcript.ts'
import { readCodexRolloutUsage } from '../src/adapters/codex-transcript.ts'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { evaluatePreToolGuard, installHostHooks } from '../src/hooks-config.ts'
import { InMemoryExecutorAdapter } from './in-memory-adapter.ts'
import { renderPanelHtml } from '../src/panel.ts'
import { resolvePaths } from '../src/paths.ts'
import { withFeatures } from './test-features.ts'

const execFile = promisify(execFileCb)
const CLI_BIN = resolve(process.cwd(), 'bin/super-agent.mjs')
const HOOK_BIN = resolve(process.cwd(), 'bin/auto-route-hook.mjs')
const BRIDGE_BIN = resolve(process.cwd(), 'bin/router-mcp-bridge.mjs')
const NO_WORKSPACE = 'sa:no-workspace'

function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'super-agent-auto-route-'))
  return run(dir).finally(() => rmSync(dir, { recursive: true, force: true }))
}

async function runHookSubprocess(args: readonly string[], stdinPayload: Record<string, unknown>, env: NodeJS.ProcessEnv = {}) {
  return await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolvePromise, reject) => {
    const child = spawn(process.execPath, [HOOK_BIN, ...args], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', c => { stdout += c })
    child.stderr.on('data', c => { stderr += c })
    child.on('error', reject)
    child.on('close', code => resolvePromise({ code, stdout, stderr }))
    child.stdin.end(JSON.stringify(stdinPayload))
  })
}

test('1. install-hooks 双宿主 hooks.json 幂等无损合并与卸载', async () => {
  await withTempDir(async dir => {
    const agyHooksPath = join(dir, 'agy-hooks.json')
    const codexHooksPath = join(dir, 'codex-hooks.json')

    writeFileSync(agyHooksPath, JSON.stringify({
      'safety-guard': {
        PreToolUse: [{ matcher: 'run_command', hooks: [{ type: 'command', command: '/bin/bash guard.sh', timeout: 5 }] }],
      },
      'orca-status': {
        Stop: [{ type: 'command', command: '/bin/sh orca.sh Stop', timeout: 10 }],
      },
    }, null, 2))
    writeFileSync(codexHooksPath, JSON.stringify({
      hooks: {
        SessionStart: [{ matcher: 'startup', hooks: [{ type: 'command', command: 'node adhd.mjs', timeout: 5 }] }],
        PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: '/bin/bash safety.sh', timeout: 5 }] }],
      },
    }, null, 2))

    const r1 = installHostHooks({ agyHooksPath, codexHooksPath, codexSurfaceEnabled: true })
    assert.equal(r1.agyUpdated, true)
    assert.equal(r1.codexUpdated, true)
    installHostHooks({ agyHooksPath, codexHooksPath, codexSurfaceEnabled: true })

    const agy = JSON.parse(readFileSync(agyHooksPath, 'utf8')) as Record<string, any>
    assert.ok(agy['safety-guard'] && agy['orca-status'], '必须保留既有 Antigravity hooks')
    const group = agy['super-agent-auto-route']
    assert.equal(group.SessionStart.length, 1)
    assert.equal(group.SessionStart[0].type, 'command', 'Antigravity SessionStart 必须为扁平对象')
    assert.equal(group.PreInvocation[0].type, 'command', 'Antigravity PreInvocation 必须为扁平对象')
    assert.equal(group.Stop[0].type, 'command', 'Antigravity Stop 必须为扁平对象')
    assert.ok(Array.isArray(group.PreToolUse[0].hooks), 'Antigravity PreToolUse 必须为 matcher+hooks 包装对象')
    assert.ok(String(group.PreToolUse[0].matcher).includes('write_to_file'))

    const codex = JSON.parse(readFileSync(codexHooksPath, 'utf8')) as { hooks: Record<string, any[]> }
    assert.equal(codex.hooks.SessionStart.length, 2, 'Codex SessionStart 两次安装后必须幂等无重复')
    assert.equal(codex.hooks.PreToolUse.length, 2)
    assert.equal(codex.hooks.UserPromptSubmit.length, 1)
    assert.equal(codex.hooks.UserPromptSubmit[0].matcher, undefined, 'UserPromptSubmit 不应设置多余 matcher')
    assert.equal(codex.hooks.Stop.length, 1)

    await execFile(CLI_BIN, ['install-hooks', '--uninstall', '--agy-hooks', agyHooksPath, '--codex-hooks', codexHooksPath], { encoding: 'utf8' })
    const agyAfter = JSON.parse(readFileSync(agyHooksPath, 'utf8')) as Record<string, unknown>
    assert.equal('super-agent-auto-route' in agyAfter, false)
    assert.ok('safety-guard' in agyAfter)
    const codexAfter = JSON.parse(readFileSync(codexHooksPath, 'utf8')) as { hooks: Record<string, any[]> }
    assert.equal(codexAfter.hooks.SessionStart.length, 1)
    assert.equal(codexAfter.hooks.UserPromptSubmit, undefined)
  })
})

test('2. Hook 实进程 E2E：直通放行、离线 Fail-Open、反环境变量误判、四层 Worker 豁免与写拦截', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'home')
    const workspace = join(dir, 'repo')
    mkdirSync(workspace, { recursive: true })
    const realWorkspace = realpathSync(workspace)
    const paths = resolvePaths({ homeDir })
    const adapter = new InMemoryExecutorAdapter()
    const coordinator = new CoordinatorServer({
      paths,
      port: 0,
      settings: withFeatures(['codexSurface', 'agyCliSurface']),
      adapters: { memory: adapter },
      coalesceMs: 50,
      residentRouterHandler: async input => ({
        reply: `ok:${input.envelope.kind === 'window' ? `${input.envelope.surface}:${input.envelope.clientSessionId}:${input.envelope.workspace}` : 'ext'}`,
      }),
    })
    await coordinator.start()

    try {
      assert.equal(coordinator.domain.getAutoRoutePolicy().defaultMode, 'passthrough')
      await execFile(CLI_BIN, ['on', '--home', homeDir], { encoding: 'utf8' })
      const defaultPrompt = await runHookSubprocess(
        ['--host', 'agy', '--event', 'PreInvocation', '--home', homeDir],
        {
          conversationId: 'conv-native-1',
          invocationNum: 0,
          lastUserInput: '改一下 README',
          workspacePaths: [workspace],
          transcriptPath: join(dir, '.gemini', 'antigravity', 'brain', 'conv-native-1', 'transcript.jsonl'),
        },
      )
      assert.equal(defaultPrompt.code, 0)
      const defaultParsed = JSON.parse(defaultPrompt.stdout)
      assert.equal(defaultParsed.terminationBehavior, 'terminate')
      assert.equal(defaultParsed.injectSteps?.[0]?.systemMessage?.systemMessage, '')
      assert.ok(defaultParsed.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown?.includes('agy-app:conv-native-1'))

      await execFile(CLI_BIN, ['off', '--home', homeDir], { encoding: 'utf8' })
      const passPrompt = await runHookSubprocess(
        ['--host', 'agy', '--event', 'PreInvocation', '--home', homeDir],
        {
          conversationId: 'conv-native-1',
          invocationNum: 0,
          lastUserInput: '改一下 README',
          workspacePaths: [workspace],
          transcriptPath: join(dir, '.gemini', 'antigravity', 'brain', 'conv-native-1', 'transcript.jsonl'),
        },
      )
      assert.equal(passPrompt.code, 0)
      const passParsed = JSON.parse(passPrompt.stdout)
      assert.ok(passParsed.injectSteps?.[0]?.systemMessage?.systemMessage?.includes('最近后台回执上下文'))
      const passPrompt2 = await runHookSubprocess(
        ['--host', 'agy', '--event', 'PreInvocation', '--home', homeDir],
        {
          conversationId: 'conv-native-1',
          invocationNum: 0,
          lastUserInput: '再改一下 README',
          workspacePaths: [workspace],
          transcriptPath: join(dir, '.gemini', 'antigravity', 'brain', 'conv-native-1', 'transcript.jsonl'),
        },
      )
      assert.equal(passPrompt2.code, 0)
      assert.deepEqual(JSON.parse(passPrompt2.stdout), {})

      await execFile(CLI_BIN, ['on', '--home', homeDir], { encoding: 'utf8' })
      const { stdout: policyOut } = await execFile(CLI_BIN, ['policy', '--home', homeDir], { encoding: 'utf8' })
      assert.equal(JSON.parse(policyOut).policy.defaultMode, 'auto-route')

      const agyCliPrompt = await runHookSubprocess(
        ['--host', 'agy', '--event', 'PreInvocation', '--home', homeDir],
        {
          conversationId: 'conv-cli-nows',
          invocationNum: 0,
          lastUserInput: '总结一下',
          workspacePaths: [],
          transcriptPath: join(dir, '.gemini', 'antigravity-cli', 'brain', 'conv-cli-nows', '.system_generated', 'logs', 'transcript.jsonl'),
        },
        { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:49999' },
      )
      const agyCliParsed = JSON.parse(agyCliPrompt.stdout) as { terminationBehavior?: string; errorMessage?: unknown; injectSteps?: Array<{ errorMessage?: { userMessage?: string } }> }
      assert.equal(agyCliParsed.terminationBehavior, 'terminate')
      assert.equal(agyCliParsed.errorMessage, undefined)
      const injectedText = agyCliParsed.injectSteps?.[0]?.errorMessage?.userMessage ?? ''
      assert.ok(injectedText.includes('agy-cli:conv-cli-nows'))
      assert.ok(injectedText.includes(NO_WORKSPACE))

      const inv1 = await runHookSubprocess(
        ['--host', 'agy', '--event', 'PreInvocation', '--home', homeDir],
        { conversationId: 'conv-cli-nows', invocationNum: 1, lastUserInput: '总结一下', workspacePaths: [] },
      )
      assert.deepEqual(JSON.parse(inv1.stdout), {})

      const denyAgyWrite = await runHookSubprocess(
        ['--host', 'agy', '--event', 'PreToolUse', '--home', homeDir],
        {
          conversationId: 'conv-app-1',
          workspacePaths: [workspace],
          transcriptPath: join(dir, '.gemini', 'antigravity', 'brain', 'conv-app-1', 'transcript.jsonl'),
          toolCall: { name: 'write_to_file', args: { TargetFile: join(workspace, 'a.ts') } },
        },
      )
      assert.equal(JSON.parse(denyAgyWrite.stdout).decision, 'deny')

      const denyCodexPatch = await runHookSubprocess(
        ['--host', 'codex', '--event', 'PreToolUse', '--home', homeDir],
        {
          session_id: 'thr-codex-1',
          cwd: workspace,
          tool_name: 'ApplyPatch',
          tool_input: { patch: '*** Begin Patch\n*** Update File: src/app.ts\n*** End Patch' },
        },
      )
      assert.equal(JSON.parse(denyCodexPatch.stdout).decision, 'block')

      const allowMcp = await runHookSubprocess(
        ['--host', 'agy', '--event', 'PreToolUse', '--home', homeDir],
        {
          conversationId: 'conv-app-1',
          workspacePaths: [workspace],
          toolCall: { name: 'call_mcp_tool', args: { ServerName: 'super-agent', ToolName: 'sa_submit' } },
        },
      )
      assert.equal(JSON.parse(allowMcp.stdout).decision, 'allow')

      const denyCompoundShell = await runHookSubprocess(
        ['--host', 'codex', '--event', 'PreToolUse', '--home', homeDir],
        {
          session_id: 'thr-codex-1',
          cwd: workspace,
          tool_name: 'Bash',
          tool_input: { command: 'super-agent status && touch hacked.txt' },
        },
      )
      assert.equal(JSON.parse(denyCompoundShell.stdout).decision, 'block')

      const allowReadShell = await runHookSubprocess(
        ['--host', 'codex', '--event', 'PreToolUse', '--home', homeDir],
        {
          session_id: 'thr-codex-1',
          cwd: workspace,
          tool_name: 'Bash',
          tool_input: { command: 'git status && rg -n Router src' },
        },
      )
      assert.deepEqual(JSON.parse(allowReadShell.stdout), {})

      const guardArt = evaluatePreToolGuard({
        toolName: 'write_to_file',
        toolArgs: { TargetFile: join(dir, 'home-fake', '.gemini', 'antigravity-cli', 'brain', 'sess-art', 'plan.md') },
        surface: 'agy-cli',
        sessionId: 'sess-art',
        workspace: realWorkspace,
        homeDir: join(dir, 'home-fake'),
      })
      assert.equal(guardArt.allow, true)

      const workerPrompt = await runHookSubprocess(
        ['--host', 'agy', '--event', 'PreInvocation', '--home', homeDir],
        {
          conversationId: 'worker-app-first-turn',
          invocationNum: 0,
          lastUserInput: '[Super Agent Worker Assignment]\nticketId: T-99\n写文件',
          workspacePaths: [workspace],
          transcriptPath: join(dir, '.gemini', 'antigravity', 'brain', 'worker-app-first-turn', 'transcript.jsonl'),
        },
      )
      assert.deepEqual(JSON.parse(workerPrompt.stdout), {})
      const workerToolAfterClaim = await runHookSubprocess(
        ['--host', 'agy', '--event', 'PreToolUse', '--home', homeDir],
        {
          conversationId: 'worker-app-first-turn',
          workspacePaths: [workspace],
          toolCall: { name: 'write_to_file', args: { TargetFile: join(workspace, 'b.ts') } },
        },
      )
      assert.equal(JSON.parse(workerToolAfterClaim.stdout).decision, 'allow')

      const slashOff = await runHookSubprocess(
        ['--host', 'codex', '--event', 'UserPromptSubmit', '--home', homeDir],
        { session_id: 'thr-codex-1', cwd: workspace, prompt: '/sa off' },
      )
      assert.ok(JSON.parse(slashOff.stdout).reason.includes('passthrough'))
      assert.equal(coordinator.domain.getAutoRoutePolicy().defaultMode, 'passthrough')
    } finally {
      await coordinator.stop()
    }

    await execFile(CLI_BIN, ['on', '--home', homeDir], { encoding: 'utf8' })
    const offlineWrite = await runHookSubprocess(
      ['--host', 'agy', '--event', 'PreToolUse', '--home', homeDir],
      {
        conversationId: 'conv-offline',
        workspacePaths: [workspace],
        toolCall: { name: 'write_to_file', args: { TargetFile: join(workspace, 'c.ts') } },
      },
    )
    assert.equal(JSON.parse(offlineWrite.stdout).decision, 'allow', '守护未存活时必须 Fail-Open 不锁死编辑器')
    const { stdout: offRes } = await execFile(CLI_BIN, ['off', '--home', homeDir], { encoding: 'utf8' })
    assert.equal(JSON.parse(offRes).offline, true)
    assert.equal(JSON.parse(offRes).policy.defaultMode, 'passthrough')
  })
})

test('3. 多路复用桥接并发飞行：sa_wait 挂起期间不阻塞同桥接并发调用，且 Attention/完工秒级唤醒', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'home')
    const workspace = join(dir, 'repo-wait')
    mkdirSync(workspace, { recursive: true })
    const paths = resolvePaths({ homeDir })
    const adapter = new InMemoryExecutorAdapter()
    const coordinator = new CoordinatorServer({ paths, port: 0, adapters: { memory: adapter }, coalesceMs: 40 })
    await coordinator.start()

    const cleanEnv: NodeJS.ProcessEnv = { ...process.env }
    delete cleanEnv.ANTIGRAVITY_CONVERSATION_ID
    delete cleanEnv.ANTIGRAVITY_LS_ADDRESS
    delete cleanEnv.ANTIGRAVITY_CSRF_TOKEN
    delete cleanEnv.ANTIGRAVITY_PROJECT_ID
    delete cleanEnv.CODEX_THREAD_ID
    delete cleanEnv.CODEX_SANDBOX
    const bridge = spawn(process.execPath, [BRIDGE_BIN, '--home', homeDir], {
      cwd: workspace,
      env: cleanEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const rl = createInterface({ input: bridge.stdout })
    const pending = new Map<number, (msg: any) => void>()
    rl.on('line', line => {
      const msg = JSON.parse(line)
      if (msg.id !== undefined && pending.has(msg.id)) {
        const resolveFn = pending.get(msg.id)!
        pending.delete(msg.id)
        resolveFn(msg)
      }
    })
    const sendRpc = (id: number, method: string, params: Record<string, unknown> = {}) => new Promise<any>(resolveFn => {
      pending.set(id, resolveFn)
      bridge.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })

    try {
      const init = await sendRpc(1, 'initialize', {})
      assert.ok(init.result?.serverInfo?.name === 'super-agent')
      assert.equal(init.result?.capabilities?.tools?.listChanged, true)
      assert.equal(init.result?.capabilities?.resources?.listChanged, true)

      const submitRes = await sendRpc(2, 'tools/call', {
        name: 'sa_submit',
        arguments: {
          opId: 'sub-wait-1',
          surface: 'agy-app',
          clientSessionId: 'real-tab-1',
          workspace,
          message: '测试并发唤醒',
          tasks: [{ title: 'Wait-Task', instructions: '运行中', mode: 'live_read', role: 'worker' }],
        },
      })
      assert.equal(submitRes.error, undefined, submitRes.error?.message ?? '')
      const ticket = submitRes.result.structuredContent.tickets[0]
      assert.equal(ticket.clientSessionId, 'real-tab-1')

      const waitPromise = sendRpc(3, 'tools/call', {
        name: 'sa_wait',
        arguments: { ticketIds: [ticket.id], timeoutMs: 10_000, surface: 'agy-app', clientSessionId: 'real-tab-1' },
      })

      const statusWhileWaiting = await sendRpc(4, 'tools/call', {
        name: 'sa_status',
        arguments: { surface: 'agy-app', clientSessionId: 'real-tab-2', all: true },
      })
      assert.equal(statusWhileWaiting.error, undefined)
      assert.equal(statusWhileWaiting.result.structuredContent.tickets.length, 1)

      adapter.markExited(ticket.assignmentId)
      const token = readFileSync(coordinator.domain.workerTokenPathFor(ticket.id, ticket.assignmentId, ticket.generation), 'utf8').trim()
      const wRes = await fetch(`http://127.0.0.1:${coordinator.port}/mcp/worker`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 10,
          method: 'tools/call',
          params: { name: 'sa_worker_report', arguments: { summary: 'done', accepted: true } },
        }),
      })
      assert.equal(wRes.status, 200)

      const waitResult = await waitPromise
      const payload = waitResult.result.structuredContent
      assert.equal(payload.wokenBy, 'settled')
      assert.equal(payload.settled, true)
      assert.equal(payload.tickets[0].status, 'completed')
    } finally {
      rl.close()
      bridge.stdin.end()
      await coordinator.stop()
    }
  })
})

test('4. 双宿主转录 Token 采集与会前基线扣除、Router/Worker 严格两分账无重计', async () => {
  await withTempDir(async dir => {
    const rolloutPath = join(dir, 'rollout-codex-test.jsonl')
    writeFileSync(rolloutPath, [
      JSON.stringify({
        timestamp: '2026-12-11T08:00:00Z',
        type: 'event_msg',
        payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 1000, cached_input_tokens: 700, output_tokens: 100, reasoning_output_tokens: 50, total_tokens: 1100 } } },
      }),
      JSON.stringify({
        timestamp: '2026-12-11T08:01:00Z',
        type: 'event_msg',
        payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 2500, cached_input_tokens: 2000, output_tokens: 300, reasoning_output_tokens: 120, total_tokens: 2800 }, model_context_window: 200000 } },
      }),
    ].join('\n') + '\n')

    const codexUsage = readCodexRolloutUsage({ transcriptPath: rolloutPath })!
    assert.equal(codexUsage.inputTokens, 2500, 'Codex input_tokens 已含 cached，严禁二次累加')
    assert.equal(codexUsage.cachedInputTokens, 2000)
    assert.equal(codexUsage.outputTokens, 300)
    assert.equal(codexUsage.totalTokens, 2800)

    const agyTranscriptPath = join(dir, 'agy-transcript.jsonl')
    writeFileSync(agyTranscriptPath, `${JSON.stringify({ step_index: 1, input_tokens: 100, cache_read_tokens: 400, output_tokens: 50, created_at: '2026-12-11T08:00:00Z' })}\n{"step_index":2,"in`)
    const uPart1 = readAgyTranscriptUsage({ transcriptPath: agyTranscriptPath, source: 'agy-app' })!
    assert.equal(uPart1.inputTokens, 500)
    assert.equal(uPart1.totalTokens, 550)
    writeFileSync(agyTranscriptPath, [
      JSON.stringify({ step_index: 1, input_tokens: 100, cache_read_tokens: 400, output_tokens: 50, created_at: '2026-12-11T08:00:00Z' }),
      JSON.stringify({ step_index: 2, input_tokens: 50, cache_read_tokens: 100, output_tokens: 25, created_at: '2026-12-11T08:01:00Z' }),
    ].join('\n') + '\n')
    const uPart2 = readAgyTranscriptUsage({ transcriptPath: agyTranscriptPath, source: 'agy-app' })!
    assert.equal(uPart2.inputTokens, 650)
    assert.equal(uPart2.totalTokens, 725)

    const homeDir = join(dir, 'home')
    const workspace = join(dir, 'repo-acct')
    mkdirSync(workspace, { recursive: true })
    const paths = resolvePaths({ homeDir })
    const coordinator = new CoordinatorServer({
      paths,
      port: 0,
      adapters: { memory: new InMemoryExecutorAdapter() },
      coalesceMs: 40,
      residentRouterHandler: async input => ({
        reply: `resident-ok:${input.items.map(i => i.text).join('|')}`,
      }),
    })
    await coordinator.start()
    try {
      const routerRollout = join(dir, 'router-rollout.jsonl')
      writeFileSync(routerRollout, `${JSON.stringify({
        timestamp: '2026-12-11T08:00:00Z',
        type: 'event_msg',
        payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 10000, cached_input_tokens: 8000, output_tokens: 500, total_tokens: 10500 } } },
      })}\n`)

      const hb1 = await fetch(`http://127.0.0.1:${coordinator.port}/router/heartbeat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coordinator.authToken}` },
        body: JSON.stringify({ surface: 'codex-cli', clientSessionId: 'thr-router-1', workspace, status: 'active', transcriptPath: routerRollout }),
      })
      assert.equal(hb1.status, 200)
      coordinator.domain.setAutoRoutePolicy({ defaultMode: 'auto-route', resetSurfaces: true })
      await fetch(`http://127.0.0.1:${coordinator.port}/router/heartbeat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coordinator.authToken}` },
        body: JSON.stringify({ surface: 'codex-cli', clientSessionId: 'thr-router-1', workspace, status: 'active', transcriptPath: routerRollout }),
      })

      writeFileSync(routerRollout, [
        JSON.stringify({
          timestamp: '2026-12-11T08:00:00Z',
          type: 'event_msg',
          payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 10000, cached_input_tokens: 8000, output_tokens: 500, total_tokens: 10500 } } },
        }),
        JSON.stringify({
          timestamp: '2026-12-11T08:02:00Z',
          type: 'event_msg',
          payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 11000, cached_input_tokens: 8800, output_tokens: 700, total_tokens: 11700 } } },
        }),
      ].join('\n') + '\n')

      await fetch(`http://127.0.0.1:${coordinator.port}/router/heartbeat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coordinator.authToken}` },
        body: JSON.stringify({ surface: 'codex-cli', clientSessionId: 'thr-router-1', workspace, status: 'idle', transcriptPath: routerRollout }),
      })

      const tickets = coordinator.domain.submit({
        opId: 'sub-acct-1',
        workspace,
        message: '验证两分账',
        channel: { surface: 'codex-cli', clientSessionId: 'thr-router-1' },
        tasks: [{ title: 'Worker-1', instructions: 'run', mode: 'live_read', role: 'worker' }],
      })
      await coordinator.runDispatchTick()
      const wToken = readFileSync(coordinator.domain.workerTokenPathFor(tickets[0]!.id, coordinator.domain.get(tickets[0]!.id)!.assignmentId!, 1), 'utf8').trim()
      await fetch(`http://127.0.0.1:${coordinator.port}/mcp/worker`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${wToken}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 21,
          method: 'tools/call',
          params: { name: 'sa_worker_progress', arguments: { checkpoint: 'ok', tokenUsage: { inputTokens: 3000, cachedInputTokens: 1000, outputTokens: 500, totalTokens: 3500 } } },
        }),
      })

      const initRes = await fetch(`http://127.0.0.1:${coordinator.port}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coordinator.authToken}`, 'x-super-agent-multiplexed': '1' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      })
      const sid = initRes.headers.get('mcp-session-id')!
      const statusRes = await fetch(`http://127.0.0.1:${coordinator.port}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coordinator.authToken}`, 'Mcp-Session-Id': sid },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'sa_status', arguments: { all: true } } }),
      })
      const statusData = (await statusRes.json() as any).result.structuredContent
      assert.equal(statusData.routerSelfTokenUsage.totalTokens, 1200, '必须扣除历史原生基线 10500，仅计入 1200')
      assert.equal(statusData.workerPoolTokenUsage.totalTokens, 3500)
      assert.equal(statusData.totalTokenUsage.totalTokens, 4700, '总消耗必须严格等于 1200 + 3500，绝不重计')
      assert.equal(statusData.routerSessions.length, 1)
      assert.equal(statusData.routerSessions[0].selfTokenUsage.totalTokens, 1200)
      assert.equal(statusData.routerSessions[0].spawnedWorkerTokenUsage.totalTokens, 3500)
      assert.equal(statusData.routerSessions[0].attributedTokenUsage.totalTokens, 4700)
    } finally {
      await coordinator.stop()
    }
  })
})

test('5. Coordinator 重启后桥接自动重连并下发 list_changed 通知，旧缓存面板给出刷新提示', async () => {
  assert.ok(renderPanelHtml().includes('宿主 MCP 工具列表仍为旧缓存'))

  await withTempDir(async dir => {
    const homeDir = join(dir, 'home')
    const paths = resolvePaths({ homeDir })
    let coordinator = new CoordinatorServer({ paths, port: 0, adapters: { memory: new InMemoryExecutorAdapter() }, coalesceMs: 40 })
    await coordinator.start()

    const cleanEnv: NodeJS.ProcessEnv = { ...process.env }
    delete cleanEnv.ANTIGRAVITY_CONVERSATION_ID
    delete cleanEnv.ANTIGRAVITY_LS_ADDRESS
    delete cleanEnv.ANTIGRAVITY_CSRF_TOKEN
    delete cleanEnv.ANTIGRAVITY_PROJECT_ID
    delete cleanEnv.CODEX_THREAD_ID
    delete cleanEnv.CODEX_SANDBOX
    const bridge = spawn(process.execPath, [BRIDGE_BIN, '--home', homeDir], {
      env: cleanEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const rl = createInterface({ input: bridge.stdout })
    const pending = new Map<number, (msg: any) => void>()
    const notifications: any[] = []
    rl.on('line', line => {
      const msg = JSON.parse(line)
      if (msg.id !== undefined && pending.has(msg.id)) {
        const resolveFn = pending.get(msg.id)!
        pending.delete(msg.id)
        resolveFn(msg)
      } else if (msg.id === undefined && msg.method) {
        notifications.push(msg)
      }
    })
    const sendRpc = (id: number, method: string, params: Record<string, unknown> = {}) => new Promise<any>(resolveFn => {
      pending.set(id, resolveFn)
      bridge.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })

    try {
      const init = await sendRpc(1, 'initialize', {})
      assert.equal(init.result?.capabilities?.tools?.listChanged, true)
      assert.equal(init.result?.capabilities?.resources?.listChanged, true)
      assert.equal(notifications.length, 0, '首次握手不应误发重连变更通知')

      const getBefore = await sendRpc(2, 'tools/call', { name: 'sa_policy', arguments: { action: 'get' } })
      assert.equal(getBefore.error, undefined)
      assert.equal(getBefore.result.structuredContent.policy.defaultMode, 'passthrough')

      await coordinator.stop()
      coordinator = new CoordinatorServer({ paths, port: 0, adapters: { memory: new InMemoryExecutorAdapter() }, coalesceMs: 40 })
      await coordinator.start()

      const [setRes, statusRes] = await Promise.all([
        sendRpc(3, 'tools/call', { name: 'sa_policy', arguments: { opId: 'pol-reconnect-1', action: 'set', defaultMode: 'passthrough' } }),
        sendRpc(4, 'tools/call', { name: 'sa_status', arguments: { all: true } }),
      ])
      assert.equal(setRes.error, undefined, setRes.error?.message ?? '')
      assert.equal(setRes.result.structuredContent.policy.defaultMode, 'passthrough')
      assert.equal(statusRes.error, undefined, statusRes.error?.message ?? '')
      assert.equal(statusRes.result.structuredContent.policy.defaultMode, 'passthrough')

      assert.equal(notifications.filter(n => n.method === 'notifications/tools/list_changed').length, 1)
      assert.equal(notifications.filter(n => n.method === 'notifications/resources/list_changed').length, 1)
    } finally {
      rl.close()
      bridge.stdin.end()
      await coordinator.stop()
    }
  })
})

test('6. sa_wait 120s 上限、sa_submit tasks Schema 与全双工异步 Router 提示词', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'home')
    const workspace = join(dir, 'repo-wait-schema')
    mkdirSync(workspace, { recursive: true })
    const paths = resolvePaths({ homeDir })
    const coordinator = new CoordinatorServer({
      paths,
      port: 0,
      adapters: { memory: new InMemoryExecutorAdapter() },
      coalesceMs: 40,
      residentRouterHandler: async input => ({
        reply: `resident-ok:${input.items.map(i => i.text).join('|')}`,
      }),
    })
    await coordinator.start()

    try {
      const initRes = await fetch(`http://127.0.0.1:${coordinator.port}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coordinator.authToken}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      })
      const sid = initRes.headers.get('mcp-session-id')!
      const listRes = await fetch(`http://127.0.0.1:${coordinator.port}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coordinator.authToken}`, 'Mcp-Session-Id': sid },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      })
      const tools = ((await listRes.json()) as { result: { tools: Array<{ name: string; description: string; inputSchema: any }> } }).result.tools
      const waitTool = tools.find(t => t.name === 'sa_wait')!
      assert.equal(waitTool.inputSchema.properties.timeoutMs.maximum, 120000)
      assert.ok(waitTool.description.includes('仅在用户明确要求同步等待时调用') && waitTool.description.includes('常规异步派单严禁使用'))

      const submitTool = tools.find(t => t.name === 'sa_submit')!
      const taskItemProps = submitTool.inputSchema.properties.tasks.items.properties
      assert.ok(taskItemProps.title && taskItemProps.instructions && taskItemProps.mode && taskItemProps.role && taskItemProps.dependencies)

      await execFile(CLI_BIN, ['on', '--home', homeDir], { encoding: 'utf8' })
      const hookOut = await runHookSubprocess(
        ['--host', 'agy', '--event', 'PreInvocation', '--home', homeDir],
        {
          conversationId: 'conv-pinned-router',
          invocationNum: 0,
          lastUserInput: '继续优化刚才的工单',
          workspacePaths: [workspace],
          transcriptPath: join(dir, '.gemini', 'antigravity', 'brain', 'conv-pinned-router', 'transcript.jsonl'),
        },
      )
      const parsed = JSON.parse(hookOut.stdout) as { terminationBehavior?: string; injectSteps?: { systemMessage: { systemMessage: string; metadata?: { user_markdown?: string } } }[] }
      assert.equal(parsed.terminationBehavior, 'terminate')
      assert.equal(parsed.injectSteps?.[0]?.systemMessage?.systemMessage, '')
      assert.equal(parsed.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown, 'resident-ok:继续优化刚才的工单')
    } finally {
      await coordinator.stop()
    }
  })
})

test('7. /router/heartbeat 仅在 active 发话时顺风车回投 pending Outbox 且不重复消费', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'home')
    const workspace = join(dir, 'repo-hb-outbox')
    mkdirSync(workspace, { recursive: true })
    const paths = resolvePaths({ homeDir })
    const adapter = new InMemoryExecutorAdapter()
    const coordinator = new CoordinatorServer({
      paths,
      port: 0,
      settings: withFeatures(['codexSurface', 'agyCliSurface']),
      adapters: { memory: adapter },
      coalesceMs: 20,
      residentRouterHandler: async () => ({ reply: '已收到' }),
    })
    await coordinator.start()

    try {
      await execFile(CLI_BIN, ['on', '--home', homeDir], { encoding: 'utf8' })
      const clientSessionId = 'conv-hb-outbox-1'
      const transcriptPath = join(dir, '.gemini', 'antigravity', 'brain', clientSessionId, 'transcript.jsonl')
      mkdirSync(join(dir, '.gemini', 'antigravity', 'brain', clientSessionId), { recursive: true })
      writeFileSync(transcriptPath, '')

      const initRes = await fetch(`http://127.0.0.1:${coordinator.port}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${coordinator.authToken}`,
          'x-super-agent-surface': 'agy-app',
          'x-super-agent-client-session': clientSessionId,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      })
      const sid = initRes.headers.get('mcp-session-id')!
      const submitRes = await fetch(`http://127.0.0.1:${coordinator.port}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coordinator.authToken}`, 'Mcp-Session-Id': sid },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'sa_submit',
            arguments: {
              surface: 'agy-app',
              clientSessionId,
              workspace,
              message: '异步构建测试',
              tasks: [{ title: '异步测试', instructions: '运行验证', mode: 'live_read' }],
            },
          },
        }),
      })
      const submitJson = await submitRes.json() as { result: { structuredContent: { tickets: Array<{ id: string; assignmentId: string }> } } }
      const ticket = submitJson.result.structuredContent.tickets[0]!

      adapter.markExited(ticket.assignmentId)
      const tokenPath = coordinator.domain.workerTokenPathFor(ticket.id, ticket.assignmentId, 1)
      const workerToken = readFileSync(tokenPath, 'utf8').trim()
      await fetch(`http://127.0.0.1:${coordinator.port}/mcp/worker`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${workerToken}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'sa_worker_report', arguments: { summary: '异步单已顺利完工', accepted: true } },
        }),
      })

      await runHookSubprocess(
        ['--host', 'agy', '--event', 'SessionStart', '--home', homeDir],
        { conversationId: clientSessionId, workspacePaths: [workspace], transcriptPath },
      )
      assert.ok(coordinator.domain.store.listOutbox('pending').length >= 1, 'SessionStart 不得消费 pending Outbox')

      const activeHook = await runHookSubprocess(
        ['--host', 'agy', '--event', 'PreInvocation', '--home', homeDir],
        {
          conversationId: clientSessionId,
          invocationNum: 0,
          lastUserInput: '继续做下一件事',
          workspacePaths: [workspace],
          transcriptPath,
        },
      )
      const parsed = JSON.parse(activeHook.stdout) as { terminationBehavior?: string; injectSteps?: { systemMessage: { metadata?: { user_markdown?: string } } }[] }
      assert.equal(parsed.terminationBehavior, 'terminate')
      const directive = parsed.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown ?? ''
      assert.ok(directive.includes('后台回执'), 'active 回合应内联回投 deliveredOutbox')
      assert.ok(directive.includes('异步测试'), '有标题工单回执应优先展示任务标题')
      assert.ok(!directive.includes('[T-'), '有标题工单回执不应以 T-编号开头')
      assert.equal(coordinator.domain.store.listOutbox('pending').length, 0, 'active 回合确认后应原子标为 sent')

      const secondHook = await runHookSubprocess(
        ['--host', 'agy', '--event', 'PreInvocation', '--home', homeDir],
        {
          conversationId: clientSessionId,
          invocationNum: 0,
          lastUserInput: '再发一句',
          workspacePaths: [workspace],
          transcriptPath,
        },
      )
      const secondDirective = (JSON.parse(secondHook.stdout) as { injectSteps?: { systemMessage: { metadata?: { user_markdown?: string } } }[] }).injectSteps?.[0]?.systemMessage?.metadata?.user_markdown ?? ''
      assert.ok(!secondDirective.includes('后台回执'), '已消费的 Outbox 不应重复回投')
    } finally {
      await coordinator.stop()
    }
  })
})

test('8. Router 控制面返回体紧凑防 AGY Offload，sa_read 仍可完整读回 instructions', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'home')
    const workspace = join(dir, 'repo-compact')
    mkdirSync(workspace, { recursive: true })
    const paths = resolvePaths({ homeDir })
    const coordinator = new CoordinatorServer({ paths, port: 0, adapters: { memory: new InMemoryExecutorAdapter() }, coalesceMs: 20 })
    await coordinator.start()

    try {
      const initRes = await fetch(`http://127.0.0.1:${coordinator.port}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coordinator.authToken}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      })
      const sid = initRes.headers.get('mcp-session-id')!
      const longMarker = 'UNIQUE_LONG_INSTRUCTIONS_PAYLOAD_' + 'X'.repeat(6000)

      const callTool = async (id: number, name: string, args: Record<string, unknown>) => {
        const r = await fetch(`http://127.0.0.1:${coordinator.port}/mcp`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coordinator.authToken}`, 'Mcp-Session-Id': sid },
          body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
        })
        return (await r.json()) as { result: { content: Array<{ text: string }>; structuredContent: any } }
      }

      const submitRes = await callTool(2, 'sa_submit', {
        surface: 'agy-app',
        clientSessionId: 'conv-compact-1',
        workspace,
        message: '长指令测试',
        tasks: [{ title: '紧凑载荷测试', instructions: longMarker, mode: 'live_read' }],
      })
      const submitText = submitRes.result.content[0]!.text
      assert.ok(submitText.length < 4096, `sa_submit 返回体应紧凑 (<4096B)，实际 ${submitText.length}`)
      assert.ok(!submitText.includes('UNIQUE_LONG_INSTRUCTIONS_PAYLOAD_'), 'sa_submit 不应回传冗余 instructions 原文')
      const ticketId = submitRes.result.structuredContent.tickets[0].id as string

      const followRes = await callTool(3, 'sa_follow', { id: ticketId, text: '补充要求：' + 'Y'.repeat(500) })
      assert.ok(!followRes.result.content[0]!.text.includes('UNIQUE_LONG_INSTRUCTIONS_PAYLOAD_'))

      const controlRes = await callTool(4, 'sa_control', { id: ticketId, action: 'pause' })
      assert.ok(!controlRes.result.content[0]!.text.includes('UNIQUE_LONG_INSTRUCTIONS_PAYLOAD_'))

      const waitRes = await callTool(5, 'sa_wait', { ticketIds: [ticketId], timeoutMs: 200 })
      assert.ok(!waitRes.result.content[0]!.text.includes('UNIQUE_LONG_INSTRUCTIONS_PAYLOAD_'))

      const readRes = await callTool(6, 'sa_read', { ref: `ticket:${ticketId}` })
      assert.ok(readRes.result.content[0]!.text.includes('UNIQUE_LONG_INSTRUCTIONS_PAYLOAD_'), 'sa_read 仍应可完整按需召回 instructions')
    } finally {
      await coordinator.stop()
    }
  })
})

test('9. super-agent worker-progress / worker-report CLI 真实入口与 SSRF 校验', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'home')
    const workspace = join(dir, 'repo-worker-cli')
    mkdirSync(workspace, { recursive: true })
    const paths = resolvePaths({ homeDir })
    const adapter = new InMemoryExecutorAdapter()
    const coordinator = new CoordinatorServer({
      paths,
      port: 0,
      settings: withFeatures(['codexSurface', 'agyCliSurface']),
      adapters: { memory: adapter },
      coalesceMs: 20,
      residentRouterHandler: async () => ({ reply: '已收到' }),
    })
    await coordinator.start()

    try {
      const initRes = await fetch(`http://127.0.0.1:${coordinator.port}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coordinator.authToken}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      })
      const sid = initRes.headers.get('mcp-session-id')!
      const submitRes = await fetch(`http://127.0.0.1:${coordinator.port}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coordinator.authToken}`, 'Mcp-Session-Id': sid },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'sa_submit',
            arguments: {
              surface: 'agy-app',
              clientSessionId: 'conv-worker-cli-1',
              workspace,
              message: 'CLI 回报测试',
              tasks: [{ title: 'Worker CLI 交单', instructions: '测试 worker-report', mode: 'live_read' }],
            },
          },
        }),
      })
      const ticket = ((await submitRes.json()) as { result: { structuredContent: { tickets: Array<{ id: string; assignmentId: string }> } } }).result.structuredContent.tickets[0]!
      const tokenPath = coordinator.domain.workerTokenPathFor(ticket.id, ticket.assignmentId, 1)

      await assert.rejects(
        () => execFile(CLI_BIN, ['worker-report', '--token-file', tokenPath, '--url', 'https://example.com/mcp/worker', '--summary', 'bad'], { encoding: 'utf8' }),
        /仅允许本机环回地址/,
      )

      const progOut = await execFile(CLI_BIN, [
        'worker-progress',
        '--token-file', tokenPath,
        '--url', coordinator.workerMcpUrl,
        '--checkpoint', '已完成一半',
      ], { encoding: 'utf8' })
      assert.equal((JSON.parse(progOut.stdout) as { summary: string }).summary, '已完成一半')

      adapter.markExited(ticket.assignmentId)
      const repOut = await execFile(CLI_BIN, [
        'worker-report',
        '--token-file', tokenPath,
        '--url', coordinator.workerMcpUrl,
        '--accepted',
        '--summary', 'CLI 一键交单完工',
      ], { encoding: 'utf8' })
      assert.equal((JSON.parse(repOut.stdout) as { status: string }).status, 'completed')
    } finally {
      await coordinator.stop()
    }
  })
})

test('auto-route-hook: auto-route 模式下宿主原生斜杠命令直接透传不劫持', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'home')
    const workspace = join(dir, 'repo')
    mkdirSync(workspace, { recursive: true })
    const paths = resolvePaths({ homeDir })
    let routerCalls = 0
    const coordinator = new CoordinatorServer({
      paths,
      port: 0,
      adapters: { memory: new InMemoryExecutorAdapter() },
      coalesceMs: 50,
      residentRouterHandler: async () => {
        routerCalls += 1
        return { reply: 'should-not-happen' }
      },
    })
    await coordinator.start()
    try {
      await execFile(CLI_BIN, ['on', '--home', homeDir], { encoding: 'utf8' })
      for (const cmd of ['/compact', '/clear', '/fork', '/model']) {
        const res = await runHookSubprocess(
          ['--host', 'agy', '--event', 'PreInvocation', '--home', homeDir],
          {
            conversationId: 'conv-slash-1',
            invocationNum: 0,
            lastUserInput: cmd,
            workspacePaths: [workspace],
            transcriptPath: join(dir, '.gemini', 'antigravity', 'brain', 'conv-slash-1', 'transcript.jsonl'),
          },
        )
        assert.equal(res.code, 0, `${cmd} 应正常退出`)
        assert.deepEqual(JSON.parse(res.stdout), {}, `${cmd} 应透传返回空对象`)
      }
      assert.equal(routerCalls, 0, '宿主原生斜杠命令不得转发给 ResidentRouter')
    } finally {
      await coordinator.stop()
    }
  })
})

test('routerSessions: 启动与 TTL 复位陈旧 active（保留 updatedAt），过滤自污染且保留历史 Token 账本', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'home')
    const workspace = join(dir, 'repo')
    mkdirSync(workspace, { recursive: true })
    const paths = resolvePaths({ homeDir })
    let nowMs = Date.parse('2026-12-23T00:00:00.000Z')
    const clock = () => new Date(nowMs).toISOString()

    const c1 = new CoordinatorServer({
      paths,
      port: 0,
      adapters: { memory: new InMemoryExecutorAdapter() },
      clock,
      clockMs: () => nowMs,
      watchdogIntervalMs: null,
      notificationsEnabled: false,
    })
    await c1.start()
    const oldAt = '2026-12-21T04:12:05.000Z'
    c1.domain.store.upsertRouterSession({
      surface: 'agy-app',
      clientSessionId: 'stale-real-1',
      workspaceDir: workspace,
      status: 'active',
      transcriptPath: null,
      title: '旧窗口测试',
      baselineUsage: null,
      tokenUsage: {
        totalTokens: 1500,
        inputTokens: 1200,
        cachedInputTokens: 0,
        cacheWriteInputTokens: 0,
        outputTokens: 300,
        reasoningOutputTokens: 0,
        source: 'agy-app',
        updatedAt: oldAt,
      },
      createdAt: oldAt,
      updatedAt: oldAt,
    })
    c1.domain.store.upsertRouterSession({
      surface: 'agy-cli',
      clientSessionId: 'polluted-prompt-1',
      workspaceDir: workspace,
      status: 'active',
      transcriptPath: null,
      title: '你是 Super Agent 全局常驻轻量只读 Router。\n内部提示词',
      baselineUsage: null,
      tokenUsage: {
        totalTokens: 9999,
        inputTokens: 9000,
        cachedInputTokens: 0,
        cacheWriteInputTokens: 0,
        outputTokens: 999,
        reasoningOutputTokens: 0,
        source: 'agy-cli',
        updatedAt: oldAt,
      },
      createdAt: oldAt,
      updatedAt: oldAt,
    })
    c1.domain.store.upsertRouterSession({
      surface: 'agy-cli',
      clientSessionId: 'polluted-cwd-1',
      workspaceDir: join(dir, 'tmp', 'router-empty-cwd'),
      status: 'active',
      transcriptPath: null,
      title: '空目录自污染',
      baselineUsage: null,
      tokenUsage: null,
      createdAt: oldAt,
      updatedAt: oldAt,
    })
    await c1.stop()

    const c2 = new CoordinatorServer({
      paths,
      port: 0,
      adapters: { memory: new InMemoryExecutorAdapter() },
      clock,
      clockMs: () => nowMs,
      watchdogIntervalMs: null,
      notificationsEnabled: false,
    })
    await c2.start()
    try {
      const staleRow = c2.domain.store.getRouterSession('agy-app', 'stale-real-1')
      assert.equal(staleRow?.status, 'idle', '启动复位应将陈旧 active 改为 idle')
      assert.equal(staleRow?.updatedAt, oldAt, '启动复位必须保留原 updatedAt')

      const callStatus = async () => {
        const initRes = await fetch(`http://127.0.0.1:${c2.port}/mcp`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${c2.authToken}`, 'x-super-agent-multiplexed': '1' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
        })
        const sid = initRes.headers.get('mcp-session-id')!
        const res = await fetch(`http://127.0.0.1:${c2.port}/mcp`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${c2.authToken}`, 'Mcp-Session-Id': sid },
          body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'sa_status', arguments: { all: true } } }),
        })
        return (await res.json() as any).result.structuredContent
      }

      const afterStartup = await callStatus()
      assert.equal(afterStartup.routerSessions.length, 0, '无在途回合且无活跃工单时 routerSessions 必须为空')
      assert.equal(afterStartup.routerSelfTokenUsage?.totalTokens, 1500, '历史真实会话 Token 必须保留且排除自污染记录')
      assert.equal(afterStartup.totalTokenUsage?.totalTokens, 1500)

      const freshActiveAt = new Date(nowMs).toISOString()
      c2.domain.store.upsertRouterSession({
        surface: 'agy-app',
        clientSessionId: 'ttl-real-1',
        workspaceDir: workspace,
        status: 'active',
        transcriptPath: null,
        title: '短时会话',
        baselineUsage: null,
        tokenUsage: null,
        createdAt: freshActiveAt,
        updatedAt: freshActiveAt,
      })
      const withinTtl = await callStatus()
      assert.equal(withinTtl.routerSessions.length, 1)
      assert.equal(withinTtl.routerSessions[0].clientSessionId, 'ttl-real-1')

      nowMs += 5 * 60 * 1000 + 1000
      const afterTtl = await callStatus()
      assert.equal(afterTtl.routerSessions.length, 0, '超过 5 分钟无在途回合的 active 必须自动复位退出视图')
      const ttlRow = c2.domain.store.getRouterSession('agy-app', 'ttl-real-1')
      assert.equal(ttlRow?.status, 'idle')
      assert.equal(ttlRow?.updatedAt, freshActiveAt, 'TTL 复位必须保留原 updatedAt')
    } finally {
      await c2.stop()
    }
  })
})
