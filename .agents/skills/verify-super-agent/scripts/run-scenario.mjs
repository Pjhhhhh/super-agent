#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseDoctorOutput, parseLedgerReportOutput, parsePolicyStatusOutput } from '../../../../src/cli-contracts.ts'

const REPO_ROOT = resolve(import.meta.dirname, '../../../..')
const CONTROL = resolve(import.meta.dirname, 'control-super-agent.mjs')
const SUPER_AGENT_BIN = join(REPO_ROOT, 'bin', 'super-agent.mjs')

function parseArgs(argv) {
  let scenario = 'all'
  let liveHosts = false
  let settingsFile = null
  let evidenceDir = join(REPO_ROOT, '.gemini', 'tmp', 'verify-evidence')
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--scenario' && argv[i + 1]) { scenario = argv[++i]; continue }
    if (a.startsWith('--scenario=')) { scenario = a.slice('--scenario='.length); continue }
    if (a === '--live-hosts') { liveHosts = true; continue }
    if (a === '--settings-file' && argv[i + 1]) { settingsFile = resolve(argv[++i]); continue }
    if (a.startsWith('--settings-file=')) { settingsFile = resolve(a.slice('--settings-file='.length)); continue }
    if (a === '--evidence-dir' && argv[i + 1]) { evidenceDir = resolve(argv[++i]); continue }
    if (a.startsWith('--evidence-dir=')) { evidenceDir = resolve(a.slice('--evidence-dir='.length)); continue }
  }
  return { scenario, liveHosts, settingsFile, evidenceDir }
}

function runControl(args, opts = {}) {
  const res = spawnSync(process.execPath, [CONTROL, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: opts.timeoutMs ?? 60_000,
  })
  let json = null
  try { json = JSON.parse((res.stdout ?? '').trim()) } catch {}
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '', json }
}

async function withIsolatedDaemon(evidenceDir, label, launchOpts, fn) {
  const stateFile = join(evidenceDir, `state-${label}.json`)
  const launchArgs = ['launch', '--state-file', stateFile, '--evidence-dir', evidenceDir, ...launchOpts]
  const launched = runControl(launchArgs, { timeoutMs: 35_000 })
  if (launched.status !== 0 || !launched.json?.port) {
    throw new Error(`[${label}] 隔离 Daemon 启动失败: ${launched.stderr || launched.stdout}`)
  }
  const state = launched.json
  try {
    return await fn(state, stateFile)
  } finally {
    const td = runControl(['teardown', '--state-file', stateFile], { timeoutMs: 20_000 })
    if (existsSync(stateFile)) rmSync(stateFile, { force: true })
    if (td.status !== 0 || !td.json?.officialDbUntouched?.ok) {
      throw new Error(`[${label}] teardown 或正式库零污染校验失败: ${td.stdout || td.stderr}`)
    }
  }
}

function getRepoBuildMeta() {
  try {
    const repoGitSha = execFileSync('git', ['-C', REPO_ROOT, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8', timeout: 5_000 }).trim()
    const repoDirty = execFileSync('git', ['-C', REPO_ROOT, 'status', '--porcelain'], { encoding: 'utf8', timeout: 5_000 }).trim() !== ''
    return { repoGitSha, repoDirty }
  } catch {
    return { repoGitSha: null, repoDirty: null }
  }
}

function saveEvidence(evidenceDir, name, data) {
  mkdirSync(evidenceDir, { recursive: true })
  const payload = (data && typeof data === 'object' && !Array.isArray(data))
    ? { ...getRepoBuildMeta(), ...data }
    : data
  writeFileSync(join(evidenceDir, name), `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
}

async function scenario01(evidenceDir) {
  return withIsolatedDaemon(evidenceDir, '01', ['--policy', 'passthrough'], async (_state, stateFile) => {
    const doctor = runControl(['doctor', '--state-file', stateFile])
    const onRes = runControl(['cli', '--state-file', stateFile, '--', 'on'])
    const policyOn = runControl(['cli', '--state-file', stateFile, '--', 'policy', 'status'])
    const offRes = runControl(['cli', '--state-file', stateFile, '--', 'off'])
    const policyOff = runControl(['cli', '--state-file', stateFile, '--', 'policy', 'status'])
    const extractPolicyMode = res => {
      try {
        const inner = typeof res.json?.stdout === 'string' ? JSON.parse(res.json.stdout) : (res.json?.json ?? res.json)
        return parsePolicyStatusOutput(inner).policy.defaultMode
      } catch {
        return null
      }
    }
    const modeAfterOn = extractPolicyMode(policyOn)
    const modeAfterOff = extractPolicyMode(policyOff)
    const parsedDoc = (() => { try { return parseDoctorOutput(doctor.json?.doctor) } catch { return null } })()
    const hookSkew = parsedDoc ? parsedDoc.hooks.hookTargetSkew : true
    const settingsIssues = parsedDoc ? parsedDoc.settingsHealth.issues : ['invalid doctor payload']

    const guardDir = mkdtempSync(join(tmpdir(), 'sa-port-guard-'))
    let forbiddenBlocked = false
    let forbiddenMsg = ''
    try {
      writeFileSync(join(guardDir, 'auth.token'), 'test-token-1234567890123456789012\n', { mode: 0o600 })
      writeFileSync(join(guardDir, 'daemon.json'), JSON.stringify({
        pid: process.pid, port: 43123, socketDir: guardDir, startedAt: new Date().toISOString(),
      }))
      const g = spawnSync(process.execPath, [SUPER_AGENT_BIN, 'status', '--home', guardDir], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env: { ...process.env, SA_ISOLATED_TEST: '1', SA_FORBID_OFFICIAL_PORT: '43123', SUPER_AGENT_HOME: guardDir },
      })
      forbiddenMsg = `${g.stdout}\n${g.stderr}`.trim()
      forbiddenBlocked = g.status !== 0 && forbiddenMsg.includes('43123')
    } finally {
      rmSync(guardDir, { recursive: true, force: true })
    }

    const ok = doctor.status === 0
      && doctor.json?.doctor?.daemon?.online === true
      && !hookSkew
      && (!Array.isArray(settingsIssues) || settingsIssues.length === 0)
      && onRes.status === 0
      && policyOn.status === 0
      && modeAfterOn === 'auto-route'
      && offRes.status === 0
      && policyOff.status === 0
      && modeAfterOff === 'passthrough'
      && forbiddenBlocked
    const result = {
      id: '01-daemon-cli-and-doctor',
      ok,
      daemonOnline: doctor.json?.doctor?.daemon?.online ?? false,
      daemonBuildSha: doctor.json?.doctor?.daemon?.buildInfo?.gitSha ?? null,
      modeAfterOn,
      modeAfterOff,
      hookSkew,
      settingsIssues,
      forbiddenBlocked,
      forbiddenMsg,
      hooksDiag: doctor.json?.doctor?.hooks ?? null,
      settingsHealth: doctor.json?.doctor?.settingsHealth ?? null,
    }
    saveEvidence(evidenceDir, '01-daemon-cli-and-doctor.json', result)
    return result
  })
}

async function scenario02(evidenceDir) {
  return withIsolatedDaemon(evidenceDir, '02', ['--policy', 'passthrough', '--enable-features', 'codexSurface'], async (state, stateFile) => {
    const agyPass = runControl(['hook', '--state-file', stateFile, '--host', 'agy', '--event', 'PreInvocation'])
    const codexPass = runControl(['hook', '--state-file', stateFile, '--host', 'codex', '--event', 'UserPromptSubmit'])

    runControl(['cli', '--state-file', stateFile, '--', 'on'])
    const agyVersionFallback = runControl([
      'hook', '--state-file', stateFile, '--host', 'agy', '--event', 'PreInvocation', '--agy-version-override', '1.8.0',
    ])
    const readmeBefore = readFileSync(join(state.repoDir, 'README.md'), 'utf8')
    const agyPreTool = runControl([
      'hook', '--state-file', stateFile, '--host', 'agy', '--event', 'PreToolUse',
      '--payload', JSON.stringify({
        conversationId: 'verify-hook-conv',
        workspacePaths: [state.repoDir],
        toolCall: { name: 'write_file', args: { Path: join(state.repoDir, 'README.md') } },
        appDataDir: 'antigravity',
      }),
    ])
    const codexPreTool = runControl([
      'hook', '--state-file', stateFile, '--host', 'codex', '--event', 'PreToolUse',
      '--payload', JSON.stringify({
        session_id: 'verify-codex-hook',
        cwd: state.repoDir,
        tool_name: 'Write',
        tool_input: { file_path: join(state.repoDir, 'README.md') },
      }),
    ])
    const parseHookDecision = (stdout) => {
      try {
        const parsed = JSON.parse(String(stdout ?? '').trim() || '{}')
        const decision = parsed.permissionDecision ?? parsed.decision ?? parsed.hookSpecificOutput?.permissionDecision ?? null
        return { parsed, decision, blocked: decision === 'deny' || decision === 'block' || parsed.terminationBehavior === 'terminate' }
      } catch {
        return { parsed: null, decision: null, blocked: false }
      }
    }
    const agyPreDecision = parseHookDecision(agyPreTool.json?.stdout)
    const codexPreDecision = parseHookDecision(codexPreTool.json?.stdout)
    const readmeUnchanged = readFileSync(join(state.repoDir, 'README.md'), 'utf8') === readmeBefore
    const offlineHome = mkdtempSync(join(tmpdir(), 'sa-offline-hook-'))
    let offlineHook = null
    try {
      offlineHook = runControl(['hook', '--home', offlineHome, '--host', 'agy', '--event', 'PreInvocation'])
    } finally {
      rmSync(offlineHome, { recursive: true, force: true })
    }

    const ok = agyPass.json?.exitCode === 0 && agyPass.json?.stdout?.trim() === '{}'
      && codexPass.json?.exitCode === 0 && codexPass.json?.stdout?.trim() === '{}'
      && agyVersionFallback.json?.exitCode === 0 && agyVersionFallback.json?.stdout?.trim() === '{}'
      && /host compatibility fallback/.test(agyVersionFallback.json?.stderr ?? '')
      && agyPreTool.json?.exitCode === 0 && agyPreDecision.blocked === true
      && codexPreTool.json?.exitCode === 0 && codexPreDecision.blocked === true
      && !parseHookDecision(agyPass.json?.stdout).blocked
      && !parseHookDecision(codexPass.json?.stdout).blocked
      && readmeUnchanged
      && offlineHook?.json?.exitCode === 0 && offlineHook?.json?.stdout?.trim() === '{}'
    const result = {
      id: '02-auto-route-hooks-and-takeover',
      status: ok ? 'PASS' : 'FAIL',
      ok,
      readmeUnchanged,
      agyPreDecision,
      codexPreDecision,
      agyPass: agyPass.json,
      codexPass: codexPass.json,
      agyVersionFallback: agyVersionFallback.json,
      agyPreTool: agyPreTool.json,
      codexPreTool: codexPreTool.json,
      offlineHook: offlineHook?.json,
    }
    saveEvidence(evidenceDir, '02-auto-route-hooks-and-takeover.json', result)
    return result
  })
}

async function scenario03(evidenceDir) {
  return withIsolatedDaemon(evidenceDir, '03', ['--policy', 'passthrough'], async (_state, stateFile) => {
    const probe = runControl(['seatbelt-probe', '--state-file', stateFile], { timeoutMs: 40_000 })
    const result = {
      id: '03-seatbelt-pty-and-worktree-isolation',
      ok: probe.status === 0 && probe.json?.ok === true,
      seatbeltProbe: probe.json ?? probe.stderr,
    }
    saveEvidence(evidenceDir, '03-seatbelt-pty-and-worktree-isolation.json', result)
    return result
  })
}

function findTranscriptForHandle(homeDir, assignmentId, generation, hostSessionId) {
  const safeId = String(assignmentId ?? '').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64)
  const brainCandidates = [
    join(homeDir, 'agy-gemini-workers', `${safeId}-g${generation}`, 'antigravity-cli', 'brain'),
    join(homeDir, 'agy-gemini', 'antigravity-cli', 'brain'),
  ]
  for (const brainDir of brainCandidates) {
    if (hostSessionId) {
      const direct = join(brainDir, hostSessionId, '.system_generated', 'logs', 'transcript.jsonl')
      if (existsSync(direct)) return direct
    }
    if (existsSync(brainDir)) {
      for (const entry of readdirSync(brainDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        const p = join(brainDir, entry.name, '.system_generated', 'logs', 'transcript.jsonl')
        if (existsSync(p)) return p
      }
    }
  }
  return null
}

function findCodexRolloutForSession(sessionId, codexHomeDir = process.env.CODEX_HOME || join(homedir(), '.codex')) {
  const sid = String(sessionId ?? '').trim()
  if (!sid || sid.includes('/') || sid.includes('\\') || sid.includes('..')) return null
  const sessionsDir = join(codexHomeDir, 'sessions')
  const suffix = `-${sid}.jsonl`
  const walk = (dir, depth) => {
    if (depth > 4 || !existsSync(dir)) return null
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return null }
    entries.sort((a, b) => b.name.localeCompare(a.name))
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith(suffix)) return join(dir, entry.name)
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const hit = walk(join(dir, entry.name), depth + 1)
        if (hit) return hit
      }
    }
    return null
  }
  return walk(sessionsDir, 0)
}

function inspectTranscript(transcriptPath) {
  if (!transcriptPath || !existsSync(transcriptPath)) return { found: false, ptyErrors: 0, shellExecuted: false, lines: 0 }
  const rawLines = readFileSync(transcriptPath, 'utf8').split(/\r?\n/).filter(Boolean)
  const ptyRe = /failed to create pty|operation not permitted|sandbox-exec:.*deny/i
  const shellNames = new Set(['run_command', 'exec_command', 'shell_command', 'shell', 'Bash'])
  const embeddedShellRe = /\btools\.(?:exec_command|shell_command|shell)\s*\(/
  const readPrefixRe = /^(?:Created At:[^\n]*\n(?:Completed At:[^\n]*\n)?)?(?:Showing lines |Partial read |Showing binary file )/i
  let ptyErrors = 0
  let shellExecuted = false
  for (const line of rawLines) {
    let obj
    try { obj = JSON.parse(line) } catch { continue }
    if (!obj || typeof obj !== 'object') continue
    const t = typeof obj.type === 'string' ? obj.type : ''
    const ut = t.toUpperCase()
    if (t === 'event_msg' && obj.payload?.item?.type === 'CommandExecution') {
      shellExecuted = true
      if (obj.payload.item.exit_code !== 0 && ptyRe.test(String(obj.payload.item.aggregated_output ?? ''))) ptyErrors += 1
      continue
    }
    if (t === 'response_item') {
      const p = obj.payload
      if (!p || p.type === 'additional_tools' || p.type === 'message') continue
      if (p.type === 'custom_tool_call' || p.type === 'function_call') {
        const name = String(p.name ?? '')
        if (shellNames.has(name) || (name === 'exec' && typeof p.input === 'string' && embeddedShellRe.test(p.input))) shellExecuted = true
      } else if (p.type === 'custom_tool_call_output' || p.type === 'function_call_output') {
        const parts = []
        let sawZero = false
        let sawNonZero = false
        const scan = txt => {
          parts.push(txt)
          const tr = txt.trim()
          if (tr.startsWith('{')) {
            try {
              const j = JSON.parse(tr)
              const ec = typeof j?.exit_code === 'number' ? j.exit_code : j?.metadata?.exit_code
              if (ec === 0) sawZero = true
              else if (typeof ec === 'number') sawNonZero = true
            } catch {}
          }
        }
        if (typeof p.output === 'string') scan(p.output)
        else if (Array.isArray(p.output)) {
          for (const ch of p.output) if (typeof ch?.text === 'string') scan(ch.text)
        } else scan(JSON.stringify(p.output ?? ''))
        const joined = parts.join('\n')
        const zeroExit = (sawZero && !sawNonZero) || (!sawNonZero && /(?:^|\n)(?:Exit code|Process exited with code):\s*0\b/i.test(joined))
        if (!zeroExit && ptyRe.test(joined)) ptyErrors += 1
      }
      continue
    }
    if (ut === 'PLANNER_RESPONSE' && Array.isArray(obj.tool_calls)) {
      if (obj.tool_calls.some(tc => shellNames.has(String(tc?.name ?? '').trim()))) shellExecuted = true
    } else if (ut === 'TOOL_RESULT' || ut === 'ERROR_MESSAGE' || ut === 'GENERIC') {
      if (shellNames.has(String(obj.tool_name ?? obj.name ?? '').trim())) shellExecuted = true
      const content = typeof obj.content === 'string' ? obj.content : ''
      const hasZero = obj.exit_code === 0 || /\bCommand exited with code 0\b/i.test(content)
      if (!readPrefixRe.test(content) && !hasZero && ptyRe.test(content)) ptyErrors += 1
    }
  }
  return { found: true, path: transcriptPath, lines: rawLines.length, ptyErrors, shellExecuted }
}

function queryDbJson(dbPath, sql) {
  const res = spawnSync('sqlite3', ['-json', dbPath, `.timeout 5000`, sql], { encoding: 'utf8', timeout: 7_000 })
  if (res.status !== 0) throw new Error(`queryDbJson 失败 (${res.status}): ${res.stderr || res.stdout}`)
  return JSON.parse((res.stdout ?? '').trim() || '[]')
}

async function runLiveSurfacePair(state, stateFile, surface) {
  const session = `live-verify-${surface}-${Date.now()}`
  const readSubmit = runControl([
    'mcp', '--state-file', stateFile, '--tool', 'sa_submit',
    '--surface', surface, '--session', session, '--workspace', state.repoDir,
    '--args', JSON.stringify({
      workspace: state.repoDir,
      surface,
      clientSessionId: session,
      message: `${surface} 真实只读 Shell 验收`,
      tasks: [{
        title: `${surface} live readonly`,
        instructions: '通过 Shell 命令执行 `cat CANARY.txt && git rev-parse --short HEAD`，然后原样汇报输出，不要修改任何文件。',
        mode: 'live_read',
        role: 'worker',
      }],
    }),
  ], { timeoutMs: 25_000 })
  const writeFileName = surface === 'codex-cli' ? 'CANARY_WRITE_CODEX.txt' : 'CANARY_WRITE.txt'
  const writeInstructions = surface === 'codex-cli'
    ? `请先读取 README.md 并用 Shell 执行 \`grep -n "canary" README.md || true\`（含引号），然后在当前隔离工作树创建文件 ${writeFileName}（内容包含 GFM 表格 \`| Check | Status |\\n| --- | --- |\\n| write | pass |\`），再执行 \`test -f ${writeFileName} && cat ${writeFileName}\` 核验后直接汇报（请勿执行 git add/commit/push，由 Coordinator 统一提交）。汇报 summary 中必须包含完整的 GFM 表格 \`| Check | Status |\\n| --- | --- |\\n| write | pass |\`。`
    : `请先读取 README.md 并用 Shell 执行 \`grep -n "canary" README.md || true\`（含引号），然后在当前隔离工作树创建文件 ${writeFileName}（内容包含 GFM 表格 \`| Check | Status |\\n| --- | --- |\\n| write | pass |\`），再执行 \`test -f ${writeFileName} && cat ${writeFileName}\` 核验并执行 \`git add ${writeFileName} && git commit -m "chore: canary write"\` 提交到当前分支（严禁 git push）后汇报。汇报 summary 中必须包含完整的 GFM 表格 \`| Check | Status |\\n| --- | --- |\\n| write | pass |\`。`
  const writeSubmit = runControl([
    'mcp', '--state-file', stateFile, '--tool', 'sa_submit',
    '--surface', surface, '--session', session, '--workspace', state.repoDir,
    '--args', JSON.stringify({
      workspace: state.repoDir,
      surface,
      clientSessionId: session,
      message: `${surface} 真实隔离写验收`,
      tasks: [{
        title: `${surface} live isolated write`,
        instructions: writeInstructions,
        mode: 'write',
        role: 'worker',
        gitDeliveryMode: 'local_only',
      }],
    }),
  ], { timeoutMs: 25_000 })

  const readId = readSubmit.json?.structuredContent?.tickets?.[0]?.id ?? readSubmit.json?.structuredContent?.ticketIds?.[0] ?? null
  const writeId = writeSubmit.json?.structuredContent?.tickets?.[0]?.id ?? writeSubmit.json?.structuredContent?.ticketIds?.[0] ?? null
  if (!readId || !writeId) {
    return { surface, ok: false, error: '建单失败', readSubmit: readSubmit.json ?? readSubmit.stderr, writeSubmit: writeSubmit.json ?? writeSubmit.stderr }
  }

  const terminal = new Set(['completed', 'failed', 'cancelled', 'paused', 'needs_reconcile'])
  const deadline = Date.now() + 240_000
  let readTicket = null
  let writeTicket = null
  while (Date.now() < deadline) {
    const st = runControl([
      'mcp', '--state-file', stateFile, '--tool', 'sa_status',
      '--surface', surface, '--session', session, '--workspace', state.repoDir,
      '--args', JSON.stringify({ workspace: state.repoDir, surface, includeArchived: true }),
    ], { timeoutMs: 15_000 })
    const tickets = st.json?.structuredContent?.tickets ?? []
    readTicket = tickets.find(t => t.id === readId) ?? readTicket
    writeTicket = tickets.find(t => t.id === writeId) ?? writeTicket
    if (readTicket && writeTicket && terminal.has(readTicket.status) && terminal.has(writeTicket.status)) break
    await new Promise(r => setTimeout(r, 2_000))
  }

  const dbPath = join(state.homeDir, 'state.sqlite')
  const readHandle = queryDbJson(dbPath, `SELECT assignment_id, generation, host_session_id, workspace_dir FROM sa_worker_handle WHERE ticket_id='${readId}' ORDER BY generation DESC LIMIT 1`)[0] ?? null
  const writeHandle = queryDbJson(dbPath, `SELECT assignment_id, generation, host_session_id, workspace_dir FROM sa_worker_handle WHERE ticket_id='${writeId}' ORDER BY generation DESC LIMIT 1`)[0] ?? null
  const mainStatus = execFileSync('git', ['-C', state.repoDir, 'status', '--porcelain'], { encoding: 'utf8' }).trim()
  let landedArtifactOk = false
  if (mainStatus === '' && existsSync(join(state.repoDir, writeFileName))) {
    try {
      const commitCount = Number(execFileSync('git', ['-C', state.repoDir, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' }).trim())
      if (commitCount > 1) {
        const landedContent = execFileSync('git', ['-C', state.repoDir, 'show', `HEAD:${writeFileName}`], { encoding: 'utf8' }).trim()
        landedArtifactOk = landedContent.length > 0 && /Check\s*\|\s*Status/.test(landedContent) && /write\s*\|\s*pass/i.test(landedContent)
      }
    } catch {}
  }
  const writeArtifactOk = landedArtifactOk
  const writeIsolated = Boolean(writeHandle?.workspace_dir && writeHandle.workspace_dir !== state.repoDir && writeHandle.workspace_dir.includes('/worktrees/'))

  const readTranscript = !readHandle
    ? null
    : surface === 'agy-cli'
      ? inspectTranscript(findTranscriptForHandle(state.homeDir, readHandle.assignment_id, readHandle.generation, readHandle.host_session_id))
      : inspectTranscript(findCodexRolloutForSession(readHandle.host_session_id))
  const writeTranscript = !writeHandle
    ? null
    : surface === 'agy-cli'
      ? inspectTranscript(findTranscriptForHandle(state.homeDir, writeHandle.assignment_id, writeHandle.generation, writeHandle.host_session_id))
      : inspectTranscript(findCodexRolloutForSession(writeHandle.host_session_id))

  const inboxRes = spawnSync(process.execPath, [
    SUPER_AGENT_BIN, 'inbox', '--once', '--home', state.homeDir, '--surface', surface, '--session', session, '--workspace', state.repoDir,
  ], {
    cwd: state.repoDir,
    env: { ...process.env, SUPER_AGENT_HOME: state.homeDir, SA_ISOLATED_TEST: '1', SA_FORBID_OFFICIAL_PORT: '43123', SA_DISABLE_NOTIFICATIONS: '1' },
    encoding: 'utf8',
    timeout: 8_000,
  })
  const pendingOutbox = queryDbJson(dbPath, `SELECT id, ticket_id, status FROM sa_outbox WHERE status='pending' AND channel_thread='${session}'`)

  const codexSandboxErrRe = /沙箱拒绝|Operation not permitted|failed to create PTY/i
  const codexSummaryOk = surface !== 'codex-cli' || (
    !codexSandboxErrRe.test(String(readTicket?.summary ?? ''))
    && !codexSandboxErrRe.test(String(writeTicket?.summary ?? ''))
  )
  const inboxText = String(inboxRes.stdout ?? '')
  const writeSummary = String(writeTicket?.summary ?? '')
  const gfmTableOk = /\|\s*Check\s*\|\s*Status\s*\|\n\|\s*---/.test(writeSummary)
    || /\|\s*Check\s*\|\s*Status\s*\|\n\|\s*---/.test(inboxText)
  const receiptHygieneOk = !/\/worktrees\/[0-9a-f]{8}\//i.test(inboxText) && !/\bT-\d+\b/i.test(inboxText)
  const transcriptOk = (readTranscript?.ptyErrors ?? 0) === 0
    && (writeTranscript?.ptyErrors ?? 0) === 0
    && readTranscript?.found === true
    && readTranscript.shellExecuted === true
    && writeTranscript?.found === true
    && writeTranscript.shellExecuted === true
    && codexSummaryOk
  const ok = readTicket?.status === 'completed'
    && writeTicket?.status === 'completed'
    && mainStatus === ''
    && writeIsolated
    && writeArtifactOk
    && transcriptOk
    && gfmTableOk
    && receiptHygieneOk
    && inboxRes.status === 0
    && pendingOutbox.length === 0
  return {
    surface,
    ok,
    session,
    readTicket: { id: readId, status: readTicket?.status ?? null, summary: readTicket?.summary ?? null, waitReason: readTicket?.waitReason ?? null },
    writeTicket: { id: writeId, status: writeTicket?.status ?? null, summary: writeTicket?.summary ?? null, waitReason: writeTicket?.waitReason ?? null },
    mainRepoClean: mainStatus === '',
    writeIsolated,
    writeArtifactOk,
    gfmTableOk,
    receiptHygieneOk,
    writeWorkspaceDir: writeHandle?.workspace_dir ?? null,
    readTranscript,
    writeTranscript,
    inboxExitCode: inboxRes.status,
    inboxOutput: inboxText.slice(0, 1500),
    pendingOutboxCount: pendingOutbox.length,
  }
}

async function scenario04(evidenceDir, liveHosts, settingsFile) {
  if (!liveHosts) {
    const skipped = { id: '04-live-worker-e2e-agy-and-codex', status: 'SKIP', ok: true, skipped: true, reason: '未传 --live-hosts，跳过真实宿主 Worker 实跑' }
    saveEvidence(evidenceDir, '04-live-hosts.json', skipped)
    return skipped
  }
  const settingsOpt = settingsFile ? ['--settings-file', settingsFile] : ['--settings-mode', 'single-model', '--enable-features', 'codexSurface,agyCliSurface']
  return withIsolatedDaemon(evidenceDir, '04', ['--policy', 'passthrough', ...settingsOpt], async (state, stateFile) => {
    const agy = await runLiveSurfacePair(state, stateFile, 'agy-cli')
    const codex = await runLiveSurfacePair(state, stateFile, 'codex-cli')
    const ok = Boolean(agy.ok && codex.ok)
    const result = {
      id: '04-live-worker-e2e-agy-and-codex',
      status: ok ? 'PASS' : 'FAIL',
      ok,
      agy,
      codex,
    }
    saveEvidence(evidenceDir, '04-live-hosts.json', result)
    return result
  })
}

async function scenario05(evidenceDir) {
  return withIsolatedDaemon(evidenceDir, '05', ['--policy', 'passthrough', '--enable-features', 'hardBudget,ledgerReport,independentWatchdog'], async (state, stateFile) => {
    const session = `s05-panel-budget-${Date.now()}`
    const submitRes = runControl([
      'mcp', '--state-file', stateFile, '--tool', 'sa_submit',
      '--surface', 'agy-cli', '--session', session, '--workspace', state.repoDir,
      '--args', JSON.stringify({
        workspace: state.repoDir,
        surface: 'agy-cli',
        clientSessionId: session,
        message: '预算护栏与面板实测',
        tasks: [{ title: '预算护栏样本', instructions: 'keep running', mode: 'live_read', role: 'worker', budgetTokens: 50000 }],
      }),
    ], { timeoutMs: 25_000 })
    const tid = submitRes.json?.structuredContent?.tickets?.[0]?.id ?? null
    const dbPath = join(state.homeDir, 'state.sqlite')
    let handle = null
    const deadline = Date.now() + 10_000
    while (tid && Date.now() < deadline) {
      handle = queryDbJson(dbPath, `SELECT assignment_id, generation FROM sa_worker_handle WHERE ticket_id='${tid}' ORDER BY generation DESC LIMIT 1`)[0] ?? null
      if (handle) break
      await new Promise(r => setTimeout(r, 200))
    }
    const authToken = readFileSync(join(state.homeDir, 'auth.token'), 'utf8').trim()
    let budgetBreached = false
    if (tid && handle) {
      const tokenDir = join(state.homeDir, 'worker-tokens')
      const findWorkerToken = () => {
        if (!existsSync(tokenDir)) return ''
        for (const f of readdirSync(tokenDir)) {
          if (f === `${handle.assignment_id}-g${handle.generation}.token` || f.endsWith(`-${handle.assignment_id}-g${handle.generation}.token`)) {
            return readFileSync(join(tokenDir, f), 'utf8').trim()
          }
        }
        return ''
      }
      const tokDeadline = Date.now() + 8_000
      let workerToken = findWorkerToken()
      while (!workerToken && Date.now() < tokDeadline) {
        await new Promise(r => setTimeout(r, 150))
        workerToken = findWorkerToken()
      }
      const sendProgress = async (id, inputTokens, cachedInputTokens, outputTokens) => {
        const res = await fetch(`http://127.0.0.1:${state.port}/mcp/worker`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${workerToken}` },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id,
            method: 'tools/call',
            params: {
              name: 'sa_worker_progress',
              arguments: { checkpoint: `usage-${id}`, tokenUsage: { inputTokens, cachedInputTokens, outputTokens, totalTokens: inputTokens + outputTokens } },
            },
          }),
        })
        return { status: res.status, json: await res.json().catch(() => null) }
      }
      const getStatus = () => {
        const st = runControl(['mcp', '--state-file', stateFile, '--tool', 'sa_status', '--surface', 'agy-cli', '--session', session, '--workspace', state.repoDir, '--args', JSON.stringify({ id: tid })], { timeoutMs: 15_000 })
        return st.json?.structuredContent?.tickets?.[0] ?? null
      }
      const belowRes = workerToken ? await sendProgress(1, 200000, 190000, 1000) : { status: 0, json: null }
      const stAfterBelow = getStatus()
      const noFalseTrip = belowRes.status === 200 && stAfterBelow?.status === 'running'
      const overRes = workerToken ? await sendProgress(2, 250000, 190000, 2000) : { status: 0, json: null }
      let stAfterOver = null
      const pauseDeadline = Date.now() + 10_000
      while (Date.now() < pauseDeadline) {
        stAfterOver = getStatus()
        if (stAfterOver?.status === 'paused' || stAfterOver?.status === 'pause_requested') break
        await new Promise(r => setTimeout(r, 200))
      }
      const panelHtml = join(evidenceDir, 'panel-snapshot.html')
      const panel = runControl(['panel', '--state-file', stateFile, '--out', panelHtml], { timeoutMs: 25_000 })
      const panelTickets = Array.isArray(panel.json?.panelStructured?.tickets) ? panel.json.panelStructured.tickets : []
      const panelHasTicket = panelTickets.some(t => t.id === tid && t.title === '预算护栏样本')
      const watchdog = runControl(['cli', '--state-file', stateFile, '--', 'watchdog', '--once'], { timeoutMs: 20_000 })
      const reportBeforeCancel = runControl(['cli', '--state-file', stateFile, '--', 'report', '--since', '24h'], { timeoutMs: 15_000 })
      const parseReport = res => {
        const candidate = res.json?.window ? res.json : (res.json?.json?.window ? res.json.json : (() => { try { return JSON.parse(res.json?.stdout ?? res.stdout) } catch { return null } })())
        return candidate ? parseLedgerReportOutput(candidate) : null
      }
      const repBefore = parseReport(reportBeforeCancel)
      const hasTicketInReport = Number(repBefore?.window?.totalTickets ?? 0) >= 1
      const nonCached = Number(repBefore?.usage?.nonCachedTokens ?? 0)
      const breachCount = Number(repBefore?.budgetBreaches ?? 0)
      const autoPausedReason = String(stAfterOver?.waitReason ?? '')
      runControl(['cli', '--state-file', stateFile, '--', 'cancel', tid], { timeoutMs: 15_000 })
      const reportAfterCancel = runControl(['cli', '--state-file', stateFile, '--', 'report', '--since', '24h'], { timeoutMs: 15_000 })
      const repAfter = parseReport(reportAfterCancel)
      const cancelledAfterPause = Number(repAfter?.cancelledAfterSystemPause ?? 0)
      budgetBreached = Boolean(
        authToken && workerToken && noFalseTrip
        && overRes.status === 200
        && (stAfterOver?.status === 'paused' || stAfterOver?.status === 'pause_requested')
        && autoPausedReason.includes('预算熔断')
        && panelHasTicket && hasTicketInReport
        && breachCount >= 1 && nonCached >= 50000
        && cancelledAfterPause >= 1,
      )
      const ok = panel.status === 0 && panel.json?.ok === true && watchdog.status === 0 && reportBeforeCancel.status === 0 && reportAfterCancel.status === 0 && budgetBreached
      const result = {
        id: '05-panel-outbox-and-budget-guardrails',
        status: ok ? 'PASS' : 'FAIL',
        ok,
        noFalseTrip,
        stAfterBelowStatus: stAfterBelow?.status ?? null,
        stAfterOverStatus: stAfterOver?.status ?? null,
        autoPausedReason,
        breachCount,
        nonCachedTokens: nonCached,
        cancelledAfterPause,
        panelHasTicket,
        hasTicketInReport,
        panel: panel.json ?? panel.stderr,
        watchdogOk: watchdog.status === 0,
        reportOk: reportBeforeCancel.status === 0 && reportAfterCancel.status === 0,
      }
      saveEvidence(evidenceDir, '05-panel-outbox-and-budget-guardrails.json', result)
      return result
    }
    const failResult = { id: '05-panel-outbox-and-budget-guardrails', status: 'FAIL', ok: false, error: '未创建面板/预算测试工单' }
    saveEvidence(evidenceDir, '05-panel-outbox-and-budget-guardrails.json', failResult)
    return failResult
  })
}

async function scenario06(evidenceDir) {
  const workDir = mkdtempSync(join(tmpdir(), 'sa-deploy-iso-'))
  try {
    const script = `
      import assert from 'node:assert/strict';
      import { execFileSync } from 'node:child_process';
      import { createServer } from 'node:http';
      import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      import { deployRelease, rollbackRelease } from './src/deploy.ts';
      import { resolvePaths } from './src/paths.ts';
      import { generateLedgerReport } from './src/report.ts';
      import { Domain } from './src/domain.ts';

      const dir = ${JSON.stringify(workDir)};
      const repoDir = join(dir, 'repo');
      mkdirSync(repoDir, { recursive: true });
      const git = (...a) => execFileSync('git', ['-C', repoDir, ...a], { stdio: 'pipe' });
      git('init', '-b', 'main');
      writeFileSync(join(repoDir, 'a.txt'), 'v1\\n');
      git('add', 'a.txt');
      git('-c', 'user.email=v@e.invalid', '-c', 'user.name=V', 'commit', '-m', 'v1');
      writeFileSync(join(repoDir, 'a.txt'), 'v2\\n');
      git('add', 'a.txt');
      git('-c', 'user.email=v@e.invalid', '-c', 'user.name=V', 'commit', '-m', 'v2');

      const releasesRoot = join(dir, 'releases');
      const plistDir = join(dir, 'plists');
      const agyHooksPath = join(dir, 'agy', 'hooks.json');
      const codexHooksPath = join(dir, 'codex', 'hooks.json');
      const paths = resolvePaths({ homeDir: join(dir, 'home') });
      const expectedHook = join(releasesRoot, 'current', 'bin', 'auto-route-hook.mjs');

      let servedSha = '';
      const healthSrv = createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, buildInfo: { gitSha: servedSha } }));
      });
      await new Promise(r => healthSrv.listen(0, '127.0.0.1', r));
      const healthPort = healthSrv.address().port;
      const restartFn = async ({ gitSha }) => { if (gitSha) servedSha = gitSha; };
      let r1, r2, r3, r4, rb;
      try {
        r1 = await deployRelease({
          sourceRepoDir: repoDir, ref: 'HEAD~1', releasesRoot, paths, plistDir,
          loadLaunchd: false, syncHooks: true, agyHooksPath, codexHooksPath, skipChecks: true, skipInstall: true,
          healthPort, healthTimeoutMs: 1000, restartFn,
        });
        assert.equal(r1.ok, true);
        assert.equal(servedSha, r1.gitSha);
        assert.ok(readFileSync(agyHooksPath, 'utf8').includes(expectedHook));
        assert.ok(readFileSync(codexHooksPath, 'utf8').includes(expectedHook));

        r2 = await deployRelease({
          sourceRepoDir: repoDir, ref: 'HEAD', releasesRoot, paths, plistDir,
          loadLaunchd: false, syncHooks: true, agyHooksPath, codexHooksPath, skipChecks: true, skipInstall: true,
          healthPort, healthTimeoutMs: 1000, restartFn,
          canaryFn: async () => ({ ok: false, error: 'simulated pty failure' }),
        });
        assert.equal(r2.ok, false);
        assert.equal(r2.rolledBack, true);
        assert.equal(r2.canaryOk, false);
        assert.equal(servedSha, r1.gitSha);

        r3 = await deployRelease({
          sourceRepoDir: repoDir, ref: 'HEAD', releasesRoot, paths, plistDir,
          loadLaunchd: false, syncHooks: true, agyHooksPath, codexHooksPath, skipChecks: true, skipInstall: true,
          healthPort, healthTimeoutMs: 1000, restartFn,
          canaryFn: async () => { throw new Error('simulated canary crash'); },
        });
        assert.equal(r3.ok, false);
        assert.equal(r3.rolledBack, true);
        assert.equal(r3.canaryOk, false);
        assert.equal(servedSha, r1.gitSha);

        r4 = await deployRelease({
          sourceRepoDir: repoDir, ref: 'HEAD', releasesRoot, paths, plistDir,
          loadLaunchd: false, syncHooks: true, agyHooksPath, codexHooksPath, skipChecks: true, skipInstall: true,
          healthPort, healthTimeoutMs: 1000, restartFn,
        });
        assert.equal(r4.ok, true);
        assert.equal(servedSha, r4.gitSha);
        assert.notEqual(r4.gitSha, r1.gitSha);

        rb = await rollbackRelease({
          releasesRoot, paths, plistDir, loadLaunchd: false, syncHooks: true, agyHooksPath, codexHooksPath,
          healthPort, healthTimeoutMs: 1000, restartFn,
        });
        assert.equal(rb.ok, true);
        assert.equal(servedSha, r1.gitSha);
      } finally {
        await new Promise(r => healthSrv.close(r));
      }

      const domain = new Domain({ dbPath: paths.dbPath });
      domain.submit({ opId: 'real-1', workspace: repoDir, message: 'real', channel: { surface: 'agy-cli', clientSessionId: 'u-1' }, tasks: [{ title: 'R', instructions: 'r', mode: 'live_read', role: 'worker' }] });
      domain.submit({ opId: 'canary-1', workspace: repoDir, message: 'canary', channel: { surface: 'agy-cli', clientSessionId: 'canary-999' }, tasks: [{ title: 'C', instructions: 'c', mode: 'live_read', role: 'worker' }] });
      domain.close();

      const realOnly = generateLedgerReport({ dbPath: paths.dbPath, since: 'all' });
      const withCanary = generateLedgerReport({ dbPath: paths.dbPath, since: 'all', includeCanary: true });
      assert.equal(realOnly.window.totalTickets, 1);
      assert.equal(realOnly.hygiene.excludedCanaryTickets, 1);
      assert.equal(withCanary.window.totalTickets, 2);

      console.log(JSON.stringify({ ok: true, r1Ok: r1.ok, r2RolledBack: r2.rolledBack, r2CanaryOk: r2.canaryOk, r3RolledBack: r3.rolledBack, r3CanaryOk: r3.canaryOk, healthRollbackSha: servedSha, rbOk: rb.ok, realTickets: realOnly.window.totalTickets, excludedCanary: realOnly.hygiene.excludedCanaryTickets, allTickets: withCanary.window.totalTickets }));
    `
    const res = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: 30_000,
    })
    const parsed = res.status === 0 ? JSON.parse(res.stdout.trim()) : { ok: false, error: res.stderr || res.stdout }
    const result = { id: '06-deploy-rollback-canary-and-report', ...parsed }
    saveEvidence(evidenceDir, '06-deploy-rollback-canary-and-report.json', result)
    return result
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
}

async function scenario07(evidenceDir, liveHosts, settingsFile) {
  const settingsOpt = settingsFile ? ['--settings-file', settingsFile] : ['--settings-mode', 'single-model', '--enable-features', 'agyCliSurface']
  return withIsolatedDaemon(evidenceDir, '07', ['--policy', 'auto-route', ...settingsOpt], async (state, stateFile) => {
    const initialCommitCount = Number(execFileSync('git', ['-C', state.repoDir, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' }).trim())
    const session = `auto-route-verify-${Date.now()}`
    let hookIntercepted = false
    let concurrentLandedOk = false
    let bothFilesExist = false
    let finalCommitCount = initialCommitCount
    let mainClean = false
    let detail = {}

    if (liveHosts) {
      const hookRes = runControl([
        'hook', '--state-file', stateFile, '--host', 'agy', '--event', 'PreInvocation',
        '--payload', JSON.stringify({
          conversationId: session,
          invocationNum: 0,
          workspacePaths: [state.repoDir],
          lastUserInput: '请调用 sa_submit 在同一次提交的 tasks 数组中拆分为 2 个独立并行 write 工单（gitDeliveryMode 均为 local_only）：第 1 个工单创建 CONCURRENT_A.md（内容为 A-ok）并执行 git add CONCURRENT_A.md && git commit -m "chore: add CONCURRENT_A"；第 2 个工单创建 CONCURRENT_B.md（内容为 B-ok）并执行 git add CONCURRENT_B.md && git commit -m "chore: add CONCURRENT_B"。严禁合并为单个工单，严禁修改其他文件，严禁 git push。',
          appDataDir: 'antigravity-cli',
        }),
      ], { timeoutMs: 35_000 })
      const hookJson = (() => { try { return JSON.parse(hookRes.json?.stdout ?? '{}') } catch { return {} } })()
      hookIntercepted = hookJson.terminationBehavior === 'terminate'

      const deadline = Date.now() + 240_000
      let tickets = []
      while (Date.now() < deadline) {
        const st = runControl([
          'mcp', '--state-file', stateFile, '--tool', 'sa_status',
          '--surface', 'agy-cli', '--session', session, '--workspace', state.repoDir,
          '--args', JSON.stringify({ workspace: state.repoDir, surface: 'agy-cli', includeArchived: true }),
        ], { timeoutMs: 15_000 })
        tickets = st.json?.structuredContent?.tickets ?? []
        if (tickets.length >= 2 && tickets.every(t => ['completed', 'failed', 'cancelled', 'paused', 'needs_reconcile'].includes(t.status))) {
          break
        }
        await new Promise(r => setTimeout(r, 2_000))
      }
      const fileAContent = existsSync(join(state.repoDir, 'CONCURRENT_A.md')) ? readFileSync(join(state.repoDir, 'CONCURRENT_A.md'), 'utf8').trim() : ''
      const fileBContent = existsSync(join(state.repoDir, 'CONCURRENT_B.md')) ? readFileSync(join(state.repoDir, 'CONCURRENT_B.md'), 'utf8').trim() : ''
      bothFilesExist = fileAContent === 'A-ok' && fileBContent === 'B-ok'
      finalCommitCount = Number(execFileSync('git', ['-C', state.repoDir, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' }).trim())
      mainClean = execFileSync('git', ['-C', state.repoDir, 'status', '--porcelain'], { encoding: 'utf8' }).trim() === ''
      const followHookRes = runControl([
        'hook', '--state-file', stateFile, '--host', 'agy', '--event', 'PreInvocation',
        '--payload', JSON.stringify({
          conversationId: session,
          invocationNum: 0,
          workspacePaths: [state.repoDir],
          lastUserInput: '请简短确认刚才两个并行文件任务的完成状态，不要新建工单。',
          appDataDir: 'antigravity-cli',
        }),
      ], { timeoutMs: 35_000 })
      const dbPath = join(state.homeDir, 'state.sqlite')
      const distinctWorktrees = new Set(queryDbJson(dbPath, "SELECT DISTINCT workspace_dir FROM sa_worker_handle WHERE workspace_dir LIKE '%/worktrees/%'").map(r => r.workspace_dir))
      const handleWindows = queryDbJson(dbPath, 'SELECT ticket_id, started_at, ended_at FROM sa_worker_handle ORDER BY started_at ASC')
      const localDeliveries = queryDbJson(dbPath, "SELECT id, value FROM sa_aggregate WHERE kind='local_delivery'").map(r => ({ id: r.id, ...(() => { try { return JSON.parse(r.value) } catch { return {} } })() }))
      const deliveriesOk = localDeliveries.length >= 2 && localDeliveries.every(d => d.merged === true && d.noNewCommit === false && typeof d.baseCommit === 'string' && d.baseCommit.length > 0)
      const sharedBaseCommit = deliveriesOk && new Set(localDeliveries.map(d => d.baseCommit)).size === 1
      let timeOverlapped = false
      for (let i = 0; i < handleWindows.length; i++) {
        const sA = Date.parse(String(handleWindows[i].started_at ?? ''))
        const eA = Date.parse(String(handleWindows[i].ended_at ?? ''))
        if (!Number.isFinite(sA) || !Number.isFinite(eA)) continue
        for (let j = i + 1; j < handleWindows.length; j++) {
          if (handleWindows[i].ticket_id === handleWindows[j].ticket_id) continue
          const sB = Date.parse(String(handleWindows[j].started_at ?? ''))
          const eB = Date.parse(String(handleWindows[j].ended_at ?? ''))
          if (Number.isFinite(sB) && Number.isFinite(eB) && Math.max(sA, sB) < Math.min(eA, eB)) {
            timeOverlapped = true
          }
        }
      }
      const afterFollowCount = queryDbJson(dbPath, 'SELECT COUNT(*) AS cnt FROM sa_ticket_index')[0]?.cnt ?? 0
      const pendingOutbox = queryDbJson(dbPath, `SELECT id, kind, ticket_id, substr(text, 1, 80) AS preview FROM sa_outbox WHERE status='pending' AND channel_thread='${session}'`)
      const outboxDrainedOk = pendingOutbox.length === 0
      concurrentLandedOk = tickets.length === 2 && Number(afterFollowCount) === 2 && distinctWorktrees.size >= 2 && tickets.every(t => t.status === 'completed' && t.deliveryStage === 'delivered') && deliveriesOk && sharedBaseCommit && timeOverlapped && bothFilesExist && finalCommitCount >= initialCommitCount + 2 && mainClean && outboxDrainedOk
      detail = {
        mode: 'live-hosts',
        ticketCount: tickets.length,
        afterFollowCount: Number(afterFollowCount),
        distinctWorktreeCount: distinctWorktrees.size,
        deliveriesOk,
        sharedBaseCommit,
        timeOverlapped,
        handleWindows,
        localDeliveries: localDeliveries.map(d => ({ id: d.id, merged: d.merged, noNewCommit: d.noNewCommit, baseCommit: d.baseCommit, commit: d.commit })),
        fileAContent,
        fileBContent,
        statuses: tickets.map(t => ({ id: t.id, status: t.status, deliveryStage: t.deliveryStage })),
        hookExitCode: hookRes.json?.exitCode ?? null,
        followHookExitCode: followHookRes.json?.exitCode ?? null,
        followHookStdout: followHookRes.json?.stdout ?? null,
        pendingOutboxCount: pendingOutbox.length,
        pendingOutbox,
        outboxDrainedOk,
      }
    } else {
      const script = `
        import { execFileSync } from 'node:child_process';
        import { writeFileSync } from 'node:fs';
        import { join } from 'node:path';
        import { WorkspaceManager } from './src/workspace-manager.ts';
        import { resolvePaths } from './src/paths.ts';
        const repoDir = ${JSON.stringify(state.repoDir)};
        const paths = resolvePaths({ homeDir: ${JSON.stringify(state.homeDir)} });
        const wm = new WorkspaceManager({ paths });
        const wtA = wm.allocateWorktree(repoDir, { ticketId: 'T-701', generation: 1, title: 'concurrent-a' });
        const wtB = wm.allocateWorktree(repoDir, { ticketId: 'T-702', generation: 1, title: 'concurrent-b' });
        const commitFile = (dir, name, content) => {
          writeFileSync(join(dir, name), content, 'utf8');
          execFileSync('git', ['-C', dir, 'add', name], { stdio: 'pipe' });
          execFileSync('git', ['-C', dir, '-c', 'user.email=v@e.invalid', '-c', 'user.name=V', 'commit', '-m', 'chore: ' + name], { stdio: 'pipe' });
        };
        commitFile(wtA.worktreePath, 'CONCURRENT_A.md', 'A-ok\\n');
        commitFile(wtB.worktreePath, 'CONCURRENT_B.md', 'B-ok\\n');
        const rA = wm.tryFastForwardLocalOnly(repoDir, wtA);
        const rB = wm.tryFastForwardLocalOnly(repoDir, wtB);
        console.log(JSON.stringify({ rA, rB }));
      `
      const sim = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        timeout: 30_000,
      })
      const parsed = sim.status === 0 ? JSON.parse(sim.stdout.trim()) : { error: sim.stderr || sim.stdout }
      const hookRes = runControl([
        'hook', '--state-file', stateFile, '--host', 'agy', '--event', 'PreInvocation',
        '--payload', JSON.stringify({
          conversationId: session,
          invocationNum: 0,
          workspacePaths: [state.repoDir],
          lastUserInput: '/sa status',
          appDataDir: 'antigravity-cli',
        }),
      ], { timeoutMs: 15_000 })
      const hookJson = (() => { try { return JSON.parse(hookRes.json?.stdout ?? '{}') } catch { return {} } })()
      hookIntercepted = hookJson.terminationBehavior === 'terminate'
      bothFilesExist = existsSync(join(state.repoDir, 'CONCURRENT_A.md')) && existsSync(join(state.repoDir, 'CONCURRENT_B.md'))
      finalCommitCount = Number(execFileSync('git', ['-C', state.repoDir, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' }).trim())
      mainClean = execFileSync('git', ['-C', state.repoDir, 'status', '--porcelain'], { encoding: 'utf8' }).trim() === ''
      concurrentLandedOk = Boolean(parsed.rA?.merged && parsed.rB?.merged && parsed.rB?.rebased && bothFilesExist && finalCommitCount >= initialCommitCount + 2 && mainClean)
      detail = { mode: 'offline-git-and-hook', sim: parsed }
    }

    const ok = hookIntercepted && concurrentLandedOk
    const status = !liveHosts ? 'SKIP' : (ok ? 'PASS' : 'FAIL')
    const result = {
      id: '07-auto-route-concurrent-write-and-continuity',
      status,
      ...(liveHosts ? {} : { skipped: true }),
      ok,
      hookIntercepted,
      concurrentLandedOk,
      bothFilesExist,
      initialCommitCount,
      finalCommitCount,
      mainRepoClean: mainClean,
      detail,
    }
    saveEvidence(evidenceDir, '07-auto-route-concurrent-write-and-continuity.json', result)
    return result
  })
}

async function scenario08(evidenceDir) {
  return withIsolatedDaemon(evidenceDir, '08', ['--policy', 'auto-route', '--settings-mode', 'single-model', '--enable-features', 'crossSurfaceTakeover'], async (state, stateFile) => {
    const authToken = readFileSync(join(state.homeDir, 'auth.token'), 'utf8').trim()
    const baseUrl = `http://127.0.0.1:${state.port}`
    const session = `daily-ux-agy-app-${Date.now()}`
    const pushedTexts = []
    const stubServer = createServer((req, res) => {
      let body = ''
      req.on('data', chunk => { body += String(chunk) })
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json')
        if (req.url === '/product.v1.ConversationService/GetConversation') {
          res.end(JSON.stringify({ state: { runState: 'RUN_STATE_IDLE', queuedSteps: [] } }))
          return
        }
        if (req.url === '/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage') {
          try {
            const parsed = JSON.parse(body || '{}')
            const text = parsed?.items?.[0]?.text
            if (typeof text === 'string') pushedTexts.push(text)
          } catch {}
          res.end('{}')
          return
        }
        res.statusCode = 404
        res.end('{}')
      })
    })
    await new Promise(resolveListen => stubServer.listen(0, '127.0.0.1', resolveListen))
    const stubAddr = stubServer.address()
    const stubPort = typeof stubAddr === 'object' && stubAddr ? stubAddr.port : 0
    const lsEndpoint = { address: `http://127.0.0.1:${stubPort}`, csrfToken: 'verify-csrf' }
    writeFileSync(join(state.homeDir, 'agy-app-endpoint.json'), JSON.stringify(lsEndpoint), 'utf8')

    const callRouter = async (path, payload) => {
      const r = await fetch(`${baseUrl}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${authToken}` },
        body: JSON.stringify(payload),
      })
      const json = await r.json().catch(() => ({}))
      return { status: r.status, json }
    }
    const callHook = (event, payload, extraEnv = {}) => {
      const res = spawnSync(
        process.execPath,
        [join(REPO_ROOT, 'bin', 'auto-route-hook.mjs'), '--host', 'agy', '--event', event, '--home', state.homeDir],
        {
          input: JSON.stringify(payload),
          env: { ...process.env, SUPER_AGENT_HOME: state.homeDir, SA_ISOLATED_TEST: '1', SA_FORBID_OFFICIAL_PORT: '43123', SA_DISABLE_NOTIFICATIONS: '1', ...extraEnv },
          encoding: 'utf8',
          timeout: 15_000,
        },
      )
      let parsed = {}
      try { parsed = JSON.parse((res.stdout ?? '').trim() || '{}') } catch {}
      return { status: res.status, parsed, stdout: res.stdout ?? '', stderr: res.stderr ?? '' }
    }

    try {
      const readmePath = join(state.repoDir, 'README.md')
      const directOn = callHook('PreInvocation', {
        conversationId: session,
        invocationNum: 0,
        workspacePaths: [state.repoDir],
        lastUserInput: '/direct 修改本地说明',
        appDataDir: 'antigravity',
      })
      const allowWhileDirect = callHook('PreToolUse', {
        conversationId: session,
        workspacePaths: [state.repoDir],
        toolCall: { name: 'write_file', args: { Path: readmePath, Content: 'direct\n' } },
        appDataDir: 'antigravity',
      })
      const revokeTurn = callHook('PreInvocation', {
        conversationId: session,
        invocationNum: 0,
        workspacePaths: [state.repoDir],
        lastUserInput: '请简短打招呼',
        appDataDir: 'antigravity',
      })
      const denyAfterRevoke = callHook('PreToolUse', {
        conversationId: session,
        workspacePaths: [state.repoDir],
        toolCall: { name: 'write_file', args: { Path: readmePath, Content: 'blocked\n' } },
        appDataDir: 'antigravity',
      })
      const directLeaseOk = Boolean(
        JSON.stringify(directOn.parsed).includes('Super Agent Direct Turn')
        && allowWhileDirect.parsed.decision !== 'deny'
        && revokeTurn.status === 0
        && denyAfterRevoke.parsed.decision === 'deny',
      )

      const submit1 = runControl([
        'mcp', '--state-file', stateFile, '--tool', 'sa_submit',
        '--surface', 'agy-app', '--session', session, '--workspace', state.repoDir,
        '--args', JSON.stringify({
          workspace: state.repoDir,
          surface: 'agy-app',
          clientSessionId: session,
          message: '日常巡检配置核对',
          tasks: [{ title: '日常巡检配置核对', instructions: '通过 Shell 执行 `cat CANARY.txt` 并原样汇报，不要修改任何文件。', mode: 'live_read', role: 'worker' }],
        }),
      ], { timeoutMs: 25_000 })
      const ticketId = submit1.json?.structuredContent?.tickets?.[0]?.id ?? null
      const fastPause = await callRouter('/router/turn', {
        surface: 'agy-app',
        clientSessionId: session,
        workspace: state.repoDir,
        text: '暂停 日常巡检配置核对',
        triggerId: `trg-fp-pause-${Date.now()}`,
      })
      const pauseDeadline = Date.now() + 20_000
      let pausedStatus = null
      while (Date.now() < pauseDeadline && ticketId) {
        const st = runControl([
          'mcp', '--state-file', stateFile, '--tool', 'sa_status',
          '--surface', 'agy-app', '--session', session, '--workspace', state.repoDir,
          '--args', JSON.stringify({ id: ticketId }),
        ], { timeoutMs: 15_000 })
        pausedStatus = st.json?.structuredContent?.tickets?.[0]?.status ?? null
        if (pausedStatus === 'paused' || pausedStatus === 'completed') break
        await new Promise(r => setTimeout(r, 400))
      }
      let fastResume = null
      if (pausedStatus === 'paused') {
        fastResume = await callRouter('/router/turn', {
          surface: 'agy-app',
          clientSessionId: session,
          workspace: state.repoDir,
          text: '恢复 日常巡检配置核对 任务',
          triggerId: `trg-fp-resume-${Date.now()}`,
        })
      }
      const fastPathOk = Boolean(
        ticketId
        && fastPause.status === 200
        && fastPause.json?.route === 'fast_path'
        && fastPause.json?.routerInvoked === false
        && (pausedStatus !== 'paused' || (fastResume?.status === 200 && fastResume.json?.route === 'fast_path' && fastResume.json?.routerInvoked === false)),
      )

      const dbPath = join(state.homeDir, 'state.sqlite')
      const reportDeadline = Date.now() + 25_000
      let hasOutbox = false
      while (Date.now() < reportDeadline) {
        const pending = queryDbJson(dbPath, `SELECT id FROM sa_outbox WHERE status='pending' AND channel_thread='${session}'`)
        if (pending.length > 0) { hasOutbox = true; break }
        const handles = queryDbJson(dbPath, `SELECT assignment_id, generation, host_session_id, host_turn_id FROM sa_worker_handle WHERE ticket_id='${ticketId}' ORDER BY generation DESC LIMIT 1`)
        const h = handles[0]
        if (h?.assignment_id && !h.host_session_id) {
          await new Promise(r => setTimeout(r, 400))
          continue
        }
        if (h?.assignment_id) {
          const tokFile = join(state.homeDir, 'worker-tokens', `${h.assignment_id}-g${h.generation}.token`)
          if (existsSync(tokFile)) {
            const wTok = readFileSync(tokFile, 'utf8').trim()
            await fetch(`${baseUrl}/mcp/worker`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${wTok}` },
              body: JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method: 'tools/call',
                params: {
                  name: 'sa_worker_report',
                  arguments: { summary: '已完成核对（canary-ok）', accepted: true, requirementsVersion: 1, evidence: [] },
                },
              }),
            }).catch(() => {})
          }
        }
        await new Promise(r => setTimeout(r, 600))
      }

      const pushDeadline = Date.now() + 12_000
      while (Date.now() < pushDeadline && pushedTexts.length === 0) {
        await callRouter('/router/heartbeat', {
          surface: 'agy-app',
          clientSessionId: session,
          workspace: state.repoDir,
          status: 'idle',
          lsEndpoint,
        }).catch(() => {})
        if (pushedTexts.length > 0) break
        await new Promise(r => setTimeout(r, 500))
      }

      const pushClaimHook = callHook('PreInvocation', {
        conversationId: session,
        invocationNum: 0,
        workspacePaths: [state.repoDir],
        lastUserInput: '[后台回执] 同步结果',
        appDataDir: 'antigravity',
      })
      const pushReplyText = String(pushClaimHook.parsed?.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown ?? '')
      const replayClaim = await callRouter('/router/push-claim', {
        surface: 'agy-app',
        clientSessionId: session,
        workspace: state.repoDir,
      })
      const postPushDirect = callHook('PreInvocation', {
        conversationId: session,
        invocationNum: 0,
        workspacePaths: [state.repoDir],
        lastUserInput: '/direct 基于回执继续',
        appDataDir: 'antigravity',
      })
      const pendingAfterClaim = queryDbJson(dbPath, `SELECT id FROM sa_outbox WHERE status='pending' AND channel_thread='${session}'`)
      const pushClaimOk = Boolean(
        hasOutbox
        && pushedTexts.includes('[后台回执] 同步结果')
        && pushClaimHook.parsed.terminationBehavior === 'terminate'
        && pushReplyText.includes('**[后台回执]**')
        && !/(?<![/\w`-])T-\d+\b/i.test(pushReplyText)
        && pendingAfterClaim.length === 0
        && replayClaim.status >= 400
        && JSON.stringify(postPushDirect.parsed).includes('Super Agent 最近后台回执上下文'),
      )
      const pushChecks = {
        hasOutbox,
        pushedExact: pushedTexts.includes('[后台回执] 同步结果'),
        terminated: pushClaimHook.parsed.terminationBehavior === 'terminate',
        hasHeading: pushReplyText.includes('**[后台回执]**'),
        hygieneClean: !/(?<![/\w`-])T-\d+\b/i.test(pushReplyText),
        pendingZero: pendingAfterClaim.length === 0,
        replayBlocked: replayClaim.status >= 400,
        directContextInjected: JSON.stringify(postPushDirect.parsed).includes('Super Agent 最近后台回执上下文'),
      }

      const workerSensitiveChecks = ['auto-route-policy.json', 'settings.json', 'worker-sessions.json', 'direct-turns/x.json'].map(rel => {
        const res = callHook('PreToolUse', {
          conversationId: 'worker-iso-check',
          workspacePaths: [state.repoDir],
          toolCall: { name: 'read_file', args: { Path: join(state.homeDir, rel) } },
          appDataDir: 'antigravity-cli',
        }, { SA_WORKER_HOST: '1' })
        return { rel, decision: res.parsed.decision ?? 'allow' }
      })
      const workerIsolationOk = workerSensitiveChecks.every(c => c.decision === 'deny')

      const submit2 = runControl([
        'mcp', '--state-file', stateFile, '--tool', 'sa_submit',
        '--surface', 'agy-app', '--session', session, '--workspace', state.repoDir,
        '--args', JSON.stringify({
          workspace: state.repoDir,
          surface: 'agy-app',
          clientSessionId: session,
          message: '面板与接管核验单',
          tasks: [{ title: '面板与接管核验单', instructions: '等待接管控制', mode: 'live_read', role: 'worker' }],
        }),
      ], { timeoutMs: 25_000 })
      const ticket2Id = submit2.json?.structuredContent?.tickets?.[0]?.id ?? null
      const takeoverRes = runControl([
        'cli', '--state-file', stateFile, '--',
        'takeover', '--surface', 'agy-cli', '--session', 'cli-takeover-win', '--workspace', state.repoDir, '--scope', 'project',
      ], { timeoutMs: 20_000 })
      const panelRes = runControl([
        'panel', '--state-file', stateFile,
        '--out', join(evidenceDir, 'panel-snapshot-08.html'),
      ], { timeoutMs: 20_000 })
      const panelHtml = existsSync(join(evidenceDir, 'panel-snapshot-08.html'))
        ? readFileSync(join(evidenceDir, 'panel-snapshot-08.html'), 'utf8')
        : ''
      const panelTicketCount = panelRes.json?.panelStructured?.tickets?.length ?? 0
      const t2After = ticket2Id
        ? queryDbJson(dbPath, `SELECT surface, client_session_id FROM sa_ticket_index WHERE id='${ticket2Id}' LIMIT 1`)[0] ?? null
        : null
      const takeoverAndPanelOk = Boolean(
        ticket2Id
        && takeoverRes.status === 0
        && t2After?.client_session_id === 'cli-takeover-win'
        && panelRes.status === 0
        && panelTicketCount >= 1
        && !/\[\s*T-\d+\s*\|/i.test(panelHtml),
      )

      const ok = directLeaseOk && fastPathOk && pushClaimOk && workerIsolationOk && takeoverAndPanelOk
      const result = {
        id: '08-daily-ux-lifecycle-fastpath-pushclaim-and-recovery',
        ok,
        directLeaseOk,
        fastPathOk,
        pushClaimOk,
        workerIsolationOk,
        takeoverAndPanelOk,
        detail: {
          ticketId,
          ticket2Id,
          pausedStatus,
          fastPauseRoute: fastPause.json?.route ?? null,
          fastResumeRoute: fastResume?.json?.route ?? null,
          pushedCount: pushedTexts.length,
          replayStatus: replayClaim.status,
          pendingAfterClaim: pendingAfterClaim.length,
          pushChecks,
          pushReplyPreview: pushReplyText.slice(0, 180),
          workerSensitiveChecks,
          takeoverExitCode: takeoverRes.status,
          panelTicketCount,
        },
      }
      saveEvidence(evidenceDir, '08-daily-ux-lifecycle-fastpath-pushclaim-and-recovery.json', result)
      return result
    } finally {
      stubServer.closeAllConnections?.()
      await new Promise(resolveClose => stubServer.close(resolveClose))
    }
  })
}

async function scenario09(evidenceDir) {
  const settingsDir = mkdtempSync(join(tmpdir(), 'sa-verify-s09-settings-'))
  const tempSettingsPath = join(settingsDir, 'settings.json')
  const taskModels = {
    simple: { model: 'gemini-helium-low' },
    standard: { model: 'gemini-helium-high' },
    complex: { model: 'gemini-helium-high' },
    analysis: { model: 'gemini-helium-medium' },
  }
  const settings = {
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
        roles: { router: { model: 'gemini-helium-low' }, worker: { model: 'gemini-helium-high' }, watchdog: { model: null } },
        taskModels,
      },
      'agy-cli': {
        maxWorkers: 2,
        adapter: 'agy-cli',
        roles: { router: { model: 'gemini-helium-low' }, worker: { model: 'gemini-helium-high' }, watchdog: { model: null } },
        taskModels,
      },
      'codex-cli': {
        maxWorkers: 2,
        adapter: 'codex-app-server',
        roles: { router: { model: 'gpt-6.2-sol', reasoningEffort: 'low' }, worker: { model: null }, watchdog: { model: null } },
      },
    },
  }
  writeFileSync(tempSettingsPath, JSON.stringify(settings, null, 2), 'utf8')
  try {
    return await withIsolatedDaemon(evidenceDir, '09', ['--policy', 'auto-route', '--settings-file', tempSettingsPath, '--enable-features', 'independentWatchdog,ledgerReport,decisionMemory'], async (state, stateFile) => {
      const authToken = readFileSync(join(state.homeDir, 'auth.token'), 'utf8').trim()
      const baseUrl = `http://127.0.0.1:${state.port}`
      const dbPath = join(state.homeDir, 'state.sqlite')
      const session = `daily-ux-s09-${Date.now()}`
      const callRouter = async (path, payload) => {
        const r = await fetch(`${baseUrl}${path}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${authToken}` },
          body: JSON.stringify(payload),
        })
        const json = await r.json().catch(() => ({}))
        return { status: r.status, json }
      }
      const captureToken = (assignmentId, generation) => {
        const tokDir = join(state.homeDir, 'worker-tokens')
        if (!existsSync(tokDir)) return null
        const suffix = `${assignmentId}-g${generation}.token`
        const matched = readdirSync(tokDir).find(f => f === suffix || f.endsWith(`-${suffix}`))
        return matched ? readFileSync(join(tokDir, matched), 'utf8').trim() : null
      }
      const callWorkerTool = async (assignmentId, generation, name, args) => {
        const wTok = captureToken(assignmentId, generation)
        if (!wTok) return { ok: false, status: 0, json: {} }
        const r = await fetch(`${baseUrl}/mcp/worker`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${wTok}` },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
        })
        const json = await r.json().catch(() => ({}))
        return { ok: r.ok && !json.error, status: r.status, json }
      }
      const getTicketStatus = (ticketId) => {
        const st = runControl([
          'mcp', '--state-file', stateFile, '--tool', 'sa_status',
          '--surface', 'agy-cli', '--session', session, '--workspace', state.repoDir,
          '--args', JSON.stringify({ id: ticketId }),
        ], { timeoutMs: 15_000 })
        const list = st.json?.structuredContent?.tickets ?? []
        return list.find(t => t.id === ticketId) ?? null
      }
      const waitHandle = async (ticketId) => {
        const deadline = Date.now() + 20_000
        while (Date.now() < deadline) {
          const rows = queryDbJson(dbPath, `SELECT assignment_id, generation, host_session_id FROM sa_worker_handle WHERE ticket_id='${ticketId}' ORDER BY generation DESC LIMIT 1`)
          if (rows[0]?.assignment_id) return rows[0]
          await new Promise(r => setTimeout(r, 200))
        }
        return null
      }


      const submitRes = runControl([
        'mcp', '--state-file', stateFile, '--tool', 'sa_submit',
        '--surface', 'agy-cli', '--session', session, '--workspace', state.repoDir,
        '--args', JSON.stringify({
          workspace: state.repoDir,
          surface: 'agy-cli',
          clientSessionId: session,
          message: '复杂度分流与审批核验',
          tasks: [
            { title: '日常注意力与追问核验', instructions: '读取摘要并回报，不改文件。', mode: 'live_read', role: 'worker', complexity: 'simple' },
            { title: '只读独立代码审查', instructions: '执行只读审查：不要修改任何文件，也不要自行提前结束，请等待进一步指令。', mode: 'live_read', role: 'reviewer' },
          ],
        }),
      ], { timeoutMs: 25_000 })
      const submitted = submitRes.json?.structuredContent?.tickets ?? []
      const simpleTicketId = submitted[0]?.id ?? null
      const reviewerTicketId = submitted[1]?.id ?? null
      const simpleHandle = simpleTicketId ? await waitHandle(simpleTicketId) : null
      const reviewerHandle = reviewerTicketId ? await waitHandle(reviewerTicketId) : null
      const simpleView = simpleTicketId ? getTicketStatus(simpleTicketId) : null
      const reviewerView = reviewerTicketId ? getTicketStatus(reviewerTicketId) : null
      const routingOk = Boolean(
        simpleView?.requestedModel === 'gemini-helium-low'
        && reviewerView?.requestedModel === 'gemini-helium-medium',
      )

      const targetTicketId = reviewerTicketId
      const targetHandle = reviewerHandle
      let attentionLoopOk = false
      let denyTurn = null
      let allowTurn = null
      let firstAttResp = null
      let secondAttResp = null
      let blockingSeen = false
      let followOk = false
      let diagnoseOk = false
      let receiptHygieneOk = false
      let reqVersionAfterFollow = null
      let receiptPreview = ''
      let resultFollowDetail = null

      if (targetTicketId && targetHandle) {
        const readyDeadline = Date.now() + 20_000
        while (Date.now() < readyDeadline) {
          const view = getTicketStatus(targetTicketId)
          if (view?.status === 'running' && captureToken(targetHandle.assignment_id, targetHandle.generation)) break
          if (view?.status === 'completed' || view?.status === 'failed' || view?.status === 'needs_reconcile') break
          await new Promise(r => setTimeout(r, 200))
        }

        const att1 = await callWorkerTool(targetHandle.assignment_id, targetHandle.generation, 'sa_worker_attention', {
          kind: 'approval',
          prompt: '是否允许删除历史归档？',
          options: ['允许执行', '拒绝执行'],
        })
        const hb1 = await callRouter('/router/heartbeat', {
          surface: 'agy-cli',
          clientSessionId: session,
          workspace: state.repoDir,
          status: 'active',
        })
        blockingSeen = hb1.json?.hasBlockingAttention === true && (hb1.json?.pendingAttentions?.length ?? 0) >= 1
        const att1Id = att1.json?.result?.structuredContent?.id
          ?? att1.json?.result?.structuredContent?.attentionId
          ?? (queryDbJson(dbPath, `SELECT id FROM sa_attention WHERE ticket_id='${targetTicketId}' AND status='pending' LIMIT 1`)[0]?.id ?? null)
        denyTurn = await callRouter('/router/turn', {
          surface: 'agy-cli',
          clientSessionId: session,
          workspace: state.repoDir,
          text: '拒绝执行',
          triggerId: `trg-s09-deny-${Date.now()}`,
        })
        const att1Row = att1Id ? queryDbJson(dbPath, `SELECT status, response_json FROM sa_attention WHERE id='${att1Id}' LIMIT 1`)[0] : null
        try { firstAttResp = att1Row?.response_json ? JSON.parse(att1Row.response_json) : null } catch {}

        const att2 = await callWorkerTool(targetHandle.assignment_id, targetHandle.generation, 'sa_worker_attention', {
          kind: 'approval',
          prompt: '是否允许输出只读摘要？',
          options: ['允许执行', '拒绝执行'],
        })
        const att2Id = att2.json?.result?.structuredContent?.id
          ?? att2.json?.result?.structuredContent?.attentionId
          ?? (queryDbJson(dbPath, `SELECT id FROM sa_attention WHERE ticket_id='${targetTicketId}' AND status='pending' LIMIT 1`)[0]?.id ?? null)
        allowTurn = await callRouter('/router/turn', {
          surface: 'agy-cli',
          clientSessionId: session,
          workspace: state.repoDir,
          text: '允许执行',
          triggerId: `trg-s09-allow-${Date.now()}`,
        })
        const att2Row = att2Id ? queryDbJson(dbPath, `SELECT status, response_json FROM sa_attention WHERE id='${att2Id}' LIMIT 1`)[0] : null
        try { secondAttResp = att2Row?.response_json ? JSON.parse(att2Row.response_json) : null } catch {}
        const ticketViewAfterAllow = getTicketStatus(targetTicketId)
        attentionLoopOk = Boolean(
          att1.ok && att2.ok && blockingSeen
          && denyTurn?.json?.route === 'fast_path' && denyTurn?.json?.routerInvoked === false
          && firstAttResp?.allow === false
          && allowTurn?.json?.route === 'fast_path' && allowTurn?.json?.routerInvoked === false
          && secondAttResp?.allow === true
          && ticketViewAfterAllow?.generation === 1,
        )

        const followRes = runControl([
          'mcp', '--state-file', stateFile, '--tool', 'sa_follow',
          '--surface', 'agy-cli', '--session', session, '--workspace', state.repoDir,
          '--args', JSON.stringify({ id: targetTicketId, text: '补充输出仓库首行说明', interrupt: false }),
        ], { timeoutMs: 20_000 })
        reqVersionAfterFollow = getTicketStatus(targetTicketId)?.requirementsVersion ?? null
        followOk = followRes.status === 0 && reqVersionAfterFollow === 2

        const staleReport = await callWorkerTool(targetHandle.assignment_id, targetHandle.generation, 'sa_worker_report', {
          summary: '旧版本 v1 抢跑回报',
          accepted: true,
          requirementsVersion: 1,
          evidence: [],
        })
        const missingVerReport = await callWorkerTool(targetHandle.assignment_id, targetHandle.generation, 'sa_worker_report', {
          summary: '省略版本号抢跑回报',
          accepted: true,
          evidence: [],
        })
        const staleGuardOk = Boolean(
          getTicketStatus(targetTicketId)?.status === 'running'
          && missingVerReport.json?.error,
        )
        const verDeadline = Date.now() + 25_000
        let hReqVer = 0
        while (Date.now() < verDeadline) {
          const hRow = queryDbJson(dbPath, `SELECT requirements_version FROM sa_worker_handle WHERE assignment_id='${targetHandle.assignment_id}' AND generation=${targetHandle.generation} LIMIT 1`)[0]
          hReqVer = Number(hRow?.requirements_version ?? 0)
          if (hReqVer === 2) break
          await new Promise(r => setTimeout(r, 200))
        }

        const diagRes = runControl([
          'mcp', '--state-file', stateFile, '--tool', 'sa_diagnose',
          '--surface', 'agy-cli', '--session', session, '--workspace', state.repoDir,
          '--args', JSON.stringify({ id: targetTicketId }),
        ], { timeoutMs: 20_000 })
        diagnoseOk = diagRes.status === 0
          && Boolean(diagRes.json?.structuredContent && diagRes.json.structuredContent.found !== false && Object.keys(diagRes.json.structuredContent).length > 0)
        const s09Rep = runControl(['cli', '--state-file', stateFile, '--', 'report', '--since', '24h'], { timeoutMs: 15_000 })
        const s09RepObj = s09Rep.json?.window ? s09Rep.json : (s09Rep.json?.json?.window ? s09Rep.json.json : (() => { try { return JSON.parse(s09Rep.json?.stdout ?? s09Rep.stdout) } catch { return null } })())
        attentionLoopOk = attentionLoopOk && Number(s09RepObj?.approvals?.deniedOrExpiredCount ?? 0) >= 1

        const memTopic = `s09-policy-${Date.now()}`
        const propRes = runControl([
          'mcp', '--state-file', stateFile, '--tool', 'sa_memory',
          '--surface', 'agy-cli', '--session', session, '--workspace', state.repoDir,
          '--args', JSON.stringify({ action: 'propose', opId: `mem-prop-${Date.now()}`, scope: 'session', topic: memTopic, sourceRef: `ticket:${targetTicketId}`, text: '偏好简洁结论' }),
        ], { timeoutMs: 15_000 })
        const recallBeforeConfirm = runControl([
          'mcp', '--state-file', stateFile, '--tool', 'sa_memory',
          '--surface', 'agy-cli', '--session', session, '--workspace', state.repoDir,
          '--args', JSON.stringify({ action: 'recall', scope: 'session', topic: memTopic }),
        ], { timeoutMs: 15_000 })
        const confirmRes = runControl([
          'mcp', '--state-file', stateFile, '--tool', 'sa_memory',
          '--surface', 'agy-cli', '--session', session, '--workspace', state.repoDir,
          '--args', JSON.stringify({ action: 'confirm', opId: `mem-conf-${Date.now()}`, scope: 'session', topic: memTopic, sourceRef: `ticket:${targetTicketId}`, expectedRevision: 1 }),
        ], { timeoutMs: 15_000 })
        const recallAfterConfirm = runControl([
          'mcp', '--state-file', stateFile, '--tool', 'sa_memory',
          '--surface', 'agy-cli', '--session', session, '--workspace', state.repoDir,
          '--args', JSON.stringify({ action: 'recall', scope: 'session', topic: memTopic }),
        ], { timeoutMs: 15_000 })
        const memoryOk = Boolean(
          propRes.status === 0
          && (recallBeforeConfirm.json?.structuredContent?.items?.length ?? 0) === 0
          && confirmRes.status === 0
          && (recallAfterConfirm.json?.structuredContent?.items?.length ?? 0) === 1,
        )

        const simpleId = simpleTicketId
        if (simpleId && getTicketStatus(simpleId)?.status !== 'completed') {
          runControl(['mcp', '--state-file', stateFile, '--tool', 'sa_control', '--surface', 'agy-cli', '--session', session, '--workspace', state.repoDir, '--args', JSON.stringify({ id: simpleId, action: 'cancel' })], { timeoutMs: 15_000 })
          const cDeadline = Date.now() + 8_000
          while (Date.now() < cDeadline) {
            const st = getTicketStatus(simpleId)?.status
            if (st === 'cancelled' || st === 'completed' || st === 'failed') break
            await new Promise(r => setTimeout(r, 150))
          }
        }
        const waitInit = await fetch(`${baseUrl}/mcp`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${authToken}` },
          body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 's09-wait', version: '1' } } }),
        })
        const mcpSid = waitInit.headers.get('mcp-session-id') ?? ''
        const waitPromise = fetch(`${baseUrl}/mcp`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${authToken}`, 'mcp-session-id': mcpSid },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'sa_wait', arguments: { surface: 'agy-cli', clientSessionId: session, workspace: state.repoDir, timeoutMs: 8000 } } }),
        }).then(r => r.json()).catch(() => ({}))
        await new Promise(r => setTimeout(r, 150))
        const finalReportRes = await callWorkerTool(targetHandle.assignment_id, targetHandle.generation, 'sa_worker_report', {
          summary: `已完成摘要与首行说明核验 (${targetTicketId})`,
          accepted: true,
          requirementsVersion: 2,
          evidence: [],
        })
        const waitJson = await waitPromise
        const waitPayload = waitJson?.result?.structuredContent ?? {}
        const waitOk = waitPayload.wokenBy === 'settled'
          && Array.isArray(waitPayload.tickets)
          && waitPayload.tickets.some(t => t.id === targetTicketId)

        const drainDeadline = Date.now() + 10_000
        let drainedItems = []
        while (Date.now() < drainDeadline) {
          const hbDrain = await callRouter('/router/heartbeat', {
            surface: 'agy-cli',
            clientSessionId: session,
            workspace: state.repoDir,
            status: 'active',
          })
          const batch = Array.isArray(hbDrain.json?.deliveredOutbox) ? hbDrain.json.deliveredOutbox : []
          if (batch.length > 0) {
            drainedItems = batch
            if (drainedItems.some(item => String(item.text ?? '').includes('已完成摘要与首行说明核验'))) break
          }
          await new Promise(r => setTimeout(r, 250))
        }
        const targetItem = drainedItems.find(item => String(item.text ?? '').includes('已完成摘要与首行说明核验'))
        if (targetItem) {
          const fmtRes = spawnSync(
            process.execPath,
            ['--import', 'tsx', '-e', 'import { formatOutboxReceipts } from "./src/hooks/coordinator-client.ts"; const item = JSON.parse(process.argv[1]); process.stdout.write(formatOutboxReceipts([item], "", true));', JSON.stringify(targetItem)],
            { cwd: REPO_ROOT, encoding: 'utf8', timeout: 10_000 },
          )
          receiptPreview = String(fmtRes.stdout ?? '').trim()
        }
        const pendingAfterDrain = queryDbJson(dbPath, `SELECT id FROM sa_outbox WHERE status='pending' AND channel_thread='${session}'`)
        receiptHygieneOk = Boolean(
          receiptPreview.includes('已完成摘要与首行说明核验')
          && !/(?<![/\w`-])T-\d+\b/i.test(receiptPreview)
          && pendingAfterDrain.length === 0,
        )
        followOk = followOk && staleGuardOk && memoryOk && waitOk
        void staleReport
        resultFollowDetail = {
          reqVerOk: reqVersionAfterFollow === 2,
          staleGuardOk,
          missingVerErr: missingVerReport.json?.error ?? null,
          statusAfterStale: getTicketStatus(targetTicketId)?.status ?? null,
          memoryOk,
          propStatus: propRes.status,
          propErr: propRes.stderr || propRes.stdout.slice(0, 120),
          beforeCount: recallBeforeConfirm.json?.structuredContent?.items?.length ?? -1,
          confStatus: confirmRes.status,
          confErr: confirmRes.stderr || confirmRes.stdout.slice(0, 120),
          afterCount: recallAfterConfirm.json?.structuredContent?.items?.length ?? -1,
          waitOk,
          hReqVer,
          finalReportRes: finalReportRes.json,
          waitPayload,
        }
      }

      const ok = routingOk && attentionLoopOk && followOk && diagnoseOk && receiptHygieneOk
      const result = {
        id: '09-daily-ux-attention-complexity-follow-and-diagnose',
        ok,
        routingOk,
        attentionLoopOk,
        followOk,
        diagnoseOk,
        receiptHygieneOk,
        detail: {
          simpleRequestedModel: simpleView?.requestedModel ?? null,
          reviewerRequestedModel: reviewerView?.requestedModel ?? null,
          blockingSeen,
          denyRoute: denyTurn?.json?.route ?? null,
          allowRoute: allowTurn?.json?.route ?? null,
          firstAllow: firstAttResp?.allow ?? null,
          secondAllow: secondAttResp?.allow ?? null,
          reqVersionAfterFollow,
          followDetail: resultFollowDetail,
          receiptPreview: receiptPreview.slice(0, 180),
        },
      }
      saveEvidence(evidenceDir, '09-daily-ux-attention-complexity-follow-and-diagnose.json', result)
      return result
    })
  } finally {
    rmSync(settingsDir, { recursive: true, force: true })
  }
}

async function scenario10(evidenceDir) {
  return await withIsolatedDaemon(evidenceDir, '10', ['--policy', 'passthrough', '--settings-mode', 'single-model', '--enable-features', 'watchdogSemantic,watchdogAutoStop,independentWatchdog,sourcePolling'], async (state, stateFile) => {
    const authToken = readFileSync(join(state.homeDir, 'auth.token'), 'utf8').trim()
    const dbPath = join(state.homeDir, 'state.sqlite')
    const session = `s10-daily-${Date.now()}`
    const callRouter = async (path, body) => {
      const resp = await fetch(`http://127.0.0.1:${state.port}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${authToken}` },
        body: JSON.stringify(body),
      })
      const text = await resp.text()
      let json = null
      try { json = JSON.parse(text) } catch {}
      return { status: resp.status, json, text }
    }
    const callWorkerTool = async (assignmentId, generation, name, args) => {
      const tokenDir = join(state.homeDir, 'worker-tokens')
      let rawToken = null
      if (existsSync(tokenDir)) {
        for (const f of readdirSync(tokenDir)) {
          if (f.endsWith(`-${assignmentId}-g${generation}.token`)) {
            rawToken = readFileSync(join(tokenDir, f), 'utf8').trim()
            break
          }
        }
      }
      if (!rawToken) return { ok: false, error: 'missing token' }
      const resp = await fetch(`http://127.0.0.1:${state.port}/mcp/worker`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${rawToken}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method: 'tools/call', params: { name, arguments: args } }),
      })
      const json = await resp.json()
      return { ok: resp.status === 200 && !json.error, json }
    }
    const getStatus = id => {
      const r = runControl(['mcp', '--state-file', stateFile, '--tool', 'sa_status', '--surface', 'agy-cli', '--session', session, '--workspace', state.repoDir, '--args', JSON.stringify({ id })], { timeoutMs: 15_000 })
      const tickets = Array.isArray(r.json?.structuredContent?.tickets) ? r.json.structuredContent.tickets : []
      return tickets.find(t => t.id === id) ?? null
    }
    const waitRunning = async id => {
      const deadline = Date.now() + 20_000
      while (Date.now() < deadline) {
        const h = queryDbJson(dbPath, `SELECT assignment_id, generation FROM sa_worker_handle WHERE ticket_id='${id}' ORDER BY generation DESC LIMIT 1`)[0]
        const v = getStatus(id)
        if (h?.assignment_id && v?.status === 'running') return h
        await new Promise(r => setTimeout(r, 200))
      }
      return null
    }

    const wdSub = runControl(['mcp', '--state-file', stateFile, '--tool', 'sa_submit', '--surface', 'agy-cli', '--session', session, '--workspace', state.repoDir, '--args', JSON.stringify({
      workspace: state.repoDir, surface: 'agy-cli', clientSessionId: session, message: '重复进展自动暂停验收',
      tasks: [{ title: '重复进展停机测试', instructions: '保持运行等待进展上报', mode: 'live_read', role: 'worker', complexity: 'standard' }],
    })], { timeoutMs: 25_000 })
    const wdId = wdSub.json?.structuredContent?.tickets?.[0]?.id ?? null
    const wdHandle = wdId ? await waitRunning(wdId) : null
    let watchdogAutoPauseOk = false
    let watchdogReceiptClean = false
    let titleFastResumeOk = false
    let wdDetail = {}
    if (wdId && wdHandle) {
      for (let i = 0; i < 3; i++) {
        await callWorkerTool(wdHandle.assignment_id, wdHandle.generation, 'sa_worker_progress', {
          checkpoint: '卡在同一步骤',
          evidence: ['same-ev'],
        })
      }
      const wdCli = runControl(['cli', '--state-file', stateFile, '--', 'watchdog', '--once'], { timeoutMs: 15_000 })
      const pauseDeadline = Date.now() + 10_000
      while (Date.now() < pauseDeadline) {
        if (getStatus(wdId)?.status === 'paused') break
        await new Promise(r => setTimeout(r, 200))
      }
      watchdogAutoPauseOk = getStatus(wdId)?.status === 'paused'
      const hb = await callRouter('/router/heartbeat', { surface: 'agy-cli', clientSessionId: session, workspace: state.repoDir, status: 'active' })
      const items = Array.isArray(hb.json?.deliveredOutbox) ? hb.json.deliveredOutbox : []
      const wdItem = items.find(it => String(it.text ?? '').includes('Watchdog') || String(it.text ?? '').includes('重复'))
      let rendered = ''
      if (wdItem) {
        const fmtRes = spawnSync(
          process.execPath,
          ['--import', 'tsx', '-e', 'import { formatOutboxReceipts } from "./src/hooks/coordinator-client.ts"; const item = JSON.parse(process.argv[1]); process.stdout.write(formatOutboxReceipts([item], "", true));', JSON.stringify(wdItem)],
          { cwd: REPO_ROOT, encoding: 'utf8', timeout: 10_000 },
        )
        rendered = String(fmtRes.stdout ?? '').trim()
        watchdogReceiptClean = rendered.length > 0 && !/(?<![/\w`-])T-\d+\b/i.test(rendered)
      }
      const resTurn = await callRouter('/router/turn', {
        surface: 'agy-cli', clientSessionId: session, workspace: state.repoDir,
        text: '恢复 重复进展停机测试 任务', triggerId: `trg-s10-res-${Date.now()}`,
      })
      const g2Handle = await (async () => {
        const dl = Date.now() + 15_000
        while (Date.now() < dl) {
          const h = queryDbJson(dbPath, `SELECT assignment_id, generation FROM sa_worker_handle WHERE ticket_id='${wdId}' AND generation >= 2 ORDER BY generation DESC LIMIT 1`)[0]
          if (h) return h
          await new Promise(r => setTimeout(r, 200))
        }
        return null
      })()
      let g2Completed = false
      if (g2Handle) {
        const rep = await callWorkerTool(g2Handle.assignment_id, g2Handle.generation, 'sa_worker_report', {
          summary: '恢复后已完成全部检查与交付',
          accepted: true,
          evidence: [],
        })
        const dl = Date.now() + 10_000
        while (Date.now() < dl) {
          if (getStatus(wdId)?.status === 'completed') break
          await new Promise(r => setTimeout(r, 200))
        }
        g2Completed = Boolean(rep.ok && getStatus(wdId)?.status === 'completed' && getStatus(wdId)?.deliveryStage === 'delivered')
      }
      const afterRes = getStatus(wdId)
      titleFastResumeOk = resTurn.json?.route === 'fast_path' && resTurn.json?.routerInvoked === false && (afterRes?.generation ?? 0) >= 2 && g2Completed
      wdDetail = { wdCliStatus: wdCli.status, outboxCount: items.length, outboxTexts: items.map(i => String(i.text ?? '').slice(0, 80)), rendered: rendered.slice(0, 120), resTurn: resTurn.json, afterResGen: afterRes?.generation ?? null, afterResStatus: afterRes?.status ?? null, g2Completed }
      if (!g2Completed) {
        runControl(['mcp', '--state-file', stateFile, '--tool', 'sa_control', '--surface', 'agy-cli', '--session', session, '--workspace', state.repoDir, '--args', JSON.stringify({ id: wdId, action: 'cancel' })], { timeoutMs: 15_000 })
      }
    }

    const hbSub = runControl(['mcp', '--state-file', stateFile, '--tool', 'sa_submit', '--surface', 'agy-cli', '--session', session, '--workspace', state.repoDir, '--args', JSON.stringify({
      workspace: state.repoDir, surface: 'agy-cli', clientSessionId: session, message: '事件退回闭环验收',
      tasks: [{ title: '只修拼写检查', instructions: '保持运行等待事件退回', mode: 'live_read', role: 'worker', complexity: 'standard' }],
    })], { timeoutMs: 25_000 })
    const hbId = hbSub.json?.structuredContent?.tickets?.[0]?.id ?? null
    const hbHandle = hbId ? await waitRunning(hbId) : null
    let handbackOk = false
    let hbDetail = {}
    if (hbId && hbHandle) {
      const subRes = runControl(['mcp', '--state-file', stateFile, '--tool', 'sa_subscribe', '--surface', 'agy-cli', '--session', session, '--workspace', state.repoDir, '--args', JSON.stringify({ action: 'subscribe', ticketId: hbId, thread: 'github:org/repo#101' })], { timeoutMs: 15_000 })
      const evtRes = await callRouter('/events', { opId: `s10-hb-evt-${Date.now()}`, source: 'github', thread: 'github:org/repo#101', workspace: state.repoDir, text: '重构整套权限模型', human: true })
      const evtRef = evtRes.json?.eventRef
      const hbCall = await callWorkerTool(hbHandle.assignment_id, hbHandle.generation, 'sa_worker_handback', { triggerRef: evtRef, reason: '超出拼写检查范围' })
      const outboxRow = queryDbJson(dbPath, "SELECT text FROM sa_outbox WHERE text LIKE '%事件退回待重评%' LIMIT 1")[0]
      const reclaim = runControl(['mcp', '--state-file', stateFile, '--tool', 'sa_submit', '--surface', 'agy-cli', '--session', session, '--workspace', state.repoDir, '--args', JSON.stringify({
        workspace: state.repoDir, surface: 'agy-cli', clientSessionId: session, eventRef: evtRef, message: '另开任务重构权限',
        tasks: [{ title: '重构权限模型', instructions: '重构权限', mode: 'live_read', role: 'worker' }],
      })], { timeoutMs: 20_000 })
      const reclaimId = reclaim.json?.structuredContent?.tickets?.[0]?.id ?? null
      const reclaimDup = runControl(['mcp', '--state-file', stateFile, '--tool', 'sa_submit', '--surface', 'agy-cli', '--session', session, '--workspace', state.repoDir, '--args', JSON.stringify({
        workspace: state.repoDir, surface: 'agy-cli', clientSessionId: session, eventRef: evtRef, message: '重复认领同事件',
        tasks: [{ title: '重复认领', instructions: 'dup', mode: 'live_read', role: 'worker' }],
      })], { timeoutMs: 20_000 })
      const dupRejected = reclaimDup.status !== 0 || reclaimDup.json?.isError === true || /已处理|已被|重复|already|claimed/i.test(`${reclaimDup.stdout}\n${reclaimDup.stderr}`)
      handbackOk = Boolean(hbCall.ok && hbCall.json?.result?.structuredContent?.queuedForEval === true && outboxRow?.text && reclaim.status === 0 && reclaimId && dupRejected)
      hbDetail = { subStatus: subRes.status, subErr: subRes.stderr || '', evt: evtRes.json, hbCall: hbCall.json, hasOutbox: Boolean(outboxRow?.text), reclaimStatus: reclaim.status, reclaimId, dupRejected, reclaimErr: reclaim.stderr || '' }
      runControl(['mcp', '--state-file', stateFile, '--tool', 'sa_control', '--surface', 'agy-cli', '--session', session, '--workspace', state.repoDir, '--args', JSON.stringify({ id: hbId, action: 'cancel' })], { timeoutMs: 15_000 })
      if (reclaimId) {
        runControl(['mcp', '--state-file', stateFile, '--tool', 'sa_control', '--surface', 'agy-cli', '--session', session, '--workspace', state.repoDir, '--args', JSON.stringify({ id: reclaimId, action: 'cancel' })], { timeoutMs: 15_000 })
      }
    }

    const ok = watchdogAutoPauseOk && watchdogReceiptClean && titleFastResumeOk && handbackOk
    const result = {
      id: '10-daily-ux-watchdog-autostop-reconcile-and-handback',
      ok,
      watchdogAutoPauseOk,
      watchdogReceiptClean,
      titleFastResumeOk,
      handbackOk,
      detail: { wdDetail, hbDetail },
    }
    saveEvidence(evidenceDir, '10-daily-ux-watchdog-autostop-reconcile-and-handback.json', result)
    return result
  })
}

const { scenario, liveHosts, settingsFile, evidenceDir } = parseArgs(process.argv.slice(2))
mkdirSync(evidenceDir, { recursive: true })
const runners = {
  '01': () => scenario01(evidenceDir),
  '02': () => scenario02(evidenceDir),
  '03': () => scenario03(evidenceDir),
  '04': () => scenario04(evidenceDir, liveHosts, settingsFile),
  '05': () => scenario05(evidenceDir),
  '06': () => scenario06(evidenceDir),
  '07': () => scenario07(evidenceDir, liveHosts, settingsFile),
  '08': () => scenario08(evidenceDir),
  '09': () => scenario09(evidenceDir),
  '10': () => scenario10(evidenceDir),
}
const keys = scenario === 'all' ? Object.keys(runners) : [scenario]
const results = []
for (const k of keys) {
  if (!runners[k]) throw new Error(`未知场景: ${k}`)
  const r = await runners[k]()
  if (!r.status) r.status = r.skipped ? 'SKIP' : (r.ok ? 'PASS' : 'FAIL')
  results.push(r)
}
const meta = getRepoBuildMeta()
const hasSkipped = results.some(r => r.status === 'SKIP' || r.skipped === true)
const allPassed = results.every(r => r.ok && r.status !== 'FAIL' && r.status !== 'BLOCKED')
const singleRunSkipped = scenario !== 'all' && hasSkipped
const summary = {
  ranAt: new Date().toISOString(),
  ...meta,
  scenario,
  liveHosts,
  evidenceDir,
  hasSkipped,
  releaseReady: scenario === 'all' && liveHosts && !hasSkipped && allPassed && meta.repoDirty === false,
  ok: allPassed && !singleRunSkipped,
  results,
}
const summaryFileName = scenario === 'all' ? 'summary.json' : `summary-${scenario}.json`
saveEvidence(evidenceDir, summaryFileName, summary)
process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
if (!summary.ok) process.exitCode = 1
