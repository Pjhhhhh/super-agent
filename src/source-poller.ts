/** @author Pjh 外部源（GitHub / Gitea）评论增量轮询器：首次基线建档防历史洪峰，去重后投递 Domain Fast/Slow Path。 */
import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { HostRoutingSettings, SourceTargetConfig } from './contracts.ts'
import type { Domain } from './domain.ts'
import { parseTeaConfigYaml } from './forge-channel.ts'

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

function resolveGiteaToken(baseUrl: string, teaConfigPath: string): string | undefined {
  const envToken = process.env.GITEA_TOKEN?.trim()
  if (envToken) return envToken
  if (!existsSync(teaConfigPath)) return undefined
  try {
    const logins = parseTeaConfigYaml(readFileSync(teaConfigPath, 'utf8'))
    const targetHost = new URL(baseUrl).host.toLowerCase()
    const exact = logins.find(login => {
      if (!login.url || !login.token) return false
      try {
        return new URL(login.url).host.toLowerCase() === targetHost
      } catch {
        return false
      }
    })
    return exact?.token ?? logins.find(login => login.default && login.token)?.token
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
      const apiPath = `repos/${target.repo}/issues/comments?sort=created&direction=desc&per_page=30${sinceQuery}`
      const { stdout } = await execFileAsync('gh', ['api', apiPath], { timeout: 15_000 })
      const items = JSON.parse(stdout) as unknown
      if (!Array.isArray(items)) return []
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
    const url = `${baseUrl}/api/v1/repos/${target.repo}/issues/comments?limit=30${sinceQuery}`
    const res = await fetch(url, {
      headers: {
        Accept: 'application/json',
        ...(token ? { Authorization: `token ${token}` } : {}),
      },
      signal: AbortSignal.timeout(15_000),
    })
    if (!res.ok) {
      throw new Error(`Gitea API ${res.status} (${target.repo})`)
    }
    const items = (await res.json()) as unknown
    if (!Array.isArray(items)) return []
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
    const targets = (this.settings.sources?.targets ?? []).filter(target => target.enabled !== false)
    const reports: SourcePollerTargetReport[] = []
    let totalIngested = 0

    for (const target of targets) {
      const cursorId = `${target.kind}:${target.repo}`
      try {
        const existingCursor = this.domain.store.getDoc<SourceCursorState>('source_cursor', cursorId)
        const comments = await this.fetcher(target, existingCursor?.lastCursorIso ?? null)
        const sorted = [...comments].sort((a, b) => a.createdAt.localeCompare(b.createdAt))

        if (!existingCursor) {
          const latestIso = sorted.length > 0 ? sorted[sorted.length - 1]!.createdAt : polledAt
          const recentIds = sorted.slice(-MAX_RECENT_IDS).map(c => c.id)
          this.domain.store.saveDoc('source_cursor', cursorId, {
            lastCursorIso: latestIso,
            recentIds,
            updatedAt: polledAt,
          } satisfies SourceCursorState)
          reports.push({
            kind: target.kind,
            repo: target.repo,
            fetched: sorted.length,
            ingested: 0,
            fastPath: 0,
            slowPath: 0,
            seededBaseline: true,
          })
          continue
        }

        const seenIds = new Set(existingCursor.recentIds)
        let latestIso = existingCursor.lastCursorIso
        const nextRecentIds = [...existingCursor.recentIds]
        let ingested = 0
        let fastPath = 0
        let slowPath = 0

        for (const comment of sorted) {
          if (seenIds.has(comment.id)) continue
          seenIds.add(comment.id)
          nextRecentIds.push(comment.id)
          if (comment.createdAt > latestIso) {
            latestIso = comment.createdAt
          }
          const result = this.domain.ingestEvent({
            opId: `source:${target.kind}:${target.repo}#${comment.issueNumber}:${comment.id}`,
            source: target.kind,
            thread: comment.thread,
            text: comment.body,
            human: !comment.isBot,
            ...(comment.author ? { actorId: comment.author } : {}),
            metadata: {
              repo: target.repo,
              issueNumber: comment.issueNumber,
              commentId: comment.id,
              createdAt: comment.createdAt,
            },
          })
          if (result.route === 'fast_path_direct') {
            ingested += 1
            fastPath += 1
            this.onIngested?.(result)
          } else if (result.route === 'slow_path_router') {
            ingested += 1
            slowPath += 1
            this.onIngested?.(result)
          }
        }

        this.domain.store.saveDoc('source_cursor', cursorId, {
          lastCursorIso: latestIso,
          recentIds: nextRecentIds.slice(-MAX_RECENT_IDS),
          updatedAt: polledAt,
        } satisfies SourceCursorState)

        totalIngested += ingested
        reports.push({
          kind: target.kind,
          repo: target.repo,
          fetched: sorted.length,
          ingested,
          fastPath,
          slowPath,
          seededBaseline: false,
        })
      } catch (error) {
        reports.push({
          kind: target.kind,
          repo: target.repo,
          fetched: 0,
          ingested: 0,
          fastPath: 0,
          slowPath: 0,
          seededBaseline: false,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }

    return {
      polledAt,
      targets: reports,
      totalIngested,
    }
  }
}
