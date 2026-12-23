import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const PS_SNAPSHOT_TTL_MS = 100
let psSnapshotCache: { expiresAt: number; envOutput: string; treeOutput: string } | null = null
let psSnapshotInFlight: Promise<{ envOutput: string; treeOutput: string }> | null = null

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function invalidatePsSnapshotCache(): void {
  psSnapshotCache = null
  psSnapshotInFlight = null
}

export function isProcessGroupAlive(pgid: number): boolean {
  if (!Number.isSafeInteger(pgid) || pgid <= 0) return false
  try {
    process.kill(-pgid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

export function listProcessGroupPids(pgid: number): number[] {
  try {
    const output = execFileSync('pgrep', ['-g', String(pgid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const pids = output
      .split(/\s+/)
      .map(token => Number(token.trim()))
      .filter(pid => Number.isSafeInteger(pid) && pid > 0)
    return pids.length > 0 ? pids : [pgid]
  } catch {
    return [pgid]
  }
}

async function readPsSnapshotAsync(): Promise<{ envOutput: string; treeOutput: string }> {
  const nowMs = Date.now()
  if (psSnapshotCache && nowMs < psSnapshotCache.expiresAt) {
    return psSnapshotCache
  }
  if (psSnapshotInFlight) {
    return psSnapshotInFlight
  }
  const run = (async () => {
    const [envRes, treeRes] = await Promise.all([
      execFileAsync('/bin/ps', ['eww', '-axo', 'pid=,pgid=,command='], {
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
      }),
      execFileAsync('/bin/ps', ['-axo', 'pid=,ppid='], {
        encoding: 'utf8',
        maxBuffer: 8 * 1024 * 1024,
      }),
    ])
    if (!envRes.stdout.trim() || !treeRes.stdout.trim()) throw new Error('无法读取受控进程快照')
    const snap = {
      expiresAt: Date.now() + PS_SNAPSHOT_TTL_MS,
      envOutput: envRes.stdout,
      treeOutput: treeRes.stdout,
    }
    psSnapshotCache = snap
    return snap
  })()
  psSnapshotInFlight = run
  try {
    return await run
  } finally {
    if (psSnapshotInFlight === run) {
      psSnapshotInFlight = null
    }
  }
}

function collectAssignmentProcessIdsFromOutputs(
  envOutput: string,
  treeOutput: string,
  assignmentId: string,
  excludePids: ReadonlySet<number>,
): number[] {
  const trimmed = assignmentId.trim()
  if (!trimmed || !envOutput) return []

  const markerRe = new RegExp(`(?:^|\\s)SA_ASSIGNMENT_ID=${escapeRegExp(trimmed)}(?:\\s|$)`)
  const roots = new Set<number>()
  for (const rawLine of envOutput.split('\n')) {
    const line = rawLine.trim()
    if (!line || !markerRe.test(line)) continue
    const match = /^(\d+)\s+\d+\s+/.exec(line)
    if (!match) continue
    const pid = Number(match[1])
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid || excludePids.has(pid)) continue
    roots.add(pid)
  }

  if (roots.size === 0) return []

  const childrenByParent = new Map<number, number[]>()
  for (const rawLine of treeOutput.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(rawLine)
    if (!match) continue
    const pid = Number(match[1])
    const ppid = Number(match[2])
    if (!Number.isSafeInteger(pid) || !Number.isSafeInteger(ppid)) continue
    const list = childrenByParent.get(ppid) ?? []
    list.push(pid)
    childrenByParent.set(ppid, list)
  }

  const collected = new Set<number>(roots)
  const queue = [...roots]
  while (queue.length > 0) {
    const current = queue.shift()!
    for (const childPid of childrenByParent.get(current) ?? []) {
      if (childPid === process.pid || excludePids.has(childPid) || collected.has(childPid)) continue
      collected.add(childPid)
      queue.push(childPid)
    }
  }
  return [...collected].sort((a, b) => a - b)
}

export function findAssignmentProcessIds(
  assignmentId: string,
  excludePids: ReadonlySet<number> = new Set(),
): number[] {
  const trimmed = assignmentId.trim()
  if (!trimmed) return []
  let envOutput = ''
  try {
    envOutput = execFileSync('/bin/ps', ['eww', '-axo', 'pid=,pgid=,command='], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    })
  } catch {
    return []
  }
  let treeOutput = ''
  try {
    treeOutput = execFileSync('/bin/ps', ['-axo', 'pid=,ppid='], {
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
    })
  } catch {}
  return collectAssignmentProcessIdsFromOutputs(envOutput, treeOutput, trimmed, excludePids)
}

export async function findAssignmentProcessIdsAsync(
  assignmentId: string,
  excludePids: ReadonlySet<number> = new Set(),
): Promise<number[]> {
  const trimmed = assignmentId.trim()
  if (!trimmed) return []
  const { envOutput, treeOutput } = await readPsSnapshotAsync()
  return collectAssignmentProcessIdsFromOutputs(envOutput, treeOutput, trimmed, excludePids)
}
