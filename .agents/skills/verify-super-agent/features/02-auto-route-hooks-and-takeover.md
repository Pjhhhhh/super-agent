# 02 — Auto-Route Hooks & Takeover

## Sub-features
- Dual-host hook entrypoint (`bin/auto-route-hook.mjs`) for AGY (`PreInvocation`, `PreToolUse`) and Codex (`UserPromptSubmit`, `PreToolUse`).
- Passthrough mode returning `{}` immediately with exit code `0` for both hosts.
- AGY host version compatibility fallback when `SA_AGY_VERSION_OVERRIDE` reports an unsupported version (e.g. `1.8.0`): outputs `{}` and writes `host compatibility fallback` to `stderr`.
- Write-tool `PreToolUse` interception when `auto-route` is enabled (must return AGY `deny` / Codex `block`, paired with passthrough `blocked: false`).
- Offline fail-open behavior when the referenced `--home` has no running daemon (`exitCode === 0`, stdout `{}`).

## How to get to it (user POV)
Host CLIs/apps invoke `bin/auto-route-hook.mjs --host <agy|codex> --event <event>` with a JSON payload on `stdin` before running user turns or write tools. Users toggle takeover with `super-agent on` / `super-agent off`.

## Driving it with control-super-agent
```bash
node .agents/skills/verify-super-agent/scripts/control-super-agent.mjs launch \
  --state-file .gemini/tmp/verify-evidence/state-02.json \
  --policy passthrough

node .agents/skills/verify-super-agent/scripts/control-super-agent.mjs hook \
  --state-file .gemini/tmp/verify-evidence/state-02.json \
  --host agy --event PreInvocation

node .agents/skills/verify-super-agent/scripts/control-super-agent.mjs hook \
  --state-file .gemini/tmp/verify-evidence/state-02.json \
  --host codex --event UserPromptSubmit

node .agents/skills/verify-super-agent/scripts/control-super-agent.mjs cli \
  --state-file .gemini/tmp/verify-evidence/state-02.json -- on

node .agents/skills/verify-super-agent/scripts/control-super-agent.mjs hook \
  --state-file .gemini/tmp/verify-evidence/state-02.json \
  --host agy --event PreInvocation --agy-version-override 1.8.0

node .agents/skills/verify-super-agent/scripts/control-super-agent.mjs teardown \
  --state-file .gemini/tmp/verify-evidence/state-02.json
```
Automated runner: `node .agents/skills/verify-super-agent/scripts/run-scenario.mjs --scenario 02 --evidence-dir .gemini/tmp/verify-evidence`.

## Gotchas
- Always check `hookTargetSkew` in `doctor`: if `~/.gemini/config/hooks.json` or `~/.codex/hooks.json` still point to the dev repo while `launchd` runs `releases/<sha>`, live behavior splits across two code versions.
- Offline fail-open test must use a fresh empty temp `--home` so it never reads the real production daemon socket or port.
- AGY `PreInvocation` expects JSON with `conversationId`, `workspacePaths`, `lastUserInput`, and `appDataDir`; Codex uses `session_id`, `cwd`, `tool_name`, `tool_input`.
