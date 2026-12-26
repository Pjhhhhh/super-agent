const PIPE_FILTER_COMMANDS = new Set(['head', 'tail', 'wc', 'grep', 'rg', 'sed'])

function tokenizeSimpleShellSegment(raw: string): string[] | null {
  const tokens: string[] = []
  let token = ''
  let inToken = false
  let quote: "'" | '"' | null = null
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!
    if (quote) {
      if (ch === quote) {
        quote = null
      } else if (quote === '"' && ch === '\\' && i + 1 < raw.length) {
        token += raw[++i]!
      } else {
        token += ch
      }
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      inToken = true
      continue
    }
    if (ch === '\\') return null
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(token)
        token = ''
        inToken = false
      }
      continue
    }
    token += ch
    inToken = true
  }
  if (quote) return null
  if (inToken) tokens.push(token)
  return tokens.length > 0 ? tokens : null
}

function hasForbiddenShellMetaOutsideQuotes(commandLine: string): boolean {
  let quote: "'" | '"' | null = null
  for (let i = 0; i < commandLine.length; i++) {
    const ch = commandLine[i]!
    if (quote) {
      if (ch === quote) quote = null
      else if (quote === '"' && (ch === '$' || ch === '`')) return true
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (ch === ';' || ch === '>' || ch === '<' || ch === '`' || ch === '(' || ch === ')' || ch === '$') {
      return true
    }
    if (ch === '|') {
      if (commandLine[i + 1] === '|') return true
    }
    if (ch === '&') {
      if (commandLine[i + 1] !== '&') return true
      i++
    }
  }
  return quote !== null
}

export function isAllowedReadOnlyPipeFilter(tokens: readonly string[]): boolean {
  const cmd = tokens[0] ?? ''
  if (!PIPE_FILTER_COMMANDS.has(cmd)) return false
  const rest = tokens.slice(1)
  if (cmd === 'head' || cmd === 'tail') {
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i]!
      if (arg === '-n' || arg === '-c') {
        if (!/^\d+$/.test(rest[i + 1] ?? '')) return false
        i++
        continue
      }
      if (/^-[1-9]\d*$/.test(arg) || arg === '-q' || arg === '-v') continue
      return false
    }
    return true
  }
  if (cmd === 'wc') {
    return rest.every(arg => /^-[lwcLm]+$/.test(arg))
  }
  if (cmd === 'sed') {
    return rest.length === 2 && rest[0] === '-n' && /^\d+(?:,\d+)?p$/.test(rest[1]!)
  }
  let hasExplicitPattern = false
  let positionals = 0
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!
    if (arg === '-e' || arg === '--regexp') {
      if (i + 1 >= rest.length) return false
      hasExplicitPattern = true
      i++
      continue
    }
    if (arg.startsWith('-')) {
      if (/^-[inIrHnEFPvcoqlwUS]+$/.test(arg) || arg === '--fixed-strings' || arg === '--ignore-case' || arg === '--smart-case' || arg === '--count' || arg === '--line-number') {
        continue
      }
      return false
    }
    positionals++
  }
  return hasExplicitPattern ? positionals === 0 : positionals === 1
}

export function evaluateReadOnlyPipeExpression(
  commandLine: string,
  isAllowedProducer: (tokens: readonly string[], workspaceDir: string) => boolean,
  workspaceDir: string,
): boolean {
  if (/[\n\r\0]/.test(commandLine)) return false
  if (hasForbiddenShellMetaOutsideQuotes(commandLine)) return false
  const andParts: string[] = []
  let start = 0
  let quote: "'" | '"' | null = null
  for (let i = 0; i < commandLine.length; i++) {
    const ch = commandLine[i]!
    if (quote) {
      if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (ch === '&' && commandLine[i + 1] === '&') {
      andParts.push(commandLine.slice(start, i).trim())
      start = i + 2
      i++
    }
  }
  andParts.push(commandLine.slice(start).trim())
  if (andParts.some(p => !p)) return false
  for (const part of andParts) {
    const stages: string[] = []
    let stageStart = 0
    quote = null
    for (let i = 0; i < part.length; i++) {
      const ch = part[i]!
      if (quote) {
        if (ch === quote) quote = null
        continue
      }
      if (ch === "'" || ch === '"') {
        quote = ch
        continue
      }
      if (ch === '|') {
        stages.push(part.slice(stageStart, i).trim())
        stageStart = i + 1
      }
    }
    stages.push(part.slice(stageStart).trim())
    if (stages.length < 2 || stages.some(s => !s)) return false
    const first = tokenizeSimpleShellSegment(stages[0]!)
    if (!first || !isAllowedProducer(first, workspaceDir)) return false
    for (let s = 1; s < stages.length; s++) {
      const next = tokenizeSimpleShellSegment(stages[s]!)
      if (!next || !isAllowedReadOnlyPipeFilter(next)) return false
    }
  }
  return true
}
