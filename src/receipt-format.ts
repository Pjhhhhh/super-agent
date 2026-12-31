const MACHINE_ATTENTION_PREFIX_RE = /^\[\s*T-\d+\s*\|\s*(?:kind=(?:approval|question)\s*\|\s*gen=\d+\s*\||event_approval\s*\|)\s*ws=[^\]]+\]\s*/i
const NOTICE_TAG_RE = /^\[(Watchdog\s+(?:异常自动暂停|偏离提醒|恢复更新|安全自动恢复|安全恢复已达上限)(?:\s*\([^)]*\))?|预算熔断自动暂停|预算提醒|验收未通过|事件需重评授权)\]\s*/i
const WORKTREE_ABS_PATH_RE = /(?:工作树\s+)?\/[^\s\n`"'()（），。；]*?\/worktrees\/[0-9a-f]{8}\/[A-Za-z0-9._-]+(?:-g\d+)?\s*|工作树\s+\/[^\n]*?\/worktrees\/[^\s\n]+\s*/gi
const PAREN_INTERNAL_TICKET_ID_RE = /[ \t]*(?:\(\s*(?:工单\s*)?`?T-\d+`?\s*\)|（\s*(?:工单\s*)?`?T-\d+`?\s*）)/gi
const REPORT_DRAFT_READ_HINT_RE = /，?可通过\s*`?sa_read\s+report-draft:T-\d+`?\s*分页查看全文/gi
const STANDALONE_INTERNAL_TICKET_ID_RE = /(?<![/\w`-])(?:工单\s*)?(?:`T-\d+`|T-\d+)(?![/\w`-])/gi
const FAST_CONTROL_SHORT_RE = /^(暂停|取消|停止|恢复重试|恢复|重试|继续)(?:当前|刚才的?|这个)?(?:任务|工单)?$/i
const FAST_CONTROL_TITLED_RE = /^(暂停|取消|停止|恢复重试|恢复|重试|继续)\s+([\s\S]+?)$/i
const WRAPPER_HEADER_RE = /^(?:Created At:[^\n]*\n)?(?:Completed At:[^\n]*\n)?(?:Command exited with code \d+\.\s*)?(?:Command output:\s*)?/i
const FATAL_ERROR_ANCHOR_RE = /(?:Command failed to run:|Encountered error in step execution:|failed to create PTY|operation not permitted|\bEPERM\b|sandbox-exec:[^\n]*deny|Failed to create socket directory)/i
const GENERIC_ERROR_ANCHOR_RE = /(?:Error:|ERR_|FAIL\b)/i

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

function sanitizeProseSegment(text: string): string {
  return text
    .replace(REPORT_DRAFT_READ_HINT_RE, '，可在侧栏面板查看或回复「查看报告草稿」')
    .replace(WORKTREE_ABS_PATH_RE, '')
    .replace(PAREN_INTERNAL_TICKET_ID_RE, '')
    .replace(/^(?:工单\s*)?(?:`T-\d+`|T-\d+)(?![/\w`-])[ \t]*/gim, '')
    .replace(STANDALONE_INTERNAL_TICKET_ID_RE, '')
    .replace(/([^\n ]) {2,}(?=[^\n |])/g, '$1 ')
}

function sanitizeReceiptPreservingCode(text: string): string {
  const normalized = text.replace(/\r\n/g, '\n')
  const parts: string[] = []
  const fenceRe = /(^|\n)(```[^\n]*\n[\s\S]*?\n```|~~~[^\n]*\n[\s\S]*?\n~~~)(?=\n|$)/g
  let lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = fenceRe.exec(normalized)) !== null) {
    const lead = match[1] ?? ''
    const prose = normalized.slice(lastIndex, match.index + lead.length)
    if (prose) parts.push(sanitizeProseSegment(prose))
    parts.push(match[2]!)
    lastIndex = match.index + match[0].length
  }
  const tail = normalized.slice(lastIndex)
  if (tail) parts.push(sanitizeProseSegment(tail))
  return normalizeReceiptMarkdown(parts.join(''))
}

export function formatReceiptBody(rawText: unknown, title?: string | null): {
  readonly text: string
  readonly hint: string
} {
  const cleanTitle = (title ?? '').trim()
  const raw = String(rawText ?? '').trim()
  const isApproval = /kind=approval\b|event_approval\b/i.test(raw)
  const isQuestion = /kind=question\b/i.test(raw)
  const isAutoPausedOrReconcile = /Watchdog\s+异常自动暂停|预算熔断自动暂停|需人工核对/i.test(raw)
  let body = stripMachineAttentionPrefix(raw)
  const tagMatch = NOTICE_TAG_RE.exec(body)
  if (tagMatch) {
    const tagText = tagMatch[1]!.trim()
    const rest = stripLeadingTitle(body.slice(tagMatch[0].length), cleanTitle)
    body = /^Watchdog\s+偏离提醒$/i.test(tagText) ? rest : `【${tagText}】${rest}`
  } else {
    body = stripLeadingTitle(body, cleanTitle)
  }
  body = sanitizeReceiptPreservingCode(body)
  const hasHint = raw.includes('快捷操作：')
  const hint = hasHint
    ? ''
    : isApproval
      ? '\n\n快捷操作：直接回复「批准。」或「拒绝。」，或在侧栏 Super Agent 面板一键审批。'
      : isQuestion
        ? '\n\n快捷操作：直接回复你的选择或意见，或在侧栏 Super Agent 面板作答。'
        : isAutoPausedOrReconcile
          ? '\n\n快捷操作：直接回复「恢复」重试、「取消」释放现场，或在侧栏 Super Agent 面板操作。'
          : ''
  return { text: body.trim(), hint }
}

function normalizeReceiptMarkdown(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n')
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
