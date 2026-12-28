#!/usr/bin/env node
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const REPO_ROOT = resolve(import.meta.dirname, '../../../..')
const SUPER_AGENT_BIN = join(REPO_ROOT, 'bin', 'super-agent.mjs')
const AUTO_ROUTE_HOOK_BIN = join(REPO_ROOT, 'bin', 'auto-route-hook.mjs')
const OFFICIAL_HOME = join(homedir(), '.local', 'state', 'super-agent')
const OFFICIAL_DB = join(OFFICIAL_HOME, 'state.sqlite')
const OFFICIAL_PORT = 43123

function parseFlags(argv) {
  const positionals = []
  const flags = new Map()
  const booleans = new Set()
  const rest = []
  let stop = false
  for (let i = 0; i < argv.length; i++) {
    const cur = argv[i]
    if (stop) {
      rest.push(cur)
      continue
    }
    if (cur === '--') {
      stop = true
      continue
    }
    if (!cur.startsWith('--')) {
      positionals.push(cur)
      continue
    }
    const eq = cur.indexOf('=')
    if (eq >= 0) {
      flags.set(cur.slice(0, eq), cur.slice(eq + 1))
      continue
    }
    const next = argv[i + 1]
    if (next !== undefined && !next.startsWith('--')) {
      flags.set(cur, next)
      i++
    } else {
      booleans.add(cur)
    }
  }
  return { positionals, flags, booleans, rest }
}

function snapshotOfficialDb() {
  if (!existsSync(OFFICIAL_DB)) return { exists: false, mtimeMs: 0, size: 0 }
  const st = statSync(OFFICIAL_DB)
  return { exists: true, mtimeMs: st.mtimeMs, size: st.size }
}

function assertOfficialDbUntouched(baseline) {
  if (!baseline) return { checked: false, ok: true }
  const now = snapshotOfficialDb()
  const ok = baseline.exists === now.exists && baseline.mtimeMs === now.mtimeMs && baseline.size === now.size
  return { checked: true, ok, before: baseline, after: now }
}

function isolatedEnv(homeDir, extra = {}) {
  return {
    ...process.env,
    SUPER_AGENT_HOME: homeDir,
    SA_ISOLATED_TEST: '1',
    SA_FORBID_OFFICIAL_PORT: String(OFFICIAL_PORT),
    SA_DISABLE_NOTIFICATIONS: '1',
    ...extra,
  }
}

async function allocateFreePort() {
  for (let attempt = 0; attempt < 20; attempt++) {
    const port = await new Promise((resolvePort, reject) => {
      const srv = createServer()
      srv.on('error', reject)
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address()
        const p = typeof addr === 'object' && addr ? addr.port : 0
        srv.close(() => resolvePort(p))
      })
    })
    if (port > 0 && port !== OFFICIAL_PORT) return port
  }
  throw new Error('无法分配非 43123 的空闲回环端口')
}

function initGitRepo(repoDir) {
  mkdirSync(repoDir, { recursive: true })
  const git = (...args) => execFileSync('git', ['-C', repoDir, ...args], { stdio: 'pipe' })
  git('init', '-b', 'main')
  git('config', 'user.email', 'verify@example.invalid')
  git('config', 'user.name', 'Verify')
  writeFileSync(join(repoDir, 'CANARY.txt'), 'canary-ok\n', 'utf8')
  writeFileSync(join(repoDir, 'README.md'), '# Super Agent Verify Repo\n', 'utf8')
  git('add', 'CANARY.txt', 'README.md')
  git('-c', 'user.email=verify@example.invalid', '-c', 'user.name=Verify', 'commit', '-m', 'init verify repo')
  return realpathSync(repoDir)
}

function buildIsolatedSettings(mode) {
  const workerModel = mode === 'default' ? { model: null } : { model: 'gemini-helium-low' }
  const taskModels = mode === 'default'
    ? undefined
    : {
        simple: { model: 'gemini-helium-low' },
        standard: { model: 'gemini-helium-low' },
        complex: { model: 'gemini-helium-low' },
        analysis: { model: 'gemini-helium-low' },
      }
  return {
    schemaVersion: 2,
    defaultSurface: 'agy-cli',
    routerHost: 'agy-cli',
    routing: 'same-surface',
    guardrails: {
      maxExclusiveExec: 4,
      defaultBudgetTokens: 2_000_000,
      defaultMaxDurationMs: 600_000,
      defaultMaxSteps: 80,
    },
    archiveRetentionDays: 14,
    outboxRetentionDays: 7,
    routerSessionArchiveDays: 7,
    pools: {
      'agy-app': {
        maxWorkers: 2,
        adapter: 'agy-cli',
        roles: { router: { model: 'gemini-helium-low' }, worker: workerModel, watchdog: { model: null } },
        ...(taskModels ? { taskModels } : {}),
      },
      'agy-cli': {
        maxWorkers: 2,
        adapter: 'agy-cli',
        roles: { router: { model: 'gemini-helium-low' }, worker: workerModel, watchdog: { model: null } },
        ...(taskModels ? { taskModels } : {}),
      },
      'codex-cli': {
        maxWorkers: 2,
        adapter: 'codex-app-server',
        roles: { router: { model: 'gpt-6.2-sol', reasoningEffort: 'low' }, worker: { model: null }, watchdog: { model: null } },
      },
    },
  }
}

function readState(stateFile) {
  if (!stateFile || !existsSync(stateFile)) throw new Error(`state 文件不存在: ${stateFile}`)
  return JSON.parse(readFileSync(stateFile, 'utf8'))
}

function readAuthToken(homeDir) {
  return readFileSync(join(homeDir, 'auth.token'), 'utf8').trim()
}

function probeBinaryVersion(bin, args = ['--version']) {
  const res = spawnSync(bin, args, { encoding: 'utf8', timeout: 5_000 })
  if (res.error) return { ok: false, error: res.error.message }
  const out = `${res.stdout ?? ''}\n${res.stderr ?? ''}`.trim().split(/\r?\n/)[0] ?? ''
  return { ok: res.status === 0, version: out, exitCode: res.status }
}

async function waitHealthz(port, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  let lastError = 'healthz timeout'
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(1_500) })
      if (res.ok) return await res.json()
      lastError = `HTTP ${res.status}`
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err)
    }
    await new Promise(r => setTimeout(r, 150))
  }
  throw new Error(`隔离 Daemon 启动超时 (${port}): ${lastError}`)
}

async function mcpSessionCall(state, method, params, opts = {}) {
  const authToken = readAuthToken(state.homeDir)
  const url = `http://127.0.0.1:${state.port}/mcp`
  const initHeaders = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${authToken}`,
    ...(opts.surface ? { 'x-super-agent-surface': opts.surface } : {}),
    ...(opts.session ? { 'x-super-agent-client-session': opts.session } : {}),
    ...(opts.workspace ? { 'x-super-agent-workspace-encoded': encodeURIComponent(opts.workspace) } : {}),
  }
  const initRes = await fetch(url, {
    method: 'POST',
    headers: initHeaders,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  })
  if (!initRes.ok) throw new Error(`MCP initialize 失败: HTTP ${initRes.status}`)
  const mcpSessionId = initRes.headers.get('mcp-session-id')
  if (!mcpSessionId) throw new Error('MCP 未返回 Mcp-Session-Id')
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${authToken}`,
        'Mcp-Session-Id': mcpSessionId,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method, params }),
    })
    const payload = await res.json()
    if (!res.ok || payload.error) {
      throw new Error(`MCP ${method} 失败 (HTTP ${res.status}): ${JSON.stringify(payload.error ?? payload)}`)
    }
    return payload.result
  } finally {
    await fetch(url, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${authToken}`, 'Mcp-Session-Id': mcpSessionId },
      signal: AbortSignal.timeout(1_000),
    }).catch(() => {})
  }
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code === 'EPERM'
  }
}

async function cmdLaunch(parsed) {
  const evidenceDir = parsed.flags.get('--evidence-dir')
  const stateFile = parsed.flags.get('--state-file') ?? join(evidenceDir ?? tmpdir(), `sa-iso-state-${Date.now()}.json`)
  const policyMode = parsed.flags.get('--policy') ?? 'passthrough'
  const settingsMode = parsed.flags.get('--settings-mode') ?? 'single-model'
  const settingsFileArg = parsed.flags.get('--settings-file')
  const enableFeaturesArg = parsed.flags.get('--enable-features') ?? ''
  const enabledFeatures = enableFeaturesArg.split(',').map(s => s.trim()).filter(Boolean)
  mkdirSync(dirname(resolve(stateFile)), { recursive: true })
  if (evidenceDir) mkdirSync(resolve(evidenceDir), { recursive: true })

  const officialBaseline = snapshotOfficialDb()
  const rootDir = mkdtempSync(join(tmpdir(), 'sa-verify-iso-'))
  const homeDir = join(rootDir, 'home')
  const repoDir = initGitRepo(join(rootDir, 'repo'))
  const settingsPath = join(rootDir, 'settings.json')
  const daemonLogPath = join(rootDir, 'daemon.log')
  mkdirSync(homeDir, { recursive: true, mode: 0o700 })
  let settingsPayload
  if (settingsFileArg) {
    const rawSettings = JSON.parse(readFileSync(resolve(settingsFileArg), 'utf8'))
    delete rawSettings.listenPort
    settingsPayload = rawSettings
  } else {
    settingsPayload = buildIsolatedSettings(settingsMode)
  }
  if (enabledFeatures.length > 0) {
    const existing = settingsPayload.features && typeof settingsPayload.features === 'object' ? settingsPayload.features : {}
    settingsPayload.features = { ...existing, ...Object.fromEntries(enabledFeatures.map(k => [k, true])) }
  }
  writeFileSync(settingsPath, `${JSON.stringify(settingsPayload, null, 2)}\n`, { mode: 0o600 })
  writeFileSync(join(homeDir, 'auto-route-policy.json'), `${JSON.stringify({
    version: 1,
    defaultMode: policyMode,
    surfaces: { 'agy-app': 'inherit', 'agy-cli': 'inherit', 'codex-cli': 'inherit' },
    updatedAt: new Date().toISOString(),
  }, null, 2)}\n`, { mode: 0o600 })

  const port = await allocateFreePort()
  const logFd = openSync(daemonLogPath, 'a')
  const child = spawn(
    process.execPath,
    [SUPER_AGENT_BIN, 'daemon', '--home', homeDir, '--settings', settingsPath, '--port', String(port)],
    {
      cwd: REPO_ROOT,
      env: isolatedEnv(homeDir),
      stdio: ['ignore', logFd, logFd],
      detached: true,
    },
  )
  child.unref()
  closeSync(logFd)

  let health
  try {
    health = await waitHealthz(port, 20_000)
  } catch (err) {
    try { process.kill(child.pid, 'SIGTERM') } catch {}
    const logTail = existsSync(daemonLogPath) ? readFileSync(daemonLogPath, 'utf8').slice(-2000) : ''
    rmSync(rootDir, { recursive: true, force: true })
    throw new Error(`${err instanceof Error ? err.message : String(err)}\n${logTail}`)
  }

  const state = {
    pid: child.pid,
    port,
    rootDir,
    homeDir,
    repoDir,
    settingsPath,
    daemonLogPath,
    stateFile: resolve(stateFile),
    evidenceDir: evidenceDir ? resolve(evidenceDir) : null,
    startedAt: new Date().toISOString(),
    buildInfo: health.buildInfo ?? null,
    officialBaseline,
  }
  writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  process.stdout.write(`${JSON.stringify(state, null, 2)}\n`)
}

function cmdDoctor(parsed) {
  const production = parsed.booleans.has('--production')
  const stateFile = parsed.flags.get('--state-file')
  const homeDir = production ? undefined : (stateFile ? readState(stateFile).homeDir : parsed.flags.get('--home'))
  const env = homeDir && !production ? isolatedEnv(homeDir) : process.env
  const doctorArgs = [SUPER_AGENT_BIN, 'doctor', ...(homeDir ? ['--home', homeDir] : [])]
  const reportArgs = [SUPER_AGENT_BIN, 'report', '--since', '24h', ...(homeDir ? ['--home', homeDir] : [])]
  const docRun = spawnSync(process.execPath, doctorArgs, { cwd: REPO_ROOT, env, encoding: 'utf8', timeout: 10_000 })
  const repRun = spawnSync(process.execPath, reportArgs, { cwd: REPO_ROOT, env, encoding: 'utf8', timeout: 10_000 })
  const repAllRun = spawnSync(process.execPath, [...reportArgs, '--include-canary'], { cwd: REPO_ROOT, env, encoding: 'utf8', timeout: 10_000 })
  const doctorJson = docRun.status === 0 ? JSON.parse(docRun.stdout) : { error: docRun.stderr || docRun.stdout }
  const reportReal = repRun.status === 0 ? JSON.parse(repRun.stdout) : { error: repRun.stderr || repRun.stdout }
  const reportAll = repAllRun.status === 0 ? JSON.parse(repAllRun.stdout) : { error: repAllRun.stderr || repAllRun.stdout }
  const out = {
    checkedAt: new Date().toISOString(),
    mode: production || !homeDir ? 'production-readonly' : 'isolated',
    doctor: doctorJson,
    ledger24hReal: reportReal,
    ledger24hIncludeCanary: reportAll,
    binaries: {
      node: probeBinaryVersion(process.execPath, ['-v']),
      agy: probeBinaryVersion('agy', ['--version']),
      codex: probeBinaryVersion('codex', ['--version']),
      git: probeBinaryVersion('git', ['--version']),
      sqlite3: probeBinaryVersion('sqlite3', ['--version']),
      sandboxExec: { ok: existsSync('/usr/bin/sandbox-exec'), path: '/usr/bin/sandbox-exec' },
    },
  }
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`)
}

function cmdCli(parsed) {
  const state = readState(parsed.flags.get('--state-file'))
  const args = parsed.rest.length ? [...parsed.rest] : parsed.positionals.slice(1)
  if (!args.includes('--home')) args.push('--home', state.homeDir)
  const started = Date.now()
  const res = spawnSync(process.execPath, [SUPER_AGENT_BIN, ...args], {
    cwd: state.repoDir,
    env: isolatedEnv(state.homeDir),
    encoding: 'utf8',
    timeout: 60_000,
  })
  process.stdout.write(`${JSON.stringify({
    command: ['node', SUPER_AGENT_BIN, ...args],
    exitCode: res.status,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    durationMs: Date.now() - started,
  }, null, 2)}\n`)
  if (res.status !== 0 && !parsed.booleans.has('--allow-nonzero')) process.exitCode = res.status ?? 1
}

function cmdHook(parsed) {
  const stateFile = parsed.flags.get('--state-file')
  const state = stateFile ? readState(stateFile) : null
  const host = parsed.flags.get('--host') ?? 'agy'
  const event = parsed.flags.get('--event') ?? 'PreInvocation'
  const payload = parsed.flags.get('--payload') ?? JSON.stringify({
    conversationId: 'verify-hook-conv',
    workspacePaths: [state?.repoDir ?? REPO_ROOT],
    lastUserInput: '请帮我核对当前分支状态',
    invocationNum: 0,
    appDataDir: 'antigravity',
  })
  const extraEnv = {}
  const versionOverride = parsed.flags.get('--agy-version-override')
  if (versionOverride) extraEnv.SA_AGY_VERSION_OVERRIDE = versionOverride
  const homeDir = parsed.flags.get('--home') ?? state?.homeDir
  if (!homeDir) throw new Error('hook 命令需要 --state-file 或 --home')
  const res = spawnSync(process.execPath, [AUTO_ROUTE_HOOK_BIN, '--host', host, '--event', event, '--home', homeDir], {
    cwd: state?.repoDir ?? REPO_ROOT,
    env: isolatedEnv(homeDir, extraEnv),
    input: payload,
    encoding: 'utf8',
    timeout: 15_000,
  })
  let parsedStdout = null
  try { parsedStdout = JSON.parse((res.stdout ?? '').trim()) } catch {}
  process.stdout.write(`${JSON.stringify({
    exitCode: res.status,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    parsedStdout,
  }, null, 2)}\n`)
}

async function cmdMcp(parsed) {
  const state = readState(parsed.flags.get('--state-file'))
  const tool = parsed.flags.get('--tool')
  if (!tool) throw new Error('mcp 命令需要 --tool <name>')
  const toolArgs = parsed.flags.get('--args') ? JSON.parse(parsed.flags.get('--args')) : {}
  const result = await mcpSessionCall(state, 'tools/call', { name: tool, arguments: toolArgs }, {
    surface: parsed.flags.get('--surface') ?? 'agy-cli',
    session: parsed.flags.get('--session') ?? 'verify-session',
    workspace: parsed.flags.get('--workspace') ?? state.repoDir,
  })
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
}

async function cmdPanel(parsed) {
  const state = readState(parsed.flags.get('--state-file'))
  const outPath = parsed.flags.get('--out')
  const openRes = await mcpSessionCall(state, 'tools/call', { name: 'sa_open_panel', arguments: { all: true } }, {
    surface: 'agy-cli',
    session: 'verify-panel-session',
    workspace: state.repoDir,
  })
  const readRes = await mcpSessionCall(state, 'resources/read', { uri: 'ui://super-agent/panel.html' }, {
    surface: 'agy-cli',
    session: 'verify-panel-session',
    workspace: state.repoDir,
  })
  const html = readRes?.contents?.[0]?.text ?? ''
  if (outPath) {
    mkdirSync(dirname(resolve(outPath)), { recursive: true })
    writeFileSync(resolve(outPath), html, 'utf8')
  }
  const expectedLabels = ['总览', 'Router', 'Worker', '回执']
  const labelPositions = expectedLabels.map(label => {
    const marker = `label: '${label}'`
    return { label, index: html.indexOf(marker) }
  })
  const tabsOrderOk = labelPositions.every((p, idx) => p.index >= 0 && (idx === 0 || p.index > labelPositions[idx - 1].index))
  process.stdout.write(`${JSON.stringify({
    ok: html.length > 0 && tabsOrderOk,
    htmlBytes: Buffer.byteLength(html, 'utf8'),
    savedTo: outPath ? resolve(outPath) : null,
    tabsOrderOk,
    labelPositions,
    panelStructured: openRes?.structuredContent ?? null,
  }, null, 2)}\n`)
  if (!html || !tabsOrderOk) process.exitCode = 1
}

function cmdSeatbeltProbe(parsed) {
  const state = readState(parsed.flags.get('--state-file'))
  const probeDir = join(state.rootDir, 'seatbelt-probe')
  const worktreeDir = join(probeDir, 'worktree')
  const outsideFile = join(probeDir, 'outside-deny.txt')
  const insideFile = join(worktreeDir, 'inside-allow.txt')
  const readonlyInsideFile = join(worktreeDir, 'readonly-deny.txt')
  mkdirSync(worktreeDir, { recursive: true })
  const tokenPath = join(state.homeDir, 'auth.token')
  const script = `
    import { buildSeatbeltProfile, execWithSeatbelt } from './src/adapters/seatbelt.ts';
    const profile = buildSeatbeltProfile({
      accessMode: 'write',
      workspaceDir: ${JSON.stringify(worktreeDir)},
      superAgentHome: ${JSON.stringify(state.homeDir)},
      authTokenPath: ${JSON.stringify(tokenPath)},
    });
    const ptyRes = await execWithSeatbelt({
      profile,
      command: '/usr/bin/python3',
      args: ['-c', 'import os,pty; m,s=pty.openpty(); os.close(m); os.close(s); print("pty-ok")'],
      timeoutMs: 10000,
    });
    const insideWrite = await execWithSeatbelt({
      profile,
      command: '/bin/sh',
      args: ['-c', 'echo ok > ' + ${JSON.stringify(insideFile)}],
      timeoutMs: 10000,
    });
    const outsideWrite = await execWithSeatbelt({
      profile,
      command: '/bin/sh',
      args: ['-c', 'echo denied > ' + ${JSON.stringify(outsideFile)}],
      timeoutMs: 10000,
    });
    const tokenRead = await execWithSeatbelt({
      profile,
      command: '/bin/cat',
      args: [${JSON.stringify(tokenPath)}],
      timeoutMs: 10000,
    });
    const readOnlyProfile = buildSeatbeltProfile({
      accessMode: 'live_read',
      workspaceDir: ${JSON.stringify(worktreeDir)},
      superAgentHome: ${JSON.stringify(state.homeDir)},
      authTokenPath: ${JSON.stringify(tokenPath)},
    });
    const readonlyInsideWrite = await execWithSeatbelt({
      profile: readOnlyProfile,
      command: '/bin/sh',
      args: ['-c', 'echo denied > ' + ${JSON.stringify(readonlyInsideFile)}],
      timeoutMs: 10000,
    });
    console.log(JSON.stringify({
      pty: { code: ptyRes.code, stdout: ptyRes.stdout.trim(), stderr: ptyRes.stderr.trim() },
      insideWrite: { code: insideWrite.code, stderr: insideWrite.stderr.trim() },
      outsideWrite: { code: outsideWrite.code, stderr: outsideWrite.stderr.trim() },
      tokenRead: { code: tokenRead.code, stderr: tokenRead.stderr.trim() },
      readonlyInsideWrite: { code: readonlyInsideWrite.code, stderr: readonlyInsideWrite.stderr.trim() },
    }));
  `
  const res = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    cwd: REPO_ROOT,
    env: isolatedEnv(state.homeDir),
    encoding: 'utf8',
    timeout: 30_000,
  })
  if (res.status !== 0) {
    throw new Error(`seatbelt-probe 执行失败: ${res.stderr || res.stdout}`)
  }
  const probe = JSON.parse(res.stdout.trim())
  const ok = probe.pty.code === 0
    && probe.pty.stdout.includes('pty-ok')
    && probe.insideWrite.code === 0
    && existsSync(insideFile)
    && probe.outsideWrite.code !== 0
    && !existsSync(outsideFile)
    && probe.tokenRead.code !== 0
    && probe.readonlyInsideWrite.code !== 0
    && !existsSync(readonlyInsideFile)
  process.stdout.write(`${JSON.stringify({ ok, probe }, null, 2)}\n`)
  if (!ok) process.exitCode = 1
}

async function cmdTeardown(parsed) {
  const stateFile = parsed.flags.get('--state-file')
  const state = readState(stateFile)
  let killed = false
  if (state.pid && isPidAlive(state.pid)) {
    try { process.kill(state.pid, 'SIGTERM'); killed = true } catch {}
    const deadline = Date.now() + 3_000
    while (Date.now() < deadline && isPidAlive(state.pid)) {
      await new Promise(r => setTimeout(r, 100))
    }
    if (isPidAlive(state.pid)) {
      try { process.kill(state.pid, 'SIGKILL') } catch {}
    }
  }
  const daemonLogTail = state.daemonLogPath && existsSync(state.daemonLogPath)
    ? readFileSync(state.daemonLogPath, 'utf8').slice(-2000)
    : ''
  if (state.rootDir && existsSync(state.rootDir) && state.rootDir.includes('sa-verify-iso-')) {
    rmSync(state.rootDir, { recursive: true, force: true })
  }
  const officialCheck = assertOfficialDbUntouched(state.officialBaseline)
  const out = {
    ok: officialCheck.ok && !(state.pid && isPidAlive(state.pid)),
    pid: state.pid,
    killed,
    cleanedRootDir: state.rootDir,
    evidenceDirPreserved: state.evidenceDir,
    officialDbUntouched: officialCheck,
    daemonLogTail,
  }
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`)
  if (!out.ok) process.exitCode = 1
}

const parsed = parseFlags(process.argv.slice(2))
const cmd = parsed.positionals[0]
if (cmd === 'launch') await cmdLaunch(parsed)
else if (cmd === 'doctor') cmdDoctor(parsed)
else if (cmd === 'cli') cmdCli(parsed)
else if (cmd === 'hook') cmdHook(parsed)
else if (cmd === 'mcp') await cmdMcp(parsed)
else if (cmd === 'panel') await cmdPanel(parsed)
else if (cmd === 'seatbelt-probe') cmdSeatbeltProbe(parsed)
else if (cmd === 'teardown') await cmdTeardown(parsed)
else {
  process.stderr.write('用法: control-super-agent.mjs <launch|doctor|cli|hook|mcp|panel|seatbelt-probe|teardown> [...]\n')
  process.exitCode = 1
}
void chmodSync
