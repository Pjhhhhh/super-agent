import { execFileSync } from 'node:child_process'

export const SUPPORTED_AGY_VERSION_RANGE = '>=1.5.29 <1.7.0'

export interface ParsedSemver {
  readonly major: number
  readonly minor: number
  readonly patch: number
}

export interface HostCompatibilityReport {
  readonly agyVersion: string | null
  readonly supportedRange: string
  readonly supported: boolean
  readonly degradationMode: 'normal' | 'passthrough'
  readonly reason: string
}

export function parseSemver(raw: string | null | undefined): ParsedSemver | null {
  if (!raw) return null
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(raw)
  if (!match) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  }
}

export function compareSemver(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) return a.major - b.major
  if (a.minor !== b.minor) return a.minor - b.minor
  return a.patch - b.patch
}

const MIN_SUPPORTED_AGY: ParsedSemver = { major: 1, minor: 5, patch: 29 }
const MAX_EXCLUSIVE_AGY: ParsedSemver = { major: 1, minor: 7, patch: 0 }

export function isAgyVersionSupported(rawVersion: string | null | undefined): boolean {
  const parsed = parseSemver(rawVersion)
  if (!parsed) return false
  return compareSemver(parsed, MIN_SUPPORTED_AGY) >= 0 && compareSemver(parsed, MAX_EXCLUSIVE_AGY) < 0
}

export function probeAgyHostCompatibility(options: {
  readonly agyBin?: string
  readonly versionOverride?: string | null
} = {}): HostCompatibilityReport {
  const override = options.versionOverride !== undefined
    ? options.versionOverride
    : (process.env.SA_AGY_VERSION_OVERRIDE?.trim() || undefined)
  let rawOutput: string | null = null
  if (override !== undefined) {
    rawOutput = override
  } else {
    const bin = options.agyBin?.trim() || process.env.SUPER_AGENT_AGY_BIN?.trim() || 'agy'
    try {
      rawOutput = execFileSync(bin, ['--version'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 2_000,
      }).trim()
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      return {
        agyVersion: null,
        supportedRange: SUPPORTED_AGY_VERSION_RANGE,
        supported: false,
        degradationMode: 'passthrough',
        reason: `无法探测 AGY 版本（${detail}），自动降级为 passthrough`,
      }
    }
  }
  const parsed = parseSemver(rawOutput)
  if (!parsed) {
    return {
      agyVersion: rawOutput || null,
      supportedRange: SUPPORTED_AGY_VERSION_RANGE,
      supported: false,
      degradationMode: 'passthrough',
      reason: `无法解析 AGY 版本号 "${rawOutput ?? ''}"，自动降级为 passthrough`,
    }
  }
  const normalized = `${parsed.major}.${parsed.minor}.${parsed.patch}`
  if (!isAgyVersionSupported(normalized)) {
    return {
      agyVersion: normalized,
      supportedRange: SUPPORTED_AGY_VERSION_RANGE,
      supported: false,
      degradationMode: 'passthrough',
      reason: `宿主 AGY ${normalized} 不在支持范围 ${SUPPORTED_AGY_VERSION_RANGE} 内，自动降级为 passthrough`,
    }
  }
  return {
    agyVersion: normalized,
    supportedRange: SUPPORTED_AGY_VERSION_RANGE,
    supported: true,
    degradationMode: 'normal',
    reason: `宿主 AGY ${normalized} 在支持范围 ${SUPPORTED_AGY_VERSION_RANGE} 内`,
  }
}
