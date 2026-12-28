# 07 — Auto-Route Concurrent Write & Continuity

## Sub-features
- Isolated daemon launched with `--policy auto-route`.
- Concurrent `local_only` write Tickets (`CONCURRENT_A.md` and `CONCURRENT_B.md`) forked from the same commit on `repoDir`: in `--live-hosts` mode, verify both `local_delivery` records show `merged === true && noNewCommit === false`, share the same non-empty `baseCommit`, and have overlapping `sa_worker_handle` execution windows (`max(startA, startB) < min(endA, endB)`); the second Ticket automatically rebases onto the advanced main branch and fast-forwards cleanly.
- Main checkout verification: both files exist on disk and in `HEAD` (`git rev-list --count HEAD >= initial + 2`) with `git status --porcelain` empty.
- Real `bin/auto-route-hook.mjs` interception returning `terminationBehavior: 'terminate'` (foreground heavy model 0 calls).

## How to get to it (user POV)
With `/sa on` enabled, users send a multi-task request in one turn. `ResidentRouter` splits it into parallel isolated Git worktree write Tickets, and both results land cleanly in the user's main checkout once finished.

## Driving it with control-super-agent
Automated runner (offline Git + Hook verification):
```bash
node .agents/skills/verify-super-agent/scripts/run-scenario.mjs \
  --scenario 07 \
  --evidence-dir .gemini/tmp/verify-evidence
```
Full live-host run (real `Hook -> ResidentRouter -> 2 parallel AGY Workers -> rebase landing`):
```bash
node .agents/skills/verify-super-agent/scripts/run-scenario.mjs \
  --scenario 07 --live-hosts \
  --evidence-dir .gemini/tmp/verify-evidence
```

## Gotchas
- Always check **both** files inside `state.repoDir` (not just inside `/worktrees/`).
- In offline mode (no `--live-hosts`), Hook checks `/sa status` while Git rebase-landing drives `WorkspaceManager.tryFastForwardLocalOnly` against two real linked worktrees.
