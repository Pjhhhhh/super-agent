#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'

const CONTROL = resolve(import.meta.dirname, 'control-super-agent.mjs')
const args = process.argv.slice(2)
const homeIdx = args.indexOf('--home')
const homeDir = homeIdx >= 0 && args[homeIdx + 1] ? args[homeIdx + 1] : null
const controlArgs = homeDir ? ['doctor', '--home', homeDir] : ['doctor', '--production']
const res = spawnSync(process.execPath, [CONTROL, ...controlArgs], { encoding: 'utf8', timeout: 20_000 })
if (res.status !== 0) {
  process.stderr.write(res.stderr || res.stdout || 'doctor 失败\n')
  process.exit(res.status ?? 1)
}
const data = JSON.parse(res.stdout)
const warnings = []
if (data.doctor?.daemon?.versionSkew) {
  warnings.push(`Daemon 版本漂移: running=${data.doctor.daemon.buildInfo?.gitSha} vs local=${data.doctor.daemon.localGitSha}`)
}
if (!data.doctor?.release?.launchdPointsToRelease) {
  warnings.push('launchd 未指向独立 releases/<sha> 目录')
}
if (data.doctor?.hooks?.hookTargetSkew) {
  warnings.push('宿主机 Hooks 仍指向开发仓库，与正式 release 不一致')
}
for (const issue of data.doctor?.settingsHealth?.issues ?? []) {
  warnings.push(`配置隐患: ${issue}`)
}
if (data.doctor?.hostCompatibility?.supported === false) {
  warnings.push(data.doctor.hostCompatibility.reason ?? 'AGY 宿主版本不兼容')
}
const out = { ...data, warnings }
process.stdout.write(`${JSON.stringify(out, null, 2)}\n`)
if (!data.doctor?.daemon?.online) process.exitCode = 1
