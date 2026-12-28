/** @author Pjh */
import { CoordinatorServer } from '../http-mcp.ts'
import { resolvePaths } from '../paths.ts'
import { defaultSettingsPath } from '../settings.ts'
import {
  callWorkerMcpTool,
  parseEvidenceFlag,
  parseIntFlag,
  type ParsedCliArgs,
} from './client.ts'

export async function runWorkerOrDaemonCommand(
  command: string,
  parsed: ParsedCliArgs,
  homeOverride?: string,
  settingsOverride?: string,
): Promise<boolean> {
  if (command === 'worker-progress' || command === 'worker-attention' || command === 'worker-report') {
    const tokenFile = parsed.flags.get('--token-file')
    const url = parsed.flags.get('--url')
    const evidence = parseEvidenceFlag(parsed.flags.get('--evidence'))

    if (command === 'worker-progress') {
      const checkpoint = parsed.flags.get('--checkpoint') ?? parsed.flags.get('--text') ?? ''
      if (!checkpoint.trim()) throw new Error('worker-progress 需要提供 --checkpoint <text>')
      const result = await callWorkerMcpTool({
        tokenFile,
        url,
        homeOverride,
        toolName: 'sa_worker_progress',
        toolArgs: {
          checkpoint: checkpoint.trim(),
          ...(evidence !== undefined ? { evidence } : {}),
        },
      })
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
      return true
    }

    if (command === 'worker-attention') {
      const kindRaw = parsed.flags.get('--kind') ?? 'question'
      if (kindRaw !== 'question' && kindRaw !== 'approval') {
        throw new Error('worker-attention 的 --kind 仅支持 question | approval')
      }
      const prompt = parsed.flags.get('--prompt') ?? parsed.flags.get('--text') ?? ''
      if (!prompt.trim()) throw new Error('worker-attention 需要提供 --prompt <text>')
      const optionsRaw = parsed.flags.get('--options')
      const options = optionsRaw ? optionsRaw.split(',').map(s => s.trim()).filter(Boolean) : undefined
      const result = await callWorkerMcpTool({
        tokenFile,
        url,
        homeOverride,
        toolName: 'sa_worker_attention',
        toolArgs: {
          kind: kindRaw,
          prompt: prompt.trim(),
          ...(options && options.length > 0 ? { options } : {}),
          ...(parsed.booleans.has('--dirty') ? { dirtyWorktree: true } : {}),
        },
      })
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
      return true
    }

    const hasAccepted = parsed.booleans.has('--accepted')
    const hasRejected = parsed.booleans.has('--rejected')
    if (hasAccepted && hasRejected) {
      throw new Error('worker-report 的 --accepted 与 --rejected 不能同时指定')
    }
    const summary = parsed.flags.get('--summary') ?? parsed.flags.get('--text') ?? ''
    if (!summary.trim()) throw new Error('worker-report 需要提供 --summary <text>')
    const version = parsed.flags.get('--requirements-version')
    const result = await callWorkerMcpTool({
      tokenFile,
      url,
      homeOverride,
      toolName: 'sa_worker_report',
      toolArgs: {
        summary: summary.trim(),
        accepted: !hasRejected,
        ...(version !== undefined ? { requirementsVersion: parseIntFlag(version, '--requirements-version', { min: 1 }) } : {}),
        ...(evidence !== undefined ? { evidence } : {}),
      },
    })
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    return true
  }

  if (command === 'daemon') {
    const portRaw = parsed.flags.get('--port')
    const port = portRaw !== undefined ? parseIntFlag(portRaw, '--port', { min: 1, max: 65535 }) : undefined
    const server = new CoordinatorServer({
      paths: resolvePaths({ homeDir: homeOverride }),
      settingsPath: settingsOverride ?? defaultSettingsPath(homeOverride),
      ...(port !== undefined ? { port } : {}),
    })
    const boundPort = await server.start()
    process.stdout.write(`${JSON.stringify({ status: 'listening', port: boundPort, mcpUrl: server.mcpUrl })}\n`)
    const shutdown = () => {
      void server.stop().then(() => process.exit(0))
    }
    process.on('SIGINT', shutdown)
    process.on('SIGTERM', shutdown)
    await new Promise(() => {})
    return true
  }

  return false
}
