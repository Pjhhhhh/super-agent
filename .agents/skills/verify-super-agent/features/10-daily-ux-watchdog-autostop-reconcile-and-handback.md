# 10 Daily UX: Watchdog Auto-Pause, Reconcile & Handback

> 状态：已关闭，不跑（覆盖已关闭功能 `features.watchdogAutoStop` / `features.sourcePolling`，脚本保留）。

Covers end-to-end daily reliability and recovery flows via real CLI, Worker MCP, Router Fast Path, and Event entrypoints:

1. **Watchdog zero-LLM anomaly auto-pause + clean receipt + title Fast Path recovery**: submit a standard task, emit 3 identical `POST /mcp/worker` `sa_worker_progress` checkpoints, trigger CLI `super-agent watchdog --once`, verify `paused` status and clean receipt formatting (`formatOutboxReceipts`, zero standalone `T-\d+`), then send `恢复 <标题> 任务` through `POST /router/turn` verifying `route === 'fast_path'`, `routerInvoked === false`, and `generation >= 2`.
2. **Event handback re-evaluation loop**: `sa_subscribe` a GitHub thread, ingest via `POST /events` (`fast_path_direct`), call `POST /mcp/worker` `sa_worker_handback`, verify `[事件退回待重评]` notice is enqueued and `event_handled` is cleared so `sa_submit({ eventRef })` creates a fresh follow-up ticket cleanly.
