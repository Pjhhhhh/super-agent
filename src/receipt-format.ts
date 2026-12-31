import { existsSync, realpathSync, statSync } from 'node:fs'
import { basename, resolve } from 'node:path'

const MACHINE_ATTENTION_PREFIX_RE = /^\[\s*T-\d+\s*\|\s*(?:kind=(?:approval|question)\s*\|\s*gen=\d+\s*\||event_approval\s*\|)\s*ws=[^\]]+\]\s*/i
const NOTICE_TAG_RE = /^\[(Watchdog\s+(?:异常自动暂停|偏离提醒|恢复更新|安全自动恢复|安全恢复已达上限)(?:\s*\([^)]*\))?|预算熔断自动暂停|预算提醒|验收未通过|事件需重评授权)\]\s*/i
const WORKTREE_ABS_PATH_RE = /(?:工作树\s+)?\/[^\s\n`"'()（），。；]*?\/worktrees\/[0-9a-f]{8}\/[A-Za-z0-9._-]+(?:-g\d+)?\s*|工作树\s+\/[^\n]*?\/worktrees\/[^\s\n]+\s*/gi
const WORKTREE_FILE_PREFIX_RE = /^\/[^\s)]*?\/worktrees\/[0-9a-f]{8}\/[A-Za-z0-9._-]+(?:-g\d+)?\/(.+)$/i
const PAREN_INTERNAL_TICKET_ID_RE = /[ \t]*(?:\(\s*(?:工单\s*)?`?T-\d+`?\s*\)|（\s*(?:工单\s*)?`?T-\d+`?\s*）)/gi
const REPORT_DRAFT_READ_HINT_RE = /，?可通过\s*`?sa_read\s+report-draft:T-\d+`?\s*分页查看全文/gi
const STANDALONE_INTERNAL_TICKET_ID_RE = /(?<![/\w`-])(?:工单\s*)?(?:`T-\d+`|T-\d+)(?![/\w`-])/gi
const FAST_CONTROL_SHORT_RE = /^(暂停|取消|停止|恢复重试|恢复|重试|继续)(?:当前|刚才的?|这个)?(?:任务|工单)?$/i
const FAST_CONTROL_TITLED_RE = /^(暂停|取消|停止|恢复重试|恢复|重试|继续)\s+([\s\S]+?)$/i
const WRAPPER_HEADER_RE = /^(?:Created At:[^\n]*\n)?(?:Completed At:[^\n]*\n)?(?:Command exited with code \d+\.\s*)?(?:Command output:\s*)?/i
const FATAL_ERROR_ANCHOR_RE = /(?:Command failed to run:|Encountered error in step execution:|failed to create PTY|operation not permitted|\bEPERM\b|sandbox-exec:[^\n]*deny|Failed to create socket directory)/i
const GENERIC_ERROR_ANCHOR_RE = /(?:Error:|ERR_|FAIL\b)/i
const CODE_FENCE_SPLIT_RE = /(^|\n)(```[^\n]*\n[\s\S]*?\n```|~~~[^\n]*\n[\s\S]*?\n~~~)(?=\n|$)/g
const TABLE_ROW_RE = /^\s*\|.*\|\s*$/
const HEADING_LINE_RE = /^\s{0,3}#{1,6}\s+/
const TOP_BULLET_LABEL_RE = /^- ([^:\n：*`]{1,28})([:：])\s*(.+)$/
const FILE_LINK_RE = /\[([^\]\n]+)\]\(file:\/\/([^)\s]+)\)/g
const INLINE_BACKTICK_RE = /`([^`\n]+)`/g
const COMMON_FILE_EXT_RE = /\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|txt|csv|tsv|yaml|yml|toml|sql|sh|py|go|rs|java|css|scss|html|svg|xml|lock|conf|ini)$/i
const REL_PATH_ANCHOR_RE = /^([^#]+?)(#L\d+(?:-L?\d+)?|#[\w.-]+)?$/
const FOOTER_LINE_RE = /(?:^|\n)_(`[^`\n]+`(?:\s*\(`[^`\n]+`\))?|[^\n]*(?:有效 Token|模型不匹配|配置已确认|模型未确认|Token=)[^\n]*)_\s*$/
const DELIVERY_LINE_RE = /^>\s*(?:⚠️\s*)?(?:\*\*(?:待手动合入|交付状态)\*\*[:：]\s*)?(.*)$/
const MERGED_DELIVERY_RE = /^已(自动变基并)?快进合入主工作区分支\s+`?([^`\s(（]+)`?\s*[(（]`?([0-9a-f]{7,40})`?[)）]\s*$/i
const UNMERGED_DELIVERY_RE = /(?:尚未合入主工作区|主工作区当前被其他工单占用|等待手动合入|未自动合入|无法自动快进合入|待手动合入)/

export interface OutboxReceiptInputItem {
  readonly ticketId?: unknown
  readonly ticketIds?: unknown
  readonly title?: unknown
  readonly text?: unknown
  readonly workspace?: unknown
  readonly ticketWorkspace?: unknown
}

export function stripMachineAttentionPrefix(text: unknown): string {
  return String(text ?? '').trim().replace(MACHINE_ATTENTION_PREFIX_RE, '')
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function stripLeadingTitle(body: string, title: string): string {
  if (!title) return body
  const escaped = escapeRegExp(title)
  return body
    .replace(new RegExp(`^「${escaped}」\\s*(?:[:：]\\s*|\\s+)`), '')
    .replace(new RegExp(`^${escaped}\\s*[:：]\\s*`), '')
}

function resolveCanonicalWorkspace(rawWorkspace: unknown): { readonly raw: string; readonly canonical: string } | null {
  if (typeof rawWorkspace !== 'string') return null
  const trimmed = rawWorkspace.trim()
  if (!trimmed || trimmed === 'sa:no-workspace') return null
  try {
    const abs = resolve(trimmed)
    if (!existsSync(abs) || !statSync(abs).isDirectory()) return null
    return { raw: abs, canonical: realpathSync(abs) }
  } catch {
    return null
  }
}

function isStrictlyInsideWorkspace(target: string, canonicalWs: string): boolean {
  const prefix = canonicalWs.endsWith('/') ? canonicalWs : `${canonicalWs}/`
  return target.startsWith(prefix)
}

function resolveSafeWorkspaceFile(
  ws: { readonly raw: string; readonly canonical: string },
  relPath: string,
): { readonly target: string; readonly label: string } | null {
  const cleanRel = relPath.replace(/^\/+/, '')
  if (!cleanRel || cleanRel.includes('\0') || cleanRel.includes('*') || cleanRel.includes('?')) return null
  if (cleanRel.split('/').some(seg => seg === '..')) return null
  try {
    const resolved = resolve(ws.canonical, cleanRel)
    if (!isStrictlyInsideWorkspace(resolved, ws.canonical)) return null
    if (!existsSync(resolved)) return null
    const st = statSync(resolved)
    if (!st.isFile()) return null
    const real = realpathSync(resolved)
    if (!isStrictlyInsideWorkspace(real, ws.canonical)) return null
    return { target: real, label: basename(cleanRel) }
  } catch {
    return null
  }
}

function rewriteFileLinksInLine(
  line: string,
  ws: { readonly raw: string; readonly canonical: string } | null,
  protectedTokens: string[],
): string {
  const stash = (value: string): string => {
    const token = `\u0000L${protectedTokens.length}\u0000`
    protectedTokens.push(value)
    return token
  }
  const withLinksRewritten = line.replace(FILE_LINK_RE, (full, _label: string, rawTargetWithAnchor: string) => {
    let decoded = rawTargetWithAnchor
    try { decoded = decodeURI(rawTargetWithAnchor) } catch {}
    const anchorMatch = REL_PATH_ANCHOR_RE.exec(decoded)
    const rawPath = (anchorMatch?.[1] ?? decoded).trim()
    const anchor = anchorMatch?.[2] ?? ''
    const hasTraversal = rawPath.split('/').some(seg => seg === '..')
    const wtMatch = WORKTREE_FILE_PREFIX_RE.exec(rawPath)
    if (wtMatch) {
      const wtRel = wtMatch[1]!
      if (ws) {
        const safe = resolveSafeWorkspaceFile(ws, wtRel)
        if (safe) return stash(`[${safe.label}](file://${safe.target}${anchor})`)
      }
      const fallbackRel = wtRel.split('/').filter(Boolean).join('/')
      return stash(`\`${fallbackRel || basename(wtRel)}${anchor}\``)
    }
    if (ws) {
      const prefixes = [ws.canonical, ws.raw].map(p => (p.endsWith('/') ? p : `${p}/`))
      const matchedPrefix = prefixes.find(p => rawPath.startsWith(p))
      if (matchedPrefix) {
        const rel = rawPath.slice(matchedPrefix.length)
        const safe = resolveSafeWorkspaceFile(ws, rel)
        if (safe) return stash(`[${safe.label}](file://${safe.target}${anchor})`)
        return stash(`\`${rel}${anchor}\``)
      }
    }
    if (hasTraversal) {
      return stash(`\`${basename(rawPath)}${anchor}\``)
    }
    return stash(full)
  })
  if (!ws || HEADING_LINE_RE.test(withLinksRewritten) || TABLE_ROW_RE.test(withLinksRewritten)) {
    return withLinksRewritten
  }
  // 将散文内存在的反引号相对文件路径自动升级为可点击 file:// 链接
  return withLinksRewritten.replace(INLINE_BACKTICK_RE, (full, inner: string) => {
    const trimmed = inner.trim()
    if (!trimmed || /\s/.test(trimmed) || trimmed.startsWith('/') || trimmed.startsWith('~') || trimmed.includes('://')) {
      return full
    }
    if (trimmed.includes('*') || trimmed.includes('?') || trimmed.includes('\0') || trimmed.split('/').some(seg => seg === '..')) {
      return full
    }
    const anchorMatch = REL_PATH_ANCHOR_RE.exec(trimmed)
    const relPath = anchorMatch?.[1] ?? trimmed
    const anchor = anchorMatch?.[2] ?? ''
    if (!relPath.includes('/') && !COMMON_FILE_EXT_RE.test(relPath)) return full
    const safe = resolveSafeWorkspaceFile(ws, relPath)
    if (!safe) return full
    return stash(`[${safe.label}](file://${safe.target}${anchor})`)
  })
}

function sanitizeProseSegment(
  text: string,
  ws: { readonly raw: string; readonly canonical: string } | null = null,
): string {
  const protectedTokens: string[] = []
  const lines = text.split('\n').map(line => {
    if (TABLE_ROW_RE.test(line)) {
      return line
        .replace(PAREN_INTERNAL_TICKET_ID_RE, '')
        .replace(STANDALONE_INTERNAL_TICKET_ID_RE, '')
    }
    const rewritten = rewriteFileLinksInLine(line, ws, protectedTokens)
    const sanitized = rewritten
      .replace(REPORT_DRAFT_READ_HINT_RE, '，可在侧栏面板查看或回复「查看报告草稿」')
      .replace(WORKTREE_ABS_PATH_RE, '')
      .replace(PAREN_INTERNAL_TICKET_ID_RE, '')
      .replace(/^(?:工单\s*)?(?:`T-\d+`|T-\d+)(?![/\w`-])[ \t]*/i, '')
      .replace(STANDALONE_INTERNAL_TICKET_ID_RE, '')
      .replace(/([^\n ]) {2,}(?=[^\n |])/g, '$1 ')
    return sanitized.replace(/\u0000L(\d+)\u0000/g, (_m, idx: string) => protectedTokens[Number(idx)] ?? '')
  })
  return lines.join('\n')
}

function sanitizeReceiptPreservingCode(
  text: string,
  ws: { readonly raw: string; readonly canonical: string } | null = null,
): string {
  const normalized = text.replace(/\r\n/g, '\n')
  const parts: string[] = []
  const fenceRe = new RegExp(CODE_FENCE_SPLIT_RE.source, 'g')
  let lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = fenceRe.exec(normalized)) !== null) {
    const lead = match[1] ?? ''
    const prose = normalized.slice(lastIndex, match.index + lead.length)
    if (prose) parts.push(sanitizeProseSegment(prose, ws))
    parts.push(match[2]!)
    lastIndex = match.index + match[0].length
  }
  const tail = normalized.slice(lastIndex)
  if (tail) parts.push(sanitizeProseSegment(tail, ws))
  return normalizeReceiptMarkdown(parts.join(''))
}

function buildHintText(kind: 'approval' | 'question' | 'paused' | null): string {
  if (kind === 'approval') return '\n\n快捷操作：直接回复 `批准。` 或 `拒绝。`，或在侧栏 Super Agent 面板一键审批。'
  if (kind === 'question') return '\n\n快捷操作：直接回复你的选择或意见，或在侧栏 Super Agent 面板作答。'
  if (kind === 'paused') return '\n\n快捷操作：直接回复 `恢复` 重试、`取消` 释放现场，或在侧栏 Super Agent 面板操作。'
  return ''
}

export function formatReceiptBody(
  rawText: unknown,
  title?: string | null,
  options?: { readonly ticketWorkspace?: unknown },
): {
  readonly text: string
  readonly hint: string
} {
  const cleanTitle = (title ?? '').trim()
  const raw = String(rawText ?? '').trim()
  const isApproval = /kind=approval\b|event_approval\b/i.test(raw)
  const isQuestion = /kind=question\b/i.test(raw)
  const isAutoPausedOrReconcile = /Watchdog\s+异常自动暂停|预算熔断自动暂停|需人工核对/i.test(raw)
  const ws = resolveCanonicalWorkspace(options?.ticketWorkspace)
  let body = stripMachineAttentionPrefix(raw)
  const tagMatch = NOTICE_TAG_RE.exec(body)
  if (tagMatch) {
    const tagText = tagMatch[1]!.trim()
    const rest = stripLeadingTitle(body.slice(tagMatch[0].length), cleanTitle)
    body = /^Watchdog\s+偏离提醒$/i.test(tagText) ? rest : `【${tagText}】${rest}`
  } else {
    body = stripLeadingTitle(body, cleanTitle)
  }
  body = sanitizeReceiptPreservingCode(body, ws)
  const hasHint = raw.includes('快捷操作：')
  const hintKind = hasHint ? null : (isApproval ? 'approval' : (isQuestion ? 'question' : (isAutoPausedOrReconcile ? 'paused' : null)))
  return { text: body.trim(), hint: buildHintText(hintKind) }
}

function normalizeReceiptMarkdown(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n')
}

function transformOutsideCodeFences(text: string, fn: (prose: string) => string): string {
  const parts: string[] = []
  const fenceRe = new RegExp(CODE_FENCE_SPLIT_RE.source, 'g')
  let lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = fenceRe.exec(text)) !== null) {
    const lead = match[1] ?? ''
    const prose = text.slice(lastIndex, match.index + lead.length)
    if (prose) parts.push(fn(prose))
    parts.push(match[2]!)
    lastIndex = match.index + match[0].length
  }
  const tail = text.slice(lastIndex)
  if (tail) parts.push(fn(tail))
  return parts.join('')
}

function extractFooterAndDelivery(body: string): {
  readonly mainBody: string
  readonly footerInner: string
  readonly mergedBadge: string
  readonly unmergedBlock: string
} {
  let working = body.trim()
  let footerInner = ''
  const footerMatch = FOOTER_LINE_RE.exec(working)
  if (footerMatch) {
    footerInner = footerMatch[1]!.trim()
    working = working.slice(0, footerMatch.index).trimEnd()
  }
  let mergedBadge = ''
  let unmergedBlock = ''
  const lines = working.split('\n')
  const kept: string[] = []
  let inFence = false
  for (const line of lines) {
    const trimmed = line.trim()
    if (/^(```|~~~)/.test(trimmed)) {
      inFence = !inFence
      kept.push(line)
      continue
    }
    if (!inFence) {
      const dm = DELIVERY_LINE_RE.exec(line)
      if (dm) {
        const inner = dm[1]!.trim()
        const mm = MERGED_DELIVERY_RE.exec(inner)
        if (mm) {
          const verb = mm[1] ? '已自动变基快进合入' : '已快进合入'
          mergedBadge = `${verb} \`${mm[2]}\` · \`${mm[3]}\``
          continue
        }
        if (UNMERGED_DELIVERY_RE.test(inner)) {
          unmergedBlock = `> ⚠️ **待手动合入**：${inner}`
          continue
        }
      }
    }
    kept.push(line)
  }
  return {
    mainBody: normalizeReceiptMarkdown(kept.join('\n')).trim(),
    footerInner,
    mergedBadge,
    unmergedBlock,
  }
}

function splitLeadAndDetails(text: string): { readonly lead: string; readonly details: string } {
  const lines = text.split('\n')
  const leadLines: string[] = []
  let idx = 0
  while (idx < lines.length) {
    const line = lines[idx]!
    const trimmed = line.trim()
    if (!trimmed) {
      idx++
      break
    }
    if (/^(```|~~~)/.test(trimmed) || TABLE_ROW_RE.test(line) || HEADING_LINE_RE.test(line) || /^[-*]\s+/.test(trimmed) || /^\d+\.\s+/.test(trimmed)) {
      break
    }
    leadLines.push(line)
    idx++
  }
  return {
    lead: leadLines.join('\n').trim(),
    details: lines.slice(idx).join('\n').trim(),
  }
}

function normalizeDetailBullets(details: string): string {
  return transformOutsideCodeFences(details, prose => {
    let counter = 0
    return prose.split('\n').map(line => {
      if (TABLE_ROW_RE.test(line) || HEADING_LINE_RE.test(line)) {
        counter = 0
        return line
      }
      const m = TOP_BULLET_LABEL_RE.exec(line)
      if (m) {
        counter += 1
        return `${counter}. **${m[1]!.trim()}**${m[2]}${m[3]!.trim()}`
      }
      if (!line.trim()) counter = 0
      return line
    }).join('\n')
  })
}

function formatSingleOutboxItem(item: OutboxReceiptInputItem): string {
  const raw = String(item.text ?? '').trim()
  const ids = Array.isArray(item.ticketIds) && item.ticketIds.length > 0
    ? item.ticketIds.map(id => String(id))
    : (item.ticketId ? [String(item.ticketId)] : [])
  const cleanTitle = item.title ? String(item.title).trim() : ''
  const isApproval = /kind=approval\b|event_approval\b/i.test(raw)
  const isQuestion = /kind=question\b/i.test(raw)
  const stripped = stripMachineAttentionPrefix(raw)
  const tagMatch = NOTICE_TAG_RE.exec(stripped)
  const isNotice = Boolean(tagMatch) || /需人工核对/i.test(stripped)
  const tagText = tagMatch ? tagMatch[1]!.trim() : ''
  const formatted = formatReceiptBody(raw, cleanTitle, { ticketWorkspace: item.ticketWorkspace })
  const extracted = extractFooterAndDelivery(formatted.text)
  const footerLine = extracted.footerInner ? `_后台回执 · ${extracted.footerInner}_` : '_后台回执_'
  const hintBlock = formatted.hint
    ? `\n\n> ${formatted.hint.trim().replace(/^快捷操作[:：]/, '**快捷操作**：')}`
    : ''

  if (isApproval || isQuestion) {
    const heading = `### ${isApproval ? '待你审批' : '待你确认'}${cleanTitle ? ` · ${cleanTitle}` : ''}`
    return [heading, extracted.mainBody, hintBlock.trim(), footerLine].filter(Boolean).join('\n\n')
  }

  if (isNotice && tagText && !/^Watchdog\s+偏离提醒$/i.test(tagText)) {
    let withoutTag = extracted.mainBody.replace(new RegExp(`^【${escapeRegExp(tagText)}】\\s*`), '').trim()
    let displayTitle = cleanTitle
    if (!displayTitle) {
      const quoted = /^「([^」\n]+)」\s*[:：]\s*/.exec(withoutTag)
      if (quoted) {
        displayTitle = quoted[1]!.trim()
        withoutTag = withoutTag.slice(quoted[0].length).trim()
      }
    }
    const [firstLine = '', ...restLines] = withoutTag.split('\n')
    const reasonBlock = firstLine ? `**${firstLine.trim()}**` : ''
    const restText = restLines.join('\n').trim()
    const heading = `### 【${tagText}】${displayTitle || '状态提醒'}`
    return [heading, reasonBlock, restText, hintBlock.trim(), footerLine].filter(Boolean).join('\n\n')
  }

  if (isNotice) {
    const heading = `### ${cleanTitle || '状态提醒'}`
    return [heading, extracted.mainBody, hintBlock.trim(), footerLine].filter(Boolean).join('\n\n')
  }

  // 常规完工回执（只读或写工单）
  const titleLabel = cleanTitle || (ids.length > 0 ? `[${ids.join(', ')}]` : '')
  const { lead, details } = splitLeadAndDetails(extracted.mainBody)
  const badgeSuffix = extracted.mergedBadge ? `（${extracted.mergedBadge}）` : ''
  const headLine = titleLabel
    ? (lead ? `**${titleLabel}**${badgeSuffix} — ${lead}` : `**${titleLabel}**${badgeSuffix}`)
    : (lead ? `${lead}${badgeSuffix}` : (badgeSuffix ? `**已完成**${badgeSuffix}` : ''))
  const sections: string[] = []
  if (headLine) sections.push(headLine)
  if (extracted.unmergedBlock) sections.push(extracted.unmergedBlock)
  if (details) {
    const normalizedDetails = normalizeDetailBullets(details)
    const hasHeading = HEADING_LINE_RE.test(normalizedDetails)
    const hasRichDetails = hasHeading
      || /(?:^|\n)(?:[-*]\s+|\d+\.\s+|\s*\|.*\|\s*|```|~~~)/.test(normalizedDetails)
      || normalizedDetails.includes('\n\n')
    if (hasRichDetails) {
      sections.push('---')
      sections.push(hasHeading ? normalizedDetails : `### 要点明细\n\n${normalizedDetails}`)
    } else {
      sections.push(normalizedDetails)
    }
  }
  if (hintBlock.trim()) sections.push(hintBlock.trim())
  sections.push(footerLine)
  return sections.join('\n\n')
}

export function rewriteReportWorktreeLinks(rawText: string, ticketWorkspace?: unknown): string {
  if (!rawText || (!rawText.includes('/worktrees/') && !rawText.includes('file://'))) {
    return rawText
  }
  const ws = resolveCanonicalWorkspace(ticketWorkspace)
  return transformOutsideCodeFences(rawText.replace(/\r\n/g, '\n'), prose => {
    const protectedTokens: string[] = []
    return prose.split('\n').map(line => {
      if (TABLE_ROW_RE.test(line)) return line
      const rewritten = rewriteFileLinksInLine(line, ws, protectedTokens)
      const cleaned = rewritten.replace(WORKTREE_ABS_PATH_RE, '')
      return cleaned.replace(/\u0000L(\d+)\u0000/g, (_m, idx: string) => protectedTokens[Number(idx)] ?? '')
    }).join('\n')
  })
}

export function formatOutboxReceiptMarkdown(items: readonly OutboxReceiptInputItem[]): string {
  if (!items.length) return ''
  return items.map(formatSingleOutboxItem).join('\n\n---\n\n')
}

export function formatGateFailureAlertText(input: {
  readonly title?: string | null
  readonly ticketId: string
  readonly missing: readonly string[]
  readonly reportSummary?: string | null
}): string {
  const missingText = input.missing.map(s => s.trim()).filter(Boolean).join('；') || '验收门禁未通过'
  const header = `[验收未通过] ${input.title ? `「${input.title}」` : input.ticketId}: ${missingText}`
  const cleaned = normalizeReceiptMarkdown(String(input.reportSummary ?? '')).trim()
  if (!cleaned || cleaned === missingText || missingText.includes(cleaned) || cleaned === '执行方自行报告结果待回修') {
    return header
  }
  const detail = cleaned.length > 360 ? `${cleaned.slice(0, 360).trimEnd()}…` : cleaned
  return `${header}\n${detail}`
}

export interface FastControlCandidate {
  readonly id: string
  readonly title?: string | null
  readonly status: string
  readonly foregroundRevision?: number
}

function stripOuterQuotes(raw: string): string {
  const t = raw.trim()
  if (t.length >= 2) {
    const first = t[0]!
    const last = t[t.length - 1]!
    if ((first === '「' && last === '」') || (first === '"' && last === '"') || (first === "'" && last === "'") || (first === '“' && last === '”')) {
      return t.slice(1, -1).trim()
    }
  }
  return t
}

export function resolveFastControlTarget(
  trimmedInput: string,
  activeTickets: readonly FastControlCandidate[],
): { readonly action: 'pause' | 'resume' | 'cancel'; readonly target: FastControlCandidate } | null {
  const cleaned = trimmedInput.trim().replace(/[。！!.？?\s]+$/g, '')
  const mapAction = (verb: string): 'pause' | 'resume' | 'cancel' =>
    verb === '暂停' ? 'pause' : ((verb === '恢复' || verb === '恢复重试' || verb === '重试' || verb === '继续') ? 'resume' : 'cancel')
  const filterByAction = (action: 'pause' | 'resume' | 'cancel') => activeTickets.filter(t => {
    if (action === 'pause') return t.status === 'running' || t.status === 'launching' || t.status === 'queued'
    if (action === 'resume') return t.status === 'paused' || t.status === 'failed' || t.status === 'needs_reconcile'
    return !['completed', 'cancelled', 'failed'].includes(t.status)
  })
  const shortMatch = FAST_CONTROL_SHORT_RE.exec(cleaned)
  if (shortMatch) {
    const action = mapAction(shortMatch[1]!)
    const eligible = filterByAction(action)
    return eligible.length === 1 ? { action, target: eligible[0]! } : null
  }
  const titledMatch = FAST_CONTROL_TITLED_RE.exec(cleaned)
  if (!titledMatch) return null
  const rawArg = titledMatch[2]!.trim()
  if (/^T-\d+\b/i.test(rawArg)) return null
  const norm = (s: string) => stripOuterQuotes(s).replace(/\s+/g, ' ').toLowerCase()
  const strippedSuffix = stripOuterQuotes(rawArg.replace(/\s*(?:任务|工单)$/g, '').trim())
  const needles = new Set([norm(rawArg), norm(strippedSuffix)].filter(Boolean))
  if (needles.size === 0) return null
  const action = mapAction(titledMatch[1]!)
  const matched = filterByAction(action).filter(t => t.title && needles.has(norm(t.title)))
  return matched.length === 1 ? { action, target: matched[0]! } : null
}

export function normalizeErrorSignature(raw: string): string {
  const stripped = raw.replace(WRAPPER_HEADER_RE, '')
  const anchor = FATAL_ERROR_ANCHOR_RE.exec(stripped) ?? GENERIC_ERROR_ANCHOR_RE.exec(stripped)
  const focused = anchor
    ? stripped.slice(Math.max(0, anchor.index - 40), anchor.index + 160)
    : stripped
  return focused
    .replace(/\b[0-9a-f]{8,}\b/gi, '<hex>')
    .replace(/\b\d+(?:\.\d+)?(ms|s|m|h|k|tokens?|tok|%)?\b/gi, (_m, unit?: string) => (unit ? `<n>${unit}` : '<n>'))
    .replace(/\/[^\s"')]+/g, '<path>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140)
}
