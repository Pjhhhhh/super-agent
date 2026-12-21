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
  type RoleModel,
  type SurfacePoolConfig,
} from './contracts.ts'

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

function parseReasoningEffort(value: unknown): ReasoningEffort | undefined {
  if (value === 'low' || value === 'medium' || value === 'high' || value === 'xhigh' || value === 'max') {
    return value
  }
  return undefined
}

function mergeRoleModel(raw: unknown, fallback: RoleModel, requireModel = false): RoleModel {
  const obj = asRecord(raw)
  if (!obj) return fallback
  const parsedModel = typeof obj.model === 'string' && obj.model.trim() ? obj.model.trim() : null
  const model = parsedModel ?? (requireModel ? fallback.model : null)
  const provider = typeof obj.provider === 'string' && obj.provider.trim() ? obj.provider.trim() : undefined
  const reasoningEffort = parseReasoningEffort(obj.reasoningEffort) ?? (requireModel && !parsedModel ? fallback.reasoningEffort : undefined)
  const fallbacks = Array.isArray(obj.fallbacks)
    ? obj.fallbacks
        .map(item => {
          const entry = asRecord(item)
          if (!entry) return null
          const fm = typeof entry.model === 'string' && entry.model.trim() ? entry.model.trim() : null
          const fp = typeof entry.provider === 'string' && entry.provider.trim() ? entry.provider.trim() : undefined
          const fe = parseReasoningEffort(entry.reasoningEffort)
          return { model: fm, ...(fp !== undefined ? { provider: fp } : {}), ...(fe !== undefined ? { reasoningEffort: fe } : {}) } satisfies RoleModel
        })
        .filter((x): x is NonNullable<typeof x> => x !== null)
    : undefined
  return {
    model,
    ...(provider !== undefined ? { provider } : {}),
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    ...(fallbacks && fallbacks.length > 0 ? { fallbacks } : {}),
  }
}

function mergePool(raw: unknown, fallback: SurfacePoolConfig): SurfacePoolConfig {
  const obj = asRecord(raw)
  if (!obj) return fallback
  const maxWorkers = typeof obj.maxWorkers === 'number' && Number.isSafeInteger(obj.maxWorkers) && obj.maxWorkers > 0
    ? obj.maxWorkers
    : fallback.maxWorkers
  const account = typeof obj.account === 'string' && obj.account.trim() ? obj.account.trim() : fallback.account
  const rawRoles = asRecord(obj.roles)
  return {
    maxWorkers,
    adapter: fallback.adapter,
    ...(account !== undefined ? { account } : {}),
    roles: {
      router: mergeRoleModel(rawRoles?.router, fallback.roles.router, true),
      worker: mergeRoleModel(rawRoles?.worker, fallback.roles.worker),
      ...(rawRoles?.reviewer !== undefined || fallback.roles.reviewer !== undefined
        ? { reviewer: mergeRoleModel(rawRoles?.reviewer, fallback.roles.reviewer ?? fallback.roles.worker) }
        : {}),
      watchdog: mergeRoleModel(rawRoles?.watchdog, fallback.roles.watchdog),
    },
  }
}

export function loadHostRoutingSettings(settingsPath = defaultSettingsPath()): HostRoutingSettings {
  if (!existsSync(settingsPath)) return DEFAULT_HOST_ROUTING_SETTINGS
  const parsed = asRecord(JSON.parse(readFileSync(settingsPath, 'utf8')))
  if (!parsed) throw new Error(`配置文件格式无效: ${settingsPath}`)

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
  const maxExclusiveExec = typeof rawGuardrails?.maxExclusiveExec === 'number'
    && Number.isSafeInteger(rawGuardrails.maxExclusiveExec)
    && rawGuardrails.maxExclusiveExec > 0
    ? rawGuardrails.maxExclusiveExec
    : DEFAULT_HOST_ROUTING_SETTINGS.guardrails.maxExclusiveExec

  const rawGitea = asRecord(parsed.gitea)
  const giteaBaseUrl = typeof rawGitea?.baseUrl === 'string' && rawGitea.baseUrl.trim()
    ? rawGitea.baseUrl.trim()
    : undefined

  const archiveRetentionDays = typeof parsed.archiveRetentionDays === 'number'
    && Number.isSafeInteger(parsed.archiveRetentionDays)
    && parsed.archiveRetentionDays >= 0
    ? parsed.archiveRetentionDays
    : (DEFAULT_HOST_ROUTING_SETTINGS.archiveRetentionDays ?? 14)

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
  const rawAgyCliPool = rawPools?.[POOL_KEYS[1]] ?? rawPools?.[POOL_KEYS[0]]
  const agyCliPool = mergePool(rawAgyCliPool, DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-cli'])
  const pools: Record<PoolKey, SurfacePoolConfig> = {
    'agy-app': agyCliPool,
    'agy-cli': agyCliPool,
    'codex-cli': mergePool(rawPools?.[POOL_KEYS[2]], DEFAULT_HOST_ROUTING_SETTINGS.pools['codex-cli']),
  }

  return {
    schemaVersion: typeof parsed.schemaVersion === 'number' ? parsed.schemaVersion : DEFAULT_HOST_ROUTING_SETTINGS.schemaVersion,
    ...(listenPort !== undefined ? { listenPort } : {}),
    defaultSurface,
    routerHost,
    routing: 'same-surface',
    guardrails: { maxExclusiveExec },
    archiveRetentionDays,
    ...(giteaBaseUrl !== undefined ? { gitea: { baseUrl: giteaBaseUrl } } : {}),
    verification,
    diagnoseStalls: parsed.diagnoseStalls === true,
    ...(sources !== undefined ? { sources } : {}),
    pools,
  }
}
