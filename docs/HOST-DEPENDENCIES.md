# AGY 宿主内部依赖清单

本清单登记本项目依赖的 Antigravity（`agy`）未公开内部细节，对应 [ROADMAP.md](ROADMAP.md) 硬规则 14 与 [L3-stable-use.md](roadmap/L3-stable-use.md) 任务卡 `T3.7` / `T3.8.2`。

- 当前验证 AGY 版本：`1.6.5`
- 支持版本范围：`>=1.5.29 <1.7.0`（见 `src/host-version.ts`）
- 收拢边界：隔离目录、自定义 Agent、转录路径、Hook 判定与环境变量清理统一收拢于 `src/adapters/agy-host.ts`；Language Server 端点发现、校验、持久化与 4 个 Connect-RPC 统一收拢于 `src/adapters/agy-ls-client.ts`；ACP 模型目录/配置与服务端日志解析统一收拢于 `src/adapters/agy-model-session.ts`。
- 维护规则：AGY 升级后按本清单逐项核对；新增一处未公开依赖时，须同步登记并在 PR 说明中写明。

## 1. 启动参数、隔离目录与自定义 Agent

| 依赖点 | 所在文件 | 对应 AGY 版本 | 失效时的表现 | 对应的验证（测试或场景） |
| --- | --- | --- | --- | --- |
| `agy acp --stdio --dangerously-skip-permissions --gemini-dir <dir> --app-data-dir antigravity-cli`（要求相对目录名校验兼容隔离路径） | `src/adapters/agy-cli-helpers.ts`、`src/adapters/agy-router-driver.ts`、`src/adapters/agy-cli.ts`、`src/adapters/agy-host.ts` | `1.6.5`（`>=1.5.29 <1.7.0`） | 后台 `Worker` 或常驻 `Router` 无法启动 ACP 子进程、权限请求意外阻塞或数据落回宿主默认目录 | `verification/agy-adapters.test.ts`、`verification/native-agy.test.ts`、`run-scenario.mjs --scenario 04 --live-hosts` |
| `--include-default-customizations=false --agent <name>` 及自定义 Agent 文件 `<isolatedGeminiDir>/config/agents/<name>/agent.md`（frontmatter `tools` / `mainAgent`） | `src/adapters/agy-host.ts`、`src/adapters/agy-cli-helpers.ts`、`src/adapters/agy-router-driver.ts` | `1.6.5`（`>=1.5.29 <1.7.0`） | 启动报 `unknown flag` / `unknown agent` 后触发回退（冷启动 Token 飙升），或精简工具集未生效 | `verification/router-token-efficiency.test.ts`、`verification/readonly-worker-coldstart.test.ts`、`verification/write-worker-coldstart.test.ts` |
| 隔离 `config/mcp_config.json`（空 `{"mcpServers":{}}`）与 `antigravity-cli/antigravity-oauth-token` 软链 | `src/adapters/agy-host.ts` | `1.6.5`（`>=1.5.29 <1.7.0`） | 隔离会话鉴权失败（无法复用宿主 OAuth 登录）或误挂载宿主全局 MCP 工具导致越权 | `verification/verification-pipeline.test.ts`、`verification/f1-f5-core.test.ts`、`verification/watchdog-semantic.test.ts` |
| `~/.gemini/config/config.json`（`userSettings.orchestratorModel` / `orchestratorExecutorModel` / `MODEL_PLACEHOLDER_M537` / `MODEL_UNSPECIFIED`）与 `~/.gemini/antigravity-cli/settings.json`（`orchestrator.planner/executor`） | `src/adapters/agy-host.ts`、`src/settings.ts`、`src/canary.ts` | `1.6.5`（`>=1.5.29 <1.7.0`） | Orchestrator 子模型配置读取/清洗失真，导致子模型未按预期覆盖或金丝雀告警误报 | `verification/model-proof.test.ts`、`verification/worker-seatbelt-turbo.test.ts` |
| `agy --version` 版本探测与 `agy --conversation <hostSessionId>` 恢复命令及隔离目录软链 | `src/host-version.ts`、`src/adapters/agy-cli-helpers.ts`、`src/cli/takeover-commands.ts` | `1.6.5`（`>=1.5.29 <1.7.0`） | 启动降级为 `passthrough` 或用户接管会话无法续接原对话 | `verification/reliability.test.ts`、`verification/agy-adapters.test.ts` |

## 2. ACP JSON-RPC 协议、模型证据与日志

| 依赖点 | 所在文件 | 对应 AGY 版本 | 失效时的表现 | 对应的验证（测试或场景） |
| --- | --- | --- | --- | --- |
| ACP JSON-RPC 握手与会话控制：`initialize`、`session/new`（`sessionId`、`models.availableModels`、`currentModelId`）、`session/set_model`、`session/set_config_option`（`model` / `thought_level`）、`session/prompt`（`stopReason: 'end_turn'`）、`session/cancel`、`session/request_permission`（`options[].optionId/kind`） | `src/adapters/agy-cli.ts`、`src/adapters/agy-cli-protocol.ts`、`src/adapters/agy-model-session.ts`、`src/adapters/agy-router-driver.ts` | `1.6.5`（`>=1.5.29 <1.7.0`） | 会话创建失败、模型或推理档位切换被拒/无法确认、回合结束判错或权限桥接失效 | `verification/agy-adapters.test.ts`、`verification/model-proof.test.ts`、`verification/l1-resident-router-c01-c10.test.ts` |
| ACP `session/update` 通知类型（`agent_message_chunk`、`tool_call`、`tool_call_update`、`config_option_update`、`current_model_update`、`usage_update`、`token_usage`、`error`）与 `_meta.antigravity.turnUsage` | `src/adapters/agy-host.ts`、`src/adapters/agy-cli-protocol.ts`、`src/adapters/agy-router-driver.ts`、`src/adapters/agy-model-session.ts`、`src/token-usage-accounting.ts`、`src/router/helpers.ts` | `1.6.5`（`>=1.5.29 <1.7.0`） | 流式输出/错误丢失、实时模型观测缺失或协议层 Token 用量（含 `thinking_tokens`）漏计 | `verification/token-observability.test.ts`、`verification/auto-route-and-session-usage.test.ts`、`verification/model-proof.test.ts` |
| ACP 服务端日志 `<logDir>/acp-server-*-<pid>.log`（`Switching model in session <sid> to: <name> (enum: <id>)` 与 `Language server version: <ver>`） | `src/adapters/agy-model-session.ts`、`src/adapters/agy-host.ts`、`src/adapters/agy-cli.ts`、`src/adapters/agy-router-driver.ts` | `1.6.5`（`>=1.5.29 <1.7.0`） | ACP 响应未回传模型名时无法从服务端日志补证，`model_unconfirmed` 误拒 | `verification/model-proof.test.ts` |

## 3. `.system_generated` 目录与转录格式

| 依赖点 | 所在文件 | 对应 AGY 版本 | 失效时的表现 | 对应的验证（测试或场景） |
| --- | --- | --- | --- | --- |
| Brain 目录与转录文件路径 `<brainDir>/<conversationId>/.system_generated/logs/transcript.jsonl` 及 `transcript_full.jsonl`（含 `agy-gemini-workers/<id>-g<gen>/antigravity-cli/brain`、`agy-gemini/antigravity-cli/brain`、`~/.gemini/antigravity-cli/brain`、`~/.gemini/antigravity/brain`） | `src/adapters/agy-host.ts`、`src/adapters/agy-result.ts`、`src/adapters/agy-transcript.ts`、`src/adapters/agy-report-draft.ts`、`src/hooks/agy-runtime.ts` | `1.6.5`（`>=1.5.29 <1.7.0`） | 无法定位转录文件，导致 Token 汇总为空、输入投递核对退化为 `unknown` 或漏报/草稿抢救失效 | `verification/agy-adapters.test.ts`、`verification/report-draft-receipt.test.ts`、`verification/token-observability.test.ts`、`verification/session-route-boundary.test.ts` |
| 转录 JSONL 行结构：`type`（`USER_INPUT`/`PLANNER_RESPONSE`/`SYSTEM_MESSAGE`/`GENERIC`）、`step_index`、`model`、`created_at`、`status`、`tool_calls`、`truncated`/`truncated_fields`、`input_tokens`/`cache_read_tokens`/`cache_write_tokens`/`output_tokens`/`reasoning_tokens`/`thinking_tokens`、`<USER_REQUEST>` 与 `<ADDITIONAL_METADATA>` | `src/adapters/agy-transcript.ts`、`src/adapters/agy-result.ts`、`src/adapters/agy-report-draft.ts`、`src/hooks/agy-runtime.ts`、`src/watchdog-anomaly.ts` | `1.6.5`（`>=1.5.29 <1.7.0`） | Token 归零/重复计入、运行态模型证明失败、报告草稿漏提、媒体附件路径漏识别或回合尾行误判 | `verification/token-observability.test.ts`、`verification/model-proof.test.ts`、`verification/report-draft-receipt.test.ts`、`verification/receipt-and-t-id-hygiene.test.ts`、`verification/session-route-boundary.test.ts` |
| 子代理树转录标记：`GENERIC` 行中 `Created the following subagent: {"conversationId":"..."}` 与子转录 `SYSTEM_MESSAGE` 中 `sender=<parentId>` | `src/adapters/agy-transcript.ts`、`src/adapters/agy-result.ts` | `1.6.5`（`>=1.5.29 <1.7.0`） | 子代理 Token 未并入会话树统计，或在子代理尚未回报时提前误收漏报结果 | `verification/token-observability.test.ts`、`verification/f7-tuning-and-subagent.test.ts` |
| 未投递队列目录 `<brainSessionDir>/.system_generated/messages/undelivered/` 与 `<messageId>.json`（`sender`/`recipient`/`timestamp`/`stepPayload` base64 protobuf field `19→2/3→1`） | `src/hooks/agy-runtime.ts` | `1.6.5`（`>=1.5.29 <1.7.0`） | 排队消息无法识别或解析为空，造成前台排队追问误判为后台唤醒或无法按序去重 | `verification/agy-hook-wakeup.test.ts`、`verification/r2-core-interaction.test.ts` |

## 4. AGY App Language Server 发现与 Connect-RPC

| 依赖点 | 所在文件 | 对应 AGY 版本 | 失效时的表现 | 对应的验证（测试或场景） |
| --- | --- | --- | --- | --- |
| 宿主环境变量 `ANTIGRAVITY_LS_ADDRESS`、`ANTIGRAVITY_CSRF_TOKEN`、`ANTIGRAVITY_PROJECT_ID`、`ANTIGRAVITY_CONVERSATION_ID` 及子进程环境清理 `ANTIGRAVITY_*` | `src/adapters/agy-host.ts`、`src/adapters/agy-ls-client.ts`、`src/hooks/state.ts`、`src/bridges/router-mcp-bridge.ts`、`src/cli/takeover-commands.ts`、`src/watchdog-semantic.ts` | `1.6.5`（`>=1.5.29 <1.7.0`） | AGY App 接入端识别错误、原窗会话 ID 丢失、LS 端点同步失败或后台子进程继承宿主环境串台 | `verification/agy-adapters.test.ts`、`verification/tri-surface-matrix.test.ts` |
| `<appDataRoot>/daemon/hub_<pid>.json`（`pid`/`httpPort`/`csrfToken`）与祖先 PID 匹配 | `src/adapters/agy-ls-client.ts` | `1.6.5`（`>=1.5.29 <1.7.0`） | 未注入 `ANTIGRAVITY_LS_*` 环境变量时无法自动发现 AGY App LS 端点，导致空闲推送不可用 | `verification/agy-hook-wakeup.test.ts`、`verification/r2-core-interaction.test.ts` |
| Connect-RPC 请求头（`Connect-Protocol-Version: 1`、`x-antigravity-csrf-token`）与 4 个未公开 RPC：`/product.v1.ConversationService/GetConversation`（`runState: 'RUN_STATE_IDLE'`/`queuedSteps`）、`/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage`、`/exa.language_server_pb.LanguageServerService/DeleteAgentMessage`、`/exa.language_server_pb.LanguageServerService/CancelCascadeInvocation` | `src/adapters/agy-ls-client.ts`（经 `src/outbox-relay.ts` 与 `src/hooks/agy-runtime.ts` 复用导出） | `1.6.5`（`>=1.5.29 <1.7.0`） | 原窗空闲主动推送退化为“下次发话补收”，或排队消息撤回/中止当前调用失效 | `verification/outbox-delivery.test.ts`、`verification/agy-hook-wakeup.test.ts`、`verification/r2-core-interaction.test.ts` |

## 5. Hook 配置、载荷与返回协议

| 依赖点 | 所在文件 | 对应 AGY 版本 | 失效时的表现 | 对应的验证（测试或场景） |
| --- | --- | --- | --- | --- |
| `~/.gemini/config/hooks.json` 分组结构（`super-agent-auto-route` 含 `SessionStart`/`PreInvocation`/`PreToolUse`/`PostToolUse`/`Stop`） | `src/hooks-config.ts`、`src/cli/ops-observe.ts`、`src/canary.ts` | `1.6.5`（`>=1.5.29 <1.7.0`） | Hook 未触发或安装/健康检查无法识别现有挂载 | `verification/auto-route-and-session-usage.test.ts`、`run-scenario.mjs --scenario 03` |
| Hook 入参字段：`conversationId`、`workspacePaths`、`lastUserInput`、`invocationNum`、`transcriptPath`、`artifactDirectoryPath`、`appDataDir` 及安全产物路径 `~/.gemini/antigravity(-cli)/brain/<sessionId>` | `src/adapters/agy-host.ts`、`src/hooks/state.ts`、`src/hooks/auto-route-hook.ts`、`src/hooks/shell-parser.ts`、`src/hooks-config.ts` | `1.6.5`（`>=1.5.29 <1.7.0`） | 会话/工作区/接入端误判、回合首调用识别失准或产物写入被 `PreToolUse` 误拦 | `verification/auto-route-and-session-usage.test.ts`、`verification/agy-app-approval.test.ts`、`verification/session-route-boundary.test.ts`、`run-scenario.mjs --scenario 03` |
| Hook 回包协议：`terminationBehavior: 'terminate'`、`injectSteps`（`userMessage` / `systemMessage.metadata.user_markdown` / `errorMessage.userMessage`）、`PreToolUse` `{ decision: 'allow' \| 'deny', reason }`、`Stop` `{ decision: '' }` | `src/hooks/coordinator-client.ts`、`src/hooks/auto-route-hook.ts`、`src/cli/surface-wrappers.ts` | `1.6.5`（`>=1.5.29 <1.7.0`） | 自动路由拦截后前台仍继续调用原生模型、回执 Markdown 不渲染或出现取消提示 | `verification/auto-route-and-session-usage.test.ts`、`verification/agy-hook-wakeup.test.ts`、`verification/session-route-boundary.test.ts`、`run-scenario.mjs --scenario 03` |
