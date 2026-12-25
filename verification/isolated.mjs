import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const cwd = realpathSync(fileURLToPath(new URL('../', import.meta.url)))
const temp = join(cwd, '.codex', 'tmp')
mkdirSync(temp, { recursive: true, mode: 0o700 })
if (realpathSync(temp) !== temp) throw new Error('临时目录不能指向工作区外部')
const root = mkdtempSync(join(temp, 'sa-'))
const home = join(root, 'home')
mkdirSync(home, { mode: 0o700 })
writeFileSync(join(root, 'package.json'), '{"private":true,"type":"commonjs"}\n', {flag:'wx'})
const uidPrefix = `sa-${typeof process.getuid === 'function' ? process.getuid() : 0}-`
const tmpSockRoot = '/tmp'
const existingTmpSockDirs = new Set(
  (() => {
    try { return readdirSync(tmpSockRoot).filter(name => name.startsWith(uidPrefix)) } catch { return [] }
  })(),
)
const env = {
  PATH: process.env.PATH,
  HOME: home,
  TMPDIR: root,
  TMP: root,
  TEMP: root,
  CODEX_HOME: join(home, '.codex'),
  XDG_CONFIG_HOME: join(home, '.config'),
  XDG_STATE_HOME: join(home, 'state'),
  XDG_CACHE_HOME: join(home, 'cache'),
  SUPER_AGENT_HOME: join(home, 'state', 'super-agent'),
  SA_ISOLATED_TEST: '1',
  SA_FORBID_OFFICIAL_PORT: '43123',
  GIT_CEILING_DIRECTORIES: root,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
  SA_DISABLE_NOTIFICATIONS: '1',
  NODE_DISABLE_COMPILE_CACHE: '1',
  TSX_DISABLE_CACHE: '1',
  LANG: 'en_US.UTF-8',
}
try {
  const officialHome = join(homedir(), '.local', 'state', 'super-agent')
  const officialDb = join(officialHome, 'state.sqlite')
  const officialDbMtimeBefore = existsSync(officialDb) ? statSync(officialDb).mtimeMs : null
  if (realpathSync(home) === officialHome || env.SUPER_AGENT_HOME === officialHome || !env.SUPER_AGENT_HOME.startsWith(root)) {
    throw new Error('隔离测试环境指向了正式 SUPER_AGENT_HOME，停止测试')
  }
  const git = spawnSync('git', ['rev-parse', '--show-toplevel'], {cwd:home, env})
  if (git.error || git.status !== 128) throw new Error('临时目录仍能访问外层 Git 仓库，停止测试')
  const probeBin = cmd => {
    const out = spawnSync('/usr/bin/which', [cmd], { encoding: 'utf8', env: { PATH: env.PATH } })
    return out.status === 0 ? out.stdout.trim() : ''
  }
  const nativeAgy = process.env.SA_NATIVE_AGY_BIN || probeBin('agy')
  const nativeCodex = process.env.SA_NATIVE_CODEX_BIN || probeBin('codex')
  if (nativeAgy) env.SA_NATIVE_AGY_BIN = nativeAgy
  if (nativeCodex) env.SA_NATIVE_CODEX_BIN = nativeCodex
  for (const [bin, args] of [
    ['npm', ['run', 'typecheck']],
    [process.execPath, ['--import', 'tsx', 'verification/e2e.ts']],
  ]) {
    const result = spawnSync(bin, args, {cwd, env, stdio:'inherit'})
    if (result.error) throw result.error
    if (result.status !== 0) {
      process.exitCode = result.status ?? 1
      break
    }
  }
  if (officialDbMtimeBefore !== null && existsSync(officialDb)) {
    const afterMtime = statSync(officialDb).mtimeMs
    if (afterMtime !== officialDbMtimeBefore) {
      throw new Error('检测到正式 state.sqlite 在隔离测试期间被修改')
    }
  }
} finally {
  try {
    const leakedRoot = join(root, 'leaked-tmp-socks')
    const afterTmpSockDirs = (() => {
      try { return readdirSync(tmpSockRoot).filter(name => name.startsWith(uidPrefix) && !existingTmpSockDirs.has(name)) }
      catch { return [] }
    })()
    if (afterTmpSockDirs.length) {
      mkdirSync(leakedRoot, { recursive: true, mode: 0o700 })
      for (const name of afterTmpSockDirs) {
        try { renameSync(join(tmpSockRoot, name), join(leakedRoot, name)) } catch {}
      }
    }
    if (dirname(realpathSync(root)) !== temp || realpathSync(root) !== root) {
      console.warn('测试临时目录已变化，跳过清理:', root)
    } else {
      renameSync(root, join(homedir(), '.Trash', 'super-agent-' + root.slice(temp.length + 1)))
    }
  } catch {
    console.warn('测试临时目录保留在', root)
  }
}
