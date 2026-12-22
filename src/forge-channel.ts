/** @author Pjh */
import { execFile as execFileCb } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import {
  DEFAULT_HOST_ROUTING_SETTINGS,
  type GitDeliveryMode,
  type HostRoutingSettings,
} from './contracts.ts'
import {
  isNoWorkspace,
  WorkspaceManager,
} from './workspace-manager.ts'

const execFileAsync = promisify(execFileCb)

export type ForgeTarget =
  | { readonly kind: 'local'; readonly remoteUrl?: string }
  | {
      readonly kind: 'github'
      readonly host: string
      readonly owner: string
      readonly repo: string
      readonly remoteUrl: string
      readonly baseUrl: string
    }
  | {
      readonly kind: 'gitea'
      readonly host: string
      readonly owner: string
      readonly repo: string
      readonly remoteUrl: string
      readonly baseUrl: string
    }
  | {
      readonly kind: 'unsupported'
      readonly host: string
      readonly owner: string
      readonly repo: string
      readonly remoteUrl: string
    }

export interface TeaLoginConfig {
  readonly name?: string
  readonly url?: string
  readonly token?: string
  readonly default?: boolean
  readonly sshHost?: string
  readonly user?: string
}

export interface AutoMergePolicy {
  readonly deniedRepoCommonDirs?: readonly string[]
  readonly allowedRepoCommonDirs?: readonly string[]
  readonly disableAutoMergeByDefault?: boolean
}

export interface ForgeChannelOptions {
  readonly settings?: HostRoutingSettings
  readonly workspaceManager?: WorkspaceManager
  readonly gitBin?: string
  readonly ghBin?: string
  readonly teaBin?: string
  readonly teaConfigPath?: string
  readonly env?: NodeJS.ProcessEnv
  readonly fetchImpl?: typeof fetch
  readonly githubHosts?: readonly string[]
  readonly giteaHosts?: readonly string[]
  readonly autoMergePolicy?: AutoMergePolicy
  readonly commandTimeoutMs?: number
}

export type ForgeStepName = 'push' | 'create_pr' | 'merge'

export interface ForgeStepRecord {
  readonly step: ForgeStepName
  readonly status: 'in_flight' | 'done'
  readonly repoCommonDir: string
  readonly branchName: string
  readonly baseBranch: string
  readonly targetCommit: string
  readonly opId: string
  readonly gitDeliveryMode: GitDeliveryMode
  readonly prNumber?: number
  readonly prUrl?: string
  readonly via?: 'gh' | 'tea' | 'gitea-rest'
  readonly startedAt: string
  readonly completedAt?: string
}

export interface DeliverInput {
  readonly workspaceDir: string
  readonly gitDeliveryMode: GitDeliveryMode
  readonly title: string
  readonly body: string
  readonly branchName?: string
  readonly baseBranch?: string
  readonly remoteName?: string
  readonly expectedCommit?: string
  readonly opId?: string
  readonly initialStepState?: readonly ForgeStepRecord[]
  readonly onStepStart?: (step: ForgeStepRecord) => void
  readonly onStepDone?: (step: ForgeStepRecord) => void
  readonly beforeMutation?: () => void
}

export interface DeliverResult {
  readonly status: 'local_only' | 'pr_created' | 'merged'
  readonly platform: 'none' | 'local' | 'github' | 'gitea'
  readonly via: 'none' | 'local' | 'gh' | 'tea' | 'gitea-rest'
  readonly pushed: boolean
  readonly prCreated: boolean
  readonly merged: boolean
  readonly branchName?: string
  readonly baseBranch?: string
  readonly prNumber?: number
  readonly prUrl?: string
  readonly verifiedCommit?: string
  readonly autoMergeBlocked?: boolean
  readonly autoMergeBlockedReason?: string
  readonly summary: string
}

interface ParsedRemote {
  readonly host: string
  readonly owner: string
  readonly repo: string
  readonly baseUrl: string
}

interface ExecResult {
  readonly ok: boolean
  readonly code: number | string | null
  readonly stdout: string
  readonly stderr: string
}

function buildChildEnv(override?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (!override) return process.env
  const merged: NodeJS.ProcessEnv = { ...process.env }
  for (const [key, value] of Object.entries(override)) {
    if (value === undefined) delete merged[key]
    else merged[key] = value
  }
  return merged
}

function normalizeRepoKey(pathValue: string): string {
  if (isNoWorkspace(pathValue)) return pathValue
  const trimmed = pathValue.trim()
  try {
    return realpathSync(trimmed)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return resolve(trimmed)
  }
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '')
}

function stripYamlScalarQuotes(raw: string): string {
  const trimmed = raw.trim()
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
    || (trimmed.startsWith('\'') && trimmed.endsWith('\''))
  ) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

function stripInlineComment(raw: string): string {
  let quote: '"' | '\'' | null = null
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!
    if (quote) {
      if (ch === quote && raw[i - 1] !== '\\') quote = null
      continue
    }
    if (ch === '"' || ch === '\'') {
      quote = ch
      continue
    }
    if (ch === '#' && (i === 0 || /\s/.test(raw[i - 1]!))) {
      return raw.slice(0, i).trim()
    }
  }
  return raw.trim()
}

export function parseTeaConfigYaml(content: string): TeaLoginConfig[] {
  const logins: Array<{
    name?: string
    url?: string
    token?: string
    default?: boolean
    sshHost?: string
    user?: string
  }> = []
  let inLogins = false
  let current: {
    name?: string
    url?: string
    token?: string
    default?: boolean
    sshHost?: string
    user?: string
  } | null = null

  const applyField = (target: NonNullable<typeof current>, key: string, rawVal: string) => {
    const cleaned = stripYamlScalarQuotes(stripInlineComment(rawVal))
    if (key === 'name' && cleaned) target.name = cleaned
    else if (key === 'url' && cleaned) target.url = stripTrailingSlash(cleaned)
    else if (key === 'token' && cleaned) target.token = cleaned
    else if (key === 'default') target.default = cleaned.toLowerCase() === 'true'
    else if (key === 'ssh_host' && cleaned) target.sshHost = cleaned.toLowerCase()
    else if (key === 'user' && cleaned) target.user = cleaned
  }

  for (const rawLine of content.split('\n')) {
    const line = rawLine.replace(/\r$/, '')
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue

    if (!/^\s/.test(line)) {
      if (/^logins\s*:/.test(trimmed)) {
        inLogins = true
      } else {
        inLogins = false
        current = null
      }
      continue
    }

    if (!inLogins) continue

    const itemMatch = line.match(/^\s*-\s*(.*)$/)
    if (itemMatch) {
      current = {}
      logins.push(current)
      const rest = itemMatch[1]!.trim()
      const kv = rest.match(/^([a-zA-Z0-9_]+)\s*:\s*(.*)$/)
      if (kv) applyField(current, kv[1]!, kv[2]!)
      continue
    }

    if (current) {
      const kv = trimmed.match(/^([a-zA-Z0-9_]+)\s*:\s*(.*)$/)
      if (kv) applyField(current, kv[1]!, kv[2]!)
    }
  }

  return logins
}

function parseRemoteUrl(rawUrl: string): ParsedRemote | null {
  const trimmed = rawUrl.trim()
  if (!trimmed || trimmed.startsWith('/') || trimmed.startsWith('./') || trimmed.startsWith('../') || trimmed.startsWith('file://')) {
    return null
  }

  const scpMatch = trimmed.match(/^(?:[^@\s]+@)?([^:/\s]+):([^/\s]+)\/(.+?)(?:\.git)?\/?$/)
  if (scpMatch && !trimmed.includes('://')) {
    const host = scpMatch[1]!.toLowerCase()
    const owner = scpMatch[2]!
    const repo = scpMatch[3]!.replace(/\.git$/, '')
    return { host, owner, repo, baseUrl: `https://${host}` }
  }

  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === 'file:') return null
    const segments = parsed.pathname.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean)
    if (segments.length < 2) return null
    const owner = segments[segments.length - 2]!
    const repo = segments[segments.length - 1]!.replace(/\.git$/, '')
    const host = parsed.hostname.toLowerCase()
    const protocol = parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.protocol : 'https:'
    const portSuffix = parsed.port && (parsed.protocol === 'http:' || parsed.protocol === 'https:')
      ? `:${parsed.port}`
      : ''
    return {
      host,
      owner,
      repo,
      baseUrl: `${protocol}//${host}${portSuffix}${segments.length > 2 ? '/' + segments.slice(0, -2).join('/') : ''}`,
    }
  } catch {
    return null
  }
}

function hostnameFromUrl(rawUrl?: string): string | null {
  if (!rawUrl?.trim()) return null
  try {
    return new URL(rawUrl.trim()).hostname.toLowerCase()
  } catch {
    return null
  }
}

function extractPrFromText(text: string): { readonly prUrl?: string; readonly prNumber?: number } {
  const urlMatch = text.match(/https?:\/\/[^\s"'<>]+?\/(?:pull|pulls)\/(\d+)/i)
  if (urlMatch) {
    return {
      prUrl: urlMatch[0],
      prNumber: Number(urlMatch[1]),
    }
  }
  const numMatch = text.match(/(?:pull request|PR)\s*#?(\d+)/i)
  if (numMatch) {
    return { prNumber: Number(numMatch[1]) }
  }
  return {}
}

export function resolveDefaultTeaConfigPath(
  homeDir = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string {
  const xdg = env.XDG_CONFIG_HOME?.trim()
  const candidates = [
    ...(xdg ? [join(xdg, 'tea', 'config.yml')] : []),
    join(homeDir, '.config', 'tea', 'config.yml'),
    join(homeDir, 'Library', 'Application Support', 'tea', 'config.yml'),
  ]
  return candidates.find(candidate => existsSync(candidate)) ?? join(homeDir, '.config', 'tea', 'config.yml')
}

export class ForgeChannel {
  private readonly settings: HostRoutingSettings
  private readonly workspaceManager: WorkspaceManager
  private readonly gitBin: string
  private readonly ghBin: string
  private readonly teaBin: string
  private readonly teaConfigPath: string
  private readonly env: NodeJS.ProcessEnv
  private readonly fetchImpl: typeof fetch
  private readonly githubHosts: ReadonlySet<string>
  private readonly giteaHosts: ReadonlySet<string>
  private readonly deniedAutoMergeRepos: Set<string>
  private readonly allowedAutoMergeRepos: Set<string> | null
  private readonly disableAutoMergeByDefault: boolean
  private readonly commandTimeoutMs: number

  constructor(options: ForgeChannelOptions = {}) {
    this.settings = options.settings ?? DEFAULT_HOST_ROUTING_SETTINGS
    this.workspaceManager = options.workspaceManager ?? new WorkspaceManager()
    this.gitBin = options.gitBin ?? 'git'
    this.ghBin = options.ghBin ?? 'gh'
    this.teaBin = options.teaBin ?? 'tea'
    this.teaConfigPath = options.teaConfigPath ?? resolveDefaultTeaConfigPath(homedir(), options.env ?? process.env)
    this.env = buildChildEnv(options.env)
    this.fetchImpl = options.fetchImpl ?? fetch
    this.githubHosts = new Set(['github.com', ...(options.githubHosts ?? []).map(host => host.toLowerCase())])
    this.giteaHosts = new Set((options.giteaHosts ?? []).map(host => host.toLowerCase()))
    this.deniedAutoMergeRepos = new Set(
      (options.autoMergePolicy?.deniedRepoCommonDirs ?? []).map(normalizeRepoKey),
    )
    this.allowedAutoMergeRepos = options.autoMergePolicy?.allowedRepoCommonDirs
      ? new Set(options.autoMergePolicy.allowedRepoCommonDirs.map(normalizeRepoKey))
      : null
    this.disableAutoMergeByDefault = options.autoMergePolicy?.disableAutoMergeByDefault ?? false
    this.commandTimeoutMs = options.commandTimeoutMs ?? 60_000
  }

  disableAutoMergeForRepo(repoCommonDir: string): void {
    this.deniedAutoMergeRepos.add(normalizeRepoKey(repoCommonDir))
  }

  allowAutoMergeForRepo(repoCommonDir: string): void {
    const normalized = normalizeRepoKey(repoCommonDir)
    this.deniedAutoMergeRepos.delete(normalized)
    this.allowedAutoMergeRepos?.add(normalized)
  }

  isAutoMergeAllowed(repoCommonDir: string, gitDeliveryMode: GitDeliveryMode): boolean {
    if (gitDeliveryMode !== 'auto_merge_authorized') return false
    if (isNoWorkspace(repoCommonDir)) return false
    const normalized = normalizeRepoKey(repoCommonDir)
    if (this.deniedAutoMergeRepos.has(normalized)) return false
    if (this.allowedAutoMergeRepos !== null) {
      return this.allowedAutoMergeRepos.has(normalized)
    }
    return !this.disableAutoMergeByDefault
  }

  private async runExec(bin: string, args: readonly string[], cwd: string): Promise<ExecResult> {
    try {
      const { stdout, stderr } = await execFileAsync(bin, [...args], {
        cwd,
        env: this.env,
        encoding: 'utf8',
        timeout: this.commandTimeoutMs,
        maxBuffer: 10 * 1024 * 1024,
      })
      return { ok: true, code: 0, stdout, stderr }
    } catch (error) {
      const err = error as { code?: number | string; stdout?: string; stderr?: string; message?: string }
      return {
        ok: false,
        code: err.code ?? 1,
        stdout: err.stdout ?? '',
        stderr: err.stderr ?? err.message ?? '',
      }
    }
  }

  private readTeaLogins(): TeaLoginConfig[] {
    if (!existsSync(this.teaConfigPath)) return []
    try {
      return parseTeaConfigYaml(readFileSync(this.teaConfigPath, 'utf8'))
    } catch {
      return []
    }
  }

  private findTeaLoginForHost(host: string, logins: readonly TeaLoginConfig[]): TeaLoginConfig | undefined {
    const lowerHost = host.toLowerCase()
    return logins.find(login =>
      hostnameFromUrl(login.url) === lowerHost || login.sshHost?.toLowerCase() === lowerHost,
    )
  }

  async detectForgeTarget(workspaceDir: string, remoteName = 'origin'): Promise<ForgeTarget> {
    if (isNoWorkspace(workspaceDir)) return { kind: 'local' }
    const inspection = this.workspaceManager.inspectWorkspace(workspaceDir)
    if (!inspection.isGitRepo) return { kind: 'local' }

    const remoteRes = await this.runExec(this.gitBin, ['remote', 'get-url', remoteName], inspection.workspaceDir)
    if (!remoteRes.ok || !remoteRes.stdout.trim()) {
      return { kind: 'local' }
    }

    const remoteUrl = remoteRes.stdout.trim()
    const parsed = parseRemoteUrl(remoteUrl)
    if (!parsed) {
      return { kind: 'local', remoteUrl }
    }

    if (this.githubHosts.has(parsed.host) || parsed.host.endsWith('.github.com')) {
      return {
        kind: 'github',
        host: parsed.host,
        owner: parsed.owner,
        repo: parsed.repo,
        remoteUrl,
        baseUrl: parsed.baseUrl,
      }
    }

    const configuredGiteaUrl = this.settings.gitea?.baseUrl?.trim()
    const configuredGiteaHost = hostnameFromUrl(configuredGiteaUrl)
    const teaLogins = this.readTeaLogins()
    const matchingTeaLogin = this.findTeaLoginForHost(parsed.host, teaLogins)
    const hasGiteaEnvToken = Boolean(this.env.GITEA_TOKEN?.trim())

    const isGitea = (configuredGiteaHost !== null && configuredGiteaHost === parsed.host)
      || matchingTeaLogin !== undefined
      || this.giteaHosts.has(parsed.host)
      || parsed.host.includes('gitea')
      || (hasGiteaEnvToken && configuredGiteaHost === null)

    if (isGitea) {
      const matchingConfiguredBase = configuredGiteaUrl && configuredGiteaHost === parsed.host
        ? configuredGiteaUrl
        : undefined
      const matchingLoginUrl = matchingTeaLogin?.url && hostnameFromUrl(matchingTeaLogin.url) === parsed.host
        ? matchingTeaLogin.url
        : undefined
      const baseUrl = /^https?:\/\//i.test(remoteUrl)
        ? parsed.baseUrl
        : stripTrailingSlash(matchingConfiguredBase ?? matchingLoginUrl ?? parsed.baseUrl)
      return {
        kind: 'gitea',
        host: parsed.host,
        owner: parsed.owner,
        repo: parsed.repo,
        remoteUrl,
        baseUrl,
      }
    }

    return {
      kind: 'unsupported',
      host: parsed.host,
      owner: parsed.owner,
      repo: parsed.repo,
      remoteUrl,
    }
  }

  private async resolveCurrentBranch(workspaceDir: string): Promise<string> {
    const res = await this.runExec(this.gitBin, ['symbolic-ref', '--short', '-q', 'HEAD'], workspaceDir)
    const branch = res.stdout.trim()
    if (!res.ok || !branch) {
      throw new Error('当前处于游离 HEAD，请先检出语义分支后再交付')
    }
    return branch
  }

  private async resolveBaseBranch(workspaceDir: string, remoteName: string, explicitBase?: string): Promise<string> {
    if (explicitBase?.trim()) return explicitBase.trim()

    const headRef = await this.runExec(
      this.gitBin,
      ['symbolic-ref', '--short', `refs/remotes/${remoteName}/HEAD`],
      workspaceDir,
    )
    if (headRef.ok && headRef.stdout.trim()) {
      const raw = headRef.stdout.trim()
      const prefix = `${remoteName}/`
      return raw.startsWith(prefix) ? raw.slice(prefix.length) : raw
    }

    for (const candidate of ['main', 'master']) {
      const remoteExists = await this.runExec(
        this.gitBin,
        ['show-ref', '--verify', '--quiet', `refs/remotes/${remoteName}/${candidate}`],
        workspaceDir,
      )
      if (remoteExists.ok) return candidate
      const localExists = await this.runExec(
        this.gitBin,
        ['show-ref', '--verify', '--quiet', `refs/heads/${candidate}`],
        workspaceDir,
      )
      if (localExists.ok) return candidate
    }
    return 'main'
  }

  private resolveGiteaRestCredentials(target: Extract<ForgeTarget, { kind: 'gitea' }>): {
    readonly baseUrl: string
    readonly token: string
  } {
    const logins = this.readTeaLogins()
    const login = logins.find(item => item.url && stripTrailingSlash(item.url) === target.baseUrl)
    const envToken = this.env.GITEA_TOKEN?.trim()
    const token = envToken || login?.token?.trim()
    if (!token) {
      throw new Error(
        `Gitea REST 回退缺少认证令牌：请配置 GITEA_TOKEN 或在 ${this.teaConfigPath} 中配置匹配主机 ${target.host} 的有效 token`,
      )
    }
    return { baseUrl: target.baseUrl, token }
  }

  private async createGiteaPrViaRest(
    target: Extract<ForgeTarget, { kind: 'gitea' }>,
    input: { readonly title: string; readonly body: string; readonly branchName: string; readonly baseBranch: string },
  ): Promise<{ readonly prNumber: number; readonly prUrl: string }> {
    const { baseUrl, token } = this.resolveGiteaRestCredentials(target)
    const endpoint = `${baseUrl}/api/v1/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}/pulls`
    const response = await this.fetchImpl(endpoint, {
      method: 'POST', redirect:'error', signal:AbortSignal.timeout(this.commandTimeoutMs),
      headers: {
        Authorization: `token ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        title: input.title,
        body: input.body,
        head: input.branchName,
        base: input.baseBranch,
      }),
    })
    const rawText = await response.text()
    if (!response.ok) {
      throw new Error(`Gitea REST 创建 PR 失败 (HTTP ${response.status}): ${rawText.slice(0, 400)}`)
    }
    const payload = JSON.parse(rawText) as { number?: unknown; html_url?: unknown; url?: unknown }
    const prNumber = typeof payload.number === 'number' ? payload.number : Number(payload.number)
    const prUrl = typeof payload.html_url === 'string'
      ? payload.html_url
      : `${baseUrl}/${target.owner}/${target.repo}/pulls/${prNumber}`
    if (!Number.isSafeInteger(prNumber) || prNumber <= 0) {
      throw new Error(`Gitea REST 响应缺少有效 PR 编号: ${rawText.slice(0, 200)}`)
    }
    return { prNumber, prUrl }
  }

  private async mergeGiteaPrViaRest(
    target: Extract<ForgeTarget, { kind: 'gitea' }>,
    prNumber: number,
  ): Promise<void> {
    const { baseUrl, token } = this.resolveGiteaRestCredentials(target)
    const endpoint = `${baseUrl}/api/v1/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}/pulls/${prNumber}/merge`
    const response = await this.fetchImpl(endpoint, {
      method: 'POST', redirect:'error', signal:AbortSignal.timeout(this.commandTimeoutMs),
      headers: {
        Authorization: `token ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        Do: 'squash',
        delete_branch_after_merge: true,
      }),
    })
    if (!response.ok) {
      const rawText = await response.text()
      throw new Error(`Gitea REST 合并 PR #${prNumber} 失败 (HTTP ${response.status}): ${rawText.slice(0, 400)}`)
    }
  }

  private async confirmPr(
    target: Extract<ForgeTarget, { kind: 'github' | 'gitea' }>,
    workspaceDir: string,
    input: DeliverInput & {branchName:string, baseBranch:string},
    prNumber: number | undefined,
    merged: boolean,
  ): Promise<void> {
    if (!prNumber || !Number.isSafeInteger(prNumber) || prNumber < 1) throw new Error('缺少有效 PR 编号，交付待核对')
    if (!input.expectedCommit) return
    const repo = target.owner + '/' + target.repo
    const expectedUrl = target.baseUrl + '/' + repo + (target.kind === 'github' ? '/pull/' : '/pulls/') + prNumber
    if (target.kind === 'github') {
      const response = await this.runExec(this.ghBin, [
        'pr', 'view', String(prNumber), '--repo', target.host + '/' + repo,
        '--json', 'number,url,baseRefName,headRefName,headRefOid,isCrossRepository,state',
      ], workspaceDir)
      if (!response.ok) throw new Error('无法确认 GitHub PR，请核对远端结果')
      const data = JSON.parse(response.stdout)
      if (data.number === prNumber && String(data.url ?? '').toLowerCase() === expectedUrl.toLowerCase() && data.isCrossRepository === false
          && data.headRefName === input.branchName && data.headRefOid === input.expectedCommit
          && data.baseRefName === input.baseBranch && data.state === (merged ? 'MERGED' : 'OPEN')) return
    } else {
      const {baseUrl,token} = this.resolveGiteaRestCredentials(target)
      const response = await this.fetchImpl(baseUrl + '/api/v1/repos/' + repo + '/pulls/' + prNumber, {
        headers:{ Authorization: 'token ' + token, Accept: 'application/json' },
        redirect:'error', signal:AbortSignal.timeout(this.commandTimeoutMs),
      })
      if (!response.ok) throw new Error('无法确认 Gitea PR，请核对远端结果')
      const data = await response.json() as {number?:number,html_url?:string,merged?:boolean,state?:string,
        head?:{ref?:string,sha?:string,repo?:{full_name?:string}},base?:{ref?:string}}
      if (data.number === prNumber && String(data.html_url ?? '').toLowerCase() === expectedUrl.toLowerCase()
          && String(data.head?.repo?.full_name ?? '').toLowerCase() === repo.toLowerCase()
          && data.head?.ref === input.branchName && data.head.sha === input.expectedCommit
          && data.base?.ref === input.baseBranch && data.merged === merged && (merged || data.state === 'open')) return
    }
    throw new Error('PR 的仓库、分支、提交或合并状态不匹配，请核对远端结果')
  }

  private async findExistingPr(
    target: Extract<ForgeTarget, { kind: 'github' | 'gitea' }>,
    workspaceDir: string,
    branchName: string,
    baseBranch: string,
  ): Promise<
    | { readonly state: 'found'; readonly prNumber: number; readonly prUrl?: string; readonly headSha?: string; readonly merged: boolean }
    | { readonly state: 'none' }
    | { readonly state: 'uncertain'; readonly reason: string }
  > {
    const repo = `${target.owner}/${target.repo}`
    if (target.kind === 'github') {
      const response = await this.runExec(
        this.ghBin,
        [
          'pr', 'list',
          '--repo', `${target.host}/${repo}`,
          '--head', branchName,
          '--state', 'all',
          '--json', 'number,url,baseRefName,headRefName,headRefOid,isCrossRepository,state',
        ],
        workspaceDir,
      )
      if (!response.ok) {
        return { state: 'uncertain', reason: `无法查询 GitHub PR: ${response.stderr.trim() || response.stdout.trim() || String(response.code)}` }
      }
      try {
        const items = JSON.parse(response.stdout) as Array<{
          number?: number
          url?: string
          baseRefName?: string
          headRefName?: string
          headRefOid?: string
          isCrossRepository?: boolean
          state?: string
        }>
        const match = Array.isArray(items)
          ? items.find(
              item =>
                item !== null
                && typeof item === 'object'
                && typeof item.number === 'number'
                && item.isCrossRepository === false
                && item.headRefName === branchName
                && item.baseRefName === baseBranch,
            )
          : undefined
        if (!match || typeof match.number !== 'number') return { state: 'none' }
        return {
          state: 'found',
          prNumber: match.number,
          ...(match.url ? { prUrl: match.url } : {}),
          ...(match.headRefOid ? { headSha: match.headRefOid } : {}),
          merged: match.state === 'MERGED',
        }
      } catch {
        return { state: 'uncertain', reason: '解析 GitHub PR 列表输出失败' }
      }
    }
    try {
      const { baseUrl, token } = this.resolveGiteaRestCredentials(target)
      const response = await this.fetchImpl(`${baseUrl}/api/v1/repos/${repo}/pulls?state=all`, {
        headers: { Authorization: `token ${token}`, Accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(this.commandTimeoutMs),
      })
      if (!response.ok) {
        return { state: 'uncertain', reason: `查询 Gitea PR 失败 (HTTP ${response.status})` }
      }
      const items = (await response.json()) as Array<{
        number?: number
        html_url?: string
        merged?: boolean
        state?: string
        head?: { ref?: string; sha?: string; repo?: { full_name?: string } }
        base?: { ref?: string }
      }>
      const match = Array.isArray(items)
        ? items.find(
            item =>
              item !== null
              && typeof item === 'object'
              && typeof item.number === 'number'
              && String(item.head?.repo?.full_name ?? '').toLowerCase() === repo.toLowerCase()
              && item.head?.ref === branchName
              && item.base?.ref === baseBranch,
          )
        : undefined
      if (!match || typeof match.number !== 'number') return { state: 'none' }
      return {
        state: 'found',
        prNumber: match.number,
        ...(match.html_url ? { prUrl: match.html_url } : {}),
        ...(match.head?.sha ? { headSha: match.head.sha } : {}),
        merged: match.merged === true,
      }
    } catch (error) {
      return { state: 'uncertain', reason: error instanceof Error ? error.message : String(error) }
    }
  }

  private async readRemoteBranchSha(
    workspaceDir: string,
    remoteName: string,
    branchName: string,
  ): Promise<{ readonly state: 'found'; readonly sha: string } | { readonly state: 'none' } | { readonly state: 'uncertain'; readonly reason: string }> {
    const res = await this.runExec(this.gitBin, ['ls-remote', '--heads', remoteName, `refs/heads/${branchName}`], workspaceDir)
    if (!res.ok) {
      return { state: 'uncertain', reason: `查询远端分支 ${remoteName}/${branchName} 失败: ${res.stderr.trim() || res.stdout.trim() || String(res.code)}` }
    }
    const line = res.stdout.trim().split('\n').map(l => l.trim()).find(Boolean)
    if (!line) return { state: 'none' }
    const sha = line.split(/\s+/)[0]?.trim()
    if (!sha) return { state: 'uncertain', reason: `解析远端分支 ${remoteName}/${branchName} SHA 失败` }
    return { state: 'found', sha }
  }

  private findMatchingStep(
    steps: readonly ForgeStepRecord[] | undefined,
    step: ForgeStepName,
    ctx: {
      readonly repoCommonDir: string
      readonly branchName: string
      readonly baseBranch: string
      readonly targetCommit: string
      readonly gitDeliveryMode: GitDeliveryMode
    },
  ): ForgeStepRecord | undefined {
    if (!steps?.length) return undefined
    for (let i = steps.length - 1; i >= 0; i--) {
      const item = steps[i]!
      if (item.step !== step) continue
      if (item.repoCommonDir !== ctx.repoCommonDir) continue
      if (item.branchName !== ctx.branchName || item.baseBranch !== ctx.baseBranch) continue
      if (item.targetCommit !== ctx.targetCommit) continue
      if (step === 'merge' && item.gitDeliveryMode !== ctx.gitDeliveryMode) continue
      return item
    }
    return undefined
  }

  async reconcileExistingDelivery(input: {
    readonly workspaceDir: string
    readonly gitDeliveryMode: GitDeliveryMode
    readonly branchName?: string
    readonly baseBranch?: string
    readonly remoteName?: string
    readonly expectedCommit?: string
    readonly steps?: readonly ForgeStepRecord[]
  }): Promise<{
    readonly found: boolean
    readonly result?: DeliverResult
    readonly uncertain?: boolean
    readonly stage?: 'none' | 'pushed' | 'pr_created' | 'merged'
    readonly prNumber?: number
    readonly prUrl?: string
    readonly branchName?: string
    readonly baseBranch?: string
    readonly reason?: string
  }> {
    if (isNoWorkspace(input.workspaceDir) || input.gitDeliveryMode === 'local_only') {
      return { found: false, stage: 'none', reason: '本地交付无需核对远端' }
    }
    const inspection = this.workspaceManager.inspectWorkspace(input.workspaceDir)
    if (!inspection.isGitRepo) return { found: false, uncertain: true, reason: '非 Git 仓库，无法核对远端' }
    const remoteName = input.remoteName?.trim() || 'origin'
    const target = await this.detectForgeTarget(inspection.workspaceDir, remoteName)
    if (target.kind !== 'github' && target.kind !== 'gitea') {
      return { found: false, uncertain: true, reason: '未识别远端托管平台，无法核对已有交付' }
    }
    const branchName = input.branchName?.trim() || (await this.resolveCurrentBranch(inspection.workspaceDir))
    const baseBranch = await this.resolveBaseBranch(inspection.workspaceDir, remoteName, input.baseBranch)
    const expectedCommit = input.expectedCommit || this.workspaceManager.currentCommit(inspection.workspaceDir) || undefined
    const existing = await this.findExistingPr(target, inspection.workspaceDir, branchName, baseBranch)
    if (existing.state === 'uncertain') {
      return { found: false, uncertain: true, reason: existing.reason }
    }
    if (existing.state === 'none') {
      if (input.steps && expectedCommit) {
        const remoteBranch = await this.readRemoteBranchSha(inspection.workspaceDir, remoteName, branchName)
        if (remoteBranch.state === 'found' && remoteBranch.sha === expectedCommit) {
          return {
            found: false,
            uncertain: false,
            stage: 'pushed',
            branchName,
            baseBranch,
            reason: '远端分支已推送但 PR 尚未创建，可从 create_pr 断点继续',
          }
        }
        if (remoteBranch.state === 'found' && remoteBranch.sha !== expectedCommit) {
          return {
            found: false,
            uncertain: true,
            reason: `远端分支 ${branchName} 提交 (${remoteBranch.sha}) 与验收提交 (${expectedCommit}) 不一致`,
          }
        }
        if (remoteBranch.state === 'none') {
          return {
            found: false,
            uncertain: false,
            stage: 'none',
            branchName,
            baseBranch,
            reason: '远端确认尚未推送也未创建 PR',
          }
        }
        if (remoteBranch.state === 'uncertain') {
          return { found: false, uncertain: true, reason: remoteBranch.reason }
        }
        return { found: false, uncertain: true, reason: '远端分支状态异常，请人工核对后再决定' }
      }
      return { found: false, uncertain: true, reason: '远端未查到匹配当前提交的 PR，请人工核对后再决定' }
    }
    if (expectedCommit && existing.headSha && existing.headSha !== expectedCommit) {
      return { found: false, uncertain: true, reason: `远端 PR #${existing.prNumber} 提交 (${existing.headSha}) 与当前验收提交 (${expectedCommit}) 不一致` }
    }
    const autoMergeAllowed = this.isAutoMergeAllowed(inspection.repoCommonDir, input.gitDeliveryMode)
    if (input.gitDeliveryMode === 'auto_merge_authorized' && autoMergeAllowed && !existing.merged) {
      if (input.steps) {
        return {
          found: false,
          uncertain: false,
          stage: 'pr_created',
          prNumber: existing.prNumber,
          ...(existing.prUrl ? { prUrl: existing.prUrl } : {}),
          branchName,
          baseBranch,
          reason: `远端 PR #${existing.prNumber} 已创建但尚未合并，可从 merge 断点继续`,
        }
      }
      return { found: false, uncertain: true, reason: `远端 PR #${existing.prNumber} 尚未合并，请核对是否继续合并` }
    }
    return {
      found: true,
      stage: existing.merged ? 'merged' : 'pr_created',
      prNumber: existing.prNumber,
      ...(existing.prUrl ? { prUrl: existing.prUrl } : {}),
      branchName,
      baseBranch,
      result: {
        status: existing.merged ? 'merged' : 'pr_created',
        platform: target.kind,
        via: target.kind === 'github' ? 'gh' : 'tea',
        pushed: true,
        prCreated: true,
        merged: existing.merged,
        branchName,
        baseBranch,
        prNumber: existing.prNumber,
        ...(existing.prUrl ? { prUrl: existing.prUrl } : {}),
        ...(expectedCommit ? { verifiedCommit: expectedCommit } : {}),
        summary: `已核对并复用远端既有 ${target.kind === 'github' ? 'GitHub' : 'Gitea'} PR #${existing.prNumber}`,
      },
    }
  }

  private async tryRecoverExistingPr(
    target: Extract<ForgeTarget, { kind: 'github' | 'gitea' }>,
    workspaceDir: string,
    branchName: string,
    baseBranch: string,
    expectedCommit?: string,
  ): Promise<{ readonly prNumber: number; readonly prUrl?: string } | null> {
    const existing = await this.findExistingPr(target, workspaceDir, branchName, baseBranch)
    if (existing.state === 'found' && (!expectedCommit || existing.headSha === expectedCommit)) {
      return {
        prNumber: existing.prNumber,
        ...(existing.prUrl !== undefined ? { prUrl: existing.prUrl } : {}),
      }
    }
    return null
  }

  private async deliverGitHub(
    target: Extract<ForgeTarget, { kind: 'github' }>,
    workspaceDir: string,
    repoCommonDir: string,
    input: DeliverInput & { branchName: string; baseBranch: string; opId: string; targetCommit: string },
  ): Promise<DeliverResult> {
    const stepCtx = {
      repoCommonDir,
      branchName: input.branchName,
      baseBranch: input.baseBranch,
      targetCommit: input.targetCommit,
      gitDeliveryMode: input.gitDeliveryMode,
    }
    const priorCreate = this.findMatchingStep(input.initialStepState, 'create_pr', stepCtx)
    let prNumber: number | undefined = priorCreate?.status === 'done' ? priorCreate.prNumber : undefined
    let prUrl: string | undefined = priorCreate?.status === 'done' ? priorCreate.prUrl : undefined
    if (priorCreate?.status !== 'done') {
      if (priorCreate?.status === 'in_flight') {
        const existing = await this.findExistingPr(target, workspaceDir, input.branchName, input.baseBranch)
        if (existing.state === 'uncertain') {
          throw new Error(`核对已有 GitHub PR 失败: ${existing.reason}`)
        }
        if (existing.state === 'found') {
          if (existing.headSha && existing.headSha !== input.targetCommit) {
            throw new Error(`远端 PR #${existing.prNumber} 提交 (${existing.headSha}) 与当前提交 (${input.targetCommit}) 不一致`)
          }
          prNumber = existing.prNumber
          prUrl = existing.prUrl
          input.onStepDone?.({
            ...priorCreate,
            status: 'done',
            prNumber,
            ...(prUrl !== undefined ? { prUrl } : {}),
            via: 'gh',
            completedAt: new Date().toISOString(),
          })
        }
      }
      if (prNumber === undefined) {
        input.beforeMutation?.()
        const createRecord: ForgeStepRecord = {
          step: 'create_pr',
          status: 'in_flight',
          ...stepCtx,
          opId: input.opId,
          via: 'gh',
          startedAt: new Date().toISOString(),
        }
        input.onStepStart?.(createRecord)
        const createRes = await this.runExec(
          this.ghBin,
          [
            'pr',
            'create',
            '--repo', target.host + '/' + target.owner + '/' + target.repo,
            '--base',
            input.baseBranch,
            '--head',
            input.branchName,
            '--title',
            input.title,
            '--body',
            input.body,
          ],
          workspaceDir,
        )
        if (!createRes.ok) {
          const errText = createRes.stderr.trim() || createRes.stdout.trim()
          if (/already exists/i.test(errText)) {
            const recovered = await this.tryRecoverExistingPr(target, workspaceDir, input.branchName, input.baseBranch, input.expectedCommit)
            if (recovered) {
              prNumber = recovered.prNumber
              prUrl = recovered.prUrl
            }
          }
          if (!prNumber) {
            throw new Error(`gh 创建 PR 失败: ${errText}`)
          }
        } else {
          const parsed = extractPrFromText(`${createRes.stdout}\n${createRes.stderr}`)
          prNumber = parsed.prNumber
          prUrl = parsed.prUrl
        }
        await this.confirmPr(target, workspaceDir, input, prNumber, false)
        input.onStepDone?.({
          ...createRecord,
          status: 'done',
          ...(prNumber !== undefined ? { prNumber } : {}),
          ...(prUrl !== undefined ? { prUrl } : {}),
          completedAt: new Date().toISOString(),
        })
      }
    } else {
      await this.confirmPr(target, workspaceDir, input, prNumber, false).catch(async err => {
        const existing = await this.findExistingPr(target, workspaceDir, input.branchName, input.baseBranch)
        if (existing.state === 'found' && existing.merged && (!existing.headSha || existing.headSha === input.targetCommit)) {
          return
        }
        throw err
      })
    }

    if (input.gitDeliveryMode !== 'auto_merge_authorized') {
      return {
        status: 'pr_created',
        platform: 'github',
        via: 'gh',
        pushed: true,
        prCreated: true,
        merged: false,
        branchName: input.branchName,
        baseBranch: input.baseBranch,
        ...(prNumber !== undefined ? { prNumber } : {}),
        ...(prUrl !== undefined ? { prUrl } : {}),
        summary: `已通过 gh 创建 GitHub PR${prUrl ? ` (${prUrl})` : ''}，按 push_pr 策略保留待人工审核`,
      }
    }

    if (!this.isAutoMergeAllowed(repoCommonDir, input.gitDeliveryMode)) {
      const reason = `仓库 ${repoCommonDir} 已禁用自动合并，已保留 PR 待人工审核`
      return {
        status: 'pr_created',
        platform: 'github',
        via: 'gh',
        pushed: true,
        prCreated: true,
        merged: false,
        branchName: input.branchName,
        baseBranch: input.baseBranch,
        ...(prNumber !== undefined ? { prNumber } : {}),
        ...(prUrl !== undefined ? { prUrl } : {}),
        autoMergeBlocked: true,
        autoMergeBlockedReason: reason,
        summary: reason,
      }
    }

    const priorMerge = this.findMatchingStep(input.initialStepState, 'merge', stepCtx)
    let alreadyMerged = priorMerge?.status === 'done'
    if (!alreadyMerged && priorMerge?.status === 'in_flight') {
      const existing = await this.findExistingPr(target, workspaceDir, input.branchName, input.baseBranch)
      if (existing.state === 'uncertain') {
        throw new Error(`核对 GitHub PR 合并状态失败: ${existing.reason}`)
      }
      if (existing.state === 'found' && existing.merged && (!existing.headSha || existing.headSha === input.targetCommit)) {
        alreadyMerged = true
        input.onStepDone?.({
          ...priorMerge,
          status: 'done',
          ...(prNumber !== undefined ? { prNumber } : {}),
          ...(prUrl !== undefined ? { prUrl } : {}),
          completedAt: new Date().toISOString(),
        })
      }
    }
    if (!alreadyMerged) {
      const mergeRef = prNumber !== undefined ? String(prNumber) : (prUrl ?? input.branchName)
      input.beforeMutation?.()
      const mergeRecord: ForgeStepRecord = {
        step: 'merge',
        status: 'in_flight',
        ...stepCtx,
        opId: input.opId,
        via: 'gh',
        ...(prNumber !== undefined ? { prNumber } : {}),
        ...(prUrl !== undefined ? { prUrl } : {}),
        startedAt: new Date().toISOString(),
      }
      input.onStepStart?.(mergeRecord)
      const mergeRes = await this.runExec(
        this.ghBin,
        ['pr', 'merge', mergeRef, '--squash', '--delete-branch',
          ...(input.expectedCommit ? ['--repo', target.host + '/' + target.owner + '/' + target.repo, '--match-head-commit', input.expectedCommit] : [])],
        workspaceDir,
      )
      if (!mergeRes.ok) {
        throw new Error(`gh 合并 PR 失败 (${target.owner}/${target.repo} ${mergeRef}): ${mergeRes.stderr.trim() || mergeRes.stdout.trim()}`)
      }
      await this.confirmPr(target, workspaceDir, input, prNumber, true)
      input.onStepDone?.({
        ...mergeRecord,
        status: 'done',
        completedAt: new Date().toISOString(),
      })
    } else {
      await this.confirmPr(target, workspaceDir, input, prNumber, true)
    }

    return {
      status: 'merged',
      platform: 'github',
      via: 'gh',
      pushed: true,
      prCreated: true,
      merged: true,
      branchName: input.branchName,
      baseBranch: input.baseBranch,
      ...(prNumber !== undefined ? { prNumber } : {}),
      ...(prUrl !== undefined ? { prUrl } : {}),
      summary: `已通过 gh 创建并合并 GitHub PR${prUrl ? ` (${prUrl})` : ''}`,
    }
  }

  private async deliverGitea(
    target: Extract<ForgeTarget, { kind: 'gitea' }>,
    workspaceDir: string,
    repoCommonDir: string,
    input: DeliverInput & { branchName: string; baseBranch: string; opId: string; targetCommit: string },
  ): Promise<DeliverResult> {
    const repoSlug = `${target.owner}/${target.repo}`
    const login = this.readTeaLogins().find(item => item.url && stripTrailingSlash(item.url) === target.baseUrl)
    const selectLogin = login?.name ? ['--login', login.name] : ['--remote', input.remoteName ?? 'origin']
    const stepCtx = {
      repoCommonDir,
      branchName: input.branchName,
      baseBranch: input.baseBranch,
      targetCommit: input.targetCommit,
      gitDeliveryMode: input.gitDeliveryMode,
    }
    const priorCreate = this.findMatchingStep(input.initialStepState, 'create_pr', stepCtx)
    let via: 'tea' | 'gitea-rest' = priorCreate?.via === 'gitea-rest' ? 'gitea-rest' : 'tea'
    let prNumber: number | undefined = priorCreate?.status === 'done' ? priorCreate.prNumber : undefined
    let prUrl: string | undefined = priorCreate?.status === 'done' ? priorCreate.prUrl : undefined

    if (priorCreate?.status !== 'done') {
      if (priorCreate?.status === 'in_flight') {
        const existing = await this.findExistingPr(target, workspaceDir, input.branchName, input.baseBranch)
        if (existing.state === 'uncertain') {
          throw new Error(`核对已有 Gitea PR 失败: ${existing.reason}`)
        }
        if (existing.state === 'found') {
          if (existing.headSha && existing.headSha !== input.targetCommit) {
            throw new Error(`远端 PR #${existing.prNumber} 提交 (${existing.headSha}) 与当前提交 (${input.targetCommit}) 不一致`)
          }
          prNumber = existing.prNumber
          prUrl = existing.prUrl
          input.onStepDone?.({
            ...priorCreate,
            status: 'done',
            prNumber,
            ...(prUrl !== undefined ? { prUrl } : {}),
            via,
            completedAt: new Date().toISOString(),
          })
        }
      }
      if (prNumber === undefined) {
        input.beforeMutation?.()
        const createRecord: ForgeStepRecord = {
          step: 'create_pr',
          status: 'in_flight',
          ...stepCtx,
          opId: input.opId,
          via: 'tea',
          startedAt: new Date().toISOString(),
        }
        input.onStepStart?.(createRecord)
        const teaCreateRes = await this.runExec(
          this.teaBin,
          [
            'pulls',
            'create',
            '--repo',
            repoSlug,
            ...selectLogin,
            '--head',
            input.branchName,
            '--base',
            input.baseBranch,
            '--title',
            input.title,
            '--description',
            input.body,
          ],
          workspaceDir,
        )

        if (teaCreateRes.ok) {
          const parsed = extractPrFromText(`${teaCreateRes.stdout}\n${teaCreateRes.stderr}`)
          prNumber = parsed.prNumber
          prUrl = parsed.prUrl
        } else {
          const teaErr = teaCreateRes.stderr.trim() || teaCreateRes.stdout.trim()
          if (/already exists/i.test(teaErr)) {
            const recovered = await this.tryRecoverExistingPr(target, workspaceDir, input.branchName, input.baseBranch, input.expectedCommit)
            if (recovered) {
              prNumber = recovered.prNumber
              prUrl = recovered.prUrl
            }
          }
          if (!prNumber) {
            if (teaCreateRes.code !== 'ENOENT' && !/no logins configured|not logged in/i.test(teaCreateRes.stderr)) {
              throw new Error('tea 创建 PR 结果不明，请先核对远端')
            }
            input.beforeMutation?.()
            via = 'gitea-rest'
            try {
              const restCreated = await this.createGiteaPrViaRest(target, input)
              prNumber = restCreated.prNumber
              prUrl = restCreated.prUrl
            } catch (restError) {
              const teaMsg = teaErr || String(teaCreateRes.code)
              const restMsg = restError instanceof Error ? restError.message : String(restError)
              if (/409|already exists/i.test(restMsg)) {
                const recovered = await this.tryRecoverExistingPr(target, workspaceDir, input.branchName, input.baseBranch, input.expectedCommit)
                if (recovered) {
                  prNumber = recovered.prNumber
                  prUrl = recovered.prUrl
                }
              }
              if (!prNumber) {
                throw new Error(`Gitea PR 创建失败（tea: ${teaMsg}；REST 回退: ${restMsg}）`)
              }
            }
          }
        }
        await this.confirmPr(target, workspaceDir, input, prNumber, false)
        input.onStepDone?.({
          ...createRecord,
          status: 'done',
          via,
          ...(prNumber !== undefined ? { prNumber } : {}),
          ...(prUrl !== undefined ? { prUrl } : {}),
          completedAt: new Date().toISOString(),
        })
      }
    } else {
      await this.confirmPr(target, workspaceDir, input, prNumber, false).catch(async err => {
        const existing = await this.findExistingPr(target, workspaceDir, input.branchName, input.baseBranch)
        if (existing.state === 'found' && existing.merged && (!existing.headSha || existing.headSha === input.targetCommit)) {
          return
        }
        throw err
      })
    }

    if (input.gitDeliveryMode !== 'auto_merge_authorized') {
      return {
        status: 'pr_created',
        platform: 'gitea',
        via,
        pushed: true,
        prCreated: true,
        merged: false,
        branchName: input.branchName,
        baseBranch: input.baseBranch,
        ...(prNumber !== undefined ? { prNumber } : {}),
        ...(prUrl !== undefined ? { prUrl } : {}),
        summary: `已通过 ${via} 创建 Gitea PR${prUrl ? ` (${prUrl})` : ''}，按 push_pr 策略保留待人工审核`,
      }
    }

    if (!this.isAutoMergeAllowed(repoCommonDir, input.gitDeliveryMode)) {
      const reason = `仓库 ${repoCommonDir} 已禁用自动合并，已保留 PR 待人工审核`
      return {
        status: 'pr_created',
        platform: 'gitea',
        via,
        pushed: true,
        prCreated: true,
        merged: false,
        branchName: input.branchName,
        baseBranch: input.baseBranch,
        ...(prNumber !== undefined ? { prNumber } : {}),
        ...(prUrl !== undefined ? { prUrl } : {}),
        autoMergeBlocked: true,
        autoMergeBlockedReason: reason,
        summary: reason,
      }
    }

    if (prNumber === undefined) {
      throw new Error('Gitea PR 创建输出缺少 PR 编号，无法执行自动合并')
    }

    const priorMerge = this.findMatchingStep(input.initialStepState, 'merge', stepCtx)
    let alreadyMerged = priorMerge?.status === 'done'
    if (!alreadyMerged && priorMerge?.status === 'in_flight') {
      const existing = await this.findExistingPr(target, workspaceDir, input.branchName, input.baseBranch)
      if (existing.state === 'uncertain') {
        throw new Error(`核对 Gitea PR 合并状态失败: ${existing.reason}`)
      }
      if (existing.state === 'found' && existing.merged && (!existing.headSha || existing.headSha === input.targetCommit)) {
        alreadyMerged = true
        input.onStepDone?.({
          ...priorMerge,
          status: 'done',
          prNumber,
          ...(prUrl !== undefined ? { prUrl } : {}),
          completedAt: new Date().toISOString(),
        })
      }
    }
    if (!alreadyMerged) {
      input.beforeMutation?.()
      const mergeRecord: ForgeStepRecord = {
        step: 'merge',
        status: 'in_flight',
        ...stepCtx,
        opId: input.opId,
        via,
        prNumber,
        ...(prUrl !== undefined ? { prUrl } : {}),
        startedAt: new Date().toISOString(),
      }
      input.onStepStart?.(mergeRecord)
      if (via === 'tea') {
        const teaMergeRes = await this.runExec(
          this.teaBin,
          ['pulls', 'merge', String(prNumber), '--repo', repoSlug, ...selectLogin, '--style', 'squash'],
          workspaceDir,
        )
        if (!teaMergeRes.ok) throw new Error('tea 合并结果不明，请先核对远端')
      } else {
        await this.mergeGiteaPrViaRest(target, prNumber)
      }
      await this.confirmPr(target, workspaceDir, input, prNumber, true)
      input.onStepDone?.({
        ...mergeRecord,
        status: 'done',
        completedAt: new Date().toISOString(),
      })
    } else {
      await this.confirmPr(target, workspaceDir, input, prNumber, true)
    }

    return {
      status: 'merged',
      platform: 'gitea',
      via,
      pushed: true,
      prCreated: true,
      merged: true,
      branchName: input.branchName,
      baseBranch: input.baseBranch,
      prNumber,
      ...(prUrl !== undefined ? { prUrl } : {}),
      summary: `已通过 ${via} 创建并合并 Gitea PR #${prNumber}`,
    }
  }

  async deliver(input: DeliverInput): Promise<DeliverResult> {
    if (isNoWorkspace(input.workspaceDir)) {
      if (input.gitDeliveryMode !== 'local_only') {
        throw new Error('无目录工单仅支持 local_only，禁止执行推送或创建 PR')
      }
      return {
        status: 'local_only',
        platform: 'none',
        via: 'none',
        pushed: false,
        prCreated: false,
        merged: false,
        summary: '无目录会话跳过 Git 交付',
      }
    }

    const inspection = this.workspaceManager.inspectWorkspace(input.workspaceDir)
    const remoteName = input.remoteName?.trim() || 'origin'
    const target = await this.detectForgeTarget(inspection.workspaceDir, remoteName)

    if (input.gitDeliveryMode === 'local_only') {
      const branchName = inspection.isGitRepo
        ? (input.branchName?.trim() || await this.resolveCurrentBranch(inspection.workspaceDir).catch(() => undefined))
        : undefined
      const commit = inspection.isGitRepo ? this.workspaceManager.currentCommit(inspection.workspaceDir) : undefined
      const hint = branchName ? `；可手动执行 git merge ${branchName} 合入主分支` : ''
      return {
        status: 'local_only',
        platform: target.kind === 'github' || target.kind === 'gitea' ? target.kind : 'local',
        via: 'local',
        pushed: false,
        prCreated: false,
        merged: false,
        ...(branchName !== undefined ? { branchName } : {}),
        ...(commit !== undefined ? { verifiedCommit: commit } : {}),
        summary: `按 local_only 策略保留本地提交${commit ? ` (${commit.slice(0, 12)})` : ''}，未推送分支也未创建 PR${hint}`,
      }
    }

    if (!inspection.isGitRepo) {
      throw new Error(`非 Git 仓库仅支持 local_only 交付模式: ${inspection.workspaceDir}`)
    }

    if (target.kind === 'local') {
      throw new Error(`当前仓库未配置 GitHub 或 Gitea 远端 ${remoteName}，仅支持 local_only 交付模式`)
    }
    if (target.kind === 'unsupported') {
      throw new Error(`未识别的远端托管平台 ${target.host} (${target.remoteUrl})，请配置 gitea.baseUrl 或使用 local_only`)
    }

    const branchName = await this.resolveCurrentBranch(inspection.workspaceDir)
    if (input.branchName && input.branchName.trim() !== branchName) throw new Error('指定分支与实际工作树分支不匹配')
    const baseBranch = await this.resolveBaseBranch(inspection.workspaceDir, remoteName, input.baseBranch)
    if (branchName === baseBranch || branchName === 'main' || branchName === 'master') {
      throw new Error(`禁止直接向主干分支 ${branchName} 推送或创建 PR，请使用语义功能分支`)
    }

    const commit = this.workspaceManager.currentCommit(inspection.workspaceDir)
    if (!commit || (input.expectedCommit && input.expectedCommit !== commit)) throw new Error('当前提交与验收提交不匹配')
    if (this.workspaceManager.inspectWorktreeStatus(inspection.workspaceDir).dirty) throw new Error('交付前工作树已变化')
    const opId = input.opId?.trim() || `deliver:${branchName}:${commit.slice(0, 12)}`
    const stepCtx = {
      repoCommonDir: inspection.repoCommonDir,
      branchName,
      baseBranch,
      targetCommit: commit,
      gitDeliveryMode: input.gitDeliveryMode,
    }
    const priorPush = this.findMatchingStep(input.initialStepState, 'push', stepCtx)
    let alreadyPushed = priorPush?.status === 'done'
    if (!alreadyPushed && priorPush?.status === 'in_flight') {
      const remoteBranch = await this.readRemoteBranchSha(inspection.workspaceDir, remoteName, branchName)
      if (remoteBranch.state === 'uncertain') {
        throw new Error(remoteBranch.reason)
      }
      if (remoteBranch.state === 'found') {
        if (remoteBranch.sha !== commit) {
          throw new Error(`远端分支 ${branchName} 提交 (${remoteBranch.sha}) 与当前验收提交 (${commit}) 不一致`)
        }
        alreadyPushed = true
        input.onStepDone?.({
          ...priorPush,
          status: 'done',
          completedAt: new Date().toISOString(),
        })
      }
    }
    if (!alreadyPushed) {
      input.beforeMutation?.()
      const pushRecord: ForgeStepRecord = {
        step: 'push',
        status: 'in_flight',
        ...stepCtx,
        opId,
        startedAt: new Date().toISOString(),
      }
      input.onStepStart?.(pushRecord)
      const pushRes = await this.runExec(
        this.gitBin,
        ['push', remoteName, commit + ':refs/heads/' + branchName],
        inspection.workspaceDir,
      )
      if (!pushRes.ok) {
        throw new Error(`推送分支 ${branchName} 至 ${remoteName} 失败: ${pushRes.stderr.trim() || pushRes.stdout.trim()}`)
      }
      input.onStepDone?.({
        ...pushRecord,
        status: 'done',
        completedAt: new Date().toISOString(),
      })
    }

    const request = { ...input, branchName, baseBranch, opId, targetCommit: commit }
    const result = target.kind === 'github'
      ? await this.deliverGitHub(target, inspection.workspaceDir, inspection.repoCommonDir, request)
      : await this.deliverGitea(target, inspection.workspaceDir, inspection.repoCommonDir, request)
    return input.expectedCommit ? {...result, verifiedCommit:commit} : result
  }
}
