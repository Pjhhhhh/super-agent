export type HookHost = 'agy' | 'codex'
export type SurfaceName = 'agy-app' | 'agy-cli' | 'codex-cli'
export type EffectiveMode = 'auto-route' | 'passthrough'
export type SurfaceOverrideMode = 'inherit' | EffectiveMode
export type SessionModeOverride = 'inherit' | EffectiveMode

export interface SessionRouteRecord {
  readonly sessionId: string
  readonly mode: SessionModeOverride
  readonly autoRoutedOnce: boolean
  readonly nativeExempt: boolean
  readonly updatedAt: string
}

export interface SessionEffectiveModeResult {
  readonly surfaceMode: EffectiveMode
  readonly sessionMode: SessionModeOverride
  readonly effectiveMode: EffectiveMode
  readonly nativeExempt: boolean
  readonly autoRoutedOnce: boolean
}

export interface AutoRoutePolicy {
  readonly version: number
  readonly defaultMode: EffectiveMode
  readonly surfaces: Record<SurfaceName, SurfaceOverrideMode>
  readonly updatedAt: string
}

export interface PolicyPatch {
  readonly defaultMode?: EffectiveMode
  readonly resetSurfaces?: boolean
  readonly surface?: SurfaceName
  readonly mode?: SurfaceOverrideMode
}

export interface HookArgs {
  readonly host: string
  readonly event: string
  readonly homeDir: string
  readonly surface: string
}

export type HookInput = Record<string, unknown>

export interface HookOutputResult {
  readonly deny?: boolean
  readonly reason?: string
  readonly context?: string
}

export interface DaemonInfo {
  readonly pid: number
  readonly port: number
  readonly authToken: string
}

export type DaemonState =
  | { readonly state: 'confirmed_offline' }
  | { readonly state: 'unknown'; readonly reason: string }
  | { readonly state: 'online'; readonly pid: number; readonly port: number; readonly authToken: string }

export interface LsEndpoint {
  readonly address: string
  readonly csrfToken: string
}

export interface QueuedUserMessage {
  readonly messageId: string
  readonly text: string
}

export interface UndeliveredAgyMessages {
  readonly earliestUser: QueuedUserMessage | null
  readonly hasNonUser: boolean
}

export interface LastInjectedQueued {
  readonly expectedUserCount: number
  readonly text: string
}

export interface HookInjectedState {
  readonly handledTriggerIds: string[]
  readonly lastInjectedQueued: LastInjectedQueued | null
  readonly repeatCount: number
  readonly pendingForegroundContext?: string | null
}

export interface TranscriptTailInfo {
  readonly userCount: number
  readonly lastUserMarker: string
  readonly hasStepAfterLastUser: boolean
  readonly lastUserMediaPaths: string[]
  readonly lastUserText?: string
  readonly hasNativeModelReply?: boolean
}

export interface DeliveredOutboxItem {
  readonly ackId?: unknown
  readonly workspace?: unknown
  readonly ticketWorkspace?: unknown
  readonly ticketIds?: unknown
  readonly ticketId?: unknown
  readonly title?: unknown
  readonly text?: unknown
}

export interface CoordinatorPolicyResult {
  readonly ok: boolean
  readonly status: number
  readonly error: string
  readonly timedOut: boolean
  readonly policy: AutoRoutePolicy | null
}

export const DIRECT_TURN_TTL_MS = 5 * 60 * 1000
export const MAX_UNIX_SOCKET_BYTES = 80
export const MAX_VALID_PID = 2_147_483_647
export const NO_WORKSPACE = 'sa:no-workspace'
export const VALID_SURFACES = new Set<string>(['agy-app', 'agy-cli', 'codex-cli'])
export const WORKER_MARKERS = ['[Super Agent Worker Assignment]', '[Super Agent Worker 契约]', '[Super Agent Incremental Input]']
export const AWAIT_OUTBOX_VALUE_FLAGS = new Set(['--session', '--surface', '--home', '--workspace', '--ticket', '--timeout'])
export const AWAIT_OUTBOX_BOOL_FLAGS = new Set(['--no-workspace'])
export const STATUS_VALUE_FLAGS = new Set(['--home', '--settings', '--workspace', '--surface'])
export const STATUS_BOOL_FLAGS = new Set(['--no-workspace', '--all', '--include-archived'])
export const READ_VALUE_FLAGS = new Set(['--home', '--settings', '--offset', '--limit'])
export const POLICY_READ_VALUE_FLAGS = new Set(['--home', '--settings'])
export const WATCHDOG_READ_VALUE_FLAGS = new Set(['--home', '--settings', '--explain'])
export const WATCHDOG_READ_BOOL_FLAGS = new Set(['--policy-history'])
export const WORKER_FORBIDDEN_SA_SUBCOMMANDS = new Set([
  'cancel', 'pause', 'resume', 'on', 'off', 'policy', 'inbox', 'takeover', 'trial',
  'daemon', 'install-hooks', 'install-launchd', 'exchange', 'submit', 'follow', 'approve',
  'spawn-subtask', 'subscribe', 'unsubscribe', 'event', 'poll-sources', 'watchdog', 'preauth', 'a2a',
  'backup',
])
export const RECURSIVE_SHELL_COMMANDS = new Set([
  'rg', 'grep', 'egrep', 'fgrep', 'find', 'fd', 'ag', 'ack', 'tree', 'tar', 'zip', 'rsync', 'du', 'cp',
])
export const SEARCH_PATTERN_COMMANDS = new Set(['rg', 'grep', 'egrep', 'fgrep', 'ag', 'ack'])
export const SEARCH_VALUE_FLAGS = new Set([
  '-e', '-f', '-m', '-A', '-B', '-C', '-g', '-t', '-T', '-j', '-M',
  '--regexp', '--file', '--glob', '--type', '--type-not', '--max-count', '--max-depth',
  '--after-context', '--before-context', '--context', '--exclude', '--include', '--exclude-dir',
])
export const ALLOWED_AWAIT_OUTBOX_ENV_NAMES = new Set(['SUPER_AGENT_HOME', 'SA_DISABLE_NOTIFICATIONS'])
export const DANGEROUS_ENV_NAME = /^(?:PATH|NODE_OPTIONS|NODE_PATH|BASH_ENV|ENV|IFS|LD_.*|DYLD_.*)$/
export const FILE_WRITE_TOOLS = new Set([
  'write_file', 'edit_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content',
  'create_file', 'delete_file', 'move_file', 'replace', 'Write', 'Edit', 'MultiEdit',
  'ApplyPatch', 'apply_patch', 'NotebookEdit',
])
export const SHELL_TOOLS = new Set(['run_command', 'Bash', 'exec_command', 'shell', 'shell_command'])
export const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  'status', 'diff', 'log', 'show', 'rev-parse', 'branch', 'ls-files', 'remote', 'describe', 'tag',
])
export const SAFE_READ_COMMANDS = new Set([
  'ls', 'pwd', 'cat', 'head', 'tail', 'wc', 'rg', 'grep', 'which', 'command', 'echo', 'printf',
  'true', 'false', 'test', '[', 'stat', 'readlink', 'realpath', 'basename', 'dirname',
])
export const HOST_NATIVE_CONTROL_COMMANDS = new Set([
  'compact', 'help', 'clear', 'model', 'models', 'exit', 'quit', 'reset', 'new',
  'status', 'config', 'settings', 'login', 'logout', 'mcp', 'hooks', 'skills',
  'agents', 'plugins', 'memory', 'init', 'permissions', 'doctor', 'version',
  'cost', 'usage', 'fork', 'resume', 'sessions', 'copy', 'vim', 'theme',
  'feedback', 'release-notes',
])

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function isSurfaceName(value: string): value is SurfaceName {
  return VALID_SURFACES.has(value)
}

export function toOverrideMode(value: unknown): SurfaceOverrideMode {
  return value === 'auto-route' || value === 'passthrough' || value === 'inherit' ? value : 'inherit'
}
