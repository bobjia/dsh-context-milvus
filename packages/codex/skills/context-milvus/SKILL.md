---
name: context-milvus
description: Use when the user asks where a feature is implemented, how code works, wants impact analysis before changing a symbol, or needs business domain knowledge such as system database tables, business fields, or business logic/rules; also use before large refactors in repositories indexed in Milvus. Prefer this semantic search over broad grep over the whole repository.
---

# Context Milvus code search

## When to use

- 用户问**业务领域知识**（系统数据库表结构、表/业务字段含义、业务逻辑/规则/流程、状态枚举等）→ 先用 `doc_search` 查 Markdown 文档（表结构说明、设计文档、业务文档），不要凭空猜测字段含义，也不要只靠 grep。
- 用户问“某功能在哪实现 / 怎么实现的” → 先 `search_code`，不要先全仓库 grep。
- 修改函数/变量/类之前 → 先 `find_callers` 做影响分析。
- 需要理解上下游调用关系 → `trace_call_chain`。

## Workflow

1. 首次使用先调用 `index_status`。若返回“从未索引”或 `docTotalFiles` 为 0，调用 `index_code`（大仓库用 `mode: "full"`）；`index_code` 会同时索引代码与 Markdown 文档。
2. 业务领域问题先用 `doc_search`（如“库存表结构”“某字段的业务含义”“某业务规则怎么定义”）；代码实现问题用 `search_code`；需要把业务概念落到具体实现时两者结合。`topK` 保持 5 左右。
3. 处理 `doc_search` 返回的 `message`：
   - `尚未索引文档，请先运行 index_code` → 先运行 `index_code`，再重试 `doc_search`。
   - `文档索引已关闭` → 告知用户需要开启 `docEnabled` / `DOC_ENABLED`。
4. 代码或文档变更后调用 `index_code`（默认增量）。
5. 多工作区场景显式传绝对路径 `path`。

## Rules

- 数据库表、业务字段、业务逻辑等业务含义，优先依据 `doc_search` 命中的文档（表结构说明、设计文档）作答，并引用命中文件的路径与标题/章节；源码只用于确认实现细节，不要自行臆测字段的业务含义。
- `doc_search` 返回空结果或关闭提示时，按 `message` 处理，不要静默当作“没有该业务概念”；可再用 `search_code` 查实体、常量、枚举或注释作为佐证。
- 不要用 grep 全仓库搜索来回答“功能在哪”或“业务字段是什么意思”这类问题。
- 搜索结果里的文件路径是绝对路径，读取源码/文档用对应的读文件工具。
- 如果 `find_callers` / `trace_call_chain` 返回“import map 未加载”警告，先运行 `index_code` 再重试以启用精确解析。

## ADR 决策记忆（需 ADR_ENABLED=true）

- 改代码前，先用 `search_adr_by_file` 看这个文件是否有决策记录覆盖；有则先读约束再动手。
- `search_code` 结果末尾若出现「相关决策:」一行，说明命中的文件被 ADR 覆盖，先 `load_constraints` 再改代码。
- 做出设计决策（新功能/重构/架构变更/新依赖）后，用 `create_adr` 记录原因。
- 改了被 ADR 覆盖的代码后，用 `update_adr` 更新对应 ADR 的 code_anchors。
- 收尾前跑一次 `check_adr_consistency`（默认只报告，不写盘）。

写盘工具（`create_adr` / `update_adr` / `index_specs dryRun=false` / `check_adr_consistency fix=true`）默认被拒。
遇到 `E_ADR_WRITE_DISABLED` 不要重试，直接把需要开的开关名 `CONTEXT_MILVUS_ADR_WRITE=true` 告诉用户。
