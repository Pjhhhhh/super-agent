# 本机可靠性验收指南

本文档定义 Super Agent 在本机的隔离回归、**AGY App 核心主线**真机验收路径、四级体验退出判据与受限口径。17 项非云端目标状态统一维护于[实现与验收状态](IMPLEMENTATION-STATUS.md)。

## 1. 隔离回归入口

改动代码或配置后，按顺序运行静态检查、全量隔离回归与文档不变量测试：

```sh
npm run check
npm run verify:isolated
node --import tsx --test verification/repo-invariants.test.ts
```

- [verification/isolated.mjs](../verification/isolated.mjs) 在工作区临时目录创建独立 `HOME`、`CODEX_HOME`、XDG 与 Git 配置，禁用桌面通知与 Git 交互提示，不触碰正式账号、生产账本或外部托管平台。
- 执行全量 `npm run verify:isolated` 时须等待完整汇总（`tests` / `pass` / `fail`），不可因超时截断而仅凭定向用例结案。
- 改动沙箱、Hook（`src/hooks/`、`bin/auto-route-hook.mjs`）或执行适配器（`src/adapters/`）时，按 `AGENTS.md` 要求额外执行 `.agents/skills/verify-super-agent/scripts/run-scenario.mjs` 的 `--scenario 03` 与 `--scenario 04 --live-hosts`。

### 离线协议与基准入口

- `node --import tsx --test verification/native-agy.test.ts`：隔离验证真实 `agy acp` 协议握手与能力声明。
- `npm run benchmark:local`：在确定性替身环境下测量订阅直通与同 Thread 合批吞吐（不代表真实模型质量、Token 或费用）。

## 2. AGY App 真机验收路径

当前主入口仅开放 **AGY App**，具体操作与预期结果以[开发路线 §5 核心闭环 10 步验收清单](ROADMAP.md#5-核心闭环-10-步验收清单agy-app)为准：

| 前台入口 | 启动与连接方式 | 后台执行池 | 核心真机观察点 |
|---|---|---|---|
| **AGY App（`agy-app`）** | 原生桌面应用直接打开（无需包装器），经 MCP 与 Hook 连接 | `agy-cli` | 并发只读 + 隔离写；照常聊天不建单；定向追加/答复/暂停/恢复；重启保留暂停态；空闲原窗 `/router/push-claim` 零重模型渲染与下次发话补收；应用内审批（侧栏置顶审批卡 + 原窗快捷回复，零系统模态弹窗） |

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
4. 隔离测试全绿不自动触发生产部署；正式发布须走 `super-agent deploy`。

## 4. 受限与未验口径

以下能力当前不在本机自动验证范围内，验收报告须如实标注为受限或未验，不得用替身测试成绩替代：

- 真实 GitHub / Gitea / 邮件 / 群聊 / 日程外部账号收发与远端 PR 合并。
- 跨机器、云端托管、VPS/SSH 远程接管与多实例 A2A 协作。
- 跨月真实模型长期记忆召回质量与真实付费模型全量对照实验。
- 涉及真实额度或外发的验证须事先获得授权，受限时保留缺口说明。

## 5. 已关闭功能

以下入口与模块的验收项默认关闭（开关全为 `false`），待对应层接回时恢复验收：

| 模块 / 验收项 | 开关 | 接回层 |
|---|---|---|
| `agy-cli` 前台包装器（`inbox`） | `features.agyCliSurface` | L4 |
| `codex-cli` 前台与执行池（`codex-app-server`、`codex-router-driver`、`codex-transcript`、`codex-result`、`codex-inbox`、`native-codex.test.ts`） | `features.codexSurface` | L5 |
| 跨窗接管与跨池迁移（`sa_takeover`、`/router/foreground`、`takeover`） | `features.crossSurfaceTakeover` | L4 / L5 |
| 外层宿主沙箱包裹（`src/adapters/seatbelt.ts`） | `features.seatbelt` | L4 / L5 |
| 语义巡检、自动暂停、独立观察、金丝雀门禁、报表、长期记忆、外部轮询、远端交付、模型证明强门禁与硬预算（`watchdog-semantic`、`watchdog-anomaly`、`independent-watchdog`、`canary`、`report`、`report-metrics`、`decision-memory`、`source-poller`、`local-source`、`forge-channel`、`forge-providers`、`forge-delivery-runner`、`rex-observer`、`model-proof`） | 见[用户操作手册](USER-GUIDE.md#已关闭功能features-开关) | L6 以后 |

相关规范：[开发路线](ROADMAP.md) · [Assignment 与 Policy 规格](ASSIGNMENT-POLICY.md) · [核心不变量与边界](INVARIANTS-AND-BOUNDARIES.md) · [实现与验收状态](IMPLEMENTATION-STATUS.md)
