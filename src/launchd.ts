/** @author Pjh 生成并按需安装 macOS 用户级 launchd 常驻与定时探活 plist。 */
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { SuperAgentPaths } from './paths.ts'

export interface LaunchdInstallOptions {
  readonly paths: SuperAgentPaths
  readonly nodeBin?: string
  readonly cliEntry: string
  readonly plistDir?: string
  readonly load?: boolean
}

export interface LaunchdInstallResult {
  readonly daemonPlistPath: string
  readonly watchdogPlistPath: string
  readonly loaded: boolean
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

export function buildCoordinatorPlistXml({
  nodeBin,
  cliEntry,
  paths,
}: { nodeBin: string; cliEntry: string; paths: SuperAgentPaths }): string {
  const stdoutPath = join(paths.logDir, 'coordinator.out.log')
  const stderrPath = join(paths.logDir, 'coordinator.err.log')
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>io.super-agent.coordinator</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapeXml(nodeBin)}</string>
    <string>--import</string>
    <string>tsx</string>
    <string>${escapeXml(cliEntry)}</string>
    <string>daemon</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>SUPER_AGENT_HOME</key>
    <string>${escapeXml(paths.homeDir)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${escapeXml(stdoutPath)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(stderrPath)}</string>
</dict>
</plist>
`
}

export function buildWatchdogPlistXml({
  nodeBin,
  cliEntry,
  paths,
  intervalSec = 60,
}: { nodeBin: string; cliEntry: string; paths: SuperAgentPaths; intervalSec?: number }): string {
  const stdoutPath = join(paths.logDir, 'watchdog.out.log')
  const stderrPath = join(paths.logDir, 'watchdog.err.log')
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>io.super-agent.watchdog</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapeXml(nodeBin)}</string>
    <string>--import</string>
    <string>tsx</string>
    <string>${escapeXml(cliEntry)}</string>
    <string>watchdog</string>
    <string>--once</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>SUPER_AGENT_HOME</key>
    <string>${escapeXml(paths.homeDir)}</string>
  </dict>
  <key>StartInterval</key>
  <integer>${intervalSec}</integer>
  <key>StandardOutPath</key>
  <string>${escapeXml(stdoutPath)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(stderrPath)}</string>
</dict>
</plist>
`
}

export function installLaunchdAgents(options: LaunchdInstallOptions): LaunchdInstallResult {
  const nodeBin = options.nodeBin ?? process.execPath
  const plistDir = options.plistDir ?? join(homedir(), 'Library', 'LaunchAgents')
  mkdirSync(plistDir, { recursive: true, mode: 0o755 })

  const daemonPlistPath = join(plistDir, 'io.super-agent.coordinator.plist')
  const watchdogPlistPath = join(plistDir, 'io.super-agent.watchdog.plist')

  writeFileSync(daemonPlistPath, buildCoordinatorPlistXml({ nodeBin, cliEntry: options.cliEntry, paths: options.paths }), { mode: 0o644 })
  chmodSync(daemonPlistPath, 0o644)
  writeFileSync(watchdogPlistPath, buildWatchdogPlistXml({ nodeBin, cliEntry: options.cliEntry, paths: options.paths }), { mode: 0o644 })
  chmodSync(watchdogPlistPath, 0o644)

  const shouldLoad = options.load === true && process.platform === 'darwin'
  if (shouldLoad) {
    const uid = typeof process.getuid === 'function' ? process.getuid() : 0
    for (const plist of [daemonPlistPath, watchdogPlistPath]) {
      try {
        execFileSync('launchctl', ['bootout', `gui/${uid}`, plist], { stdio: 'ignore' })
      } catch {
        // Ignore when agent is not currently loaded.
      }
      execFileSync('launchctl', ['bootstrap', `gui/${uid}`, plist], { stdio: 'pipe' })
    }
  }
  return { daemonPlistPath, watchdogPlistPath, loaded: shouldLoad }
}
