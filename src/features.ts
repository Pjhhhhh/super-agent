/** @author Pjh */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export const FEATURE_FLAG_KEYS = [
  'codexSurface',
  'agyCliSurface',
  'crossSurfaceTakeover',
  'seatbelt',
  'watchdogSemantic',
  'watchdogAutoStop',
  'independentWatchdog',
  'canaryGate',
  'ledgerReport',
  'decisionMemory',
  'sourcePolling',
  'forgeDelivery',
  'rexObserver',
  'modelProofGate',
  'hardBudget',
] as const

export type FeatureFlagKey = (typeof FEATURE_FLAG_KEYS)[number]
export type FeatureFlags = Readonly<Record<FeatureFlagKey, boolean>>

export const DEFAULT_FEATURE_FLAGS: FeatureFlags = {
  codexSurface: false,
  agyCliSurface: false,
  crossSurfaceTakeover: false,
  seatbelt: false,
  watchdogSemantic: false,
  watchdogAutoStop: false,
  independentWatchdog: false,
  canaryGate: false,
  ledgerReport: false,
  decisionMemory: false,
  sourcePolling: false,
  forgeDelivery: false,
  rexObserver: false,
  modelProofGate: false,
  hardBudget: false,
}

const FEATURE_FLAG_KEY_SET: ReadonlySet<string> = new Set(FEATURE_FLAG_KEYS)

const ROUTER_TOOL_FEATURES: Readonly<Record<string, FeatureFlagKey>> = {
  sa_memory: 'decisionMemory',
  sa_subscribe: 'sourcePolling',
  sa_takeover: 'crossSurfaceTakeover',
  sa_diagnose: 'independentWatchdog',
}

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

export function parseFeatureFlags(raw: unknown, scope = 'features'): FeatureFlags {
  if (raw === undefined || raw === null) return DEFAULT_FEATURE_FLAGS
  const obj = asPlainObject(raw)
  if (!obj) throw new Error(`配置文件 ${scope} 必须为对象`)
  const unknown = Object.keys(obj).filter(k => !FEATURE_FLAG_KEY_SET.has(k))
  if (unknown.length > 0) {
    throw new Error(`配置文件 ${scope} 包含未知字段: ${unknown.join(', ')}。允许字段: ${FEATURE_FLAG_KEYS.join(', ')}`)
  }
  const out: Record<FeatureFlagKey, boolean> = { ...DEFAULT_FEATURE_FLAGS }
  for (const key of FEATURE_FLAG_KEYS) {
    const val = obj[key]
    if (val === undefined) continue
    if (typeof val !== 'boolean') {
      throw new Error(`配置文件 ${scope}.${key} 必须为布尔值`)
    }
    out[key] = val
  }
  return out
}

export function resolveFeatureFlags(
  settings?: { readonly features?: Partial<FeatureFlags> } | null,
): FeatureFlags {
  if (!settings?.features) return DEFAULT_FEATURE_FLAGS
  const out: Record<FeatureFlagKey, boolean> = { ...DEFAULT_FEATURE_FLAGS }
  for (const key of FEATURE_FLAG_KEYS) {
    if (settings.features[key] === true) out[key] = true
  }
  return out
}

export function isFeatureEnabled(
  settings: { readonly features?: Partial<FeatureFlags> } | null | undefined,
  key: FeatureFlagKey,
): boolean {
  return settings?.features?.[key] === true
}

export function featureDisabledMessage(key: FeatureFlagKey): string {
  return `功能已关闭，见 docs/ROADMAP.md（features.${key}）`
}

export function getRouterToolFeature(toolName: string): FeatureFlagKey | null {
  return ROUTER_TOOL_FEATURES[toolName] ?? null
}

export function filterEnabledRouterTools<T extends { readonly name: string }>(
  tools: readonly T[],
  features: FeatureFlags,
): readonly T[] {
  return tools.filter(tool => {
    const key = ROUTER_TOOL_FEATURES[tool.name]
    return !key || features[key]
  })
}

export function disabledFeatureForCliCommand(
  command: string,
  parsed: { readonly flags: ReadonlyMap<string, string>; readonly booleans: ReadonlySet<string> },
  features: FeatureFlags,
): FeatureFlagKey | null {
  let required: FeatureFlagKey | null = null
  if (command === 'codex') required = 'codexSurface'
  else if (command === 'agy') required = 'agyCliSurface'
  else if (command === 'inbox') {
    required = parsed.flags.has('--codex-socket') || parsed.flags.get('--surface')?.trim() === 'codex-cli'
      ? 'codexSurface'
      : 'agyCliSurface'
  } else if (command === 'await-outbox') {
    required = parsed.flags.get('--surface')?.trim() === 'codex-cli' ? 'codexSurface' : 'agyCliSurface'
  } else if (command === 'takeover') required = 'crossSurfaceTakeover'
  else if (command === 'watchdog') required = 'independentWatchdog'
  else if (command === 'rex') required = 'rexObserver'
  else if (command === 'report') required = 'ledgerReport'
  else if (command === 'canary') required = 'canaryGate'
  else if (command === 'deploy' && parsed.booleans.has('--canary') && !parsed.booleans.has('--no-canary')) {
    required = 'canaryGate'
  } else if (command === 'poll-sources' || command === 'event' || command === 'subscribe' || command === 'unsubscribe') {
    required = 'sourcePolling'
  }
  return required && !features[required] ? required : null
}

function readSettingsFilePath(homeDir?: string): string {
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

function isPidAliveQuiet(pid: unknown): boolean {
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid < 1) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

function readFeaturesFromJsonFile(filePath: string): FeatureFlags | null {
  if (!existsSync(filePath)) return null
  try {
    const parsed = asPlainObject(JSON.parse(readFileSync(filePath, 'utf8')))
    if (!parsed) return null
    return parseFeatureFlags(parsed.features, filePath)
  } catch {
    return null
  }
}

export function resolveRuntimeFeatureFlags(options?: {
  readonly homeDir?: string
  readonly settingsPath?: string
}): FeatureFlags {
  if (options?.settingsPath?.trim()) {
    return readFeaturesFromJsonFile(resolve(options.settingsPath.trim())) ?? DEFAULT_FEATURE_FLAGS
  }
  const officialHome = resolve(join(homedir(), '.local', 'state', 'super-agent'))
  const homeDir = resolve(options?.homeDir?.trim() || process.env.SUPER_AGENT_HOME?.trim() || officialHome)
  const daemonInfoPath = join(homeDir, 'daemon.json')
  if (existsSync(daemonInfoPath)) {
    try {
      const info = asPlainObject(JSON.parse(readFileSync(daemonInfoPath, 'utf8')))
      if (info && isPidAliveQuiet(info.pid) && asPlainObject(info.features)) {
        return parseFeatureFlags(info.features, daemonInfoPath)
      }
    } catch {}
  }
  return readFeaturesFromJsonFile(readSettingsFilePath(homeDir)) ?? DEFAULT_FEATURE_FLAGS
}

export function readFeaturesSafe(filePath: string): FeatureFlags {
  return readFeaturesFromJsonFile(resolve(filePath)) ?? DEFAULT_FEATURE_FLAGS
}

export function createDisabledRouterHostDriver(host: 'agy-cli' | 'codex-cli', key: FeatureFlagKey) {
  return {
    host,
    isLive: () => false,
    getHostSessionId: () => null,
    getModelStatus: () => null,
    executeTurn: async () => {
      throw new Error(featureDisabledMessage(key))
    },
    terminate: async () => {},
  }
}
