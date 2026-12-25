import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import {
  canonicalizePath,
  expandHomeVars,
  extractAllPathArgs,
  extractSuperAgentSubcommandFromTokens,
  isPathInsideOrEqual,
  isTrustedAwaitOutboxSegment,
  isTrustedSuperAgentBackupSegment,
  isTrustedSuperAgentReadOnlySegment,
  isTrustedWorktreeRemoveSegment,
  parseShellSegments,
  stripShellQuotesAndEscapes,
} from './shell-parser.ts'
import {
  type HookInput,
  isRecord,
  NO_WORKSPACE,
  RECURSIVE_SHELL_COMMANDS,
  SEARCH_PATTERN_COMMANDS,
  SEARCH_VALUE_FLAGS,
  SHELL_TOOLS,
  WORKER_FORBIDDEN_SA_SUBCOMMANDS,
} from './types.ts'

export function checkAdminIsolationBlock(
  input: HookInput,
  homeDir: string,
  workspace: string,
  isWorker: boolean,
  allowBroadParentScan = false,
  allowWorktreeCleanup = false,
): string | null {
  const toolCall = isRecord(input.toolCall) ? input.toolCall : null
  const toolName = String(toolCall?.name ?? input.tool_name ?? input.toolName ?? '').trim()
  const toolArgs: Record<string, unknown> = isRecord(toolCall?.args)
    ? toolCall.args
    : (isRecord(input.tool_input) ? input.tool_input : {})

  const baseDir = typeof toolArgs.Cwd === 'string' && toolArgs.Cwd.trim()
    ? toolArgs.Cwd.trim()
    : (typeof toolArgs.cwd === 'string' && toolArgs.cwd.trim()
        ? toolArgs.cwd.trim()
        : (workspace === NO_WORKSPACE ? homedir() : workspace))
  const adminDirCanon = canonicalizePath(join(homeDir, 'admin'), homeDir)
  const adminTokenCanon = canonicalizePath(join(homeDir, 'admin', 'admin.token'), homeDir)
  const backupsDirCanon = canonicalizePath(join(homeDir, 'backups'), homeDir)
  const homeDirCanon = canonicalizePath(homeDir, homeDir)
  const worktreesDirCanon = canonicalizePath(join(homeDir, 'worktrees'), homeDir)
  const workspaceCanon = workspace !== NO_WORKSPACE ? canonicalizePath(workspace, homeDir) : ''
  const baseDirCanon = canonicalizePath(expandHomeVars(baseDir, homeDir), homedir())
  const workerProtectedFiles = isWorker
    ? [
        canonicalizePath(join(homeDir, 'auth.token'), homeDir),
        canonicalizePath(join(homeDir, 'state.sqlite'), homeDir),
        canonicalizePath(join(homeDir, 'state.sqlite-wal'), homeDir),
        canonicalizePath(join(homeDir, 'state.sqlite-shm'), homeDir),
        canonicalizePath(join(homeDir, 'daemon.json'), homeDir),
        canonicalizePath(join(homeDir, 'worker-claims'), homeDir),
      ]
    : []

  const isSafeWorktreePath = (canon: string): boolean => Boolean(
    workspaceCanon
    && isPathInsideOrEqual(workspaceCanon, worktreesDirCanon)
    && isPathInsideOrEqual(canon, workspaceCanon),
  )

  const enclosesProtectedDir = (canon: string): boolean => (
    canon === homeDirCanon
    || isPathInsideOrEqual(adminDirCanon, canon)
    || isPathInsideOrEqual(backupsDirCanon, canon)
  )

  const isSensitiveCanon = (canon: string): boolean => (
    isPathInsideOrEqual(canon, adminDirCanon)
    || canon === adminTokenCanon
    || isPathInsideOrEqual(canon, backupsDirCanon)
    || workerProtectedFiles.some(pf => isPathInsideOrEqual(canon, pf))
  )

  const isOwnWorkerTokenValue = (val: string): boolean => {
    if (!isWorker || !val || val.includes('..')) return false
    const canon = canonicalizePath(val, baseDir)
    const tokenDirCanon = canonicalizePath(join(homeDir, 'worker-tokens'), homeDir)
    return isPathInsideOrEqual(canon, tokenDirCanon) && /^[A-Za-z0-9._-]+\.token$/.test(basename(canon))
  }

  const hitsProtectedTarget = (
    rawTarget: string,
    dirBase = baseDir,
    envMap: ReadonlyMap<string, string> | null = null,
  ): boolean => {
    const expanded = expandHomeVars(rawTarget.trim(), homeDir, envMap)
    if (!expanded) return false
    const canon = canonicalizePath(expanded, dirBase)
    return isSensitiveCanon(canon)
  }

  const isRecursiveSearchTool = /^(?:grep_search|find_by_name|list_dir|Grep|Glob|LS)$/i.test(toolName)
  const extractedPathArgs = extractAllPathArgs(toolName, toolArgs)
  for (const rawTarget of extractedPathArgs) {
    if (hitsProtectedTarget(rawTarget)) {
      return '禁止 Router 或 Worker 访问 Super Agent 独立管理凭证（admin/）或备份目录（backups/）。'
    }
    if (isRecursiveSearchTool && !allowBroadParentScan) {
      const canon = canonicalizePath(expandHomeVars(rawTarget, homeDir), baseDir)
      if (enclosesProtectedDir(canon)) {
        return '禁止 Router 或 Worker 扫描包含独立管理凭证（admin/）或备份目录（backups/）的状态根目录。'
      }
    }
  }
  if (isRecursiveSearchTool && !allowBroadParentScan && extractedPathArgs.length === 0 && enclosesProtectedDir(baseDirCanon)) {
    return '禁止 Router 或 Worker 扫描包含独立管理凭证（admin/）或备份目录（backups/）的状态根目录。'
  }

  if (SHELL_TOOLS.has(toolName)) {
    const cmdLine = String(toolArgs.CommandLine ?? toolArgs.command ?? toolArgs.cmd ?? '').trim()
    if (!cmdLine) return null
    const strippedCmd = stripShellQuotesAndEscapes(cmdLine)
    const roughEnvMap = new Map<string, string>()
    for (const m of strippedCmd.matchAll(/(?:^|[\s;|&(])(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=([^\s;|&<>()]+)/g)) {
      roughEnvMap.set(m[1], expandHomeVars(m[2], homeDir, roughEnvMap))
    }
    const dequotedCmd = expandHomeVars(strippedCmd, homeDir, roughEnvMap)
    if (
      dequotedCmd.includes(adminDirCanon)
      || dequotedCmd.includes(adminTokenCanon)
      || dequotedCmd.includes(backupsDirCanon)
      || dequotedCmd.includes(join(homeDir, 'admin'))
      || dequotedCmd.includes(join(homeDir, 'backups'))
    ) {
      return '禁止 Router 或 Worker 通过 Shell 访问独立管理目录（admin/）或备份目录（backups/）。'
    }
    const adminSensitiveRe = /(?:--confirm-no-active-execution|--ack-dirty-lease|\/admin\/reconcile-cancel|SUPER_AGENT_ADMIN_TOKEN|admin\.token)/i
    const segments = parseShellSegments(cmdLine)
    if (!segments) {
      if (adminSensitiveRe.test(dequotedCmd)) {
        return '禁止 Router 或 Worker 读取独立管理凭证或通过 Shell 发起人工核销。'
      }
      if (isSensitiveCanon(baseDirCanon) || baseDirCanon === homeDirCanon) {
        return '禁止 Router 或 Worker 在 Super Agent 状态/管理/备份目录中执行复杂 Shell 表达式。'
      }
      let scannable = dequotedCmd
      if (isSafeWorktreePath(workspaceCanon) && !dequotedCmd.includes('..')) {
        scannable = scannable.split(workspaceCanon).join('').split(workspace).join('')
      }
      if (isWorker) {
        scannable = scannable.replace(
          new RegExp(`--token-file(?:=|\\s+)(?:${homeDirCanon.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}|${homeDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})/worker-tokens/[A-Za-z0-9._-]+\\.token`, 'g'),
          '',
        )
      }
      const workerSensitive = isWorker && /(?:auth\.token|state\.sqlite|daemon\.json|worker-claims|worker-tokens)/i.test(scannable)
      if (workerSensitive || scannable.includes(homeDirCanon) || scannable.includes(homeDir)) {
        return '禁止 Router 或 Worker 通过复杂 Shell 表达式访问管理凭证或执行受限管理操作。'
      }
      const roughTokens = dequotedCmd.split(/[\s<>|;&()]+/).filter(Boolean)
      const hasRoughRecursive = roughTokens.some((rt, i) => {
        const b = basename(rt)
        if (RECURSIVE_SHELL_COMMANDS.has(b)) return true
        if (b === 'ls' && roughTokens.slice(i + 1).some(t => /^-[A-Za-z]*R/.test(t) || t === '--recursive')) return true
        return false
      })
      if (hasRoughRecursive && !allowBroadParentScan && enclosesProtectedDir(baseDirCanon)) {
        return '禁止 Router 或 Worker 在包含独立管理凭证（admin/）或备份目录（backups/）的目录中执行递归搜索。'
      }
      for (const rt of roughTokens) {
        if (rt.includes('$')) {
          const dollarPrefix = rt.slice(0, rt.indexOf('$'))
          const pDir = dollarPrefix
            ? canonicalizePath(dollarPrefix.endsWith('/') ? dollarPrefix : dirname(dollarPrefix), baseDir)
            : baseDirCanon
          if (isSensitiveCanon(pDir) || (!allowBroadParentScan && enclosesProtectedDir(pDir))) {
            return '禁止 Router 或 Worker 通过未展开变量遍历 Super Agent 状态目录。'
          }
        }
        if (!rt.startsWith('-')) {
          if (hitsProtectedTarget(rt, baseDir, roughEnvMap)) {
            return '禁止 Router 或 Worker 通过 Shell 访问独立管理目录（admin/）或备份目录（backups/）。'
          }
          if (hasRoughRecursive && !allowBroadParentScan && enclosesProtectedDir(canonicalizePath(rt, baseDir))) {
            return '禁止 Router 或 Worker 递归扫描包含独立管理凭证（admin/）或备份目录（backups/）的状态根目录。'
          }
        }
        const eqIdx = rt.indexOf('=')
        if (eqIdx > 0 && eqIdx < rt.length - 1) {
          const val = rt.slice(eqIdx + 1)
          if (hitsProtectedTarget(val, baseDir, roughEnvMap)) {
            return '禁止 Router 或 Worker 通过 Shell 访问独立管理目录（admin/）或备份目录（backups/）。'
          }
          if (hasRoughRecursive && !allowBroadParentScan && enclosesProtectedDir(canonicalizePath(val, baseDir))) {
            return '禁止 Router 或 Worker 递归扫描包含独立管理凭证（admin/）或备份目录（backups/）的状态根目录。'
          }
        }
      }
      if (isWorker) {
        for (let i = 0; i < roughTokens.length; i++) {
          const sub = extractSuperAgentSubcommandFromTokens(roughTokens, i, baseDir)
          if (sub && WORKER_FORBIDDEN_SA_SUBCOMMANDS.has(sub)) {
            return `禁止 Worker 执行受限控制或管理命令（super-agent ${sub}）。`
          }
        }
      }
      return null
    }
    let currentBaseDir = baseDir
    const envMap = new Map<string, string>()
    for (const tokens of segments) {
      let idx = 0
      while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) {
        const eq = tokens[idx].indexOf('=')
        envMap.set(tokens[idx].slice(0, eq), expandHomeVars(tokens[idx].slice(eq + 1), homeDir, envMap))
        idx++
      }
      const segCmd = idx < tokens.length ? basename(tokens[idx]) : ''
      if (segCmd === 'export') {
        for (let j = idx + 1; j < tokens.length; j++) {
          const eq = tokens[j].indexOf('=')
          if (eq > 0 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(tokens[j].slice(0, eq))) {
            envMap.set(tokens[j].slice(0, eq), expandHomeVars(tokens[j].slice(eq + 1), homeDir, envMap))
          }
        }
      }
      const isSafeSaCli = (
        isTrustedAwaitOutboxSegment(tokens, idx)
        || isTrustedSuperAgentReadOnlySegment(tokens, idx)
        || (!isWorker && isTrustedSuperAgentBackupSegment(tokens, idx, homeDir))
      )
      const saSub = extractSuperAgentSubcommandFromTokens(tokens, idx, currentBaseDir)
      const isWorkerReportCli = isWorker && (saSub === 'worker-progress' || saSub === 'worker-report' || saSub === 'worker-attention')
      const currentBaseCanon = canonicalizePath(expandHomeVars(currentBaseDir, homeDir, envMap), homedir())
      if (!isSafeSaCli && (isSensitiveCanon(currentBaseCanon) || currentBaseCanon === homeDirCanon)) {
        return '禁止 Router 或 Worker 在 Super Agent 状态/管理/备份目录中执行 Shell 命令。'
      }
      const isSafeWorktreeRemove = (
        allowWorktreeCleanup
        && isTrustedWorktreeRemoveSegment(tokens, idx, homeDir, currentBaseDir)
      )
      const isRecursiveSeg = RECURSIVE_SHELL_COMMANDS.has(segCmd)
        || (segCmd === 'ls' && tokens.slice(idx + 1).some(t => /^-[A-Za-z]*R/.test(t) || t === '--recursive'))
      const isSearchCmd = SEARCH_PATTERN_COMMANDS.has(segCmd)
      const isFindCmd = segCmd === 'find'
      let sawPathArgForRecursive = false
      let hasExplicitPatternFlag = false
      let searchPositionalCount = 0
      let skipNextSearchFlagValue = false
      let skipNextFindPatternValue = false
      let afterDoubleDash = false
      for (let tIdx = 0; tIdx < tokens.length; tIdx++) {
        const tok = tokens[tIdx]
        const expandedTok = expandHomeVars(tok, homeDir, envMap)
        if (!isSafeSaCli && !isSafeWorktreeRemove) {
          if (expandedTok.includes('$')) {
            if (expandedTok.includes(homeDirCanon) || expandedTok.includes(homeDir)) {
              return '禁止 Router 或 Worker 通过变量拼接访问 Super Agent 状态目录。'
            }
            const dollarPrefix = expandedTok.slice(0, expandedTok.indexOf('$'))
            if (dollarPrefix) {
              const pDir = canonicalizePath(dollarPrefix.endsWith('/') ? dollarPrefix : dirname(dollarPrefix), currentBaseDir)
              if (isSensitiveCanon(pDir) || (!allowBroadParentScan && enclosesProtectedDir(pDir))) {
                return '禁止 Router 或 Worker 通过未展开变量遍历 Super Agent 状态目录。'
              }
            }
          }
          const checkValue = (val: string): string | null => {
            if (!val) return null
            if (isWorkerReportCli && isOwnWorkerTokenValue(val)) return null
            const canon = canonicalizePath(val, currentBaseDir)
            if (isSensitiveCanon(canon)) {
              return '禁止 Router 或 Worker 通过 Shell 访问独立管理目录（admin/）或备份目录（backups/）。'
            }
            if (canon === homeDirCanon) {
              return '禁止 Router 或 Worker 通过 Shell 访问 Super Agent 状态根目录。'
            }
            if (isRecursiveSeg && !allowBroadParentScan && enclosesProtectedDir(canon)) {
              return '禁止 Router 或 Worker 递归扫描包含独立管理凭证（admin/）或备份目录（backups/）的状态根目录。'
            }
            return null
          }
          let isPatternArg = false
          if (tIdx > idx) {
            if (isFindCmd) {
              if (skipNextFindPatternValue) {
                skipNextFindPatternValue = false
                isPatternArg = true
              } else if (
                expandedTok === '-name'
                || expandedTok === '-iname'
                || expandedTok === '-path'
                || expandedTok === '-ipath'
                || expandedTok === '-wholename'
                || expandedTok === '-regex'
                || expandedTok === '-iregex'
              ) {
                skipNextFindPatternValue = true
              } else if (!expandedTok.startsWith('-')) {
                if (isRecursiveSeg) sawPathArgForRecursive = true
                const err = checkValue(expandedTok)
                if (err) return err
              }
            } else if (isSearchCmd) {
              if (skipNextSearchFlagValue) {
                skipNextSearchFlagValue = false
                if (!afterDoubleDash) {
                  isPatternArg = true
                }
              } else if (!afterDoubleDash && expandedTok === '--') {
                afterDoubleDash = true
              } else if (!afterDoubleDash && expandedTok.startsWith('-')) {
                const isPatternFileFlag = expandedTok === '-f' || expandedTok === '--file' || expandedTok.startsWith('--file=')
                if (
                  expandedTok === '-e'
                  || expandedTok === '--regexp'
                  || isPatternFileFlag
                  || expandedTok.startsWith('--regexp=')
                  || /^-[A-Za-z]*[ef]/.test(expandedTok)
                ) {
                  hasExplicitPatternFlag = true
                }
                if (SEARCH_VALUE_FLAGS.has(expandedTok) || /^-[A-Za-z]+[ef]$/.test(expandedTok)) {
                  if (isPatternFileFlag || /^-[A-Za-z]*f$/.test(expandedTok)) {
                    const nextTok = tokens[tIdx + 1]
                    if (nextTok) {
                      const err = checkValue(expandHomeVars(nextTok, homeDir, envMap))
                      if (err) return err
                    }
                  } else {
                    skipNextSearchFlagValue = true
                  }
                }
                const eqIdx = expandedTok.indexOf('=')
                if (eqIdx > 0 && eqIdx < expandedTok.length - 1) {
                  const flagName = expandedTok.slice(0, eqIdx)
                  if (flagName === '--regexp' || flagName === '-e' || flagName === '--glob' || flagName === '-g') {
                    isPatternArg = true
                  } else {
                    const err = checkValue(expandedTok.slice(eqIdx + 1))
                    if (err) return err
                  }
                }
              } else {
                searchPositionalCount++
                const isPathPos = (hasExplicitPatternFlag && searchPositionalCount >= 1) || (!hasExplicitPatternFlag && searchPositionalCount >= 2)
                if (isPathPos) {
                  sawPathArgForRecursive = true
                  const err = checkValue(expandedTok)
                  if (err) return err
                } else {
                  isPatternArg = true
                }
              }
            } else if (!expandedTok.startsWith('-')) {
              if (isRecursiveSeg) sawPathArgForRecursive = true
              const err = checkValue(expandedTok)
              if (err) return err
            } else {
              const eqIdx = expandedTok.indexOf('=')
              if (eqIdx > 0 && eqIdx < expandedTok.length - 1) {
                const err = checkValue(expandedTok.slice(eqIdx + 1))
                if (err) return err
              }
            }
            let strippedTok = expandedTok
            if (isSafeWorktreePath(workspaceCanon) && !expandedTok.includes('..')) {
              strippedTok = strippedTok.split(workspaceCanon).join('').split(workspace).join('')
            }
            if (isWorkerReportCli && isOwnWorkerTokenValue(expandedTok.includes('=') ? expandedTok.slice(expandedTok.indexOf('=') + 1) : expandedTok)) {
              strippedTok = ''
            }
            if (!(isPatternArg && !expandedTok.includes('/')) && (strippedTok.includes(homeDirCanon) || strippedTok.includes(homeDir))) {
              return '禁止 Router 或 Worker 通过 Shell 参数引用 Super Agent 状态目录。'
            }
          }
          if (!isPatternArg && adminSensitiveRe.test(expandedTok)) {
            return '禁止 Router 或 Worker 读取独立管理凭证或发起人工核销。'
          }
          if (!isPatternArg && !allowBroadParentScan && /[*?[\]{}]/.test(expandedTok)) {
            const firstMeta = expandedTok.search(/[*?[\]{}]/)
            const globPrefix = expandedTok.slice(0, firstMeta)
            const prefixDir = globPrefix
              ? canonicalizePath(globPrefix.endsWith('/') ? globPrefix : dirname(globPrefix), currentBaseDir)
              : currentBaseCanon
            if (
              isSensitiveCanon(prefixDir)
              || (isPathInsideOrEqual(prefixDir, homeDirCanon) && !isSafeWorktreePath(prefixDir))
              || enclosesProtectedDir(prefixDir)
            ) {
              return '禁止 Router 或 Worker 通过通配符或展开表达式遍历 Super Agent 状态目录。'
            }
          }
        } else if (adminSensitiveRe.test(expandedTok)) {
          return '禁止 Router 或 Worker 读取独立管理凭证或发起人工核销。'
        }
      }
      if (!isSafeSaCli && !isSafeWorktreeRemove && !allowBroadParentScan && isRecursiveSeg && !sawPathArgForRecursive && enclosesProtectedDir(currentBaseCanon)) {
        return '禁止 Router 或 Worker 在包含独立管理凭证（admin/）或备份目录（backups/）的目录中执行递归搜索。'
      }
      if (!isSafeSaCli && segCmd === 'cd') {
        const cdRaw = tokens[idx + 1]
        const cdCanon = cdRaw
          ? canonicalizePath(expandHomeVars(cdRaw, homeDir, envMap), currentBaseDir)
          : canonicalizePath(homedir(), homedir())
        if (
          isSensitiveCanon(cdCanon)
          || cdCanon === homeDirCanon
          || (isPathInsideOrEqual(cdCanon, homeDirCanon) && !isSafeWorktreePath(cdCanon))
        ) {
          return '禁止 Router 或 Worker 切换至 Super Agent 状态/管理/备份目录。'
        }
        currentBaseDir = cdCanon
      }
      if (isWorker && saSub && WORKER_FORBIDDEN_SA_SUBCOMMANDS.has(saSub)) {
        return `禁止 Worker 执行受限控制或管理命令（super-agent ${saSub}）。`
      }
    }
  }
  return null
}
