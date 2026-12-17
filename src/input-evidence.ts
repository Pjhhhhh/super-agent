import type { WorkerHandle, WorkerInput } from './contracts.ts'

export type InputHistoryVerdict = 'found' | 'missing' | 'unknown'

export type WorkerInputIdentityMatch = 'match' | 'incomplete' | 'none'

export type WorkerInputIdentityDetail = 'match' | 'legacy_ambiguous' | 'corrupted' | 'none'

export interface WorkerInputIdentityOptions {
  readonly frameDelimiters?: readonly ('\n\n' | '\n')[]
}

export interface HostHistoryEvidence {
  readonly blocks: readonly string[]
  readonly frameDelimiters: readonly ('\n\n' | '\n')[]
  readonly truncated?: boolean
  readonly corruptedLines?: number
  readonly historyMtimeMs?: number
}

const SA_INPUT_PREFIX = '[sa-input'
const ANCHORED_ENVELOPE_RE = /^\[sa-input\s+([^\n\]]+)\]\n\[(follow|event|note|attention_reply)(?:[ \t]+requirementsVersion=\d+)?(?:[ \t]+[^\n\]]*)?\] /
const LINE2_ENVELOPE_RE = /^\[(follow|event|note|attention_reply)(?:[ \t]+requirementsVersion=\d+)?(?:[ \t]+[^\n\]]*)?\] /
const DEFAULT_FRAME_DELIMITERS: readonly ('\n\n' | '\n')[] = ['\n\n', '\n']
const TAIL_SA_INPUT_RE = /\[sa-input(?=$|[\s\]])/g

interface PartialField {
  readonly key: string
  readonly prefix: string
  readonly hadReplacementChar: boolean
}

interface ParsedSaInputHeader {
  readonly closed: boolean
  readonly fields: Readonly<Record<string, string>>
  readonly partialField: PartialField | null
  readonly partialBareToken: string | null
  readonly len: { readonly kind: 'absent' } | { readonly kind: 'invalid' } | { readonly kind: 'valid'; readonly value: number }
  readonly duplicateIdentity: boolean
}

interface ParsedTagEntry {
  readonly fields: Readonly<Record<string, string>>
  readonly lenVerified: boolean
  readonly rawBody: string
  readonly truncatedEnd: boolean
}

interface TruncatedStreamScope {
  readonly assignment?: string
  readonly assignmentPrefix?: string
  readonly assignmentHadReplacement?: boolean
  readonly gen?: number
  readonly genPrefix?: string
  readonly genHadReplacement?: boolean
}

interface ParsedEnvelopeBlocks {
  readonly tags: readonly ParsedTagEntry[]
  readonly corruptedClues: readonly ParsedSaInputHeader[]
  readonly legacyTailClues: readonly ParsedSaInputHeader[]
  readonly truncatedStreamScopes: readonly TruncatedStreamScope[]
}

interface BlockInspection {
  readonly detail: WorkerInputIdentityDetail
  readonly explicitCorrupted: boolean
  readonly lenVerifiedMatch: boolean
}

function isPartialSaInputPrefix(text: string): boolean {
  if (!text) return false
  const cleaned = text.replace(/\uFFFD+$/, '')
  if (!cleaned) return text.includes('\uFFFD')
  return cleaned.length < SA_INPUT_PREFIX.length && SA_INPUT_PREFIX.startsWith(cleaned)
}

function endsWithLoneHighSurrogate(text: string): boolean {
  if (!text) return false
  const code = text.charCodeAt(text.length - 1)
  return code >= 0xd800 && code <= 0xdbff
}

function hasTruncatedUtfTail(text: string): boolean {
  return text.endsWith('\uFFFD') || endsWithLoneHighSurrogate(text)
}

function parseSafeNonNegativeInt(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null
  const num = Number(raw)
  return Number.isSafeInteger(num) ? num : null
}

function parseSaInputHeaderRaw(rawParams: string, closed: boolean): ParsedSaInputHeader {
  const fields: Record<string, string> = {}
  let lenCount = 0
  let lenValue: number | null = null
  let lenInvalid = false
  let duplicateIdentity = false
  let partialField: PartialField | null = null
  let partialBareToken: string | null = null

  const endsWithWs = /\s$/.test(rawParams)
  const tokens = rawParams.trim().split(/\s+/).filter(Boolean)
  if (!closed && !endsWithWs && tokens.length > 0) {
    const lastToken = tokens.pop()!
    const hadReplacementChar = lastToken.includes('\uFFFD')
    const cleanLast = lastToken.replace(/\uFFFD+$/, '')
    const eq = cleanLast.indexOf('=')
    if (eq > 0) {
      const key = cleanLast.slice(0, eq).trim()
      const prefix = cleanLast.slice(eq + 1)
      if (key) {
        partialField = { key, prefix, hadReplacementChar }
      }
    } else if (cleanLast) {
      partialBareToken = cleanLast
    }
  }

  for (const token of tokens) {
    if (token === 'len') {
      lenCount += 1
      lenInvalid = true
      continue
    }
    if (token.startsWith('len=')) {
      lenCount += 1
      const numVal = parseSafeNonNegativeInt(token.slice(4))
      if (numVal === null) lenInvalid = true
      else lenValue = numVal
      continue
    }
    const eq = token.indexOf('=')
    if (eq <= 0) continue
    const k = token.slice(0, eq).trim()
    const v = token.slice(eq + 1).trim()
    if (!k || !v) continue
    if ((k === 'id' || k === 'attempt' || k === 'assignment' || k === 'gen') && k in fields) {
      duplicateIdentity = true
    }
    fields[k] = v
  }

  if (partialField && (partialField.key === 'id' || partialField.key === 'attempt' || partialField.key === 'assignment' || partialField.key === 'gen') && partialField.key in fields) {
    duplicateIdentity = true
  }

  const len = !closed
    ? { kind: 'invalid' as const }
    : lenCount === 0
      ? { kind: 'absent' as const }
      : (lenCount > 1 || lenInvalid || lenValue === null)
        ? { kind: 'invalid' as const }
        : { kind: 'valid' as const, value: lenValue }

  return { closed, fields, partialField, partialBareToken, len, duplicateIdentity }
}

function scopeFromHeader(
  header?: ParsedSaInputHeader | null,
  fallback?: ParsedSaInputHeader | null,
): TruncatedStreamScope {
  const src = header ?? fallback
  if (!src) return {}
  let assignment = src.fields.assignment || undefined
  let assignmentPrefix: string | undefined
  let assignmentHadReplacement: boolean | undefined
  if (!assignment) {
    if (src.partialField?.key === 'assignment') {
      assignmentPrefix = src.partialField.prefix
      assignmentHadReplacement = src.partialField.hadReplacementChar
    } else if (fallback?.fields.assignment) {
      assignment = fallback.fields.assignment
    }
  }
  const parsedGen = src.fields.gen !== undefined ? parseSafeNonNegativeInt(src.fields.gen) : null
  let gen = parsedGen !== null ? parsedGen : undefined
  let genPrefix: string | undefined
  let genHadReplacement: boolean | undefined
  if (gen === undefined) {
    if (src.partialField?.key === 'gen') {
      genPrefix = src.partialField.prefix
      genHadReplacement = src.partialField.hadReplacementChar
    } else if (fallback?.fields.gen !== undefined) {
      const fbGen = parseSafeNonNegativeInt(fallback.fields.gen)
      if (fbGen !== null) gen = fbGen
    }
  }
  return {
    ...(assignment !== undefined ? { assignment } : {}),
    ...(assignmentPrefix !== undefined ? { assignmentPrefix } : {}),
    ...(assignmentHadReplacement ? { assignmentHadReplacement } : {}),
    ...(gen !== undefined ? { gen } : {}),
    ...(genPrefix !== undefined ? { genPrefix } : {}),
    ...(genHadReplacement ? { genHadReplacement } : {}),
  }
}

function isStrictPrefixOfDelimitedHeader(
  tail: string,
  frameDelimiters: readonly ('\n\n' | '\n')[],
): boolean {
  if (!tail) return false
  for (const delim of frameDelimiters) {
    const target = `${delim}${SA_INPUT_PREFIX}`
    if (tail.length < target.length && target.startsWith(tail)) {
      return true
    }
  }
  return false
}

function hasTrailingTruncatedFrameBoundary(
  segment: string,
  frameDelimiters: readonly ('\n\n' | '\n')[],
): boolean {
  if (!segment) return false
  const candidates = new Set<string>()
  for (const delim of frameDelimiters) {
    const target = `${delim}${SA_INPUT_PREFIX}`
    for (let len = 1; len < target.length; len += 1) {
      candidates.add(target.slice(0, len))
    }
  }
  const singleTarget = `\n${SA_INPUT_PREFIX}`
  for (let len = 2; len < singleTarget.length; len += 1) {
    candidates.add(singleTarget.slice(0, len))
  }
  for (const suffix of candidates) {
    if (segment.endsWith(suffix)) return true
  }
  return false
}

function collectConservativeTailClues(
  text: string,
  fromOffset: number,
  targetClues: ParsedSaInputHeader[],
  corruptedClues: ParsedSaInputHeader[],
  truncatedStreamScopes: TruncatedStreamScope[],
  parentHeader: ParsedSaInputHeader | null,
  frameDelimiters: readonly ('\n\n' | '\n')[],
): void {
  const start = Math.max(0, fromOffset)
  const re = new RegExp(TAIL_SA_INPUT_RE.source, 'g')
  re.lastIndex = start
  while (true) {
    const m = re.exec(text)
    if (!m) break
    const lineEnd = text.indexOf('\n', m.index)
    const headerLine = lineEnd >= 0 ? text.slice(m.index, lineEnd) : text.slice(m.index)
    const closeBracket = headerLine.indexOf(']')
    const closed = closeBracket >= 0
    const paramSlice = closed
      ? headerLine.slice(SA_INPUT_PREFIX.length, closeBracket)
      : headerLine.slice(SA_INPUT_PREFIX.length)
    const parsed = parseSaInputHeaderRaw(paramSlice, closed)
    if (!closed) {
      corruptedClues.push(parsed)
      truncatedStreamScopes.push(scopeFromHeader(parsed, parentHeader))
      continue
    }
    if (!parsed.fields.id) {
      corruptedClues.push(parsed)
      continue
    }
    const afterLine1 = lineEnd >= 0 ? text.slice(lineEnd + 1) : ''
    const line2Match = lineEnd >= 0 ? LINE2_ENVELOPE_RE.exec(afterLine1) : null
    if (!line2Match) {
      corruptedClues.push(parsed)
      const hasFurtherNewline = lineEnd >= 0 && afterLine1.includes('\n')
      if (!hasFurtherNewline) {
        truncatedStreamScopes.push(scopeFromHeader(parsed, parentHeader))
      }
      continue
    }
    if (parsed.len.kind === 'valid') {
      const tailBodyStart = lineEnd + 1 + line2Match[0].length
      if (tailBodyStart + parsed.len.value > text.length) {
        corruptedClues.push(parsed)
        truncatedStreamScopes.push(scopeFromHeader(parsed, parentHeader))
        continue
      }
    }
    targetClues.push(parsed)
  }

  const tailSlice = text.slice(start)
  if (hasTruncatedUtfTail(tailSlice) || hasTrailingTruncatedFrameBoundary(tailSlice, frameDelimiters)) {
    truncatedStreamScopes.push(scopeFromHeader(parentHeader))
  }
}

function parseAnchoredEnvelopeBlocks(
  text: string,
  frameDelimiters: readonly ('\n\n' | '\n')[] = DEFAULT_FRAME_DELIMITERS,
): ParsedEnvelopeBlocks {
  if (!text.startsWith(SA_INPUT_PREFIX)) {
    if (isPartialSaInputPrefix(text)) {
      return {
        tags: [],
        corruptedClues: [],
        legacyTailClues: [],
        truncatedStreamScopes: [{}],
      }
    }
    return {
      tags: [],
      corruptedClues: [],
      legacyTailClues: [],
      truncatedStreamScopes: [],
    }
  }

  const tags: ParsedTagEntry[] = []
  const corruptedClues: ParsedSaInputHeader[] = []
  const legacyTailClues: ParsedSaInputHeader[] = []
  const truncatedStreamScopes: TruncatedStreamScope[] = []
  let pos = 0
  let batchHeader: ParsedSaInputHeader | null = null

  while (pos >= 0 && pos < text.length) {
    const slice = text.slice(pos)
    const match = ANCHORED_ENVELOPE_RE.exec(slice)
    if (match) {
      const header = parseSaInputHeaderRaw(match[1]!, true)
      if (!batchHeader && header.fields.assignment) batchHeader = header
      const bodyStart = pos + match[0].length
      if (header.len.kind === 'valid' && !header.duplicateIdentity) {
        const nextPos = bodyStart + header.len.value
        if (nextPos > text.length) {
          corruptedClues.push(header)
          truncatedStreamScopes.push(scopeFromHeader(header, batchHeader))
          collectConservativeTailClues(
            text,
            bodyStart,
            corruptedClues,
            corruptedClues,
            truncatedStreamScopes,
            header,
            frameDelimiters,
          )
          break
        }
        if (nextPos === text.length) {
          const rawBody = text.slice(bodyStart, nextPos)
          const truncatedEnd = hasTruncatedUtfTail(rawBody)
          if (header.fields.id) {
            tags.push({ fields: header.fields, lenVerified: true, rawBody, truncatedEnd })
          } else {
            corruptedClues.push(header)
          }
          if (truncatedEnd) {
            truncatedStreamScopes.push(scopeFromHeader(header, batchHeader))
          }
          break
        }
        const matchedDelim = frameDelimiters.find(
          delim => text.startsWith(delim, nextPos) && text.startsWith(SA_INPUT_PREFIX, nextPos + delim.length),
        )
        if (matchedDelim) {
          const rawBody = text.slice(bodyStart, nextPos)
          if (header.fields.id) {
            tags.push({ fields: header.fields, lenVerified: true, rawBody, truncatedEnd: false })
          } else {
            corruptedClues.push(header)
          }
          pos = nextPos + matchedDelim.length
          continue
        }
        const tail = text.slice(nextPos)
        if (isStrictPrefixOfDelimitedHeader(tail, frameDelimiters)) {
          const rawBody = text.slice(bodyStart, nextPos)
          if (header.fields.id) {
            tags.push({ fields: header.fields, lenVerified: true, rawBody, truncatedEnd: false })
          } else {
            corruptedClues.push(header)
          }
          truncatedStreamScopes.push(scopeFromHeader(header, batchHeader))
          break
        }
        corruptedClues.push(header)
        collectConservativeTailClues(
          text,
          bodyStart,
          corruptedClues,
          corruptedClues,
          truncatedStreamScopes,
          header,
          frameDelimiters,
        )
        break
      }
      if (header.len.kind === 'invalid' || header.duplicateIdentity) {
        corruptedClues.push(header)
        collectConservativeTailClues(
          text,
          bodyStart,
          corruptedClues,
          corruptedClues,
          truncatedStreamScopes,
          header,
          frameDelimiters,
        )
        break
      }
      const rawBody = text.slice(bodyStart)
      const truncatedEnd = hasTruncatedUtfTail(rawBody)
      if (header.fields.id) {
        tags.push({ fields: header.fields, lenVerified: false, rawBody, truncatedEnd })
      } else {
        corruptedClues.push(header)
      }
      if (truncatedEnd) {
        truncatedStreamScopes.push(scopeFromHeader(header, batchHeader))
      }
      collectConservativeTailClues(
        text,
        bodyStart,
        legacyTailClues,
        corruptedClues,
        truncatedStreamScopes,
        header,
        frameDelimiters,
      )
      break
    }

    const lineEnd = text.indexOf('\n', pos)
    const firstLine = lineEnd >= 0 ? text.slice(pos, lineEnd) : slice
    const closeBracket = firstLine.indexOf(']')
    const closed = closeBracket >= 0
    const paramSlice = closed
      ? firstLine.slice(SA_INPUT_PREFIX.length, closeBracket)
      : firstLine.slice(SA_INPUT_PREFIX.length)
    const header = parseSaInputHeaderRaw(paramSlice, closed)
    corruptedClues.push(header)
    if (!closed || lineEnd < 0 || !text.slice(lineEnd + 1).includes('\n')) {
      truncatedStreamScopes.push(scopeFromHeader(header, batchHeader))
    }
    if (lineEnd >= 0) {
      collectConservativeTailClues(
        text,
        lineEnd + 1,
        corruptedClues,
        corruptedClues,
        truncatedStreamScopes,
        header,
        frameDelimiters,
      )
    }
    break
  }

  return { tags, corruptedClues, legacyTailClues, truncatedStreamScopes }
}

export function formatWorkerInputEnvelope(
  item: WorkerInput,
  handle?: Pick<WorkerHandle, 'assignmentId' | 'generation'>,
): string {
  const assignmentId = item.assignmentId ?? handle?.assignmentId ?? ''
  const generation = item.generation ?? handle?.generation
  const metaParts = [
    `id=${item.id}`,
    `attempt=${item.attemptId}`,
    `len=${item.text.length}`,
    ...(assignmentId ? [`assignment=${assignmentId}`] : []),
    ...(generation !== undefined ? [`gen=${generation}`] : []),
  ]
  const versionTag = item.requirementsVersion !== undefined ? ` requirementsVersion=${item.requirementsVersion}` : ''
  return `${SA_INPUT_PREFIX} ${metaParts.join(' ')}]\n[${item.kind}${versionTag} ${item.ref}] ${item.text}`
}

export function extractWorkerInputTags(text: string): ReadonlyArray<Readonly<Record<string, string>>> {
  return parseAnchoredEnvelopeBlocks(text).tags.map(t => t.fields)
}

function isSameAssignmentAndGeneration(
  tag: Readonly<Record<string, string>>,
  expectedAssignment: string | undefined,
  expectedGen: number | undefined,
): 'match' | 'mismatch' | 'incomplete' {
  const hasValidAssignment = typeof tag.assignment === 'string' && tag.assignment.length > 0 && !tag.assignment.includes('\uFFFD')
  const parsedGen = typeof tag.gen === 'string' ? parseSafeNonNegativeInt(tag.gen) : null
  const hasValidGen = parsedGen !== null
  if (hasValidAssignment && expectedAssignment && tag.assignment !== expectedAssignment) return 'mismatch'
  if (hasValidGen && expectedGen !== undefined && parsedGen !== expectedGen) return 'mismatch'
  if (!hasValidAssignment || !hasValidGen) return 'incomplete'
  return 'match'
}

function prefixCompatible(
  actual: string,
  prefix: string,
  hadReplacementChar: boolean | undefined,
): boolean {
  if (!actual.startsWith(prefix)) return false
  if (hadReplacementChar && actual === prefix) return false
  return true
}

function headerClueMatchKind(
  clue: ParsedSaInputHeader,
  input: WorkerInput,
  expectedAssignment: string | undefined,
  expectedGen: number | undefined,
): 'none' | 'explicit' | 'possible' {
  if (clue.fields.assignment) {
    if (expectedAssignment && clue.fields.assignment !== expectedAssignment) return 'none'
  } else if (clue.partialField?.key === 'assignment') {
    if (expectedAssignment && !prefixCompatible(expectedAssignment, clue.partialField.prefix, clue.partialField.hadReplacementChar)) {
      return 'none'
    }
  }

  if (clue.fields.gen !== undefined) {
    const parsedGen = parseSafeNonNegativeInt(clue.fields.gen)
    if (parsedGen !== null && expectedGen !== undefined && parsedGen !== expectedGen) return 'none'
  } else if (clue.partialField?.key === 'gen' && expectedGen !== undefined) {
    const prefix = clue.partialField.prefix
    if (!prefix || /^\d+$/.test(prefix)) {
      if (!prefixCompatible(String(expectedGen), prefix, clue.partialField.hadReplacementChar)) return 'none'
    }
  }

  if (clue.fields.id) {
    return clue.fields.id === input.id ? 'explicit' : 'none'
  }
  if (clue.partialField?.key === 'id') {
    return prefixCompatible(input.id, clue.partialField.prefix, clue.partialField.hadReplacementChar)
      ? 'possible'
      : 'none'
  }
  return 'possible'
}

function scopeCouldAffect(
  scope: TruncatedStreamScope,
  expectedAssignment: string | undefined,
  expectedGen: number | undefined,
): boolean {
  if (scope.assignment && expectedAssignment && scope.assignment !== expectedAssignment) {
    return false
  }
  if (
    scope.assignmentPrefix !== undefined
    && expectedAssignment
    && !prefixCompatible(expectedAssignment, scope.assignmentPrefix, scope.assignmentHadReplacement)
  ) {
    return false
  }
  if (scope.gen !== undefined && expectedGen !== undefined && scope.gen !== expectedGen) {
    return false
  }
  if (
    scope.genPrefix !== undefined
    && expectedGen !== undefined
    && (!scope.genPrefix || /^\d+$/.test(scope.genPrefix))
    && !prefixCompatible(String(expectedGen), scope.genPrefix, scope.genHadReplacement)
  ) {
    return false
  }
  return true
}

function legacyBodyMatchesInput(
  rawBody: string,
  inputText: string,
  frameDelimiters: readonly ('\n\n' | '\n')[],
): boolean {
  if (rawBody === inputText) return true
  return frameDelimiters.some(delim => rawBody.startsWith(`${inputText}${delim}`))
}

function inspectWorkerInputBlock(
  text: string,
  input: WorkerInput,
  handle?: Pick<WorkerHandle, 'assignmentId' | 'generation'>,
  options?: WorkerInputIdentityOptions,
): BlockInspection {
  const delimiters = options?.frameDelimiters ?? DEFAULT_FRAME_DELIMITERS
  const parsed = parseAnchoredEnvelopeBlocks(text, delimiters)
  const expectedAssignment = input.assignmentId ?? handle?.assignmentId
  const expectedGen = input.generation ?? handle?.generation
  let sawLenVerifiedMatch = false
  let sawUnframedMatch = false
  let sawExplicitOwnCorrupted = false
  let sawPossibleCorrupted = false
  let sawOwnLegacy = false

  for (const tagEntry of parsed.tags) {
    const tag = tagEntry.fields
    if (tag.id !== input.id) continue
    const binding = isSameAssignmentAndGeneration(tag, expectedAssignment, expectedGen)
    if (binding === 'mismatch') continue
    if (binding === 'incomplete') {
      sawExplicitOwnCorrupted = true
      continue
    }
    if (typeof tag.attempt !== 'string' || tag.attempt.length === 0 || tag.attempt.includes('\uFFFD')) {
      sawExplicitOwnCorrupted = true
      continue
    }
    if (tagEntry.truncatedEnd && !hasTruncatedUtfTail(input.text)) {
      sawExplicitOwnCorrupted = true
      continue
    }
    if (tagEntry.lenVerified) {
      if (tagEntry.rawBody !== input.text) {
        sawExplicitOwnCorrupted = true
        continue
      }
      sawLenVerifiedMatch = true
    } else {
      if (!legacyBodyMatchesInput(tagEntry.rawBody, input.text, delimiters)) {
        sawExplicitOwnCorrupted = true
        continue
      }
      sawUnframedMatch = true
    }
  }

  for (const clue of parsed.corruptedClues) {
    const matchKind = headerClueMatchKind(clue, input, expectedAssignment, expectedGen)
    if (matchKind === 'explicit') sawExplicitOwnCorrupted = true
    else if (matchKind === 'possible') sawPossibleCorrupted = true
  }

  for (const clue of parsed.legacyTailClues) {
    const matchKind = headerClueMatchKind(clue, input, expectedAssignment, expectedGen)
    if (matchKind === 'explicit') sawOwnLegacy = true
    else if (matchKind === 'possible') sawPossibleCorrupted = true
  }

  const hitTruncatedScope = parsed.truncatedStreamScopes.some(
    scope => scopeCouldAffect(scope, expectedAssignment, expectedGen),
  )

  if (sawExplicitOwnCorrupted) {
    return { detail: 'corrupted', explicitCorrupted: true, lenVerifiedMatch: false }
  }
  if (sawLenVerifiedMatch) {
    return { detail: 'match', explicitCorrupted: false, lenVerifiedMatch: true }
  }
  if (sawPossibleCorrupted || hitTruncatedScope) {
    return { detail: 'corrupted', explicitCorrupted: false, lenVerifiedMatch: false }
  }
  if (sawUnframedMatch) {
    return { detail: 'match', explicitCorrupted: false, lenVerifiedMatch: false }
  }
  if (sawOwnLegacy) {
    return { detail: 'legacy_ambiguous', explicitCorrupted: false, lenVerifiedMatch: false }
  }
  return { detail: 'none', explicitCorrupted: false, lenVerifiedMatch: false }
}

export function inspectWorkerInputIdentityDetail(
  text: string,
  input: WorkerInput,
  handle?: Pick<WorkerHandle, 'assignmentId' | 'generation'>,
  options?: WorkerInputIdentityOptions,
): WorkerInputIdentityDetail {
  return inspectWorkerInputBlock(text, input, handle, options).detail
}

export function inspectWorkerInputIdentity(
  text: string,
  input: WorkerInput,
  handle?: Pick<WorkerHandle, 'assignmentId' | 'generation'>,
  options?: WorkerInputIdentityOptions,
): WorkerInputIdentityMatch {
  const detail = inspectWorkerInputIdentityDetail(text, input, handle, options)
  if (detail === 'match' || detail === 'none') return detail
  return 'incomplete'
}

export function matchesWorkerInputIdentity(
  text: string,
  input: WorkerInput,
  handle?: Pick<WorkerHandle, 'assignmentId' | 'generation'>,
): boolean {
  return inspectWorkerInputIdentity(text, input, handle) === 'match'
}

export function evaluateHostInputHistory(
  evidence: HostHistoryEvidence,
  input: WorkerInput,
  handle?: Pick<WorkerHandle, 'assignmentId' | 'generation'>,
): InputHistoryVerdict {
  const needle = input.text.trim()
  if (!needle && !input.id) return 'unknown'
  let sawExplicitCorrupted = false
  let sawScopeCorrupted = false
  let sawLegacyAmbiguous = false
  let sawUntaggedSameText = false
  let lenVerifiedMatchCount = 0
  let totalMatchCount = 0

  for (const block of evidence.blocks) {
    if (!block) continue
    const inspected = inspectWorkerInputBlock(block, input, handle, { frameDelimiters: evidence.frameDelimiters })
    if (inspected.detail === 'corrupted') {
      if (inspected.explicitCorrupted) sawExplicitCorrupted = true
      else sawScopeCorrupted = true
    } else if (inspected.detail === 'legacy_ambiguous') {
      sawLegacyAmbiguous = true
    } else if (inspected.detail === 'match') {
      totalMatchCount += 1
      if (inspected.lenVerifiedMatch) lenVerifiedMatchCount += 1
    } else if (!block.startsWith(SA_INPUT_PREFIX) && !isPartialSaInputPrefix(block) && needle && block.includes(needle)) {
      sawUntaggedSameText = true
    }
  }

  if (sawExplicitCorrupted) return 'unknown'
  if (lenVerifiedMatchCount > 0) return 'found'
  if (sawScopeCorrupted) return 'unknown'
  if (totalMatchCount > 0) return 'found'
  if (sawLegacyAmbiguous) return 'unknown'
  if (evidence.truncated || (evidence.corruptedLines ?? 0) > 0) return 'unknown'
  if (input.sentAt && evidence.historyMtimeMs !== undefined) {
    const sentMs = Date.parse(input.sentAt)
    if (Number.isFinite(sentMs) && evidence.historyMtimeMs + 50 < sentMs) return 'unknown'
  }
  if (sawUntaggedSameText) return 'unknown'
  return 'missing'
}
