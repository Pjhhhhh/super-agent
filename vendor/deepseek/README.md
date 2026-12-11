<!-- @author Pjh -->
# DeepSeek Super Agent 领域内核

`core/` 来自固定版本 `8c32a9dc5d72c033816c6a8110b37f40cf94fba4`。本机协调器通过仓储、执行和通道接口接入该内核。 [上游源码](https://github.com/deepseek-ai/dsh-superagent-prototype/tree/8c32a9dc5d72c033816c6a8110b37f40cf94fba4/src/core) · [MIT 许可](LICENSE)

`src/store.ts` 沿用上游 SQLite 的 JSON 聚合、事务和持久队列设计，`src/domain.ts` 记录本机工单编号、调度占用、执行绑定和验收证据。 [上游 SQLite 仓储](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/8c32a9dc5d72c033816c6a8110b37f40cf94fba4/src/app/store.ts) · [上游队列](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/8c32a9dc5d72c033816c6a8110b37f40cf94fba4/src/app/effects.ts)
