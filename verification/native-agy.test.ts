/** Opt-in, offline ACP initialization against an installed macOS AGY binary. */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { DEFAULT_AGY_CLI_ARGS } from '../src/adapters/agy-cli.ts'

const binary = process.env.SA_NATIVE_AGY_BIN

test('本机 AGY CLI 的 ACP initialize 可在空账号、断网和禁用钥匙串的条件下协商协议', {
  timeout: 15_000, skip: !binary || process.platform !== 'darwin',
}, async t => {
  const bin = realpathSync(binary!)
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sa-acp-')))
  const cwd = join(root, 'repo')
  const scratch = join(root, 'tmp')
  mkdirSync(cwd)
  mkdirSync(scratch)
  const homePath = '(subpath ' + JSON.stringify(root) + ')'
  const executable = '(literal ' + JSON.stringify(bin) + ')'
  const profile = [
    '(version 1)', '(allow default)', '(deny network*)', '(deny process-fork)', '(deny mach-lookup)',
    '(deny file-read* (subpath "/Users") (subpath "/Library/Keychains") (subpath "/private/var/Keychains"))',
    '(allow file-read* ' + executable + ' ' + homePath + ')',
    '(deny file-write*)',
    '(allow file-write* ' + homePath + ' (literal "/dev/null"))',
  ].join('\n')
  const child = spawn('/usr/bin/sandbox-exec', ['-p', profile, bin, ...DEFAULT_AGY_CLI_ARGS], {
    env: { HOME: root, TMPDIR: scratch, TMP: scratch, TEMP: scratch, XDG_CONFIG_HOME: join(root, '.config'),
      XDG_CACHE_HOME: join(root, '.cache'), PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8', GIT_CEILING_DIRECTORIES: root },
    cwd, stdio: 'pipe', timeout: 10_000, killSignal: 'SIGKILL',
  })
  const closed = once(child, 'close')
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) child.kill()
    await closed
  })
  let diagnostic = ''
  child.stderr.on('data', bytes => { diagnostic = (diagnostic + String(bytes)).slice(-450) })
  child.stdin.on('error', () => {})
  const lines = createInterface({ input: child.stdout })
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: 1, clientCapabilities: {} } }) + '\n')
  for await (const line of lines) {
    const reply = JSON.parse(line)
    if (reply.id !== 1) continue
    assert.equal(reply.jsonrpc, '2.0')
    assert.equal(reply.error, undefined)
    const { protocolVersion, agentInfo, agentCapabilities } = reply.result
    assert.equal(protocolVersion, 1)
    assert.equal(agentInfo.name, 'Antigravity ACP Server')
    assert.ok(agentInfo.version)
    assert.equal(agentCapabilities.loadSession, true)
    assert.equal(agentCapabilities.mcpCapabilities.http, true)
    const sessions = agentCapabilities.sessionCapabilities
    for (const method of ['resume', 'close', 'load', 'list', 'additionalDirectories', 'fork']) {
      assert.ok(sessions[method] && typeof sessions[method] === 'object', '未声明 ' + method)
    }
    t.diagnostic(JSON.stringify({ protocolVersion, agentInfo, sessionCapabilities: Object.keys(sessions) }))
    child.stdin.end()
    return
  }
  const [code, signal] = await closed
  assert.fail('未收到 ACP initialize 回包 ' + JSON.stringify({ code, signal, diagnostic }))
})
