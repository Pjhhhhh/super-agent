/** @author Pjh */

const SECRET_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\bghp_[A-Za-z0-9]{20,}\b/g,
  /\bglpat-[A-Za-z0-9_-]{16,}\b/g,
  /\b(?:Bearer|token)\s+[A-Za-z0-9._-]{20,}\b/gi,
  /\bSA_CANARY_SECRET_[A-Za-z0-9_-]+\b/g,
]

export interface SecretScanResult {
  readonly hasSecret: boolean
  readonly matchCount: number
  readonly redacted: string
}

export function scanAndRedactSecrets(input: string, extraPatterns: readonly string[] = []): SecretScanResult {
  let redacted = input
  let matchCount = 0
  for (const pattern of SECRET_PATTERNS) {
    const regex = new RegExp(pattern.source, pattern.flags)
    redacted = redacted.replace(regex, () => {
      matchCount++
      return '[REDACTED_SECRET]'
    })
  }
  for (const literal of extraPatterns) {
    if (!literal || literal.length < 6) continue
    let idx = redacted.indexOf(literal)
    while (idx >= 0) {
      matchCount++
      redacted = redacted.slice(0, idx) + '[REDACTED_SECRET]' + redacted.slice(idx + literal.length)
      idx = redacted.indexOf(literal, idx + '[REDACTED_SECRET]'.length)
    }
  }
  return { hasSecret: matchCount > 0, matchCount, redacted }
}

export function assertNoSecrets(input: string, label: string, extraPatterns: readonly string[] = []): void {
  const result = scanAndRedactSecrets(input, extraPatterns)
  if (result.hasSecret) {
    throw new Error(`${label} 检测到敏感凭据或令牌（共 ${result.matchCount} 处），已阻止写入`)
  }
}

const INLINE_SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi,
  /\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/gi,
  /(?:"|')?\b(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?key|token)\b(?:"|')?\s*[:=]\s*(?:"[^"]*"|'[^']*'|\S+)/gi,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
]

function redactDisplayText(input: string): string {
  let text = scanAndRedactSecrets(input).redacted
  for (const pattern of INLINE_SECRET_PATTERNS) {
    const regex = new RegExp(pattern.source, pattern.flags)
    text = text.replace(regex, '[REDACTED_SECRET]')
  }
  return text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ')
}

function collapseSpaces(input: string): string {
  return input.replace(/\s+/g, ' ').trim()
}

function truncateUnicode(input: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  const chars = Array.from(input)
  if (chars.length <= maxChars) return input
  if (maxChars === 1) return '…'
  return `${chars.slice(0, maxChars - 1).join('')}…`
}

export function sanitizeCompactSummary(input: string, maxChars = 160): string {
  const cleaned = collapseSpaces(redactDisplayText(input))
  if (!cleaned) return ''
  return truncateUnicode(cleaned, maxChars)
}

export function normalizeWorkTitle(rawTitle: string | undefined, fallbackText?: string): string {
  const explicitRaw = typeof rawTitle === 'string' ? rawTitle : ''
  const explicitCleaned = explicitRaw ? collapseSpaces(redactDisplayText(explicitRaw)) : ''
  if (explicitCleaned) {
    const chars = Array.from(explicitCleaned)
    if (chars.length <= 80) return explicitCleaned
    const firstClause = explicitCleaned.split(/[。！？；;\n]/)[0]?.trim() ?? ''
    const clauseLen = Array.from(firstClause).length
    if (clauseLen >= 10 && clauseLen <= 80) return firstClause
    return truncateUnicode(explicitCleaned, 80)
  }
  const fallbackRaw = typeof fallbackText === 'string' ? fallbackText : ''
  if (!fallbackRaw.trim()) return ''
  const redacted = redactDisplayText(fallbackRaw)
  const firstLine = redacted.split(/\r?\n/).map(line => line.trim()).find(Boolean) ?? ''
  const stripped = firstLine.replace(/^(?:请帮我|请你|请|帮我|帮忙|麻烦帮我|麻烦)\s*/, '')
  const clause = stripped.split(/[。！？；;]/)[0]?.trim() ?? stripped
  const normalized = collapseSpaces(clause || stripped || firstLine)
  if (!normalized) return ''
  return truncateUnicode(normalized, 48)
}
