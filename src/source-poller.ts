/** @author Pjh 外部源（GitHub / Gitea）评论增量轮询器：首次基线建档防历史洪峰，去重后投递 Domain Fast/Slow Path。 */
import { execFile } from 'node:child_process'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import type { HostRoutingSettings, SourceTargetConfig } from './contracts.ts'
import type { Domain } from './domain.ts'
import { parseTeaConfigYaml } from './forge-channel.ts'
import { key } from '../vendor/deepseek/core/index.ts'

export type IngestEventResult = ReturnType<Domain['ingestEvent']>

const execFileAsync = promisify(execFile)
const MAX_RECENT_IDS = 200

export interface SourcePollComment {
  readonly id: string
  readonly issueNumber: number
  readonly thread: string
  readonly body: string
  readonly author?: string
  readonly isBot?: boolean
  readonly createdAt: string
}

export type SourcePollFetcher = (
  target: SourceTargetConfig,
  sinceIso: string | null,
) => Promise<readonly SourcePollComment[]>

export interface SourceCursorState {
  readonly lastCursorIso: string
  readonly recentIds: readonly string[]
  readonly updatedAt: string
}

export interface SourcePollerTargetReport {
  readonly kind: 'github' | 'gitea'
  readonly repo: string
  readonly scope?: string
  readonly threadPrefix?: string
  readonly duplicates?: number
  readonly filtered?: number
  readonly fetched: number
  readonly ingested: number
  readonly fastPath: number
  readonly slowPath: number
  readonly seededBaseline: boolean
  readonly error?: string
}

export interface SourcePollerReport {
  readonly polledAt: string
  readonly targets: readonly SourcePollerTargetReport[]
  readonly totalIngested: number
}

export interface SourcePollerOptions {
  readonly domain: Domain
  readonly settings: HostRoutingSettings
  readonly fetcher?: SourcePollFetcher
  readonly onIngested?: (res: IngestEventResult) => void
  readonly teaConfigPath?: string
  readonly clock?: () => string
}

function extractIssueNumberFromUrl(rawUrl: unknown): number | null {
  if (typeof rawUrl !== 'string') return null
  const match = rawUrl.match(/\/issues\/(\d+)(?:[/?#]|$)/) ?? rawUrl.match(/\/pulls\/(\d+)(?:[/?#]|$)/) ?? rawUrl.match(/\/(\d+)$/)
  if (!match) return null
  const num = Number(match[1])
  return Number.isSafeInteger(num) && num > 0 ? num : null
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '')
}

function sourceScope(target: SourceTargetConfig, settings: HostRoutingSettings) {
  if (!target.workspace || !isAbsolute(target.workspace) || !existsSync(target.workspace) || !statSync(target.workspace).isDirectory()) {
    throw new Error('来源需要指定已存在的绝对工作目录')
  }
  if (!target.allowedAuthors?.length || target.allowedAuthors.some(a => !a.trim())) throw new Error('来源缺少允许作者')
  if (!/^[\w.-]+\/[\w.-]+$/.test(target.repo) || target.repo.split('/').some(s => s === '.' || s === '..')) {
    throw new Error('来源仓库须符合 owner/repo 格式')
  }
  const workspace = realpathSync(target.workspace)
  let instance = 'https://github.com'
  if (target.kind === 'github' && target.baseUrl && stripTrailingSlash(target.baseUrl) !== instance) {
    throw new Error('GitHub 评论轮询仅支持 github.com')
  }
  if (target.kind === 'gitea') {
    const url = new URL(target.baseUrl ?? settings.gitea?.baseUrl ?? '')
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error('Gitea 来源地址无效')
    }
    instance = stripTrailingSlash(url.href)
  }
  return {workspace, instance, scope: key('source-scope', instance, workspace)}
}

function resolveGiteaToken(baseUrl: string, teaConfigPath: string): string | undefined {
  const envToken = process.env.GITEA_TOKEN?.trim()
  if (envToken) return envToken
  if (!existsSync(teaConfigPath)) return undefined
  try {
    const logins = parseTeaConfigYaml(readFileSync(teaConfigPath, 'utf8'))
    const targetInstance = stripTrailingSlash(new URL(baseUrl).href)
    const exact = logins.find(login => {
      if (!login.url || !login.token) return false
      try {
        return stripTrailingSlash(new URL(login.url).href) === targetInstance
      } catch {
        return false
      }
    })
    return exact?.token
  } catch {
    return undefined
  }
}

export class SourcePoller {
  private readonly domain: Domain
  private readonly settings: HostRoutingSettings
  private readonly fetcher: SourcePollFetcher
  private readonly onIngested?: (res: IngestEventResult) => void
  private readonly teaConfigPath: string
  private readonly clock: () => string

  constructor(options: SourcePollerOptions) {
    this.domain = options.domain
    this.settings = options.settings
    this.teaConfigPath = options.teaConfigPath ?? join(homedir(), '.config', 'tea', 'config.yml')
    this.clock = options.clock ?? (() => new Date().toISOString())
    this.onIngested = options.onIngested
    this.fetcher = options.fetcher ?? ((target, sinceIso) => this.defaultFetch(target, sinceIso))
  }

  private async defaultFetch(target: SourceTargetConfig, sinceIso: string | null): Promise<readonly SourcePollComment[]> {
    const sinceQuery = sinceIso ? `&since=${encodeURIComponent(sinceIso)}` : ''
    if (target.kind === 'github') {
      const apiPath = `repos/${target.repo}/issues/comments?sort=created&direction=desc&per_page=100${sinceQuery}`
      const ghArgs = sinceIso
        ? ['api', '--hostname', 'github.com', '--paginate', '--slurp', apiPath]
        : ['api', '--hostname', 'github.com', apiPath]
      const { stdout } = await execFileAsync(
        'gh',
        ghArgs,
        sinceIso ? { timeout: 60_000, maxBuffer: 16777216 } : { timeout: 15_000, maxBuffer: 8 * 1024 * 1024 },
      )
      const rawJson: unknown = JSON.parse(stdout)
      const items = sinceIso
        ? (() => {
            if (!Array.isArray(rawJson) || !rawJson.every(Array.isArray)) throw new Error('GitHub 评论格式错误')
            return rawJson.flat()
          })()
        : (() => {
            if (!Array.isArray(rawJson)) throw new Error('GitHub 评论格式错误')
            return rawJson
          })()
      const out: SourcePollComment[] = []
      for (const raw of items) {
        if (!raw || typeof raw !== 'object') continue
        const rec = raw as Record<string, unknown>
        const issueNumber = extractIssueNumberFromUrl(rec.issue_url ?? rec.html_url)
        const id = rec.id !== undefined ? String(rec.id) : ''
        const body = typeof rec.body === 'string' ? rec.body : ''
        if (!issueNumber || !id || !body.trim()) continue
        const user = rec.user && typeof rec.user === 'object' ? (rec.user as Record<string, unknown>) : undefined
        out.push({
          id,
          issueNumber,
          thread: `github:${target.repo}#${issueNumber}`,
          body,
          ...(typeof user?.login === 'string' ? { author: user.login } : {}),
          isBot: user?.type === 'Bot',
          createdAt: typeof rec.created_at === 'string' ? rec.created_at : this.clock(),
        })
      }
      return out
    }

    const baseUrlRaw = target.baseUrl ?? this.settings.gitea?.baseUrl
    if (!baseUrlRaw) {
      throw new Error(`Gitea 目标 ${target.repo} 缺少 baseUrl（请在 target.baseUrl 或 settings.gitea.baseUrl 配置）`)
    }
    const baseUrl = stripTrailingSlash(baseUrlRaw)
    const token = resolveGiteaToken(baseUrl, this.teaConfigPath)
    const giteaSinceQuery = sinceIso
      ? sinceQuery
      : `&since=${encodeURIComponent(new Date(Date.parse(this.clock()) - 60_000).toISOString())}`
    const items: unknown[] = []
    for (let page = 1; ; page++) {
      const url = `${baseUrl}/api/v1/repos/${target.repo}/issues/comments?limit=30&page=${page}${giteaSinceQuery}`
      const res = await fetch(url, {
        headers: { Accept: 'application/json', ...(token ? { Authorization: `token ${token}` } : {}) },
        signal: AbortSignal.timeout(15_000), redirect: 'error',
      })
      if (!res.ok) throw new Error(`Gitea API ${res.status} (${target.repo})`)
      const batch: unknown = await res.json()
      if (!Array.isArray(batch)) throw new Error('Gitea 评论格式错误')
      items.push(...batch)
      if (!sinceIso) break
      if (batch.length < 30 && !res.headers.get('link')?.includes('rel="next"')) break
      if (page >= 1000) throw new Error('分页过多，保留原游标')
    }
    const out: SourcePollComment[] = []
    for (const raw of items) {
      if (!raw || typeof raw !== 'object') continue
      const rec = raw as Record<string, unknown>
      const issueNumber = extractIssueNumberFromUrl(rec.issue_url ?? rec.html_url)
      const id = rec.id !== undefined ? String(rec.id) : ''
      const body = typeof rec.body === 'string' ? rec.body : ''
      if (!issueNumber || !id || !body.trim()) continue
      const user = rec.user && typeof rec.user === 'object' ? (rec.user as Record<string, unknown>) : undefined
      out.push({
        id,
        issueNumber,
        thread: `gitea:${target.repo}#${issueNumber}`,
        body,
        ...(typeof user?.login === 'string' ? { author: user.login } : (typeof user?.username === 'string' ? { author: user.username } : {})),
        isBot: Boolean(user?.is_bot),
        createdAt: typeof rec.created_at === 'string' ? rec.created_at : this.clock(),
      })
    }
    return out
  }

  async pollOnce(): Promise<SourcePollerReport> {
    const polledAt = this.clock()
    const sources = this.settings.sources
    const targets = sources?.enabled === true ? sources.targets.filter(t => t.enabled !== false) : []
    const reports: SourcePollerTargetReport[] = []
    let totalIngested = 0

    for (const target of targets) {
      const {kind, repo} = target
      let fetched = 0
      try {
        const {workspace, instance, scope} = sourceScope(target, this.settings)
        const cursorId = key('source-cursor', kind, instance, repo, workspace)
        const existing = this.domain.store.getDoc<SourceCursorState>('source_cursor', cursorId)
        const since = existing ? new Date(Date.parse(existing.lastCursorIso) - 60_000).toISOString() : null
        const comments = await this.fetcher(target, since)
        fetched = comments.length
        const sorted = [...comments].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
        if (sorted.some(c => !Number.isFinite(Date.parse(c.createdAt)))) throw new Error('来源时间无效，保留原游标')
        const prefix = kind + ':' + repo
        const ambiguous = targets.some(t => t !== target && t.kind === kind && t.repo === repo)
        const notifications: IngestEventResult[] = []
        const report = this.domain.store.atomic(() => {
          const store = this.domain.store
          const owner = store.getDoc<string>('source_thread_owner', prefix) ?? (ambiguous ? '' : cursorId)
          store.saveDoc('source_thread_owner', prefix, owner)
          const threadPrefix = owner === cursorId ? prefix : prefix + '@' + scope
          const previous = store.getDoc<SourceCursorState>('source_cursor', cursorId)
          const seen = new Set(previous?.recentIds)
          let fastPath = 0
          let slowPath = 0
          let filtered = 0
          let duplicates = 0
          for (const comment of sorted) {
            const opId = 'source:' + key(cursorId, String(comment.issueNumber), comment.id)
            if (seen.has(comment.id) || store.getDoc('op', opId)) {
              duplicates++
              continue
            }
            seen.add(comment.id)
            if (!previous) continue
            if (!comment.id || !comment.body.trim() || comment.isBot || !comment.author
                || !target.allowedAuthors?.includes(comment.author)
                || !Number.isSafeInteger(comment.issueNumber) || comment.issueNumber <= 0
                || comment.thread !== prefix + '#' + comment.issueNumber) {
              filtered++
              continue
            }
            const result = this.domain.ingestEvent({
              workspace, precheck: target.precheck === true, opId,
              source: kind, thread: threadPrefix + '#' + comment.issueNumber,
              text: comment.body, human: true, actorId: comment.author,
              metadata: { external:true, instance, repo, issueNumber:comment.issueNumber,
                commentId:comment.id, createdAt:comment.createdAt },
            })
            if (result.route === 'fast_path_direct') fastPath++
            else if (result.route === 'slow_path_router') slowPath++
            else { filtered++; continue }
            notifications.push(result)
          }
          const latest = sorted.at(-1)?.createdAt
          const lastCursorIso = latest && (!previous || Date.parse(latest) > Date.parse(previous.lastCursorIso))
            ? latest : previous?.lastCursorIso ?? polledAt
          const recent = sorted.filter(c => Date.parse(c.createdAt) >= Date.parse(lastCursorIso) - 60_000)
          store.saveDoc('source_cursor', cursorId, {
            lastCursorIso,
            recentIds: [...new Set([...Array.from(seen).slice(-MAX_RECENT_IDS), ...recent.map(c => c.id)])],
            updatedAt: polledAt,
          } satisfies SourceCursorState)
          return {kind, repo, scope, threadPrefix, fetched, ingested:fastPath + slowPath, fastPath, slowPath,
            filtered, duplicates, seededBaseline: !previous}
        })
        totalIngested += report.ingested
        try {
          for (const result of notifications) this.onIngested?.(result)
          reports.push(report)
        } catch (error) {
          reports.push({...report, error:'事件已入账，通知失败 ' + String(error)})
        }
      } catch (error) {
        reports.push({kind, repo, fetched, ingested:0, fastPath:0, slowPath:0, seededBaseline:false,
          error:error instanceof Error ? error.message : String(error)})
      }
    }
    return {polledAt, targets:reports, totalIngested}
  }
}
