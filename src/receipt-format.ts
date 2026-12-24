const MACHINE_ATTENTION_PREFIX_RE = /^\[\s*T-\d+\s*\|\s*(?:kind=(?:approval|question)\s*\|\s*gen=\d+\s*\||event_approval\s*\|)\s*ws=[^\]]+\]\s*/i
const NOTICE_TAG_RE = /^\[(Watchdog\s+(?:异常自动暂停|偏离提醒|恢复更新|安全自动恢复|安全恢复已达上限)(?:\s*\([^)]*\))?|预算熔断自动暂停|预算提醒|验收未通过|事件需重评授权)\]\s*/i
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
