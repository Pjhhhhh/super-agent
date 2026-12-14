# Domain Docs

Super Agent 为单上下文仓库，领域词汇与架构决策分别维护在根目录 [GLOSSARY.md](../../GLOSSARY.md) 与 [docs/adr/](../adr/)。

## 规则

1. **探索前先读真源**：改动代码或撰写方案前，先读 `GLOSSARY.md` 与涉及区域的 `docs/adr/`。
2. **严格沿用词汇表术语**：在代码标识符、Issue、重构方案与测试命名中使用 `GLOSSARY.md` 定义的术语，不使用其 `_Avoid_` 列出的同义词；若出现缺失概念，通过 `/domain-modeling` 增补后再使用。
3. **显式标出 ADR 冲突**：若方案或实现与既有 ADR 冲突，显式标出待决，禁止静默覆盖（例如：`Contradicts ADR-0002, reopen because...`）。
