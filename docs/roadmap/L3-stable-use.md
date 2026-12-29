# L3 稳定使用

目标：在真实模型对照中量化 **AGY App + Super Agent** 相对于原生单会话的 Token 与耗时权衡、暴露成本与效率缺陷，并在日常真实使用 3 天内把阻断问题逐项修净。

前置条件：L2 全部完成（已于 `2026-12-29` 在 `63a4a7f` 通过 T2.3 用户亲手 10 步验收）。规则见[开发路线](../ROADMAP.md)。

## T3.1 本机 Token 与耗时 A/B 实测对比（Super Agent vs 原生单会话）

Status: todo

- 在隔离临时目录构建两个完全一致的演示 Git 仓，用同一组 4 条多任务提示词对比：
  - **Arm A（原生单会话 / 不用 Super Agent）**：单个连续 `agy -p` 会话（`gemini-4-neon-high`）顺序执行；
  - **Arm B（Super Agent 双层架构）**：隔离 `CoordinatorServer` + 真实 `bin/auto-route-hook.mjs` + `ResidentRouter`（`gemini-helium-low`）+ 分级 Worker（`simple: gemini-helium-high`，`standard/complex: gemini-4-neon-high`）。
- 统计口径：前台响应延迟、端到端总耗时、分角色/分模型档位总 Token、有效非缓存 Token、缓存命中率、高价档 `gemini-4-neon-high` Token 对比，以及最终代码与测试核验结果。
- 实测脚本与原始 JSON 仅放 `.gemini/tmp/l3-t3-1-token-ab/`，不入库（遵守路线 §2.7 不扩充验证工具本体）。
- 结论客观记录优势与暴露出的具体缺陷；发现的真实缺陷按 `T3.3.n` 记入本文件 `T3.3` 待修清单。

## T3.2 3 天日常真实使用观察与问题记录

Status: todo

- 开启 `agy-app` 的 `auto-route` 日常真实使用 3 天，按现象、工单号与版本记录阻断、误路由、卡顿、回执异常或成本偏高问题。

## T3.3 日常与成本缺陷逐项修复

Status: todo

- 对 T3.1 与 T3.2 暴露的问题按先复现（红灯）后修复（绿灯）逐项开子卡 `T3.3.n` 修复，一张子卡对应一个 PR。

## T3.4 L3 退出确认

Status: todo

- T3.1 对比报告完成且 3 天内无阻断问题后，由用户确认关闭 L3，再切入 L4（接回 AGY CLI）。

## 遗留

- 无。
