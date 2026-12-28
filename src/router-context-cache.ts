/** @author Pjh */
import { existsSync, statSync } from 'node:fs'
import { isNoWorkspace } from './contracts.ts'
import { callDecisionMemory } from './decision-memory.ts'
import { isFeatureEnabled } from './features.ts'
import type { Domain } from './domain.ts'
import type { AppliedRouterOp, TurnEnvelope } from './resident-router.ts'
import type { Store } from './store.ts'

export interface RouterTurnDigestEntry {
  readonly triggerId: string
  readonly userText: string
  readonly reply: string
  readonly ops: readonly string[]
  readonly at: string
}

const MAX_DIGEST_ENTRIES = 5
const MAX_INLINE_PROJECT_MEMORIES = 5
const MAX_INLINE_SESSION_MEMORIES = 3

function compactLine(raw: string, maxLen: number): string {
  const flat = raw.replace(/\s+/g, ' ').trim()
  return flat.length > maxLen ? `${flat.slice(0, maxLen)}…` : flat
}

function digestKey(envelope: TurnEnvelope): string {
  if (envelope.kind === 'external_source') {
    return `external:${envelope.sourceScope}\0${envelope.workspace}`
  }
  return `window:${envelope.surface}\0${envelope.clientSessionId}\0${envelope.workspace}`
}

export function readRouterTurnDigest(store: Store, envelope: TurnEnvelope): readonly RouterTurnDigestEntry[] {
  if (envelope.kind !== 'window') return []
  const stored = store.getDoc<RouterTurnDigestEntry[]>('router_context_digest', digestKey(envelope))
  return Array.isArray(stored) ? stored.slice(-MAX_DIGEST_ENTRIES) : []
}

export function recordRouterTurnDigest(input: {
  readonly store: Store
  readonly envelope: TurnEnvelope
  readonly items: readonly { readonly triggerId: string; readonly text: string }[]
  readonly reply: string
  readonly appliedOps: readonly AppliedRouterOp[]
  readonly at: string
}): void {
  const { store, envelope, items, reply, appliedOps, at } = input
  if (envelope.kind !== 'window' || items.length === 0) return
  const key = digestKey(envelope)
  const existing = readRouterTurnDigest(store, envelope)
  const nextEntry: RouterTurnDigestEntry = {
    triggerId: items.at(-1)!.triggerId,
    userText: compactLine(items.map(i => i.text).join(' / '), 180),
    reply: compactLine(reply, 200),
    ops: [...new Set(appliedOps.map(op => op.toolName))],
    at,
  }
  store.saveDoc('router_context_digest', key, [...existing, nextEntry].slice(-MAX_DIGEST_ENTRIES))
}

interface RecalledMemoryItem {
  readonly topic?: unknown
  readonly text?: unknown
  readonly scope?: unknown
  readonly state?: unknown
}

function extractMemoryItems(res: unknown): readonly RecalledMemoryItem[] {
  if (typeof res !== 'object' || res === null) return []
  const sc = (res as { structuredContent?: unknown }).structuredContent
  if (typeof sc !== 'object' || sc === null) return []
  const items = (sc as { items?: unknown }).items
  return Array.isArray(items) ? (items as RecalledMemoryItem[]) : []
}

export function buildRouterContinuityLines(input: {
  readonly domain: Domain
  readonly envelope: TurnEnvelope
  readonly includeTurnDigest: boolean
}): string[] {
  const { domain, envelope, includeTurnDigest } = input
  if (envelope.kind !== 'window') return []
  const lines: string[] = []
  if (isFeatureEnabled(domain.getSettings(), 'decisionMemory') && !isNoWorkspace(envelope.workspace) && existsSync(envelope.workspace)) {
    let isDir = false
    try { isDir = statSync(envelope.workspace).isDirectory() } catch {}
    if (isDir) {
      const seenTopics = new Set<string>()
      const recalled: Array<{ readonly scope: string; readonly topic: string; readonly text: string }> = []
      const scopeArg = {
        workspace: envelope.workspace,
        channel: { surface: envelope.surface, clientSessionId: envelope.clientSessionId },
      }
      for (const [scopeName, limit] of [
        ['project', MAX_INLINE_PROJECT_MEMORIES],
        ['session', MAX_INLINE_SESSION_MEMORIES],
      ] as const) {
        try {
          const res = callDecisionMemory(domain, scopeArg, { action: 'recall', scope: scopeName, limit })
          for (const item of extractMemoryItems(res)) {
            if (item.state !== 'active') continue
            const topic = typeof item.topic === 'string' ? item.topic.trim() : ''
            const text = typeof item.text === 'string' ? item.text.trim() : ''
            if (!topic || !text || seenTopics.has(`${scopeName}:${topic}`)) continue
            seenTopics.add(`${scopeName}:${topic}`)
            recalled.push({ scope: scopeName, topic, text: compactLine(text, 140) })
          }
        } catch {}
      }
      if (recalled.length > 0) {
        lines.push('长期决定快照 (Inline 摘要；详情或历史修订可调 sa_memory recall/history):')
        for (const mem of recalled) {
          lines.push(`- [${mem.scope}:${mem.topic}] ${mem.text}`)
        }
      }
    }
  }
  if (includeTurnDigest) {
    const digest = readRouterTurnDigest(domain.store, envelope)
    if (digest.length > 0) {
      lines.push(`前序对话连续性摘要 (会话轮转自动恢复最近 ${digest.length} 轮):`)
      for (const entry of digest) {
        const opsLabel = entry.ops.length > 0 ? ` [${entry.ops.join(',')}]` : ''
        lines.push(`- [${entry.at}]${opsLabel} 用户: ${entry.userText} -> Router: ${entry.reply}`)
      }
    }
  }
  return lines
}
