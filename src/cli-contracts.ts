import type { CanarySuiteResult } from './canary.ts'
import type { AutoRoutePolicy, PoolKey } from './contracts.ts'
import type { DeployReleaseResult } from './deploy.ts'
import type { FeatureFlags } from './features.ts'
import type { DaemonBuildInfo, ReleaseMeta } from './paths.ts'
import type { LedgerReport } from './report.ts'

export interface DoctorDaemonInfo {
  readonly online: boolean
  readonly pid?: number | null
  readonly port?: number | null
  readonly buildInfo?: DaemonBuildInfo | null
  readonly localGitSha?: string | null
  readonly versionSkew?: boolean
  readonly error?: string
}

export interface DoctorHooksInfo {
  readonly agyHooksPath: string
  readonly codexHooksPath: string
  readonly agyCommand?: string | null
  readonly codexCommand?: string | null
  readonly agyPointsToRelease: boolean
  readonly codexPointsToRelease: boolean
  readonly hookTargetSkew: boolean
}

export interface DoctorSettingsHealth {
  readonly settingsPath: string
  readonly agyCliWorkerRole: string | null
  readonly agyAppWorkerRole: string | null
  readonly hasTaskModels: boolean
  readonly agyAppModelUnspecified: boolean
  readonly issues: readonly string[]
}

export interface DoctorHostCompatibility {
  readonly agyVersion: string | null
  readonly supportedRange: string
  readonly supported: boolean
  readonly degradationMode: string
  readonly reason: string
}

export interface DoctorOutput {
  readonly checkedAt: string
  readonly homeDir: string
  readonly daemon: DoctorDaemonInfo
  readonly release: {
    readonly releasesRoot: string
    readonly localReleaseMeta: ReleaseMeta | null
    readonly launchdPlistPath: string
    readonly launchdWorkingDir: string | null
    readonly launchdPointsToRelease: boolean
  }
  readonly hooks: DoctorHooksInfo
  readonly settingsHealth: DoctorSettingsHealth
  readonly hostCompatibility: DoctorHostCompatibility
  readonly features?: FeatureFlags
}

export interface PolicyStatusOutput {
  readonly policy: AutoRoutePolicy
  readonly effective: Readonly<Record<PoolKey, unknown>>
  readonly offline?: boolean
  readonly unknown?: boolean
  readonly daemonState?: string
  readonly daemonReason?: string
  readonly notice?: string
}

function asRecord(raw: unknown, label: string): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${label} 必须是 JSON 对象`)
  }
  return raw as Record<string, unknown>
}

export function parseDoctorOutput(raw: unknown): DoctorOutput {
  const obj = asRecord(raw, 'doctor')
  const daemon = asRecord(obj.daemon, 'doctor.daemon')
  const release = asRecord(obj.release, 'doctor.release')
  const hooks = asRecord(obj.hooks, 'doctor.hooks')
  const settings = asRecord(obj.settingsHealth, 'doctor.settingsHealth')
  const host = asRecord(obj.hostCompatibility, 'doctor.hostCompatibility')
  if (typeof daemon.online !== 'boolean') throw new Error('doctor.daemon.online 必须是 boolean')
  if (daemon.online === true && typeof daemon.versionSkew !== 'boolean') {
    throw new Error('doctor.daemon.versionSkew 必须是 boolean')
  }
  if (typeof release.launchdPointsToRelease !== 'boolean') {
    throw new Error('doctor.release.launchdPointsToRelease 必须是 boolean')
  }
  if (typeof hooks.hookTargetSkew !== 'boolean') throw new Error('doctor.hooks.hookTargetSkew 必须是 boolean')
  if (!Array.isArray(settings.issues)) throw new Error('doctor.settingsHealth.issues 必须是数组')
  if (typeof host.supported !== 'boolean') throw new Error('doctor.hostCompatibility.supported 必须是 boolean')
  return obj as unknown as DoctorOutput
}

export function evaluateDoctorTechnicalHealth(doc: DoctorOutput): {
  readonly ok: boolean
  readonly reasons: readonly string[]
} {
  const reasons: string[] = []
  if (doc.daemon.online !== true) reasons.push('守护进程未在线')
  if (doc.daemon.online === true && doc.daemon.versionSkew !== false) reasons.push('守护进程存在版本漂移')
  if (doc.hooks.hookTargetSkew !== false) reasons.push('宿主 Hooks 存在指向偏移')
  if (doc.hostCompatibility.supported !== true) reasons.push(doc.hostCompatibility.reason || '宿主版本不兼容')
  if (doc.settingsHealth.issues.length > 0) reasons.push(`配置隐患: ${doc.settingsHealth.issues.join('；')}`)
  return { ok: reasons.length === 0, reasons }
}

export function parsePolicyStatusOutput(raw: unknown): PolicyStatusOutput {
  const obj = asRecord(raw, 'policy')
  const policy = asRecord(obj.policy, 'policy.policy')
  const effective = asRecord(obj.effective, 'policy.effective')
  if (typeof policy.defaultMode !== 'string') throw new Error('policy.policy.defaultMode 必须是字符串')
  if (typeof effective['agy-app'] !== 'object' || typeof effective['agy-cli'] !== 'object' || typeof effective['codex-cli'] !== 'object') {
    throw new Error('policy.effective 缺少三端映射')
  }
  return obj as unknown as PolicyStatusOutput
}

export function parseLedgerReportOutput(raw: unknown): LedgerReport {
  const obj = asRecord(raw, 'report')
  const win = asRecord(obj.window, 'report.window')
  const gate = asRecord(obj.readinessGate, 'report.readinessGate')
  if (typeof win.totalTickets !== 'number') throw new Error('report.window.totalTickets 必须是数字')
  if (gate.status !== 'pass' && gate.status !== 'fail' && gate.status !== 'insufficient_data') {
    throw new Error('report.readinessGate.status 非法')
  }
  if (!Array.isArray(gate.checks)) throw new Error('report.readinessGate.checks 必须是数组')
  if (typeof obj.verifiedDeliveries !== 'number' || typeof obj.unconfirmedDeliveries !== 'number') {
    throw new Error('report 缺少交付真值计数字段')
  }
  return obj as unknown as LedgerReport
}

export function parseDeployOutput(raw: unknown): DeployReleaseResult {
  const obj = asRecord(raw, 'deploy')
  if (typeof obj.ok !== 'boolean' || typeof obj.rolledBack !== 'boolean' || typeof obj.gitSha !== 'string') {
    throw new Error('deploy 输出缺少 ok / rolledBack / gitSha')
  }
  if (obj.canaryOk !== null && typeof obj.canaryOk !== 'boolean') {
    throw new Error('deploy.canaryOk 必须是 boolean 或 null')
  }
  return obj as unknown as DeployReleaseResult
}

export function parseCanarySuiteOutput(raw: unknown): CanarySuiteResult {
  const obj = asRecord(raw, 'canary')
  if (typeof obj.ok !== 'boolean' || typeof obj.surface !== 'string' || !Array.isArray(obj.checks)) {
    throw new Error('canary 输出缺少 ok / surface / checks')
  }
  for (const item of obj.checks) {
    const chk = asRecord(item, 'canary.checks[]')
    if (typeof chk.id !== 'string' || typeof chk.ok !== 'boolean') {
      throw new Error('canary.checks[] 缺少 id / ok')
    }
  }
  return obj as unknown as CanarySuiteResult
}
