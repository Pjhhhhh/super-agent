# 08 — Daily UX Lifecycle: `/direct`, Fast Path, Push-Claim & Recovery

## Sub-features
- `/direct` single-turn lease granted on `PreInvocation`, allows workspace `write_file` in `PreToolUse`, and auto-revokes on the next ordinary user turn.
- Zero-LLM Fast Path title control (`暂停 <title>` / `恢复 <title> 任务`) via `POST /router/turn` returning `route === 'fast_path'` and `routerInvoked === false`.
- AGY App idle push-claim loop against a loopback ConnectRPC stub (`GetConversation` + `SendUserCascadeMessage`): `[后台回执] 同步结果` delivers clean human Markdown (zero standalone internal ticket IDs), drains `sa_outbox`, rejects replay/cross-session claim attempts, and injects `[Super Agent 最近后台回执上下文` into the next `/direct` turn.
- Worker `PreToolUse` hard denial across sensitive state files (`auto-route-policy.json`, `settings.json`, `worker-sessions.json`, `direct-turns/`).
- Real CLI `takeover` across surfaces and non-empty `panel` HTML snapshot free of raw `[T-` prefixes.

## Driving it with control-super-agent
Automated runner:
```bash
node .agents/skills/verify-super-agent/scripts/run-scenario.mjs --scenario 08 --evidence-dir .gemini/tmp/verify-evidence
```

## Gotchas
- Push-claim uses a one-time in-memory nonce drained on first valid claim; replay tests verify both empty pending outbox and rejected `/router/push-claim` requests (HTTP `404`/`403`).
- Offline mode can settle the Worker ticket via real HTTP `POST /mcp/worker` (`sa_worker_report`) authenticated with the assignment's own `worker-tokens/<assignmentId>-g1.token` so the real outbox receipt path runs deterministically without spending LLM quota.
