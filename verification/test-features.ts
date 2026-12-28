/** @author Pjh */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DEFAULT_HOST_ROUTING_SETTINGS, type HostRoutingSettings } from '../src/contracts.ts'
import { DEFAULT_FEATURE_FLAGS, type FeatureFlagKey } from '../src/features.ts'

export function withFeatures(
  keys: readonly FeatureFlagKey[],
  base: HostRoutingSettings = DEFAULT_HOST_ROUTING_SETTINGS,
): HostRoutingSettings {
  const next: Record<FeatureFlagKey, boolean> = { ...DEFAULT_FEATURE_FLAGS, ...base.features }
  for (const key of keys) next[key] = true
  return { ...base, features: next }
}

export function writeFeaturesSettings(
  homeDir: string,
  keys: readonly FeatureFlagKey[],
  extra?: Record<string, unknown>,
): string {
  mkdirSync(homeDir, { recursive: true, mode: 0o700 })
  const features = {
    ...DEFAULT_FEATURE_FLAGS,
    ...Object.fromEntries(keys.map(k => [k, true])),
  }
  const settingsPath = join(homeDir, 'settings.json')
  writeFileSync(settingsPath, `${JSON.stringify({ ...extra, features }, null, 2)}\n`, { mode: 0o600 })
  return settingsPath
}
