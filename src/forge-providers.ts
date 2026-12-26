/** @author Pjh */
import type { ForgeTarget, TeaLoginConfig } from './forge-channel.ts'

export interface ExecCommandResult {
  readonly ok: boolean
  readonly code: number | string | null
  readonly stdout: string
  readonly stderr: string
}

export type ExecCommandFn = (bin: string, args: readonly string[], cwd: string) => Promise<ExecCommandResult>

export type ForgePrLookupResult =
  | { readonly state: 'found'; readonly prNumber: number; readonly prUrl?: string; readonly headSha?: string; readonly merged: boolean }
  | { readonly state: 'none' }
  | { readonly state: 'uncertain'; readonly reason: string }

export interface ForgeDeliverRequest {
  readonly title: string
  readonly body: string
  readonly branchName: string
  readonly baseBranch: string
  readonly remoteName?: string
  readonly expectedCommit?: string
  readonly targetCommit: string
}

export interface ForgeProvider {
  readonly platform: 'github' | 'gitea'
  readonly platformLabel: 'GitHub' | 'Gitea'
  readonly defaultVia: 'gh' | 'tea'
  initialVia(priorVia?: string): 'gh' | 'tea' | 'gitea-rest'
  findExistingPr(workspaceDir: string, branchName: string, baseBranch: string): Promise<ForgePrLookupResult>
  createPr(
    workspaceDir: string,
    input: ForgeDeliverRequest,
    hooks: { readonly beforeSecondAttempt?: () => void },
  ): Promise<{ readonly prNumber?: number; readonly prUrl?: string; readonly via: 'gh' | 'tea' | 'gitea-rest' }>
  confirmPr(
    workspaceDir: string,
    input: ForgeDeliverRequest,
    prNumber: number | undefined,
    merged: boolean,
  ): Promise<void>
  mergePr(
    workspaceDir: string,
    input: ForgeDeliverRequest,
    prNumber: number | undefined,
    prUrl: string | undefined,
    via: 'gh' | 'tea' | 'gitea-rest',
  ): Promise<void>
  formatCreatedSummary(via: 'gh' | 'tea' | 'gitea-rest', prUrl?: string): string
  formatMergedSummary(via: 'gh' | 'tea' | 'gitea-rest', prNumber?: number, prUrl?: string): string
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '')
}

export function extractPrFromText(text: string): { readonly prUrl?: string; readonly prNumber?: number } {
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

async function tryRecoverExistingPr(
  provider: ForgeProvider,
  workspaceDir: string,
  branchName: string,
  baseBranch: string,
  expectedCommit?: string,
): Promise<{ readonly prNumber: number; readonly prUrl?: string } | null> {
  const existing = await provider.findExistingPr(workspaceDir, branchName, baseBranch)
  if (existing.state === 'found' && (!expectedCommit || existing.headSha === expectedCommit)) {
    return {
      prNumber: existing.prNumber,
      ...(existing.prUrl !== undefined ? { prUrl: existing.prUrl } : {}),
    }
  }
  return null
}

export function createGitHubForgeProvider(deps: {
  readonly target: Extract<ForgeTarget, { kind: 'github' }>
  readonly ghBin: string
  readonly runExec: ExecCommandFn
}): ForgeProvider {
  const { target, ghBin, runExec } = deps
  const repo = `${target.owner}/${target.repo}`
  const provider: ForgeProvider = {
    platform: 'github',
    platformLabel: 'GitHub',
    defaultVia: 'gh',
    initialVia: () => 'gh',
    async findExistingPr(workspaceDir, branchName, baseBranch) {
      const response = await runExec(
        ghBin,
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
    },
    async createPr(workspaceDir, input) {
      const createRes = await runExec(
        ghBin,
        [
          'pr',
          'create',
          '--repo', `${target.host}/${repo}`,
          '--base', input.baseBranch,
          '--head', input.branchName,
          '--title', input.title,
          '--body', input.body,
        ],
        workspaceDir,
      )
      let prNumber: number | undefined
      let prUrl: string | undefined
      if (!createRes.ok) {
        const errText = createRes.stderr.trim() || createRes.stdout.trim()
        if (/already exists/i.test(errText)) {
          const recovered = await tryRecoverExistingPr(provider, workspaceDir, input.branchName, input.baseBranch, input.expectedCommit)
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
      return {
        via: 'gh',
        ...(prNumber !== undefined ? { prNumber } : {}),
        ...(prUrl !== undefined ? { prUrl } : {}),
      }
    },
    async confirmPr(workspaceDir, input, prNumber, merged) {
      if (!prNumber || !Number.isSafeInteger(prNumber) || prNumber < 1) throw new Error('缺少有效 PR 编号，交付待核对')
      if (!input.expectedCommit) return
      const expectedUrl = `${target.baseUrl}/${repo}/pull/${prNumber}`
      const response = await runExec(ghBin, [
        'pr', 'view', String(prNumber), '--repo', `${target.host}/${repo}`,
        '--json', 'number,url,baseRefName,headRefName,headRefOid,isCrossRepository,state',
      ], workspaceDir)
      if (!response.ok) throw new Error('无法确认 GitHub PR，请核对远端结果')
      const data = JSON.parse(response.stdout) as {
        number?: number
        url?: string
        isCrossRepository?: boolean
        headRefName?: string
        headRefOid?: string
        baseRefName?: string
        state?: string
      }
      if (
        data.number === prNumber
        && String(data.url ?? '').toLowerCase() === expectedUrl.toLowerCase()
        && data.isCrossRepository === false
        && data.headRefName === input.branchName
        && data.headRefOid === input.expectedCommit
        && data.baseRefName === input.baseBranch
        && data.state === (merged ? 'MERGED' : 'OPEN')
      ) {
        return
      }
      throw new Error('PR 的仓库、分支、提交或合并状态不匹配，请核对远端结果')
    },
    async mergePr(workspaceDir, input, prNumber, prUrl) {
      const mergeRef = prNumber !== undefined ? String(prNumber) : (prUrl ?? input.branchName)
      const mergeRes = await runExec(
        ghBin,
        [
          'pr', 'merge', mergeRef, '--squash', '--delete-branch',
          ...(input.expectedCommit ? ['--repo', `${target.host}/${repo}`, '--match-head-commit', input.expectedCommit] : []),
        ],
        workspaceDir,
      )
      if (!mergeRes.ok) {
        throw new Error(`gh 合并 PR 失败 (${repo} ${mergeRef}): ${mergeRes.stderr.trim() || mergeRes.stdout.trim()}`)
      }
    },
    formatCreatedSummary: (_via, prUrl) => `已通过 gh 创建 GitHub PR${prUrl ? ` (${prUrl})` : ''}，按 push_pr 策略保留待人工审核`,
    formatMergedSummary: (_via, _prNumber, prUrl) => `已通过 gh 创建并合并 GitHub PR${prUrl ? ` (${prUrl})` : ''}`,
  }
  return provider
}

export function createGiteaForgeProvider(deps: {
  readonly target: Extract<ForgeTarget, { kind: 'gitea' }>
  readonly teaBin: string
  readonly teaConfigPath: string
  readonly commandTimeoutMs: number
  readonly env: NodeJS.ProcessEnv
  readonly readTeaLogins: () => TeaLoginConfig[]
  readonly runExec: ExecCommandFn
  readonly fetchImpl: typeof fetch
}): ForgeProvider {
  const { target, teaBin, teaConfigPath, commandTimeoutMs, env, readTeaLogins, runExec, fetchImpl } = deps
  const repoSlug = `${target.owner}/${target.repo}`

  const resolveRestCredentials = (): { readonly baseUrl: string; readonly token: string } => {
    const logins = readTeaLogins()
    const login = logins.find(item => item.url && stripTrailingSlash(item.url) === target.baseUrl)
    const token = env.GITEA_TOKEN?.trim() || login?.token?.trim()
    if (!token) {
      throw new Error(
        `Gitea REST 回退缺少认证令牌：请配置 GITEA_TOKEN 或在 ${teaConfigPath} 中配置匹配主机 ${target.host} 的有效 token`,
      )
    }
    return { baseUrl: target.baseUrl, token }
  }

  const resolveTeaLoginArgs = (remoteName?: string): string[] => {
    const login = readTeaLogins().find(item => item.url && stripTrailingSlash(item.url) === target.baseUrl)
    return login?.name ? ['--login', login.name] : ['--remote', remoteName ?? 'origin']
  }

  const createViaRest = async (input: ForgeDeliverRequest): Promise<{ readonly prNumber: number; readonly prUrl: string }> => {
    const { baseUrl, token } = resolveRestCredentials()
    const endpoint = `${baseUrl}/api/v1/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}/pulls`
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(commandTimeoutMs),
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
    const payload = JSON.parse(rawText) as { number?: unknown; html_url?: unknown }
    const prNumber = typeof payload.number === 'number' ? payload.number : Number(payload.number)
    const prUrl = typeof payload.html_url === 'string'
      ? payload.html_url
      : `${baseUrl}/${repoSlug}/pulls/${prNumber}`
    if (!Number.isSafeInteger(prNumber) || prNumber <= 0) {
      throw new Error(`Gitea REST 响应缺少有效 PR 编号: ${rawText.slice(0, 200)}`)
    }
    return { prNumber, prUrl }
  }

  const mergeViaRest = async (prNumber: number): Promise<void> => {
    const { baseUrl, token } = resolveRestCredentials()
    const endpoint = `${baseUrl}/api/v1/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}/pulls/${prNumber}/merge`
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(commandTimeoutMs),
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

  const provider: ForgeProvider = {
    platform: 'gitea',
    platformLabel: 'Gitea',
    defaultVia: 'tea',
    initialVia: priorVia => (priorVia === 'gitea-rest' ? 'gitea-rest' : 'tea'),
    async findExistingPr(_workspaceDir, branchName, baseBranch) {
      try {
        const { baseUrl, token } = resolveRestCredentials()
        const response = await fetchImpl(`${baseUrl}/api/v1/repos/${repoSlug}/pulls?state=all`, {
          headers: { Authorization: `token ${token}`, Accept: 'application/json' },
          redirect: 'error',
          signal: AbortSignal.timeout(commandTimeoutMs),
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
                && String(item.head?.repo?.full_name ?? '').toLowerCase() === repoSlug.toLowerCase()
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
    },
    async createPr(workspaceDir, input, hooks) {
      const selectLogin = resolveTeaLoginArgs(input.remoteName)
      const teaCreateRes = await runExec(
        teaBin,
        [
          'pulls', 'create',
          '--repo', repoSlug,
          ...selectLogin,
          '--head', input.branchName,
          '--base', input.baseBranch,
          '--title', input.title,
          '--description', input.body,
        ],
        workspaceDir,
      )
      let via: 'tea' | 'gitea-rest' = 'tea'
      let prNumber: number | undefined
      let prUrl: string | undefined
      if (teaCreateRes.ok) {
        const parsed = extractPrFromText(`${teaCreateRes.stdout}\n${teaCreateRes.stderr}`)
        prNumber = parsed.prNumber
        prUrl = parsed.prUrl
      } else {
        const teaErr = teaCreateRes.stderr.trim() || teaCreateRes.stdout.trim()
        if (/already exists/i.test(teaErr)) {
          const recovered = await tryRecoverExistingPr(provider, workspaceDir, input.branchName, input.baseBranch, input.expectedCommit)
          if (recovered) {
            prNumber = recovered.prNumber
            prUrl = recovered.prUrl
          }
        }
        if (!prNumber) {
          if (teaCreateRes.code !== 'ENOENT' && !/no logins configured|not logged in/i.test(teaCreateRes.stderr)) {
            throw new Error('tea 创建 PR 结果不明，请先核对远端')
          }
          hooks.beforeSecondAttempt?.()
          via = 'gitea-rest'
          try {
            const restCreated = await createViaRest(input)
            prNumber = restCreated.prNumber
            prUrl = restCreated.prUrl
          } catch (restError) {
            const teaMsg = teaErr || String(teaCreateRes.code)
            const restMsg = restError instanceof Error ? restError.message : String(restError)
            if (/409|already exists/i.test(restMsg)) {
              const recovered = await tryRecoverExistingPr(provider, workspaceDir, input.branchName, input.baseBranch, input.expectedCommit)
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
      return {
        via,
        ...(prNumber !== undefined ? { prNumber } : {}),
        ...(prUrl !== undefined ? { prUrl } : {}),
      }
    },
    async confirmPr(_workspaceDir, input, prNumber, merged) {
      if (!prNumber || !Number.isSafeInteger(prNumber) || prNumber < 1) throw new Error('缺少有效 PR 编号，交付待核对')
      if (!input.expectedCommit) return
      const expectedUrl = `${target.baseUrl}/${repoSlug}/pulls/${prNumber}`
      const { baseUrl, token } = resolveRestCredentials()
      const response = await fetchImpl(`${baseUrl}/api/v1/repos/${repoSlug}/pulls/${prNumber}`, {
        headers: { Authorization: `token ${token}`, Accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(commandTimeoutMs),
      })
      if (!response.ok) throw new Error('无法确认 Gitea PR，请核对远端结果')
      const data = (await response.json()) as {
        number?: number
        html_url?: string
        merged?: boolean
        state?: string
        head?: { ref?: string; sha?: string; repo?: { full_name?: string } }
        base?: { ref?: string }
      }
      if (
        data.number === prNumber
        && String(data.html_url ?? '').toLowerCase() === expectedUrl.toLowerCase()
        && String(data.head?.repo?.full_name ?? '').toLowerCase() === repoSlug.toLowerCase()
        && data.head?.ref === input.branchName
        && data.head.sha === input.expectedCommit
        && data.base?.ref === input.baseBranch
        && data.merged === merged
        && (merged || data.state === 'open')
      ) {
        return
      }
      throw new Error('PR 的仓库、分支、提交或合并状态不匹配，请核对远端结果')
    },
    async mergePr(workspaceDir, input, prNumber, _prUrl, via) {
      if (prNumber === undefined) {
        throw new Error('Gitea PR 创建输出缺少 PR 编号，无法执行自动合并')
      }
      if (via === 'tea') {
        const selectLogin = resolveTeaLoginArgs(input.remoteName)
        const teaMergeRes = await runExec(
          teaBin,
          ['pulls', 'merge', String(prNumber), '--repo', repoSlug, ...selectLogin, '--style', 'squash'],
          workspaceDir,
        )
        if (!teaMergeRes.ok) throw new Error('tea 合并结果不明，请先核对远端')
      } else {
        await mergeViaRest(prNumber)
      }
    },
    formatCreatedSummary: (via, prUrl) => `已通过 ${via} 创建 Gitea PR${prUrl ? ` (${prUrl})` : ''}，按 push_pr 策略保留待人工审核`,
    formatMergedSummary: (via, prNumber) => `已通过 ${via} 创建并合并 Gitea PR #${prNumber}`,
  }
  return provider
}
