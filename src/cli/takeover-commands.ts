/** @author Pjh */
import { spawn } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { Domain } from '../domain.ts'
import { isLoopbackLsAddress, saveAgyAppEndpointInfo } from '../adapters/agy-ls-client.ts'
import { resolvePaths } from '../paths.ts'
import type { ParsedCliArgs } from './client.ts'

export async function runDirectTakeoverIfRequested(
  command: string,
  parsed: ParsedCliArgs,
  homeOverride?: string,
): Promise<boolean> {
  if (
    !(
      command === 'takeover'
      && parsed.positionals[0]?.trim()
      && !parsed.flags.has('--surface')
      && !parsed.flags.has('--session')
      && !parsed.flags.has('--scope')
      && !parsed.flags.has('--tickets')
    )
  ) {
    return false
  }
  const targetRef = parsed.positionals[0]!.trim()
  const dryRun = parsed.booleans.has('--dry-run')
  const paths = resolvePaths({ homeDir: homeOverride })
  let resolvedSessionId = targetRef
  let resolvedPool: string | null = null
  if (/^T-\d+$/i.test(targetRef) && existsSync(paths.dbPath)) {
    const domain = new Domain({ dbPath: paths.dbPath })
    try {
      const row = domain.store.getTicketIndex(targetRef.toUpperCase())
      if (!row) throw new Error(`找不到工单 ${targetRef}`)
      const handles = domain.store.listWorkerHandlesByTicket(row.id)
      const latest = handles[handles.length - 1]
      if (!latest?.hostSessionId) throw new Error(`工单 ${row.id} 尚无可接管的宿主会话`)
      resolvedSessionId = latest.hostSessionId
      resolvedPool = latest.adapter === 'codex-app-server' ? 'codex-cli' : 'agy-cli'
    } finally {
      domain.close()
    }
  }
  if (!resolvedSessionId || resolvedSessionId.includes('/') || resolvedSessionId.includes('\\') || resolvedSessionId.includes('..') || resolvedSessionId.includes('\0')) {
    throw new Error(`无效的会话 ID: ${resolvedSessionId}`)
  }
  if (resolvedPool === 'codex-cli') {
    const cmd = 'codex'
    const args = ['resume', resolvedSessionId]
    if (dryRun) {
      process.stdout.write(JSON.stringify({ ok: true, poolKey: 'codex-cli', sessionId: resolvedSessionId, command: `${cmd} ${args.join(' ')}`, linked: [] }) + '\n')
      return true
    }
    const child = spawn(cmd, args, { stdio: 'inherit' })
    await new Promise<void>((res, rej) => {
      child.on('exit', code => code === 0 ? res() : rej(new Error(`codex 退出码 ${code ?? 'unknown'}`)))
      child.on('error', rej)
    })
    return true
  }
  const hostCliRoot = join(homedir(), '.gemini', 'antigravity-cli')
  const isolatedCliRoot = join(paths.homeDir, 'agy-gemini', 'antigravity-cli')
  const linked: string[] = []
  const ensureSymlink = (src: string, dest: string) => {
    if (!existsSync(src)) return
    mkdirSync(dirname(dest), { recursive: true, mode: 0o700 })
    let alreadyLinked = false
    try {
      const st = lstatSync(dest)
      if (st.isSymbolicLink() && realpathSync(dest) === realpathSync(src)) {
        alreadyLinked = true
      } else if (st.isSymbolicLink()) {
        unlinkSync(dest)
      } else {
        return
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
    if (!alreadyLinked && !dryRun) {
      symlinkSync(src, dest)
    }
    linked.push(dest)
  }
  ensureSymlink(join(isolatedCliRoot, 'brain', resolvedSessionId), join(hostCliRoot, 'brain', resolvedSessionId))
  for (const ext of ['', '.pb', '.json', '.jsonl', '.sqlite', '.db']) {
    ensureSymlink(
      join(isolatedCliRoot, 'conversations', `${resolvedSessionId}${ext}`),
      join(hostCliRoot, 'conversations', `${resolvedSessionId}${ext}`),
    )
  }
  const agyCmd = 'agy'
  const agyArgs = ['--conversation', resolvedSessionId]
  if (dryRun) {
    process.stdout.write(JSON.stringify({ ok: true, poolKey: 'agy-cli', sessionId: resolvedSessionId, command: `${agyCmd} ${agyArgs.join(' ')}`, linked }) + '\n')
    return true
  }
  const child = spawn(agyCmd, agyArgs, { stdio: 'inherit' })
  await new Promise<void>((res, rej) => {
    child.on('exit', code => code === 0 ? res() : rej(new Error(`agy 退出码 ${code ?? 'unknown'}`)))
    child.on('error', rej)
  })
  return true
}

export function maybeSyncAgyAppEndpointFromEnv(
  command: string,
  parsed: ParsedCliArgs,
  homeOverride?: string,
): void {
  const envLsAddress = process.env.ANTIGRAVITY_LS_ADDRESS?.trim()
  const envCsrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN?.trim()
  const skipEndpointSync = new Set(['watchdog', 'policy', 'on', 'off', 'backup', 'install-hooks']).has(command)
    || (command === 'cancel' && parsed.booleans.has('--confirm-no-active-execution'))
  if (!skipEndpointSync && envLsAddress && envCsrfToken && isLoopbackLsAddress(envLsAddress)) {
    try {
      const envProjectId = process.env.ANTIGRAVITY_PROJECT_ID?.trim()
      saveAgyAppEndpointInfo(resolvePaths({ homeDir: homeOverride }).agyAppEndpointPath, {
        address: envLsAddress,
        csrfToken: envCsrfToken,
        workspaceDir: process.cwd(),
        ...(envProjectId ? { projectId: envProjectId } : {}),
      })
    } catch {}
  }
}
