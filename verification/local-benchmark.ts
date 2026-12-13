/** Offline scheduling experiment. No real accounts, model API, git, network or desktop. */
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { performance } from 'node:perf_hooks'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { Domain } from '../src/domain.ts'
import { InMemoryExecutorAdapter } from '../src/in-memory-adapter.ts'
import { OutboxRelay } from '../src/outbox-relay.ts'

const strategies = ['subscribed', 'without_direct', 'single_neutral', 'single_prefer_delegation'] as const
type Strategy = typeof strategies[number]
const channel = { surface: 'codex-cli', clientSessionId: 'benchmark' } as const
const workspace = tmpdir()
const maxLatencyMs = 10_000
const minuteMs = 300
const assessmentMs = 20
const toolMs = [20, 20, 35, 35]
const elapsed = (start: number) => performance.now() - start

export function distribution(samples: readonly number[]) {
  const sorted = [...samples].sort((a, b) => a - b)
  const percentile = (p: number) => sorted[Math.ceil(p * sorted.length) - 1] ?? null
  return { n: sorted.length, min: sorted[0] ?? null, p50: percentile(0.5), p95: percentile(0.95), max: sorted.at(-1) ?? null }
}

function fixture(onAfterStart?: () => void) {
  const domain = new Domain({ dbPath: ':memory:' })
  const memory = new InMemoryExecutorAdapter({ onAfterStart })
  async function dispatch() {
    const tick = await domain.dispatchTick({ memory })
    assert.deepEqual(tick.errors, [])
    return tick
  }
  async function finish(id: string, summary: string) {
    const ticket = domain.get(id)!
    memory.markExited(ticket.assignmentId!)
    const completed = await domain.complete(id, {
      assignmentId: ticket.assignmentId!, generation: ticket.generation, requirementsVersion: ticket.requirementsVersion,
      accepted: true, summary,
    }, memory)
    assert.equal(completed.status, 'completed')
  }
  return { domain, memory, dispatch, finish }
}

export async function replay(strategy: Strategy, waves = 5) {
  let arrival = 0
  const started: number[] = []
  const { domain, memory, dispatch, finish } = fixture(() => { started.push(elapsed(arrival)) })
  const relay = new OutboxRelay({ store: domain.store, coalesceMs: 0, notificationsEnabled: false, listSessions: () => [] })
  const ms = { accepted: [] as number[], started, tool: [] as number[],
    completed: [] as number[], acknowledged: [] as number[], visible: [] as number[] }
  let direct = 0, routed = 0, cancelled = 0, messages = 0, delegated = 0
  const startedAt = performance.now()
  try {
    for (let wave = 0; wave < waves; wave++) {
      // Four simultaneous requests, two updates per request, one cancellation,
      // and 47 chat/CI messages per burst. All strategies see the same order.
      arrival = performance.now()
      const jobs = toolMs.map((duration, i) => {
        const name = 'job-' + wave + '-' + i
        const thread = 'github:benchmark/repo#' + (wave * 4 + i + 1)
        const [ticket] = domain.submit({ opId: name, message: name, workspace, channel,
          tasks: [{ title: name, instructions: name, role: 'worker', mode: 'live_read',
            threads: strategy === 'subscribed' ? [thread] : [] }] })
        ms.accepted.push(elapsed(arrival))
        messages++
        routed++
        return { id: ticket!.id, coreId: ticket!.coreId, thread, name, duration, updates: [] as string[] }
      })
      const launches = await dispatch()
      assert.equal(launches.launched.length, jobs.length)
      for (const job of jobs) {
        assert.equal(domain.get(job.id)?.status, 'running')
      }
      for (const job of jobs) {
        for (let i = 0; i < 2; i++) {
          const text = job.name + '-update-' + i
          const result = domain.ingestEvent({ opId: text, source: 'github', workspace, thread: job.thread, text })
          messages++
          job.updates.push(text)
          if (result.route === 'fast_path_direct') {
            assert.deepEqual(result.fanoutTicketIds, [job.id])
            direct++
          } else {
            assert.equal(result.route, 'slow_path_router')
            domain.follow({ id: job.id, text, opId: 'attach-' + text })
            routed++
          }
        }
      }
      await dispatch()
      for (const { id, updates } of jobs) {
        const ticket = domain.get(id)!
        assert.equal(ticket.requirementsVersion, 3)
        const inputs = memory.inspectSession(ticket.assignmentId!)!.deliveredInputs
        assert.deepEqual(inputs.map(input => input.text), updates)
      }
      const stopped = jobs.pop()!
      domain.control({ id: stopped.id, action: 'cancel', opId: 'stop-' + wave })
      await dispatch()
      assert.equal(domain.get(stopped.id)?.status, 'cancelled')
      messages++
      cancelled++

      const run = async (job: typeof jobs[number]) => {
        ms.tool.push(elapsed(arrival))
        await sleep(job.duration)
        await finish(job.id, job.name + '-done')
        ms.completed.push(elapsed(arrival))
        const items = relay.consumeForHeartbeat(channel.surface, channel.clientSessionId,
          new Map([[job.coreId, job.id]]), workspace)
        assert.equal(items.length, 1)
        assert.equal(items[0]!.ticketId, job.id)
        assert.equal(items[0]!.text, job.name + '-done')
        assert.equal(relay.acknowledge(channel.surface, channel.clientSessionId, workspace, [items[0]!.ackId]), 1)
        assert.equal(domain.store.outbox.status(items[0]!.id), 'sent')
        ms.acknowledged.push(elapsed(arrival))
      }
      // These are fixed scheduling choices, not predictions of prompt compliance.
      let foreground: Promise<void> | undefined
      const background: Promise<void>[] = []
      for (const job of jobs) {
        const inline = strategy === 'single_neutral' ||
          (strategy === 'single_prefer_delegation' && job.duration === 20)
        if (inline) foreground = foreground ? foreground.then(() => run(job)) : run(job)
        else { background.push(run(job)); delegated++ }
      }
      for (let i = 0; i < 47; i++) {
        const opId = 'noise-' + wave + '-' + i
        const source = i % 2 ? 'chat' : 'github'
        const result = domain.ingestEvent({ opId, workspace, source, thread: source + ':bench/noise',
          text: i % 2 ? 'chat' : 'CI green', human: false })
        assert.equal(result.route, 'slow_path_router')
        messages++
        routed++
      }
      await Promise.all([foreground, ...background])
    }
    const rows = domain.store.listTicketIndices()
    assert.equal(rows.length, 4 * waves)
    assert.equal(memory.spawnCount, rows.length)
    assert.equal(domain.store.listLeases().length, 0)
    const completed = rows.filter(t => t.status === 'completed').length
    const replies = domain.store.listOutbox().filter(item => item.kind === 'reply')
    assert.equal(replies.length, completed)
    const unique = new Set(replies.map(item => item.ticketId))
    const counts = { messages, requests: rows.length, completed, cancelled, direct, routed, delegated,
      incomplete: rows.length - completed, unfinished: rows.length - completed - cancelled,
      undelivered: replies.filter(item => item.status !== 'sent').length,
      repeated: replies.length - unique.size, misrouted: replies.filter(item =>
        !rows.some(t => t.coreId === item.ticketId && item.text === t.title + '-done')).length,
      overDeadline: ms.acknowledged.filter(n => n > maxLatencyMs).length }
    return { strategy, counts, ms, runMs: elapsed(startedAt) }
  } finally { relay.stop(); domain.close() }
}

// Feed one Thread in real elapsed time. New events while a candidate is being
// evaluated remain pending until the next dispatch. One Decision can cover many Triggers.
export async function batch(rate: number) {
  const { domain, memory, dispatch, finish } = fixture()
  const thread = 'github:benchmark/repo#1'
  assert.ok(Number.isSafeInteger(rate) && rate >= 1 && rate <= 40)
  const intervalMs = minuteMs / rate
  const calls: number[] = []
  const arrivals: number[] = []
  const start = performance.now()
  let n = 0, consumed = 0
  function receive() {
    const index = n++
    arrivals.push(elapsed(start))
    const result = domain.ingestEvent({ opId: 'batch-' + index, workspace, source: 'github',
      thread, text: 'candidate-' + index, precheck: true })
    assert.equal(result.route, 'slow_path_router')
  }
  try {
    while (consumed < rate) {
      if (n === consumed) {
        const delay = n * intervalMs - elapsed(start)
        if (delay > 0) await sleep(delay)
        receive()
      }
      consumed = n
      const tick = await dispatch()
      assert.equal(tick.launched.length, 1)
      const id = tick.launched[0]!
      assert.equal(domain.get(id)?.role, 'router')
      const t = performance.now()
      // Actually ingest arrivals during the running Eval, not after completion.
      while (n < rate && start + n * intervalMs < t + assessmentMs) {
        const delay = n * intervalMs - elapsed(start)
        if (delay > 0) await sleep(delay)
        receive()
      }
      const remaining = assessmentMs - elapsed(t)
      if (remaining > 0) await sleep(remaining)
      await finish(id, JSON.stringify({ action: 'ignore', reason: 'benchmark-noise' }))
      calls.push(elapsed(t))
    }
    const decisions = domain.store.decisions.byThread(thread)
    const triggers = decisions.flatMap(d => d.triggerIds)
    assert.equal(memory.spawnCount, calls.length)
    assert.equal(decisions.length, calls.length)
    assert.ok(decisions.every(d => d.kind === 'ignore'))
    assert.equal(triggers.length, rate)
    assert.equal(new Set(triggers).size, rate)
    const texts = triggers.map(id => domain.store.triggers.get(id)?.text)
    assert.deepEqual(texts, Array.from({ length: rate }, (_, i) => 'candidate-' + i))
    const total = calls.reduce((a, b) => a + b, 0)
    return { rate, candidates: n, decisions: decisions.length, meanBatch: n / calls.length,
      callMs: distribution(calls), meanCallMs: total / calls.length, perDecisionMs: total / decisions.length, perTriggerMs: total / n,
      arrivalSpanMs: arrivals.at(-1)! - arrivals[0]!, runMs: elapsed(start) }
  } finally { domain.close() }
}

export async function benchmark() {
  const trials: Awaited<ReturnType<typeof replay>>[] = []
  const batches: Awaited<ReturnType<typeof batch>>[] = []
  const rates = [1, 5, 10, 20, 40]
  for (let i = 0; i < 5; i++) {
    for (let j = 0; j < strategies.length; j++) trials.push(await replay(strategies[(i + j) % strategies.length]!))
    for (let j = 0; j < rates.length; j++) batches.push(await batch(rates[(i + j) % rates.length]!))
  }
  const groups = strategies.map(strategy => {
    const runs = trials.filter(t => t.strategy === strategy)
    const phases = Object.keys(runs[0]!.ms) as (keyof typeof runs[number]['ms'])[]
    const perRun = runs.map(t => t.counts)
    return { strategy, repetitions: runs.length, perRun,
      runMs: distribution(runs.map(t => t.runMs)),
      latencyMs: Object.fromEntries(phases.map(key => [key, distribution(runs.flatMap(t => t.ms[key]))])) }
  })
  const batching = rates.map(rate => {
    const runs = batches.filter(b => b.rate === rate)
    return { rate, repetitions: runs.length, measurements: runs,
      batchSize: distribution(runs.map(b => b.meanBatch)), meanCallMs: distribution(runs.map(b => b.meanCallMs)), perDecisionMs: distribution(runs.map(b => b.perDecisionMs)),
      perTriggerMs: distribution(runs.map(b => b.perTriggerMs)) }
  })
  return {
    method: { node: process.version, sqlite: process.versions.sqlite, platform: process.platform,
      domain: 'SQLite :memory:', router: 'deterministic', worker: 'InMemoryExecutorAdapter',
      arrival: '5 bursts of 60 messages, 4 work requests each, one cancellation per burst',
      inline: 'neutral: all, prefer delegation: 20ms jobs only, other groups: none',
      routed: 'work + slow path inputs, excluding direct control', toolMs, maxLatencyMs, minuteMs, assessmentMs,
      callIncludes: 'timer + overlapping intake + Domain.complete', visible: 'unobserved',
      usage: { router: { cached: null, uncached: null }, worker: { cached: null, uncached: null }, cost: null } },
    groups, batching,
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  console.log(JSON.stringify(await benchmark()))
}
