/** @author Pjh */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { extractLatestReportDraftFromTranscript } from '../src/adapters/agy-report-draft.ts'
import { formatReceiptBody } from '../src/receipt-format.ts'

function withTempBrain(run: (brainDir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'sa-report-draft-receipt-'))
  try {
    run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function writeTranscript(brainDir: string, sessionId: string, rows: readonly Record<string, unknown>[]): void {
  const logsDir = join(brainDir, sessionId, '.system_generated', 'logs')
  mkdirSync(logsDir, { recursive: true })
  const content = rows.map(r => JSON.stringify(r)).join('\n') + '\n'
  writeFileSync(join(logsDir, 'transcript.jsonl'), content, 'utf8')
}

test('report-draft: 真实转录结构反例 — 不得将 Worker 初始提示词误抓为 deniedReason', () => {
  withTempBrain(brainDir => {
    const sid = 'sess-worker-prompt-only'
    writeTranscript(brainDir, sid, [
      {
        type: 'USER_INPUT',
        role: 'user',
        content: [
          '<USER_REQUEST>',
          '[Super Agent Worker Assignment]',
          'ticketId: T-02',
          'assignmentId: 6f9881882232d322b5f0025c37977ac1',
          'generation: 2',
          '[执行纪律]',
          '- 结束前调用 sa_worker_report 提交完整结果。',
          '- 禁止调用 invoke_subagent、define_subagent、run_workflow 或 swarm。',
          '</USER_REQUEST>',
        ].join('\n'),
      },
      {
        type: 'MODEL_RESPONSE',
        role: 'assistant',
        tool_calls: [
          {
            name: 'call_mcp_tool',
            args: {
              ServerName: 'super-agent-worker',
              ToolName: 'sa_worker_report',
              Arguments: {
                summary: '已完成 summarize.mjs 与 4 项测试',
                accepted: true,
                requirementsVersion: 1,
                evidence: ['node --test passed'],
              },
            },
          },
        ],
      },
    ])
    const draft = extractLatestReportDraftFromTranscript([brainDir], sid)
    assert.ok(draft !== null, '应提取出 sa_worker_report 草稿')
    assert.equal(draft.summary, '已完成 summarize.mjs 与 4 项测试')
    assert.equal(draft.accepted, true)
    assert.equal(draft.deniedReason, undefined, `不得误抓用户提示词为 deniedReason，实际: ${String(draft.deniedReason)}`)
  })
})

test('report-draft: 正例对照 — 真实工具拒绝/报错仍提取 deniedReason 且不含 <USER_REQUEST>', () => {
  withTempBrain(brainDir => {
    const sid = 'sess-worker-real-denied'
    writeTranscript(brainDir, sid, [
      {
        type: 'USER_INPUT',
        role: 'user',
        content: '<USER_REQUEST>\n[Super Agent Worker Assignment]\n- 结束前调用 sa_worker_report\n- 禁止调用 invoke_subagent\n</USER_REQUEST>',
      },
      {
        type: 'MODEL_RESPONSE',
        role: 'assistant',
        tool_calls: [
          {
            name: 'sa_worker_report',
            args: { summary: '初版报告草稿', accepted: true, requirementsVersion: 1 },
          },
        ],
      },
      {
        type: 'TOOL_RESULT',
        role: 'tool',
        status: 'ERROR',
        content: 'sa_worker_report denied: 隔离写工作树仍存在 1 项未提交改动',
      },
    ])
    const draft = extractLatestReportDraftFromTranscript([brainDir], sid)
    assert.ok(draft !== null)
    assert.equal(draft.summary, '初版报告草稿')
    assert.ok(draft.deniedReason?.includes('隔离写工作树仍存在 1 项未提交改动'))
    assert.ok(!draft.deniedReason?.includes('<USER_REQUEST>'))
  })
})

test('receipt-format: 脱敏 report-draft:T-xx 引导语不得留下损坏命令并保持代码块字节级保真', () => {
  const codeBlock = '```text\nsa_read report-draft:T-02\n```'
  const raw = [
    '「汇总脚本」 需人工核对 (Watchdog 检测到孤儿工单: Worker 已静默退出但未汇报结果；已保留未验收报告草稿，可通过 sa_read report-draft:T-02 分页查看全文)',
    codeBlock,
  ].join('\n')
  const out = formatReceiptBody(raw, '汇总脚本').text
  assert.ok(!out.split(codeBlock)[0]!.includes('T-02'), `散文段不得泄漏内部编号 T-02: ${out}`)
  assert.ok(!out.includes('sa_read report-draft:)'), `不得留下损坏引用 sa_read report-draft:): ${out}`)
  assert.ok(!/sa_read\s+report-draft:\s*(?=[)）\s]|$)/.test(out.split(codeBlock)[0]!), `散文段不得留下损坏 sa_read report-draft:: ${out}`)
  assert.ok(out.includes('侧栏面板') || out.includes('查看报告草稿'), `应保留可读查看引导: ${out}`)
  assert.ok(out.includes(codeBlock), 'fenced code block 必须字节级保真')
})
