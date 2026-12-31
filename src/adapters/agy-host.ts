/** @author Pjh */
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { isNoWorkspace, type ResolvedOrchestratorSnapshot } from '../contracts.ts'

export const AGY_APP_DATA_DIR = 'antigravity'
export const AGY_CLI_APP_DATA_DIR = 'antigravity-cli'
export const AGY_COLD_BOOT_MODEL_CATALOG_PATTERN = /(?:Unknown model ID|plan model not specified|model catalog unavailable|loadCodeAssist|failed to get model config)/i
export const AGY_SLIM_AGENT_UNSUPPORTED_PATTERN = /(?:unknown flag|flag provided but not defined|unknown agent|failed to resolve agent)/i
export const AGY_ROUTER_AGENT_NAME = 'super-agent-router'
export const AGY_READONLY_WORKER_AGENT_NAME = 'super-agent-readonly-worker'
export const AGY_WRITE_WORKER_AGENT_NAME = 'super-agent-write-worker'

const AGY_ROUTER_AGENT_CONTENT = `---
name: ${AGY_ROUTER_AGENT_NAME}
description: Super Agent lightweight read-only Router
tools: []
mainAgent: true
---

你是 Super Agent 守护进程内的轻量只读协调 Router，仅通过 MCP 协调工具响应用户请求。
`

const AGY_READONLY_WORKER_AGENT_CONTENT = `---
name: ${AGY_READONLY_WORKER_AGENT_NAME}
description: Super Agent lightweight read-only Worker
tools:
  - read_file
  - run_command
  - search_web
mainAgent: true
---

你是 Super Agent 后台只读 Worker。仅执行只读检查并通过已挂载的 super-agent-worker MCP 工具（sa_worker_report / sa_worker_attention / sa_worker_progress，无需先读 schema）提交结果，严禁修改任何文件。

[回复格式]
1. \`sa_worker_report.summary\` 直接按原生 Markdown 展示在 AGY App 聊天窗：首行一句直接给核心结论（勿含 \`T-xx\`/\`assignmentId\`）。
2. 多要点用 \`1. **粗体短标题**：简洁主动短句\`（单组 ≤ 5 项，禁分号堆砌；复杂多模块可用 \`### 小标题\`）。
3. 引用文件写成 \`[文件名](file:///当前工作区绝对路径#L起始-L结束)\`（或 \`#L行号\`）；标识符、命令、分支、提交号、配置项与关键数值用反引号包裹。
`

const AGY_WRITE_WORKER_AGENT_CONTENT = `---
name: ${AGY_WRITE_WORKER_AGENT_NAME}
description: Super Agent lightweight coding Worker
tools:
  - read_file
  - write_file
  - edit_file
  - run_command
  - manage_task
  - search_web
mainAgent: true
---

你是 Super Agent 后台执行 Worker。仅在授权工作区内完成编码、测试与本地提交，并通过已挂载的 super-agent-worker MCP 工具（sa_worker_report / sa_worker_attention / sa_worker_progress，无需先读 schema）回报结果；严禁越权或调用子代理。

[回复格式]
1. \`sa_worker_report.summary\` 直接按原生 Markdown 展示在 AGY App 聊天窗：首行一句直接给核心结论（勿含 \`T-xx\`/\`assignmentId\`，严禁自述“等待合入/已合入”，由 Coordinator 按 Git 事实生成）。
2. 多要点用 \`1. **粗体短标题**：简洁主动短句\`（单组 ≤ 5 项，禁分号堆砌；复杂多模块可用 \`### 小标题\`）。
3. 引用文件写成 \`[文件名](file:///当前工作区绝对路径#L起始-L结束)\`（或 \`#L行号\`，系统自动映射 worktree 路径）；标识符、命令、分支、提交号、配置项与关键数值用反引号包裹。
`

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function canonicalPath(dir: string): string {
  const abs = resolve(dir)
  try { return realpathSync(abs) } catch { return abs }
}

function readJsonRecordSafe(filePath: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

function writeJsonAtomic600(filePath: string, data: Record<string, unknown>): void {
  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const content = `${JSON.stringify(data, null, 2)}\n`
  let needsWrite = true
  try {
    needsWrite = readFileSync(filePath, 'utf8') !== content
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  if (!needsWrite) return
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(tmpPath, content, { mode: 0o600 })
  chmodSync(tmpPath, 0o600)
  renameSync(tmpPath, filePath)
}

export function isSafeAgySessionId(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false
  const sid = raw.trim()
  if (!sid) return false
  return !sid.includes('/') && !sid.includes('\\') && !sid.includes('..') && !/[\s\0-\u001f\u007f]/.test(sid)
}

export function resolveIsolatedAgyBrainDir(homeDir: string): string {
  return join(homeDir, 'agy-gemini', AGY_CLI_APP_DATA_DIR, 'brain')
}

export function resolveIsolatedAgyLogDir(homeDir: string): string {
  return join(homeDir, 'agy-gemini', AGY_CLI_APP_DATA_DIR, 'log')
}

export function resolveDefaultAgyBrainDir(
  surface: 'agy-app' | 'agy-cli',
  userHome: string = homedir(),
): string {
  return join(userHome, '.gemini', surface === 'agy-cli' ? AGY_CLI_APP_DATA_DIR : AGY_APP_DATA_DIR, 'brain')
}

export function resolveAgyTranscriptLogPath(
  brainDir: string,
  sessionId: string,
  fileName: 'transcript.jsonl' | 'transcript_full.jsonl' = 'transcript.jsonl',
): string | null {
  const dir = brainDir.trim()
  const sid = sessionId.trim()
  if (!dir || !isSafeAgySessionId(sid)) return null
  return join(dir, sid, '.system_generated', 'logs', fileName)
}

export function isSafeAgyArtifactPath(
  canonicalTarget: string,
  sessionId: string,
  canonicalize: (raw: string, base: string) => string,
  homeDir: string = homedir(),
): boolean {
  if (!sessionId || sessionId.includes('..') || sessionId.includes('/')) return false
  const prefixes = [
    canonicalize(join(homeDir, '.gemini', AGY_APP_DATA_DIR, 'brain', sessionId), homeDir),
    canonicalize(join(homeDir, '.gemini', AGY_CLI_APP_DATA_DIR, 'brain', sessionId), homeDir),
  ]
  return prefixes.some(prefix => canonicalTarget === prefix || canonicalTarget.startsWith(`${prefix}/`))
}

export function detectAgyHookSurface(
  input: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
): 'agy-app' | 'agy-cli' {
  const transcriptPath = typeof input.transcriptPath === 'string'
    ? input.transcriptPath.replaceAll('\\', '/')
    : ''
  const artifactDir = typeof input.artifactDirectoryPath === 'string'
    ? input.artifactDirectoryPath.replaceAll('\\', '/')
    : ''
  const combinedPath = `${transcriptPath}\0${artifactDir}`
  if (combinedPath.includes(`/${AGY_CLI_APP_DATA_DIR}/`) || combinedPath.includes(`/${AGY_CLI_APP_DATA_DIR}`)) {
    return 'agy-cli'
  }
  if (combinedPath.includes(`/${AGY_APP_DATA_DIR}/`) || combinedPath.includes(`/${AGY_APP_DATA_DIR}`)) {
    return 'agy-app'
  }
  const appDataDir = typeof input.appDataDir === 'string' ? input.appDataDir.trim() : ''
  if (appDataDir === AGY_CLI_APP_DATA_DIR) return 'agy-cli'
  if (appDataDir === AGY_APP_DATA_DIR) return 'agy-app'
  if (env.ANTIGRAVITY_LS_ADDRESS?.trim() && !env.TERM_PROGRAM?.trim()) {
    return 'agy-app'
  }
  return 'agy-cli'
}

export function extractAgyHookWorkspaces(
  input: Record<string, unknown>,
  normalizeDir: (raw: string) => string,
): string[] {
  const rawPaths = input.workspacePaths
  if (!Array.isArray(rawPaths)) return []
  const seen = new Set<string>()
  const physical: string[] = []
  for (const item of rawPaths) {
    if (typeof item !== 'string' || !item.trim()) continue
    const trimmed = item.trim()
    if (isNoWorkspace(trimmed)) continue
    const normalized = normalizeDir(trimmed)
    if (!seen.has(normalized)) {
      seen.add(normalized)
      physical.push(normalized)
    }
  }
  return physical
}

function linkHostAgyOauthToken(cliDir: string): void {
  const hostToken = join(homedir(), '.gemini', AGY_CLI_APP_DATA_DIR, 'antigravity-oauth-token')
  if (!existsSync(hostToken)) return
  const targetToken = join(cliDir, 'antigravity-oauth-token')
  try {
    const stat = lstatSync(targetToken)
    if (stat.isSymbolicLink() && canonicalPath(targetToken) === canonicalPath(hostToken)) return
    unlinkSync(targetToken)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  symlinkSync(hostToken, targetToken)
}

function sanitizeIsolatedAgyConfigJson(configPath: string): void {
  if (!existsSync(configPath)) return
  const prevConfig = readJsonRecordSafe(configPath)
  const prevUserSettings = typeof prevConfig.userSettings === 'object' && prevConfig.userSettings !== null && !Array.isArray(prevConfig.userSettings)
    ? (prevConfig.userSettings as Record<string, unknown>)
    : null
  if (!prevUserSettings) return
  let changed = false
  const nextUserSettings: Record<string, unknown> = { ...prevUserSettings }
  for (const field of ['orchestratorModel', 'orchestratorExecutorModel'] as const) {
    const val = nextUserSettings[field]
    if (typeof val === 'string' && val.trim() && !val.trim().startsWith('MODEL_')) {
      nextUserSettings[field] = 'MODEL_UNSPECIFIED'
      changed = true
    }
  }
  if (changed) {
    writeJsonAtomic600(configPath, {
      ...prevConfig,
      userSettings: nextUserSettings,
    })
  }
}

export function ensureIsolatedAgyGeminiDir(homeDir: string): string {
  const geminiDir = join(resolve(homeDir), 'agy-gemini')
  const configDir = join(geminiDir, 'config')
  const cliDir = join(geminiDir, AGY_CLI_APP_DATA_DIR)
  const mcpConfigPath = join(configDir, 'mcp_config.json')
  mkdirSync(configDir, { recursive: true, mode: 0o700 })
  mkdirSync(cliDir, { recursive: true, mode: 0o700 })
  linkHostAgyOauthToken(cliDir)
  const expected = '{"mcpServers":{}}\n'
  let needsWrite = true
  try {
    needsWrite = readFileSync(mcpConfigPath, 'utf8') !== expected
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  if (needsWrite) {
    writeFileSync(mcpConfigPath, expected, { mode: 0o600 })
    chmodSync(mcpConfigPath, 0o600)
  }
  sanitizeIsolatedAgyConfigJson(join(configDir, 'config.json'))
  return geminiDir
}

export function ensureIsolatedAgyWorkerGeminiDir(
  homeDir: string,
  assignmentId: string,
  generation: number,
  orchestrator: ResolvedOrchestratorSnapshot | null,
): string {
  const sharedGeminiDir = ensureIsolatedAgyGeminiDir(homeDir)
  const sharedBrainDir = join(sharedGeminiDir, AGY_CLI_APP_DATA_DIR, 'brain')
  mkdirSync(sharedBrainDir, { recursive: true, mode: 0o700 })
  const safeId = assignmentId.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64) || 'worker'
  const safeGen = Number.isSafeInteger(generation) && generation >= 0 ? generation : 0
  const workerGeminiDir = join(resolve(homeDir), 'agy-gemini-workers', `${safeId}-g${safeGen}`)
  const workerConfigDir = join(workerGeminiDir, 'config')
  const workerCliDir = join(workerGeminiDir, AGY_CLI_APP_DATA_DIR)
  mkdirSync(workerConfigDir, { recursive: true, mode: 0o700 })
  mkdirSync(workerCliDir, { recursive: true, mode: 0o700 })
  linkHostAgyOauthToken(workerCliDir)
  const mcpConfigPath = join(workerConfigDir, 'mcp_config.json')
  const expectedMcp = '{"mcpServers":{}}\n'
  let needsMcpWrite = true
  try {
    needsMcpWrite = readFileSync(mcpConfigPath, 'utf8') !== expectedMcp
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  if (needsMcpWrite) {
    writeFileSync(mcpConfigPath, expectedMcp, { mode: 0o600 })
    chmodSync(mcpConfigPath, 0o600)
  }
  const workerBrainLink = join(workerCliDir, 'brain')
  let linkReady = false
  try {
    const stat = lstatSync(workerBrainLink)
    if (stat.isSymbolicLink()) {
      if (canonicalPath(workerBrainLink) === canonicalPath(sharedBrainDir)) {
        linkReady = true
      } else {
        unlinkSync(workerBrainLink)
      }
    } else {
      linkReady = true
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  if (!linkReady) {
    symlinkSync(sharedBrainDir, workerBrainLink, 'dir')
  }
  syncIsolatedAgyOrchestratorSettings(workerGeminiDir, orchestrator)
  return workerGeminiDir
}

export function ensureIsolatedAgyWatchdogHome(homeDir: string): {
  readonly isolatedHome: string
  readonly brainDir: string
} {
  const isolatedHome = join(resolve(homeDir), 'agy-watchdog-home')
  const geminiDir = join(isolatedHome, '.gemini')
  const cliDir = join(geminiDir, AGY_CLI_APP_DATA_DIR)
  const configDir = join(geminiDir, 'config')
  const brainDir = join(cliDir, 'brain')
  mkdirSync(cliDir, { recursive: true, mode: 0o700 })
  mkdirSync(configDir, { recursive: true, mode: 0o700 })
  mkdirSync(brainDir, { recursive: true, mode: 0o700 })
  writeJsonAtomic600(join(configDir, 'mcp_config.json'), { mcpServers: {} })
  writeJsonAtomic600(join(configDir, 'hooks.json'), {})
  linkHostAgyOauthToken(cliDir)
  return { isolatedHome, brainDir }
}

export function syncIsolatedAgyOrchestratorSettings(
  geminiDir: string,
  orchestrator: ResolvedOrchestratorSnapshot | null,
): void {
  const resolved = resolve(geminiDir)
  const cliDir = join(resolved, AGY_CLI_APP_DATA_DIR)
  const settingsPath = join(cliDir, 'settings.json')
  const configDir = join(resolved, 'config')
  const configPath = join(configDir, 'config.json')
  const prevSettings = readJsonRecordSafe(settingsPath)
  const nextSettings: Record<string, unknown> = { ...prevSettings }
  const rawPlanner = orchestrator?.planner?.trim() || ''
  const rawExecutor = orchestrator?.executor?.trim() || ''
  const planner = rawPlanner && !rawPlanner.startsWith('MODEL_') ? rawPlanner : ''
  const executor = rawExecutor && !rawExecutor.startsWith('MODEL_') ? rawExecutor : ''
  if (orchestrator && (planner || executor)) {
    nextSettings.orchestrator = { planner, executor }
    writeJsonAtomic600(settingsPath, nextSettings)
  } else if ('orchestrator' in nextSettings) {
    delete nextSettings.orchestrator
    writeJsonAtomic600(settingsPath, nextSettings)
  }
  sanitizeIsolatedAgyConfigJson(configPath)
}

export function resolveWorkerBrainTarget(workerGeminiDir: string, homeDir: string): string {
  const brainLink = join(workerGeminiDir, AGY_CLI_APP_DATA_DIR, 'brain')
  try { return realpathSync(brainLink) } catch { return resolveIsolatedAgyBrainDir(homeDir) }
}

export function ensureIsolatedAgyAgentFile(
  isolatedGeminiDir: string,
  name: string,
  content: string,
): string {
  const agentDir = join(isolatedGeminiDir, 'config', 'agents', name)
  const agentFile = join(agentDir, 'agent.md')
  mkdirSync(agentDir, { recursive: true, mode: 0o700 })
  chmodSync(agentDir, 0o700)
  let needsWrite = true
  try {
    needsWrite = readFileSync(agentFile, 'utf8') !== content
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  if (needsWrite) {
    writeFileSync(agentFile, content, { mode: 0o600 })
    chmodSync(agentFile, 0o600)
  }
  return name
}

export function ensureIsolatedAgyRouterAgent(isolatedGeminiDir: string): string {
  return ensureIsolatedAgyAgentFile(isolatedGeminiDir, AGY_ROUTER_AGENT_NAME, AGY_ROUTER_AGENT_CONTENT)
}

export function ensureIsolatedAgyReadOnlyWorkerAgent(isolatedGeminiDir: string): string {
  return ensureIsolatedAgyAgentFile(isolatedGeminiDir, AGY_READONLY_WORKER_AGENT_NAME, AGY_READONLY_WORKER_AGENT_CONTENT)
}

export function ensureIsolatedAgyWriteWorkerAgent(isolatedGeminiDir: string): string {
  return ensureIsolatedAgyAgentFile(isolatedGeminiDir, AGY_WRITE_WORKER_AGENT_NAME, AGY_WRITE_WORKER_AGENT_CONTENT)
}

export function stripInheritedHostEnv(env: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(env)) {
    if (key.startsWith('ANTIGRAVITY_')) {
      delete env[key]
    } else if (key.startsWith('CODEX_') && key !== 'CODEX_HOME' && key !== 'CODEX_API_KEY') {
      delete env[key]
    }
  }
  delete env.SA_WRAPPER_CLIENT_SESSION_ID
  delete env.SA_SURFACE
}

export function isColdBootModelCatalogError(msg: string): boolean {
  return AGY_COLD_BOOT_MODEL_CATALOG_PATTERN.test(msg)
}

export function extractAgyTurnUsage(payload: unknown): unknown {
  const obj = asRecord(payload)
  const top = asRecord(asRecord(obj._meta).antigravity).turnUsage
  if (top !== undefined) return top
  return asRecord(asRecord(asRecord(obj.update)._meta).antigravity).turnUsage
}
