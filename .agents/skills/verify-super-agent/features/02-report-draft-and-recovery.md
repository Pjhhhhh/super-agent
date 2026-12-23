# 02 Report Draft and Recovery

## Sub-features
- 优先解析 `transcript_full.jsonl` 并兼容 `transcript.jsonl` 的字符串化工具参数与转义引号
- 真实 `observeWorkerEvent`（权限拒绝、异步错误）、`fail`、`needsReconcile`、`finishVerification` 失败路径自动留存未验收草稿 `report_draft`
- 通过 `sa_read report-draft:T-xx`（支持 `offset`/`limit`）分页读取完整 8,099+ 字符正文且明确标注未验收草稿态
- 升代重启时 `[前代交接摘要]` 自动带上草稿摘要与被拒原因

## How to get to it (user POV)
当后台 Worker 已经写出完整分析报告但 `sa_worker_report` 被权限拒绝或后续校验失败时，用户在失败通知中看到草稿保留提示，并可通过 `sa_read report-draft:T-xx` 完整查看草稿内容而不必重跑任务。

## Driving it with verify-feature.ts
```bash
node --import tsx .agents/skills/verify-super-agent/scripts/verify-feature.ts \
  --feature 02-report-draft-and-recovery \
  --evidence-dir .gemini/tmp/verify-evidence
```
夹具来源：`verification/fixtures/t36-real-transcript.jsonl` 与 `verification/fixtures/t36-real-transcript-full.jsonl`。
证据断言：
- `fullExtractLength`: `8099` 且包含真实 `deniedReason`
- `compactTruncatedReturnsNull`: `true`（仅存在被 `<truncated ...>` 截断的 `transcript.jsonl` 时诚实返回 `null`，绝不伪造残缺正文）
- `asyncErrorSavedDraft`: `true`（经 `domain.observeWorkerEvent` 自动落盘，未手工插桩）
- `paginatedTotalChars`: `8099` 且拼回全文与原始夹具一致
- `draftStatus`: `'unverified_draft'`，`verified: false`

## Gotchas
- `report_draft` 绝不能冒充正式 `completed` 交付报告；它仅用于保留已消耗额度生成的成果供人工查阅或下一代交接。
- 夹具必须保留 `call_mcp_tool` 嵌套结构；若退化成扁平 `sa_worker_report` 假 JSON 会掩盖解析缺陷。
