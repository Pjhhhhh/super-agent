/** @author Pjh */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  DEFAULT_HOST_ROUTING_SETTINGS,
  LOCAL_SOURCE_KINDS,
  type LocalSourceConfig,
  POOL_KEYS,
  parseExecutionPoolKey,
  parsePoolKey,
  type ExecutionPoolKey,
  type HostRoutingSettings,
  type PoolKey,
  type ReasoningEffort,
  type ResolvedOrchestratorSnapshot,
  type RoleModel,
  type RoleOrchestratorConfig,
  type SurfacePoolConfig,
  type TaskModelPolicy,
} from './contracts.ts'
import { isAgyOrchestratorModel } from './adapters/agy-model-session.ts'
import {
  assertModelAndEffortConsistent,
  normalizeModelToken,
} from './model-evidence.ts'
import { parseFeatureFlags } from './features.ts'

export function defaultSettingsPath(homeDir?: string): string {
  const override = process.env.SUPER_AGENT_SETTINGS?.trim()
  if (override) return resolve(override)
  const officialHome = resolve(join(homedir(), '.local', 'state', 'super-agent'))
  const candidateHome = homeDir?.trim() || process.env.SUPER_AGENT_HOME?.trim()
  if (candidateHome) {
    const resolvedHome = resolve(candidateHome)
    if (resolvedHome !== officialHome) {
      return join(resolvedHome, 'settings.json')
    }
  }
  return join(homedir(), '.config', 'super-agent', 'settings.json')
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function parseLocalSources(value: unknown): LocalSourceConfig[] {
  if (!Array.isArray(value)) throw new Error('sources.local 需要来源列表')
  return value.map((item, i) => {
    const row = asRecord(item)
    const kind = LOCAL_SOURCE_KINDS.find(k => k === row?.kind)
    const valid = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '' && v.trim() === v
    if (!row || !kind || !valid(row.instance) || !valid(row.account)
        || !valid(row.workspace) || !row.workspace.startsWith('/')
        || !Array.isArray(row.allowedAuthors) || !row.allowedAuthors.length || !row.allowedAuthors.every(valid)
        || (row.precheck !== undefined && typeof row.precheck !== 'boolean')) {
      throw new Error(`sources.local[${i}] 需要来源类型、实例、账号、绝对目录与允许作者，precheck 可选布尔值`)
    }
    return { kind, instance: row.instance, account: row.account, workspace: row.workspace,
      allowedAuthors: row.allowedAuthors, precheck: row.precheck === true }
  })
}

const ALLOWED_TOP_LEVEL_KEYS = new Set([
  'schemaVersion',
  'listenPort',
  'defaultSurface',
  'routerHost',
  'routing',
  'guardrails',
  'archiveRetentionDays',
  'outboxRetentionDays',
  'routerSessionArchiveDays',
  'gitea',
  'verification',
  'diagnoseStalls',
  'sources',
  'features',
  'pools',
])

const ALLOWED_POOL_KEYS = new Set(['maxWorkers', 'adapter', 'account', 'roles', 'taskModels'])
const ALLOWED_TASK_MODEL_KEYS = new Set(['simple', 'standard', 'complex', 'analysis'])
const ALLOWED_ROLE_MODEL_KEYS = new Set(['model', 'provider', 'reasoningEffort', 'fallbacks', 'orchestrator'])
const ALLOWED_ORCHESTRATOR_KEYS = new Set(['source', 'planner', 'executor'])
const ALLOWED_ROLES = new Set(['router', 'worker', 'reviewer', 'watchdog'])

function assertAllowedKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>, scope: string, hint: string): void {
  const unknown = Object.keys(obj).filter(k => !allowed.has(k))
  if (unknown.length > 0) {
    throw new Error(`配置文件 ${scope} 包含未知字段: ${unknown.join(', ')}。${hint}`)
  }
}

function parseReasoningEffort(value: unknown, scope?: string): ReasoningEffort | undefined {
  if (value === undefined || value === null) return undefined
  if (value === 'low' || value === 'medium' || value === 'high' || value === 'xhigh' || value === 'max') {
    return value
  }
  throw new Error(`${scope ?? 'reasoningEffort'} 无效: ${String(value)}（仅支持 low | medium | high | xhigh | max）`)
}

function parseRoleOrchestrator(raw: unknown, model: string | null, scope: string): RoleOrchestratorConfig | undefined {
  if (raw === undefined || raw === null) return undefined
  const obj = asRecord(raw)
  if (!obj) throw new Error(`配置文件 ${scope}.orchestrator 必须为对象`)
  assertAllowedKeys(obj, ALLOWED_ORCHESTRATOR_KEYS, `${scope}.orchestrator`, '允许字段: source, planner, executor')
  if (obj.source !== 'agy-app' && obj.source !== 'agy-cli' && obj.source !== 'explicit') {
    throw new Error(`配置文件 ${scope}.orchestrator.source 无效: ${String(obj.source)}（仅支持 agy-app | agy-cli | explicit）`)
  }
  if (model && !isAgyOrchestratorModel(model)) {
    throw new Error(`配置文件 ${scope}.orchestrator 仅适用于 Orchestrator 模型，当前 model 为 ${model}`)
  }
  const hasPlannerRaw = obj.planner !== undefined && obj.planner !== null
  const hasExecutorRaw = obj.executor !== undefined && obj.executor !== null
  if (hasPlannerRaw && typeof obj.planner !== 'string') {
    throw new Error(`配置文件 ${scope}.orchestrator.planner 必须为字符串或 null`)
  }
  if (hasExecutorRaw && typeof obj.executor !== 'string') {
    throw new Error(`配置文件 ${scope}.orchestrator.executor 必须为字符串或 null`)
  }
  const planner = typeof obj.planner === 'string' && obj.planner.trim() ? obj.planner.trim() : null
  const executor = typeof obj.executor === 'string' && obj.executor.trim() ? obj.executor.trim() : null
  if (obj.source === 'agy-app' || obj.source === 'agy-cli') {
    if (planner !== null || executor !== null) {
      throw new Error(`配置文件 ${scope}.orchestrator.source 为 ${obj.source} 时禁止同时指定 planner/executor（请改用 source: "explicit"）`)
    }
    return { source: obj.source }
  }
  if (planner === null && executor === null) {
    throw new Error(`配置文件 ${scope}.orchestrator.source 为 explicit 时至少需指定 planner 或 executor`)
  }
  return {
    source: 'explicit',
    ...(planner !== null ? { planner } : {}),
    ...(executor !== null ? { executor } : {}),
  }
}

export function defaultAgyAppConfigPath(): string {
  const override = process.env.SUPER_AGENT_AGY_APP_CONFIG_PATH?.trim()
  if (override) return resolve(override)
  return join(homedir(), '.gemini', 'config', 'config.json')
}

export function defaultAgyCliSettingsPath(): string {
  const override = process.env.SUPER_AGENT_AGY_CLI_SETTINGS_PATH?.trim()
  if (override) return resolve(override)
  return join(homedir(), '.gemini', 'antigravity-cli', 'settings.json')
}

const KNOWN_AGY_MODEL_ENUM_MAP: Readonly<Record<string, string>> = {
  MODEL_PLACEHOLDER_M537: 'gemini-pro-orchestrator-neon',
}

function mapAgyConfigModelValue(raw: string): {
  readonly model: string | null
  readonly unmappedEnum: string | null
} {
  const trimmed = raw.trim()
  if (!trimmed || trimmed === 'MODEL_UNSPECIFIED') {
    return { model: null, unmappedEnum: null }
  }
  if (trimmed.startsWith('MODEL_')) {
    const mapped = KNOWN_AGY_MODEL_ENUM_MAP[trimmed]
    return mapped ? { model: mapped, unmappedEnum: null } : { model: null, unmappedEnum: trimmed }
  }
  return { model: trimmed, unmappedEnum: null }
}

export function readAgyAppOrchestratorSettings(options?: {
  readonly configPath?: string
  readonly model?: string | null
}): ResolvedOrchestratorSnapshot {
  const configFile = options?.configPath?.trim()
    ? resolve(options.configPath.trim())
    : defaultAgyAppConfigPath()
  if (!existsSync(configFile)) {
    return {
      source: 'agy-app',
      configFile,
      planner: null,
      executor: null,
      plannerSource: 'unset',
      executorSource: 'unset',
      failed: true,
      warning: `无法读取 AGY App 配置文件 ${configFile}（文件不存在）`,
    }
  }
  let parsed: Record<string, unknown> | undefined
  try {
    parsed = asRecord(JSON.parse(readFileSync(configFile, 'utf8')))
  } catch (error) {
    return {
      source: 'agy-app',
      configFile,
      planner: null,
      executor: null,
      plannerSource: 'unset',
      executorSource: 'unset',
      failed: true,
      warning: `无法解析 AGY App 配置文件 ${configFile}: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  if (!parsed) {
    return {
      source: 'agy-app',
      configFile,
      planner: null,
      executor: null,
      plannerSource: 'unset',
      executorSource: 'unset',
      failed: true,
      warning: `AGY App 配置文件 ${configFile} 格式无效`,
    }
  }
  const userSettings = asRecord(parsed.userSettings) ?? {}
  const rawPlanner = typeof userSettings.orchestratorModel === 'string'
    ? userSettings.orchestratorModel.trim()
    : ''
  const rawExecutor = typeof userSettings.orchestratorExecutorModel === 'string'
    ? userSettings.orchestratorExecutorModel.trim()
    : ''
  const mappedPlanner = mapAgyConfigModelValue(rawPlanner)
  const mappedExecutor = mapAgyConfigModelValue(rawExecutor)
  const warnings: string[] = []
  if (mappedPlanner.unmappedEnum) {
    warnings.push(`AGY App orchestratorModel 枚举 ${mappedPlanner.unmappedEnum} 暂未映射为已知 modelId`)
  }
  if (mappedExecutor.unmappedEnum) {
    warnings.push(`AGY App orchestratorExecutorModel 枚举 ${mappedExecutor.unmappedEnum} 暂未映射为已知 modelId`)
  }
  if (!mappedPlanner.model && !mappedExecutor.model && warnings.length === 0) {
    warnings.push('AGY App 当前未指定 orchestratorModel / orchestratorExecutorModel（MODEL_UNSPECIFIED），独立 Worker 未写入子模型覆盖；AGY App 与 AGY CLI 配置独立，如需沿用 AGY CLI 设置请在 settings.json 将 source 设为 "agy-cli"')
  }
  return {
    source: 'agy-app',
    configFile,
    planner: mappedPlanner.model,
    executor: mappedExecutor.model,
    plannerSource: mappedPlanner.model ? 'agy-app-setting' : 'agy-app-unspecified',
    executorSource: mappedExecutor.model ? 'agy-app-setting' : 'agy-app-unspecified',
    ...(mappedPlanner.unmappedEnum ? { unmappedPlannerEnum: mappedPlanner.unmappedEnum } : {}),
    ...(mappedExecutor.unmappedEnum ? { unmappedExecutorEnum: mappedExecutor.unmappedEnum } : {}),
    ...(warnings.length > 0 ? { warning: warnings.join('；') } : {}),
  }
}

export function readAgyCliOrchestratorSettings(options?: {
  readonly settingsPath?: string
}): ResolvedOrchestratorSnapshot {
  const configFile = options?.settingsPath?.trim()
    ? resolve(options.settingsPath.trim())
    : defaultAgyCliSettingsPath()
  if (!existsSync(configFile)) {
    return {
      source: 'agy-cli',
      configFile,
      planner: null,
      executor: null,
      plannerSource: 'unset',
      executorSource: 'unset',
      failed: true,
      warning: `无法读取 AGY CLI 配置文件 ${configFile}（文件不存在）`,
    }
  }
  let parsed: Record<string, unknown> | undefined
  try {
    parsed = asRecord(JSON.parse(readFileSync(configFile, 'utf8')))
  } catch (error) {
    return {
      source: 'agy-cli',
      configFile,
      planner: null,
      executor: null,
      plannerSource: 'unset',
      executorSource: 'unset',
      failed: true,
      warning: `无法解析 AGY CLI 配置文件 ${configFile}: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  const orch = asRecord(parsed?.orchestrator)
  const planner = typeof orch?.planner === 'string' && orch.planner.trim() ? orch.planner.trim() : null
  const executor = typeof orch?.executor === 'string' && orch.executor.trim() ? orch.executor.trim() : null
  return {
    source: 'agy-cli',
    configFile,
    planner,
    executor,
    plannerSource: planner ? 'agy-cli-setting' : 'unset',
    executorSource: executor ? 'agy-cli-setting' : 'unset',
  }
}

export function resolveOrchestratorSnapshot(
  roleModel: RoleModel,
  options?: { readonly agyAppConfigPath?: string; readonly agyCliSettingsPath?: string },
): ResolvedOrchestratorSnapshot | null {
  if (!roleModel.orchestrator) return null
  if (roleModel.orchestrator.source === 'agy-app') {
    return readAgyAppOrchestratorSettings({
      configPath: options?.agyAppConfigPath,
      model: roleModel.model,
    })
  }
  if (roleModel.orchestrator.source === 'agy-cli') {
    return readAgyCliOrchestratorSettings({
      settingsPath: options?.agyCliSettingsPath,
    })
  }
  const planner = roleModel.orchestrator.planner?.trim() || null
  const executor = roleModel.orchestrator.executor?.trim() || null
  return {
    source: 'explicit',
    planner,
    executor,
    plannerSource: planner ? 'explicit' : 'unset',
    executorSource: executor ? 'explicit' : 'unset',
  }
}

function mergeRoleModel(raw: unknown, fallback: RoleModel, requireModel = false, scope = 'role'): RoleModel {
  if (raw === undefined || raw === null) return fallback
  const obj = asRecord(raw)
  if (!obj) throw new Error(`配置文件 ${scope} 必须为对象`)
  assertAllowedKeys(obj, ALLOWED_ROLE_MODEL_KEYS, scope, '允许字段: model, provider, reasoningEffort, fallbacks, orchestrator')
  if (obj.model !== undefined && obj.model !== null && typeof obj.model !== 'string') {
    throw new Error(`配置文件 ${scope}.model 必须为字符串或 null`)
  }
  const parsedModel = typeof obj.model === 'string' && obj.model.trim() ? obj.model.trim() : null
  const model = parsedModel ?? (requireModel ? fallback.model : null)
  if (obj.provider !== undefined && obj.provider !== null && typeof obj.provider !== 'string') {
    throw new Error(`配置文件 ${scope}.provider 必须为字符串`)
  }
  const provider = typeof obj.provider === 'string' && obj.provider.trim() ? obj.provider.trim() : undefined
  const reasoningEffort = parseReasoningEffort(obj.reasoningEffort, `${scope}.reasoningEffort`) ?? (requireModel && !parsedModel ? fallback.reasoningEffort : undefined)
  assertModelAndEffortConsistent(model, reasoningEffort)
  const orchestrator = parseRoleOrchestrator(obj.orchestrator, model, scope)
  if (obj.fallbacks !== undefined && !Array.isArray(obj.fallbacks)) {
    throw new Error(`配置文件 ${scope}.fallbacks 必须为数组`)
  }
  const fallbacks = Array.isArray(obj.fallbacks)
    ? obj.fallbacks.map((item, idx) => {
        const entry = asRecord(item)
        if (!entry) throw new Error(`配置文件 ${scope}.fallbacks[${idx}] 必须为对象`)
        assertAllowedKeys(entry, ALLOWED_ROLE_MODEL_KEYS, `${scope}.fallbacks[${idx}]`, '允许字段: model, provider, reasoningEffort, fallbacks, orchestrator')
        const fm = typeof entry.model === 'string' && entry.model.trim() ? entry.model.trim() : null
        const fp = typeof entry.provider === 'string' && entry.provider.trim() ? entry.provider.trim() : undefined
        const fe = parseReasoningEffort(entry.reasoningEffort, `${scope}.fallbacks[${idx}].reasoningEffort`)
        return { model: fm, ...(fp !== undefined ? { provider: fp } : {}), ...(fe !== undefined ? { reasoningEffort: fe } : {}) } satisfies RoleModel
      })
    : undefined
  return {
    model,
    ...(provider !== undefined ? { provider } : {}),
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    ...(orchestrator !== undefined ? { orchestrator } : {}),
    ...(fallbacks && fallbacks.length > 0 ? { fallbacks } : {}),
  }
}

function mergeTaskModels(raw: unknown, scope: string): TaskModelPolicy | undefined {
  if (raw === undefined || raw === null) return undefined
  const obj = asRecord(raw)
  if (!obj) throw new Error(`配置文件 ${scope} 必须为对象`)
  assertAllowedKeys(obj, ALLOWED_TASK_MODEL_KEYS, scope, '允许字段: simple, standard, complex, analysis')
  const empty: RoleModel = { model: null }
  const out: { simple?: RoleModel; standard?: RoleModel; complex?: RoleModel; analysis?: RoleModel } = {}
  for (const keyName of ['simple', 'standard', 'complex', 'analysis'] as const) {
    if (obj[keyName] !== undefined && obj[keyName] !== null) {
      out[keyName] = mergeRoleModel(obj[keyName], empty, false, `${scope}.${keyName}`)
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function mergePool(raw: unknown, fallback: SurfacePoolConfig, poolScope = 'pools'): SurfacePoolConfig {
  if (raw === undefined || raw === null) return fallback
  const obj = asRecord(raw)
  if (!obj) throw new Error(`配置文件 ${poolScope} 必须为对象`)
  assertAllowedKeys(obj, ALLOWED_POOL_KEYS, poolScope, '请将模型配置在 roles.<role>.model / reasoningEffort 或 taskModels.<kind>.model 下')
  const maxWorkers = typeof obj.maxWorkers === 'number' && Number.isSafeInteger(obj.maxWorkers) && obj.maxWorkers > 0
    ? obj.maxWorkers
    : fallback.maxWorkers
  const account = typeof obj.account === 'string' && obj.account.trim() ? obj.account.trim() : fallback.account
  if (obj.roles !== undefined && !asRecord(obj.roles)) {
    throw new Error(`配置文件 ${poolScope}.roles 必须为对象`)
  }
  const rawRoles = asRecord(obj.roles)
  if (rawRoles) {
    assertAllowedKeys(rawRoles, ALLOWED_ROLES, `${poolScope}.roles`, '允许角色: router, worker, reviewer, watchdog')
  }
  const taskModels = obj.taskModels !== undefined
    ? mergeTaskModels(obj.taskModels, `${poolScope}.taskModels`)
    : fallback.taskModels
  return {
    maxWorkers,
    adapter: fallback.adapter,
    ...(account !== undefined ? { account } : {}),
    roles: {
      router: mergeRoleModel(rawRoles?.router, fallback.roles.router, true, `${poolScope}.roles.router`),
      worker: mergeRoleModel(rawRoles?.worker, fallback.roles.worker, false, `${poolScope}.roles.worker`),
      ...(rawRoles?.reviewer !== undefined || fallback.roles.reviewer !== undefined
        ? { reviewer: mergeRoleModel(rawRoles?.reviewer, fallback.roles.reviewer ?? fallback.roles.worker, false, `${poolScope}.roles.reviewer`) }
        : {}),
      watchdog: mergeRoleModel(rawRoles?.watchdog, fallback.roles.watchdog, false, `${poolScope}.roles.watchdog`),
    },
    ...(taskModels !== undefined ? { taskModels } : {}),
  }
}

export function loadHostRoutingSettings(settingsPath = defaultSettingsPath()): HostRoutingSettings {
  if (!existsSync(settingsPath)) return DEFAULT_HOST_ROUTING_SETTINGS
  const parsed = asRecord(JSON.parse(readFileSync(settingsPath, 'utf8')))
  if (!parsed) throw new Error(`配置文件格式无效: ${settingsPath}`)
  assertAllowedKeys(
    parsed,
    ALLOWED_TOP_LEVEL_KEYS,
    settingsPath,
    '模型配置必须写在 pools.<poolKey>.roles.<role>.model / reasoningEffort 下，禁止放在顶层',
  )

  const listenPort = typeof parsed.listenPort === 'number' && Number.isSafeInteger(parsed.listenPort)
    && parsed.listenPort > 0 && parsed.listenPort <= 65535
    ? parsed.listenPort
    : undefined

  const defaultSurface: PoolKey = parsed.defaultSurface !== undefined
    ? parsePoolKey(parsed.defaultSurface, 'defaultSurface')
    : DEFAULT_HOST_ROUTING_SETTINGS.defaultSurface

  const routerHost: ExecutionPoolKey = parsed.routerHost !== undefined
    ? parseExecutionPoolKey(parsed.routerHost, 'routerHost')
    : (DEFAULT_HOST_ROUTING_SETTINGS.routerHost ?? 'agy-cli')

  const rawGuardrails = asRecord(parsed.guardrails)
  const parsePositiveInt = (value: unknown, fallback: number | undefined): number | undefined =>
    typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : fallback
  const maxExclusiveExec = parsePositiveInt(rawGuardrails?.maxExclusiveExec, DEFAULT_HOST_ROUTING_SETTINGS.guardrails.maxExclusiveExec)!
  const defaultBudgetTokens = parsePositiveInt(rawGuardrails?.defaultBudgetTokens, DEFAULT_HOST_ROUTING_SETTINGS.guardrails.defaultBudgetTokens)
  const defaultMaxDurationMs = parsePositiveInt(rawGuardrails?.defaultMaxDurationMs, DEFAULT_HOST_ROUTING_SETTINGS.guardrails.defaultMaxDurationMs)
  const defaultMaxSteps = parsePositiveInt(rawGuardrails?.defaultMaxSteps, DEFAULT_HOST_ROUTING_SETTINGS.guardrails.defaultMaxSteps)

  const rawGitea = asRecord(parsed.gitea)
  const giteaBaseUrl = typeof rawGitea?.baseUrl === 'string' && rawGitea.baseUrl.trim()
    ? rawGitea.baseUrl.trim()
    : undefined

  const archiveRetentionDays = typeof parsed.archiveRetentionDays === 'number'
    && Number.isSafeInteger(parsed.archiveRetentionDays)
    && parsed.archiveRetentionDays >= 0
    ? parsed.archiveRetentionDays
    : (DEFAULT_HOST_ROUTING_SETTINGS.archiveRetentionDays ?? 14)

  const outboxRetentionDays = typeof parsed.outboxRetentionDays === 'number'
    && Number.isSafeInteger(parsed.outboxRetentionDays)
    && parsed.outboxRetentionDays >= 0
    ? parsed.outboxRetentionDays
    : (DEFAULT_HOST_ROUTING_SETTINGS.outboxRetentionDays ?? 7)

  const routerSessionArchiveDays = typeof parsed.routerSessionArchiveDays === 'number'
    && Number.isSafeInteger(parsed.routerSessionArchiveDays)
    && parsed.routerSessionArchiveDays >= 0
    ? parsed.routerSessionArchiveDays
    : (DEFAULT_HOST_ROUTING_SETTINGS.routerSessionArchiveDays ?? 7)

  const rawSources = asRecord(parsed.sources)
  const sources = rawSources
    ? {
        enabled: rawSources.enabled === true,
        ...(rawSources.local === undefined ? {} : { local: parseLocalSources(rawSources.local) }),
        ...(typeof rawSources.intervalMs === 'number'
          && Number.isSafeInteger(rawSources.intervalMs)
          && rawSources.intervalMs > 0
          ? { intervalMs: rawSources.intervalMs }
          : {}),
        targets: Array.isArray(rawSources.targets)
          ? rawSources.targets
              .map(item => {
                const rec = asRecord(item)
                if (!rec) return null
                const kind: 'github' | 'gitea' | null = rec.kind === 'github' ? 'github' : (rec.kind === 'gitea' ? 'gitea' : null)
                const repo = typeof rec.repo === 'string' ? rec.repo.trim() : ''
                if (!kind || !repo) return null
                const baseUrl = typeof rec.baseUrl === 'string' && rec.baseUrl.trim() ? rec.baseUrl.trim() : undefined
                const enabled = rec.enabled === undefined ? undefined : rec.enabled === true
                return {
                  kind,
                  repo,
                  ...(baseUrl ? { baseUrl } : {}),
                  ...(typeof rec.workspace === 'string' && rec.workspace.startsWith('/') ? {workspace:rec.workspace} : {}),
                  ...(Array.isArray(rec.allowedAuthors) ? { allowedAuthors: rec.allowedAuthors.filter((x): x is string => typeof x === 'string' && Boolean(x.trim())).map(x => x.trim()) } : {}),
                  precheck: rec.precheck === true,
                  ...(enabled !== undefined ? { enabled } : {}),
                }
              })
              .filter((x): x is NonNullable<typeof x> => x !== null)
          : [],
      }
    : undefined

  const verification: Record<string, string[][]> = {}
  if (parsed.verification !== undefined && !asRecord(parsed.verification)) throw new Error('verification 需要目录到命令的映射')
  for (const [dir, commands] of Object.entries(asRecord(parsed.verification) ?? {})) {
    if (!dir.startsWith('/') || !Array.isArray(commands) || !commands.length || !commands.every(cmd =>
      Array.isArray(cmd) && cmd.length && cmd.every(s => typeof s === 'string' && s.trim()))) {
      throw new Error('verification 需要绝对目录和命令参数数组')
    }
    verification[dir] = commands
  }

  const rawPools = asRecord(parsed.pools)
  if (parsed.pools !== undefined && !rawPools) {
    throw new Error(`配置文件 ${settingsPath} 的 pools 必须为对象`)
  }
  if (rawPools) {
    assertAllowedKeys(rawPools, new Set(POOL_KEYS), `${settingsPath}.pools`, `允许池键: ${POOL_KEYS.join(', ')}`)
  }
  const rawAgyApp = rawPools?.[POOL_KEYS[0]]
  const rawAgyCli = rawPools?.[POOL_KEYS[1]]
  const parsedAgyApp = rawAgyApp !== undefined
    ? mergePool(rawAgyApp, DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-app'], 'pools.agy-app')
    : null
  const parsedAgyCli = rawAgyCli !== undefined
    ? mergePool(rawAgyCli, DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-cli'], 'pools.agy-cli')
    : null
  let agyCliPool: SurfacePoolConfig
  if (parsedAgyCli && parsedAgyApp) {
    const mergedTaskModels = parsedAgyCli.taskModels ?? parsedAgyApp.taskModels
    const mergedReviewer = parsedAgyCli.roles.reviewer ?? parsedAgyApp.roles.reviewer
    agyCliPool = {
      ...parsedAgyCli,
      roles: {
        ...parsedAgyCli.roles,
        ...(mergedReviewer ? { reviewer: mergedReviewer } : {}),
      },
      ...(mergedTaskModels ? { taskModels: mergedTaskModels } : {}),
    }
  } else {
    agyCliPool = parsedAgyCli ?? parsedAgyApp ?? DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-cli']
  }
  const pools: Record<PoolKey, SurfacePoolConfig> = {
    'agy-app': agyCliPool,
    'agy-cli': agyCliPool,
    'codex-cli': mergePool(rawPools?.[POOL_KEYS[2]], DEFAULT_HOST_ROUTING_SETTINGS.pools['codex-cli'], 'pools.codex-cli'),
  }

  return {
    schemaVersion: typeof parsed.schemaVersion === 'number' ? parsed.schemaVersion : DEFAULT_HOST_ROUTING_SETTINGS.schemaVersion,
    ...(listenPort !== undefined ? { listenPort } : {}),
    defaultSurface,
    routerHost,
    routing: 'same-surface',
    guardrails: {
      maxExclusiveExec,
      ...(defaultBudgetTokens !== undefined ? { defaultBudgetTokens } : {}),
      ...(defaultMaxDurationMs !== undefined ? { defaultMaxDurationMs } : {}),
      ...(defaultMaxSteps !== undefined ? { defaultMaxSteps } : {}),
    },
    archiveRetentionDays,
    outboxRetentionDays,
    routerSessionArchiveDays,
    ...(giteaBaseUrl !== undefined ? { gitea: { baseUrl: giteaBaseUrl } } : {}),
    verification,
    diagnoseStalls: parsed.diagnoseStalls === true,
    ...(sources !== undefined ? { sources } : {}),
    features: parseFeatureFlags(parsed.features, `${settingsPath}.features`),
    pools,
  }
}
