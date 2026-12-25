/** @author Pjh */
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { SuperAgentPaths } from './paths.ts'

export interface LaunchdInstallOptions {
  readonly paths: SuperAgentPaths
  readonly nodeBin?: string
  readonly cliEntry: string
  readonly releaseDir?: string
  readonly sourceRepoDir?: string
  readonly plistDir?: string
  readonly load?: boolean
  readonly envPath?: string
}

export interface LaunchdInstallResult {
  readonly daemonPlistPath: string
  readonly watchdogPlistPath: string
  readonly loaded: boolean
}

export interface LaunchdUninstallOptions {
  readonly plistDir?: string
  readonly unload?: boolean
}

export interface LaunchdUninstallResult {
  readonly daemonPlistPath: string
  readonly watchdogPlistPath: string
  readonly unloaded: boolean
  readonly removed: readonly string[]
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

function buildOptionalReleaseEnvXml(releaseDir?: string, sourceRepoDir?: string): string {
  const lines: string[] = []
  if (releaseDir?.trim()) {
    lines.push("    <key>SUPER_AGENT_RELEASE_DIR</key>\n    <string>" + escapeXml(releaseDir.trim()) + "</string>")
  }
  if (sourceRepoDir?.trim()) {
    lines.push("    <key>SUPER_AGENT_SOURCE_REPO</key>\n    <string>" + escapeXml(sourceRepoDir.trim()) + "</string>")
  }
  return lines.length > 0 ? "\n" + lines.join("\n") : ""
}

function resolveLaunchdEnv(nodeBin: string, envPath?: string): { readonly workDir: string; readonly path: string; readonly home: string } | null {
  return {
    workDir: '',
    path: (envPath ?? process.env.PATH)?.trim()
      || [...new Set([dirname(nodeBin), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'])].join(':'),
    home: homedir(),
  }
}

export function buildCoordinatorPlistXml({
  nodeBin,
  cliEntry,
  paths,
  envPath,
  releaseDir,
  sourceRepoDir,
}: { nodeBin: string; cliEntry: string; paths: SuperAgentPaths; envPath?: string; releaseDir?: string; sourceRepoDir?: string }): string {
  const stdoutPath = join(paths.logDir, 'coordinator.out.log')
  const stderrPath = join(paths.logDir, 'coordinator.err.log')
  const workDir = releaseDir?.trim() || resolve(dirname(cliEntry), '..')
  const env = resolveLaunchdEnv(nodeBin, envPath)!
  const extraEnv = buildOptionalReleaseEnvXml(releaseDir, sourceRepoDir)
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>io.super-agent.coordinator</string>
  <key>WorkingDirectory</key>
  <string>${escapeXml(workDir)}</string>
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
    <key>HOME</key>
    <string>${escapeXml(env.home)}</string>
    <key>PATH</key>
    <string>${escapeXml(env.path)}</string>
    <key>SUPER_AGENT_HOME</key>
    <string>${escapeXml(paths.homeDir)}</string>${extraEnv}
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
  envPath,
  releaseDir,
  sourceRepoDir,
}: { nodeBin: string; cliEntry: string; paths: SuperAgentPaths; intervalSec?: number; envPath?: string; releaseDir?: string; sourceRepoDir?: string }): string {
  const stdoutPath = join(paths.logDir, 'watchdog.out.log')
  const stderrPath = join(paths.logDir, 'watchdog.err.log')
  const workDir = releaseDir?.trim() || resolve(dirname(cliEntry), '..')
  const env = resolveLaunchdEnv(nodeBin, envPath)!
  const extraEnv = buildOptionalReleaseEnvXml(releaseDir, sourceRepoDir)
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>io.super-agent.watchdog</string>
  <key>WorkingDirectory</key>
  <string>${escapeXml(workDir)}</string>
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
    <key>HOME</key>
    <string>${escapeXml(env.home)}</string>
    <key>PATH</key>
    <string>${escapeXml(env.path)}</string>
    <key>SUPER_AGENT_HOME</key>
    <string>${escapeXml(paths.homeDir)}</string>${extraEnv}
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
  mkdirSync(options.paths.logDir, { recursive: true, mode: 0o700 })

  const daemonPlistPath = join(plistDir, 'io.super-agent.coordinator.plist')
  const watchdogPlistPath = join(plistDir, 'io.super-agent.watchdog.plist')

  let mergedEnvPath = options.envPath
  if (!mergedEnvPath && existsSync(daemonPlistPath)) {
    try {
      const existingXml = readFileSync(daemonPlistPath, 'utf8')
      const pathMatch = /<key>PATH<\/key>\s*<string>([^<]+)<\/string>/.exec(existingXml)
      if (pathMatch?.[1]) {
        const priorParts = pathMatch[1].trim().split(':').filter(Boolean)
        const currentParts = (process.env.PATH ?? '').trim().split(':').filter(Boolean)
        const merged = [...new Set([...priorParts, ...currentParts])]
        if (merged.length > 0) mergedEnvPath = merged.join(':')
      }
    } catch {}
  }

  writeFileSync(daemonPlistPath, buildCoordinatorPlistXml({ nodeBin, cliEntry: options.cliEntry, paths: options.paths, envPath: mergedEnvPath, releaseDir: options.releaseDir, sourceRepoDir: options.sourceRepoDir }), { mode: 0o644 })
  chmodSync(daemonPlistPath, 0o644)
  writeFileSync(watchdogPlistPath, buildWatchdogPlistXml({ nodeBin, cliEntry: options.cliEntry, paths: options.paths, envPath: mergedEnvPath, releaseDir: options.releaseDir, sourceRepoDir: options.sourceRepoDir }), { mode: 0o644 })
  chmodSync(watchdogPlistPath, 0o644)

  const shouldLoad = options.load === true && process.platform === 'darwin'
  if (shouldLoad) {
    const uid = typeof process.getuid === 'function' ? process.getuid() : 0
    for (const plist of [daemonPlistPath, watchdogPlistPath]) {
      try {
        execFileSync('launchctl', ['bootout', `gui/${uid}`, plist], { stdio: 'ignore' })
      } catch {}
      execFileSync('launchctl', ['bootstrap', `gui/${uid}`, plist], { stdio: 'pipe' })
    }
  }
  return { daemonPlistPath, watchdogPlistPath, loaded: shouldLoad }
}

export function uninstallLaunchdAgents(options: LaunchdUninstallOptions = {}): LaunchdUninstallResult {
  const plistDir = options.plistDir ?? join(homedir(), 'Library', 'LaunchAgents')
  const daemonPlistPath = join(plistDir, 'io.super-agent.coordinator.plist')
  const watchdogPlistPath = join(plistDir, 'io.super-agent.watchdog.plist')
  const plists = [daemonPlistPath, watchdogPlistPath]

  const shouldUnload = options.unload !== false && process.platform === 'darwin'
  if (shouldUnload) {
    const uid = typeof process.getuid === 'function' ? process.getuid() : 0
    for (const plist of plists) {
      try {
        execFileSync('launchctl', ['bootout', `gui/${uid}`, plist], { stdio: 'ignore' })
      } catch {}
    }
  }

  const removed: string[] = []
  for (const plist of plists) {
    if (existsSync(plist)) {
      unlinkSync(plist)
      removed.push(plist)
    }
  }
  return { daemonPlistPath, watchdogPlistPath, unloaded: shouldUnload, removed }
}
