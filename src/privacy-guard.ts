/** @author Pjh 隐私与凭据防泄漏守卫：检测并脱敏日志、提示词、记忆、Outbox、草稿与 A2A 中的敏感令牌。 */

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

/** 扫描并脱敏文本中的敏感凭据或合成 canary 标记。 */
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

/** 在写入长期记忆、A2A 或对外草稿前强拦截明显凭据/令牌。 */
export function assertNoSecrets(input: string, label: string, extraPatterns: readonly string[] = []): void {
  const result = scanAndRedactSecrets(input, extraPatterns)
  if (result.hasSecret) {
    throw new Error(`${label} 检测到敏感凭据或令牌（共 ${result.matchCount} 处），已阻止写入`)
  }
}
