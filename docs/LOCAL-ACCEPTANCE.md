# 本机可靠性验收指南

本文档定义 Super Agent 在本机的隔离回归、三端真机验收路径、四级体验退出判据与受限口径。17 项非云端目标的实现位置与实测状态统一维护于[实现与验收状态](IMPLEMENTATION-STATUS.md)，本页不重复维护状态表。

## 1. 隔离回归入口

改动代码或配置后，按顺序运行静态检查、全量隔离回归与文档不变量测试：

```sh
npm run check
npm run verify:isolated
node --import tsx --test verification/repo-invariants.test.ts
```

- [verification/isolated.mjs](../verification/isolated.mjs) 在工作区临时目录创建独立 `HOME`、`CODEX_HOME`、XDG 与 Git 配置，禁用桌面通知与 Git 交互提示，不触碰正式账号、生产账本或外部托管平台。
- 执行全量 `npm run verify:isolated` 时须等待完整汇总（`tests` / `pass` / `fail`），不可因超时截断而仅凭定向用例结案。
- 涉及沙箱（`src/adapters/seatbelt.ts`）、Hook（`src/hooks/`、`bin/auto-route-hook.mjs`）或执行适配器（`src/adapters/`）改动时，额外执行场景脚本 `.agents/skills/verify-super-agent/scripts/run-scenario.mjs` 的 `--scenario 03` 与 `--scenario 04 --live-hosts`。

### 离线协议与基准入口

- `node --import tsx --test verification/native-codex.test.ts`：隔离验证真实 `codex app-server` 握手、转向、恢复与回执确认。
- `node --import tsx --test verification/native-agy.test.ts`：隔离验证真实 `agy acp` 协议握手与能力声明。
- `npm run benchmark:local`：在确定性替身环境下测量订阅直通与同 Thread 合批吞吐（不代表真实模型质量、Token 或费用）。

## 2. 三端真机验收路径

三端各自从“两张并发工单（只读分析 + 隔离写修改）”起步，覆盖空闲、忙碌、关闭重开三种窗口状态，核对实际产物、停止请求、退出事实与原窗可见回复：

| 前台入口 | 启动与连接方式 | 后台执行池 | 核心真机观察点 |
|---|---|---|---|
| **AGY App（`agy-app`）** | 原生桌面应用直接打开（无需包装器），经 MCP 与 Hook 连接 | `agy-cli` | 空闲原窗 `/router/push-claim` 零重模型渲染；应用内审批（侧栏置顶审批卡 + 原窗快捷回复，零系统模态弹窗）；`active`/`queuedSteps` 时延后推送 |
| **AGY CLI（`agy-cli`）** | `super-agent agy` 薄包装器 | `agy-cli` | 原终端空闲实时回投；`sa:no-workspace` 只读免租约并发；`agy --conversation <id>` 终端接管；内部 Subagent 分账与运行中取消零残留 |
| **Codex CLI（`codex-cli`）** | `super-agent codex` 薄包装器 | `codex-cli` | 生态严格隔离不混入 `agy-cli` 池；Seatbelt 边界与 `.git` 只读下由 `prepareIsolatedWriteReport` 安全代提交；`codex resume <threadId>` 接管；原生审批断线撤回 |

跨体系迁移验收（`sa_takeover` / `takeover --scope`）须确认：同池换窗保留健康执行并迁移未确认回执；跨池迁移先确认原执行静默（未知或失败则入 `needs_reconcile` 保锁），父单 `foregroundRevision` 过期时级联阻断子单迁移。

## 3. 四级体验退出判据

按原窗收件的实际体验分四级判定：

- **完整可用**：空闲原窗口主动展示完整结果。
- **基础可用**：原窗口下次发话自动补收（实时侧栏作为增强）。
- **部分可用**：只有通知、无法自动补收。
- **未通过核心体验**：必须手动查询工单才能看到结果。

退出要求：

1. 通知、传输确认（`stdout_sink` / `sse_ack`）和后台 `completed` 都不能单独证明用户已在原窗看到结果。
2. 核心反例（写租约静默安全、未决审批阻断完工、跨工作区隔离、同号意图冲突、慢启动不阻塞取消）均须同时具备失败反例与正常对照通过证据。
3. 显示层投递失败应保留可重试回执，不得将已完成的执行改标为失败。
4. 隔离测试全绿不自动触发生产部署；正式发布须走 `super-agent deploy`（推荐 `--canary`）。

## 4. 受限与未验口径

以下能力当前不在本机自动验证范围内，验收报告须如实标注为受限或未验，不得用替身测试成绩替代：

- 真实 GitHub / Gitea / 邮件 / 群聊 / 日程外部账号收发与远端 PR 合并。
- 跨机器、云端托管、VPS/SSH 远程接管与多实例 A2A 协作。
- 跨月真实模型长期记忆召回质量与真实付费模型全量对照实验。
- 涉及真实额度或外发的验证须事先获得授权，受限时保留缺口说明。

相关规范：[本机可靠性方案](LOCAL-RELIABILITY-PLAN.md) · [Assignment 与 Policy 规格](ASSIGNMENT-POLICY.md) · [核心不变量与边界](INVARIANTS-AND-BOUNDARIES.md) · [实现与验收状态](IMPLEMENTATION-STATUS.md)
