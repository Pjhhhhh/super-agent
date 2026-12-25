# Super Agent

面向 macOS 本机三前台入口（`agy app`、`agy cli`、`codex cli`）、双后台执行池（`agy-cli`、`codex-cli`）与多代码托管平台（GitHub、Gitea 与纯本地目录）的异步多代理协调器。

![Super Agent 多端多仓协调架构](docs/assets/architecture.svg)

> 交互式架构图：[docs/assets/architecture.html](docs/assets/architecture.html)。

---

## 核心能力

- **三入口、生态隔离常驻 `Router` 与双执行池**：`agy app`、`agy cli` 与 `codex cli` 三个前台入口默认直通（`passthrough`）。开启 `auto-route` 后，Hook 将纯文本发话转发至 `Coordinator` 托管的生态隔离常驻轻量 `ResidentRouter`（`agy-cli` 槽位默认 `gemini-helium-low`，`codex-cli` 槽位默认 `gpt-6.2-sol`/`low`，前台重模型零调用；明确归属的答复、短句与按工单标题控制优先走零模型 Fast Path）。后台执行收敛为 `agy-cli` 与 `codex-cli` 双执行池（`agy-app → agy-cli`、`agy-cli → agy-cli`、`codex-cli → codex-cli`，限流不跨体系自动转移），并支持 `sa_takeover` / `takeover` / `/router/foreground` 主动接管与跨体系迁移。
- **沙箱隔离、原生 Turbo 与三态工作树交付闭环**：双池默认启用宿主原生 Turbo 模式。`codex-cli` 池启用 macOS 内核 `Seatbelt` 沙箱与 `attentionBridge`；`agy-cli` 池默认使用独立进程组与 ACP 权限/敏感路径护栏（保留 Opt-In `useSeatbelt` 并注入 `ARCHIFY_CHROME_NO_SANDBOX=1`）。同仓并发写默认分配独立 `git worktree`（使用标题语义分支 slug 与短哈希，不拼入 `t-\d+`），自动过滤指向主仓的受管 `node_modules` 软链，并在 `sa_worker_report` 与 `LandingGate` 双层拦截零提交/脏工作树后按 `origin` 自动路由 `gh`、`tea` 或本地快进合入。
- **三级模型证明、选配非缓存预算与父子汇聚**：指定精确模型或推理档位结单时，`model-proof` 强制核对本次真实推理记录（缺失置 `failed` + `model_unconfirmed`，不自动重跑）；`ModelRouter` 执行四角色路由与单次受控降级，硬预算上限默认关闭（选配启用，显式配置时按非缓存 Token `nonCachedTokenCount` 核算并在人工 `resume` 时推进 `budgetBaseGeneration` 按新代次重计）。父子工单（`sa_spawn_subtask`）强制权限单调收敛与级联暂停/取消，显式 `allowSubagents` 支持内部子代理 Token 归集与取消回收。
- **统一停止屏障、分级投递与紧凑回执**：双 CLI 维护统一停止屏障与 `[sa-input]` 信封去重，崩溃重启由 `reconcileStartup` 核对真实日志，人工 `resume` 保留 `lastStopReason` 注入前代交接摘要。`DeliveryLedger` 强制 6 级 `DeliveryProof` 校验与逐条 `SAVEPOINT` 审计，`receipt-format` 规范化 Markdown 双换行防折叠、隐藏正常通过套话与物理工作树路径并以紧凑弱化页脚展示模型与有效非缓存 Token；超过 6 条合并消息时支持经 `sa_read`（`outbox:pending`、`outbox:<id>`、`checkpoint:<id>`、`delivery:<id>`）按需召回全文。
- **零 LLM 异常快停、L2 只读语义巡检与运维闭环**：`Watchdog` 结合异步 `kern.waketime`、`checkpoint` 活跃识别与 `parent_join` 豁免防止误杀；`watchdog-anomaly` 对致命环境/PTY/沙箱错误与连读空转即时安全自动暂停（写单零编辑规则按非缓存 Token 与真实改动数豁免健康多文件审计），`watchdog-semantic` 提供只读 L2 偏离诊断并独立分账。配套 `deploy`（含失败自动回滚）、`doctor`、`canary`、`report` 与 `backup` 完成本机发布与验证闭环。

---

## 致谢与上游源头

本项目的领域模型、核心状态机与异步协调原则衍生自 DeepSeek Harness Team 开源的 [**dsh-superagent-prototype**](https://github.com/deepseek-ai/dsh-superagent-prototype)（MIT License）及设计文章《Super-agent 设计探索：迈向更自主的 Agent 系统》（逐章对照见 [源头设计对照笔记](docs/references/super-agent-design-exploration.md)）。

- **内核复用**：`vendor/deepseek/core/` 来自上游 `src/core`（提交 `8c32a9dc5d72c033816c6a8110b37f40cf94fba4`），保留 MIT License 与版权声明，详见 [vendor/deepseek/LICENSE](vendor/deepseek/LICENSE) 与 [vendor/deepseek/README.md](vendor/deepseek/README.md)。
- **架构演进**：上游原型绑定 `@deepseek-ai/dsh`、`Cordis`、`tmux` 与单一 GitHub 仓库；本项目保留其领域词汇与状态机内核，独立构建适配 macOS 三端输入、双后台执行池、双托管交付与 `launchd` + `rex` 观测的宿主层，详见 [架构溯源对比](docs/ARCHITECTURE.md#6-架构溯源与上游致谢)。

---

## 仓库结构

```text
super-agent/
├── AGENTS.md                        # 硬边界、验证纪律与工程索引
├── GLOSSARY.md                      # 领域术语唯一真源
├── bin/
│   ├── auto-route-hook.mjs          # 双宿主自动路由 Hook 薄入口
│   ├── router-mcp-bridge.mjs        # Router stdio -> Streamable HTTP MCP 桥接薄入口
│   ├── super-agent.mjs              # super-agent CLI 启动入口
│   └── worker-mcp-bridge.mjs        # Worker stdio -> /mcp/worker 桥接薄入口
├── docs/
│   ├── ARCHITECTURE.md              # 系统架构设计说明书
│   ├── ASSIGNMENT-POLICY.md         # Assignment 与 Policy 联合规格
│   ├── IMPLEMENTATION-STATUS.md     # 非云端 17 项目标实现与验收矩阵
│   ├── INVARIANTS-AND-BOUNDARIES.md # 核心不变量与对抗边界真值表
│   ├── LOCAL-ACCEPTANCE.md          # 本机可靠性验收记录
│   ├── LOCAL-RELIABILITY-PLAN.md    # 本机可靠性边界与故障判定
│   ├── adr/                         # 架构决策记录 (ADR 0001~0004)
│   ├── agents/                      # 领域规则、Issue 跟踪与标签约定
│   ├── assets/                      # 架构图 (architecture.svg / architecture.html)
│   └── references/                  # DeepSeek 原设计稿与工程对照笔记
├── scripts/
│   └── lint-guard.mjs               # 注释、体积、any、saveDoc 与文档断链棘轮门禁
├── src/
│   ├── adapters/                    # agy-cli / codex-app-server、process-group 扫描、Seatbelt 与转录采集
│   ├── assignment-supervisor.ts     # Worker 生命周期、Token、原生审批串行化与分泳道派单
│   ├── backup.ts                    # SQLite 与配置一致性备份及完整性校验
│   ├── bridges/                     # Router / Worker MCP stdio 桥接严格 TS 实现
│   ├── canary.ts                    # 隔离沙箱 3 单金丝雀验收与 doctor 诊断聚合
│   ├── cli.ts                       # super-agent 主命令、交互薄包装器与运维子命令
│   ├── codex-inbox.ts               # 受控 Codex 前台 Unix Socket 回报轮
│   ├── codex-result.ts              # 只读与结构化漏报补收核验
│   ├── contracts.ts                 # 核心类型契约、双执行池映射与非缓存 Token 核算
│   ├── decision-memory.ts           # sa_memory 分层长期决策记忆与冲突对比
│   ├── delivery-audit.ts            # 投递全生命周期阶段审计
│   ├── delivery-ledger.ts           # 6 级投递证据校验、禁越级守卫与逐条 SAVEPOINT 隔离
│   ├── deploy.ts                    # 独立发布目录部署、launchd 切换与自动回滚
│   ├── domain.ts                    # 工单编排、选配非缓存预算、跨体系迁移与有序完工门禁
│   ├── event-stream.ts              # events.sock 只读 JSONL 事件流
│   ├── execution-admission.ts       # 持久化冷却准入控制与受控单次降级
│   ├── forge-channel.ts             # GitHub (gh) / Gitea (tea + REST) PR 交付通道
│   ├── hooks/                       # 双宿主 Hook 路由、Shell 解析与 admin/backups 隔离实现
│   ├── hooks-config.ts              # 双宿主 hooks.json 幂等安装与卸载
│   ├── host-version.ts              # AGY CLI 宿主版本兼容性窗口探测
│   ├── http-mcp.ts                  # Coordinator HTTP MCP、16 路由与前后台守卫
│   ├── inbox.ts                     # 统一 SSE/Codex 前台回执收取客户端
│   ├── independent-watchdog.ts      # 独立只读诊断、卡顿问因与策略版本回滚
│   ├── input-evidence.ts            # [sa-input] 结构化输入信封格式化与日志归属判定
│   ├── launchd.ts                   # macOS 用户级 launchd 常驻配置生成
│   ├── local-source.ts              # 五类本机来源导入与去重归档
│   ├── model-evidence.ts            # 模型目录解析、紧凑回执页脚与模型/档位一致性校验
│   ├── model-proof.ts               # 三级模型与 Orchestrator 子模型证明链
│   ├── model-router.ts              # 四角色多模型路由、任务复杂度映射与预算阻断
│   ├── outbox-relay.ts              # 统一 Outbox 中继：SSE、合并、去重与桌面提示
│   ├── panel.ts                     # MCP App 交互看板（置顶审批、有效非缓存 Token 统计）
│   ├── paths.ts                     # $SUPER_AGENT_HOME 与 SUN_LEN 短路径解析
│   ├── prepare-worktree.ts          # 独立工作树异步准备入口
│   ├── privacy-guard.ts             # 凭据检测、脱敏与强拦截守卫
│   ├── receipt-format.ts            # 回执 Markdown 分段、路径脱敏、标题 Fast Path 与错误签名
│   ├── report.ts                    # 正式账本只读指标汇总（排除金丝雀污染）
│   ├── resident-router.ts           # 双生态常驻轻量 Router、turnEnvelope 信封与五类分流
│   ├── rex-observer.ts              # super-agent rex 只读分屏观察器
│   ├── settings.ts                  # HostRoutingSettings 白名单解析与校验
│   ├── source-poller.ts             # GitHub / Gitea 评论增量轮询
│   ├── store.ts                     # node:sqlite WAL 事务仓储、Outbox 与保存点
│   ├── subtasks.ts                  # 父子工单权限收敛与调度元数据
│   ├── watchdog-anomaly.ts          # 零 LLM 致命异常/连读空转检测与健康审计豁免
│   ├── watchdog-semantic.ts         # L2 只读语义偏离诊断与独立 Token 分账
│   ├── watchdog.ts                  # 异步 kern.waketime、并发探活、精准豁免与有限恢复
│   ├── workspace-guard.ts           # ACP 权限判定、审批意图分类与敏感路径单一真源
│   └── workspace-manager.ts         # 语义分支 git worktree 隔离、node_modules 软链过滤与租约镜像
├── verification/                    # 类型检查、不变量门禁与端到端回归测试 (npm run verify)
└── vendor/
    └── deepseek/core/               # 源自 dsh-superagent-prototype (MIT) 的领域内核
```

---

## 环境前置与校验

- **Node.js**：`>= 24.0.0`（内置 `node:sqlite`）
- **本机宿主**：`codex`（支持 `app-server`）与 / 或 `agy`（支持 `acp`）
- **托管 CLI**：`gh`（GitHub）与 / 或 `tea`（Gitea）
- **可选观察终端**：`rex`
- **基础门禁**：先运行 `npm run hooks:install` 启用 `.githooks/`，改动后运行 `npm run check && npm run verify`。
- **隔离全量校验**：在独立 worktree 运行 `npm run verify:isolated`，依次执行 `npm run typecheck` 与 `npm run verify`。测试范围和限制见[本机可靠性验收记录](docs/LOCAL-ACCEPTANCE.md)。

---

## 本机前台、运维与恢复

`super-agent status --all` 可查工单、接入端、当前会话与 `foregroundRevision`。下列命令用于独立测试实例，`$SA_HOME`、`$WS`、`$SESSION` 分别指实例目录、项目实际目录和目标前台会话编号。

```sh
super-agent agy --workspace "$WS" --home "$SA_HOME"
super-agent codex --workspace "$WS" --home "$SA_HOME"
super-agent inbox --home "$SA_HOME" --workspace "$WS" --surface codex-cli --session "$SESSION"
super-agent watchdog --observe --once --home "$SA_HOME" --ticket T-01
super-agent doctor --home "$SA_HOME"
```

1. **交互包装与回执收取**：`super-agent agy` 与 `super-agent codex` 提供原生终端薄包装器，空闲时实时回投后台回执。`inbox` 监听本机 SSE，空闲时输出，`--once` 收取一批后退出；仅已持有专用只读 Codex 前台的调用方可传 `--codex-socket`。
2. **换窗与跨体系迁移**：在目标窗口输入 `/sa takeover T-01 0`，或使用 `super-agent takeover T-01 --revision 0 --scope ticket`（支持 `ticket | project | pool`）与 `sa_takeover`。同池换窗保留健康执行，跨体系接管经静默确认后迁移至目标执行池。启用路由时，明确的祈使短句、按标题控制（如 `恢复 <标题> 任务`）及 `批准。`/`拒绝。` 走 Fast Path 直达；疑问句与引用句交回 `Router` 澄清。
3. **巡检与运维命令**：`watchdog --observe` 独立只读检查响应与账本，`watchdog --explain` 输出卡顿原因与基础设施诊断；`doctor` 检查守护进程版本偏差、Hook 目标漂移与宿主版本兼容性；`report`、`canary`、`backup` 与 `deploy` 分别承接只读指标汇总、隔离金丝雀、一致性备份与可回滚发布。
4. **长期决定**：已绑定前台可通过 `sa_memory` 记录、更正、撤回、查询或晋升（`propose`/`confirm`/`forget`）决定，并区分 `project` 与 `session` 作用域。参数与边界见[系统架构设计说明书](docs/ARCHITECTURE.md)。

## 文档导航

- [系统架构设计说明书](docs/ARCHITECTURE.md)
- [Assignment 与 Policy 联合规格](docs/ASSIGNMENT-POLICY.md)
- [核心不变量与对抗边界表](docs/INVARIANTS-AND-BOUNDARIES.md)
- [非云端实现与验收状态](docs/IMPLEMENTATION-STATUS.md)
- [本机可靠性验收记录](docs/LOCAL-ACCEPTANCE.md)
- [本机可靠性方案与边界](docs/LOCAL-RELIABILITY-PLAN.md)
- [源头设计对照笔记：Super-agent 设计探索](docs/references/super-agent-design-exploration.md)
- [领域词汇表 GLOSSARY](GLOSSARY.md)
- [架构决策记录 (ADR)](docs/adr/)
- [开源许可协议 MIT LICENSE](LICENSE)
