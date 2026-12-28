#!/usr/bin/env node
// @ts-check
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { evaluateDoctorTechnicalHealth, parseDoctorOutput } from '../../../../src/cli-contracts.ts'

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
const doc = parseDoctorOutput(data.doctor)
const health = evaluateDoctorTechnicalHealth(doc)
/** @type {string[]} */
const warnings = [...health.reasons]
if (!doc.release.launchdPointsToRelease) {
  warnings.push('launchd 未指向独立 releases/<sha> 目录')
}
const out = { ...data, warnings }
process.stdout.write(`${JSON.stringify(out, null, 2)}\n`)
if (!doc.daemon.online) process.exitCode = 1
