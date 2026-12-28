/** @author Pjh */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { AgyCliAdapter } from '../src/adapters/agy-cli.ts'
import { DEFAULT_HOST_ROUTING_SETTINGS, type HostRoutingSettings } from '../src/contracts.ts'
import { Domain } from '../src/domain.ts'
import {
  DEFAULT_FEATURE_FLAGS,
  FEATURE_FLAG_KEYS,
  featureDisabledMessage,
  parseFeatureFlags,
} from '../src/features.ts'
import { installHostHooks } from '../src/hooks-config.ts'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { resolvePaths } from '../src/paths.ts'
import { buildRouterContinuityLines } from '../src/router-context-cache.ts'
import { loadHostRoutingSettings } from '../src/settings.ts'
import { Watchdog } from '../src/watchdog.ts'
import { InMemoryExecutorAdapter } from './in-memory-adapter.ts'

const REPO_ROOT = resolve(import.meta.dirname, '..')
const CLI_BIN = join(REPO_ROOT, 'bin', 'super-agent.mjs')
const HOOK_BIN = join(REPO_ROOT, 'bin', 'auto-route-hook.mjs')

function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sa-features-')))
  return fn(dir).finally(() => rmSync(dir, { recursive: true, force: true }))
}

function makeSettings(overrides?: Partial<Record<(typeof FEATURE_FLAG_KEYS)[number], boolean>>): HostRoutingSettings {
  return {
    ...DEFAULT_HOST_ROUTING_SETTINGS,
    features: {
      ...DEFAULT_FEATURE_FLAGS,
      ...overrides,
    },
  }
}

async function mcpSessionCall(port: number, authToken: string, method: string, params: Record<string, unknown>) {
  const url = `http://127.0.0.1:${port}/mcp`
  const initRes = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${authToken}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  })
  assert.equal(initRes.status, 200)
  const sid = initRes.headers.get('mcp-session-id')
  assert.ok(sid)
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${authToken}`,
        'Mcp-Session-Id': sid,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method, params }),
    })
    return await res.json() as { result?: { tools?: Array<{ name: string }>; structuredContent?: unknown }; error?: { message: string } }
  } finally {
    await fetch(url, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${authToken}`, 'Mcp-Session-Id': sid },
    }).catch(() => {})
  }
}

test('features: 默认全部为 false，配置解析拒绝未知键与非布尔值', async () => {
  for (const key of FEATURE_FLAG_KEYS) {
    assert.equal(DEFAULT_FEATURE_FLAGS[key], false)
  }
  assert.equal(FEATURE_FLAG_KEYS.length, 15)
  assert.deepEqual(parseFeatureFlags(undefined), DEFAULT_FEATURE_FLAGS)
  assert.deepEqual(parseFeatureFlags({ decisionMemory: true }).decisionMemory, true)
  assert.deepEqual(parseFeatureFlags({ decisionMemory: true }).codexSurface, false)
  assert.throws(() => parseFeatureFlags({ unknownFlag: true }), /未知字段/)
  assert.throws(() => parseFeatureFlags({ codexSurface: 'yes' }), /必须为布尔值/)

  await withTempDir(async dir => {
    const badPath = join(dir, 'settings.json')
    writeFileSync(badPath, JSON.stringify({ features: { bogus: true } }), 'utf8')
    assert.throws(() => loadHostRoutingSettings(badPath), /未知字段/)

    const goodPath = join(dir, 'good.json')
    writeFileSync(goodPath, JSON.stringify({ features: { forgeDelivery: true } }), 'utf8')
    const loaded = loadHostRoutingSettings(goodPath)
    assert.equal(loaded.features?.forgeDelivery, true)
    assert.equal(loaded.features?.codexSurface, false)
  })
})

test('features: CLI 默认关闭 B/C 子命令，doctor 输出全部为 false，开启后恢复', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'home')
    const settingsPath = join(homeDir, 'settings.json')
    const env = { ...process.env, SUPER_AGENT_HOME: homeDir, SA_ISOLATED_TEST: '1', SA_FORBID_OFFICIAL_PORT: '43123' }

    const docRes = spawnSync(process.execPath, [CLI_BIN, 'doctor', '--home', homeDir], { cwd: REPO_ROOT, env, encoding: 'utf8' })
    assert.equal(docRes.status, 0, docRes.stderr)
    const docJson = JSON.parse(docRes.stdout) as { features: Record<string, boolean> }
    for (const key of FEATURE_FLAG_KEYS) {
      assert.equal(docJson.features[key], false, `doctor features.${key} 应默认 false`)
    }

    const disabledCases: Array<readonly [readonly string[], string]> = [
      [['codex'], 'codexSurface'],
      [['agy'], 'agyCliSurface'],
      [['inbox', '--surface', 'agy-cli', '--session', 's1'], 'agyCliSurface'],
      [['inbox', '--surface', 'codex-cli', '--session', 's1'], 'codexSurface'],
      [['await-outbox', '--surface', 'agy-cli'], 'agyCliSurface'],
      [['await-outbox', '--surface', 'codex-cli'], 'codexSurface'],
      [['takeover', 'T-01'], 'crossSurfaceTakeover'],
      [['watchdog', '--once'], 'independentWatchdog'],
      [['rex', '--dry-run'], 'rexObserver'],
      [['report', '--since', '24h'], 'ledgerReport'],
      [['canary'], 'canaryGate'],
      [['deploy', '--canary'], 'canaryGate'],
      [['poll-sources'], 'sourcePolling'],
      [['event', '--source', 'github', '--thread', 'github:o/r#1', '--text', 'hi'], 'sourcePolling'],
      [['subscribe', 'T-01', '--thread', 'github:o/r#1'], 'sourcePolling'],
      [['unsubscribe', '--thread', 'github:o/r#1'], 'sourcePolling'],
    ]
    for (const [args, key] of disabledCases) {
      const res = spawnSync(process.execPath, [CLI_BIN, ...args, '--home', homeDir], { cwd: REPO_ROOT, env, encoding: 'utf8' })
      assert.notEqual(res.status, 0, `${args.join(' ')} 默认应被关闭拦截`)
      assert.ok(res.stderr.includes('功能已关闭，见 docs/ROADMAP.md'), `${args.join(' ')} 缺少关闭提示: ${res.stderr}`)
      assert.ok(res.stderr.includes(key), `${args.join(' ')} 缺少开关键名 ${key}: ${res.stderr}`)
    }

    mkdirSync(homeDir, { recursive: true })
    writeFileSync(settingsPath, JSON.stringify({ features: { rexObserver: true, ledgerReport: true } }), 'utf8')
    const rexRes = spawnSync(process.execPath, [CLI_BIN, 'rex', '--dry-run', '--home', homeDir], { cwd: REPO_ROOT, env, encoding: 'utf8' })
    assert.equal(rexRes.status, 0, rexRes.stderr)
    const docEnabled = spawnSync(process.execPath, [CLI_BIN, 'doctor', '--home', homeDir], { cwd: REPO_ROOT, env, encoding: 'utf8' })
    const docEnabledJson = JSON.parse(docEnabled.stdout) as { features: Record<string, boolean> }
    assert.equal(docEnabledJson.features.rexObserver, true)
    assert.equal(docEnabledJson.features.ledgerReport, true)
    assert.equal(docEnabledJson.features.codexSurface, false)
  })
})

test('features: HTTP 路由、MCP 工具、Hook 入口与本地 Fast Path 门控行为', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'home')
    const repoDir = join(dir, 'repo')
    const paths = resolvePaths({ homeDir })
    const server = new CoordinatorServer({
      paths,
      port: 0,
      settings: makeSettings(),
      watchdogIntervalMs: null,
      notificationsEnabled: false,
      adapters: { 'agy-cli': new InMemoryExecutorAdapter() },
    })
    const port = await server.start()
    try {
      const base = `http://127.0.0.1:${port}`
      const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${server.authToken}` }

      for (const [url, method, body, key] of [
        ['/router/foreground', 'POST', { surface: 'agy-app', clientSessionId: 's', action: 'takeover' }, 'crossSurfaceTakeover'],
        ['/sources/poll', 'POST', {}, 'sourcePolling'],
        ['/threads/lifecycle', 'POST', { action: 'closed', thread: 'github:o/r#1' }, 'sourcePolling'],
        ['/events', 'POST', { source: 'github', thread: 'github:o/r#1', text: 'ext' }, 'sourcePolling'],
        ['/watchdog/explain?ticket=T-01', 'GET', undefined, 'independentWatchdog'],
      ] as const) {
        const res = await fetch(`${base}${url}`, {
          method,
          headers,
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        })
        assert.equal(res.status, 403, `${url} 默认应返回 403`)
        const json = await res.json() as { error: string }
        assert.equal(json.error, featureDisabledMessage(key))
      }

      const [ticket] = server.domain.submit({
        opId: 'fp-sub',
        workspace: repoDir,
        message: '测试本地直通',
        channel: { surface: 'agy-app', clientSessionId: 'app-s1' },
        tasks: [{ title: 'FP', instructions: 'run', mode: 'live_read', role: 'worker' }],
      })
      const fpRes = await fetch(`${base}/events`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          source: 'local',
          thread: `local:${ticket!.id}`,
          surface: 'agy-app',
          clientSessionId: 'app-s1',
          workspace: repoDir,
          text: '补充指令',
          human: true,
        }),
      })
      assert.equal(fpRes.status, 200)

      const toolsRes = await mcpSessionCall(port, server.authToken, 'tools/list', {})
      const toolNames = (toolsRes.result?.tools ?? []).map(t => t.name)
      for (const hidden of ['sa_memory', 'sa_subscribe', 'sa_takeover', 'sa_diagnose']) {
        assert.equal(toolNames.includes(hidden), false, `默认关闭时 tools/list 不应暴露 ${hidden}`)
      }
      assert.ok(toolNames.includes('sa_submit'))

      for (const [tool, key] of [
        ['sa_memory', 'decisionMemory'],
        ['sa_subscribe', 'sourcePolling'],
        ['sa_takeover', 'crossSurfaceTakeover'],
        ['sa_diagnose', 'independentWatchdog'],
      ] as const) {
        const callRes = await mcpSessionCall(port, server.authToken, 'tools/call', { name: tool, arguments: {} })
        assert.ok(callRes.error?.message.includes(featureDisabledMessage(key)), `${tool} 直调应返回关闭提示`)
      }

      writeFileSync(join(homeDir, 'auto-route-policy.json'), JSON.stringify({
        version: 2,
        defaultMode: 'auto-route',
        surfaces: { 'agy-app': 'inherit', 'agy-cli': 'inherit', 'codex-cli': 'inherit' },
        updatedAt: new Date().toISOString(),
      }), 'utf8')
      const hookEnv = { ...process.env, SUPER_AGENT_HOME: homeDir, SA_ISOLATED_TEST: '1', SA_FORBID_OFFICIAL_PORT: '43123' }
      const runHook = (host: string, payload: Record<string, unknown>) => spawnSync(
        process.execPath,
        [HOOK_BIN, '--host', host, '--event', 'PreToolUse', '--home', homeDir],
        { cwd: REPO_ROOT, env: hookEnv, input: JSON.stringify(payload), encoding: 'utf8' },
      )
      const codexHook = runHook('codex', { session_id: 'c1', cwd: repoDir, tool_name: 'Write', tool_input: { file_path: join(repoDir, 'a.txt') } })
      assert.equal(codexHook.stdout.trim(), '{}')
      const agyCliHook = runHook('agy', { conversationId: 'a1', workspacePaths: [repoDir], appDataDir: 'antigravity-cli', toolCall: { name: 'write_file', args: { Path: join(repoDir, 'a.txt') } } })
      assert.equal(JSON.parse(agyCliHook.stdout).decision, 'allow')
      const agyAppHook = runHook('agy', { conversationId: 'a2', workspacePaths: [repoDir], appDataDir: 'antigravity', toolCall: { name: 'write_file', args: { Path: join(repoDir, 'a.txt') } } })
      assert.equal(JSON.parse(agyAppHook.stdout).decision, 'deny')
    } finally {
      await server.stop()
    }
  })
})

test('features: domain、watchdog、router-context-cache、seatbelt 与 hooks-config 开关生效', async () => {
  await withTempDir(async dir => {
    const repoDir = join(dir, 'repo')
    const homeDir = join(dir, 'home')
    const paths = resolvePaths({ homeDir })
    const domain = new Domain({
      dbPath: paths.dbPath,
      settings: {
        ...makeSettings(),
        guardrails: { maxExclusiveExec: 4, defaultBudgetTokens: 10 },
      },
    })
    try {
      const adapter = new InMemoryExecutorAdapter()
      const [t] = domain.submit({
        opId: 'hb-1',
        workspace: repoDir,
        message: '关闭硬预算仍累计 Token',
        channel: { surface: 'agy-app', clientSessionId: 'app-1' },
        tasks: [{ title: 'HB', instructions: 'run', mode: 'live_read', role: 'worker' }],
      })
      await domain.dispatchLaunches({ 'agy-cli': adapter })
      const launched = domain.get(t!.id)!
      domain.recordTokenUsage(launched.assignmentId!, launched.generation, {
        totalTokens: 500,
        inputTokens: 400,
        cachedInputTokens: 0,
        cacheWriteInputTokens: 0,
        outputTokens: 100,
        reasoningOutputTokens: 0,
        source: 'agy-cli',
        updatedAt: new Date().toISOString(),
      })
      assert.equal(domain.get(t!.id)?.status, 'running', 'hardBudget=false 时不得触发自动熔断')
      assert.equal(domain.get(t!.id)?.tokenUsage?.totalTokens, 500, 'hardBudget=false 时仍累计 Token')

      const wd = new Watchdog({
        domain,
        adapters: { 'agy-cli': adapter },
        semanticProbe: () => ({ kind: 'semantic_transcript_spin', reason: 'spin', autoStop: true }),
      })
      const report = await wd.inspectOnce()
      assert.equal(report.reconciled.length, 0, 'watchdogAutoStop=false 时不得自动暂停')
      assert.equal(domain.get(t!.id)?.status, 'running')

      const lines = buildRouterContinuityLines({
        domain,
        envelope: {
          kind: 'window',
          surface: 'agy-app',
          clientSessionId: 'app-1',
          workspace: repoDir,
          workspaces: [repoDir],
        },
        includeTurnDigest: false,
      })
      assert.deepEqual(lines, [], 'decisionMemory=false 时不拉取长期决定快照')
    } finally {
      domain.close()
    }

    const seatbeltOffAdapter = new AgyCliAdapter({ paths, useSeatbelt: true, seatbeltFeatureEnabled: false })
    assert.equal(seatbeltOffAdapter.capabilities.isolation, 'process_group')

    const agyHooksPath = join(dir, 'agy-hooks.json')
    const codexHooksPath = join(dir, 'codex-hooks.json')
    const hookInstall = installHostHooks({ homeDir, agyHooksPath, codexHooksPath, codexSurfaceEnabled: false })
    assert.equal(hookInstall.agyUpdated, true)
    assert.equal(hookInstall.codexUpdated, false)
    assert.ok(readFileSync(agyHooksPath, 'utf8').includes('super-agent-auto-route'))
  })
})
