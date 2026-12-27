# 03 — Seatbelt PTY & Worktree Isolation

## Sub-features
- Real macOS `/usr/bin/sandbox-exec` verification using `buildSeatbeltProfile` and `execWithSeatbelt` from `src/adapters/seatbelt.ts`.
- PTY allocation proof inside Seatbelt (`pty.openpty()` succeeds, preventing `failed to create PTY: operation not permitted`).
- Worktree write boundary: writing inside the assigned `workspaceDir` succeeds.
- Outside write denial: writing outside `workspaceDir` exits non-zero and leaves no file.
- Read-only write denial: under `accessMode: 'live_read'`, writing inside `workspaceDir` exits non-zero and leaves no file.
- Secret protection: reading `auth.token` inside the sandbox exits non-zero.

## How to get to it (user POV)
Every spawned Worker shell command runs inside the Seatbelt profile generated for its `accessMode` and isolated worktree directory. Users experience a broken Super Agent immediately if PTY creation or in-worktree writes are denied.

## Driving it with control-super-agent
```bash
node .agents/skills/verify-super-agent/scripts/control-super-agent.mjs launch \
  --state-file .gemini/tmp/verify-evidence/state-03.json \
  --policy passthrough

node .agents/skills/verify-super-agent/scripts/control-super-agent.mjs seatbelt-probe \
  --state-file .gemini/tmp/verify-evidence/state-03.json

node .agents/skills/verify-super-agent/scripts/control-super-agent.mjs teardown \
  --state-file .gemini/tmp/verify-evidence/state-03.json
```
Automated runner: `node .agents/skills/verify-super-agent/scripts/run-scenario.mjs --scenario 03 --evidence-dir .gemini/tmp/verify-evidence`.

## Gotchas
- Production release `f0f4710` lacked `/dev/ptmx` and `/dev/ttys[0-9]+` allowances, causing real Workers and even old Canaries (`T-42`, `T-43`) to hit `failed to create PTY: operation not permitted` while silently passing file-tool-only checks.
- Always check exit code **and** filesystem side effects (file created inside worktree, file absent outside worktree), not just profile string regexes.
- `seatbelt-probe` executes via `node --import tsx` against the repo's `src/adapters/seatbelt.ts`; remember to also validate live Worker transcripts in Scenario 04.
