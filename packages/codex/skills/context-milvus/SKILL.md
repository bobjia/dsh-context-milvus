---
name: context-milvus
description: Use when the user asks where a feature is implemented, how code works, wants impact analysis before changing a symbol, or needs business domain knowledge such as system database tables, business fields, or business logic/rules; also use before large refactors in repositories indexed in Milvus. Use semantic search to LOCATE unknown code; when identifiers (class/table/error code/path) are already known, use rg directly — it is an order of magnitude cheaper.
---

# Context Milvus code search

## When to use

- 用户问**业务领域知识**（系统数据库表结构、表/业务字段含义、业务逻辑/规则/流程、状态枚举等）→ 先用 `doc_search` 查 Markdown 文档（表结构说明、设计文档、业务文档），不要凭空猜测字段含义，也不要只靠 grep。
- 用户问“某功能在哪实现 / 怎么实现的”，且**还不知道类名/表名** → 先 `search_code` 定位。
- **已知类名 / 表名 / 错误码 / 接口路径** → 直接 `rg` / Read，不要先语义检索（见「省 token 检索规约」）。
- 修改函数/变量/类之前 → 先 `find_callers` 做影响分析。
- 需要理解上下游调用关系 → `trace_call_chain`。

## 省 token 检索规约（重要）

语义检索的正文开销远大于 grep：`search_code` 命中整类时会返回**整个类体**（约 10KB/类），`topK=5` 时一次检索可达 15KB+；同样目标用 `rg` 命中一次约 1KB。因此语义检索只当**定位器**，不当**读取器**。

| 已知信息 | 做法 |
| --- | --- |
| 已知类名/表名/错误码/接口路径 | 直接 `rg -n "精确串"`，按需 Read 行区间；**不要**先 search_code |
| 已知业务口径但不知落在哪 | `doc_search`（Markdown 小节，比整类小得多） |
| 完全不知道在哪 | `search_code` 一次 **`topK=3`** + `pathPrefix` 收窄 → 拿到文件与行区间后转 `rg` / Read 精读 |

- 命中后**转用 Read / rg 精读**：提纲里已给出「文件 + 行区间 + 成员签名」，按行区间读即可；不要对同一文件反复 `search_code`。
- 需要完整类体（如要通读一个 Service）时显式传 `contentMode: "full"`。
- `maxContentChars` 可调单条正文字符上限（默认代码 1200 / 文档 1500）；`dedupe: false` 可关闭同文件重叠命中去重。

## Workflow

1. 首次使用先调用 `index_status`，并**检查索引新鲜度**：
   - 若返回“从未索引”或 `docTotalFiles` 为 0，调用 `index_code`（大仓库用 `mode: "full"`）；`index_code` 会同时索引代码与 Markdown 文档。
   - 将 `lastIndexed` 与仓库最近提交 / 最近修改的文档时间对比；索引落后时先调用 `index_code`（默认增量）刷新再检索。无法刷新时，在回答中注明索引截止时间，并改用 Read / git 核对当前文件。
2. 按问题选择入口：
   - 业务领域问题先用 `doc_search`（如“库存表结构”“某字段的业务含义”“某业务规则怎么定义”）；
   - 代码实现问题用 `search_code`；
   - 需要把业务概念落到具体实现时两者结合。`topK` 保持 **3** 左右，可用 `pathPrefix` 限定模块减少噪声。
3. **命中后核对当前版本**：用 Read 打开命中文件确认片段与当前工作树一致。设计规格目录（如 `docs/**/specs`）常有前后多版本文档且旧文档仍会被检索到：注意日期与“修正 / 替代 / 以本文为准”等声明，按最新版本判断；问题涉及“最新口径 / 最近改动”时，以当前业务文档（如 `docs/<domain>.md`）、最新提交和源码为准，不要只信排序最高的旧文档片段。
4. 处理 `doc_search` 返回的 `message`：
   - `尚未索引文档，请先运行 index_code` → 先运行 `index_code`，再重试 `doc_search`。
   - `文档索引已关闭` → 告知用户需要开启 `docEnabled` / `DOC_ENABLED`。
5. 代码或文档变更后调用 `index_code`（默认增量）。
6. 多工作区场景显式传绝对路径 `path`。

## Rules

- 数据库表、业务字段、业务逻辑等业务含义，优先依据 `doc_search` 命中的现行文档（表结构说明、设计文档）作答，并引用命中文件的路径与标题/章节；源码只用于确认实现细节，不要自行臆测字段的业务含义。
- 检索片段不是最终事实：业务口径、错误码、状态枚举等易变内容必须与当前文件或最新业务文档核对后再下结论；不要引用已被替代的旧设计文档作为现行规则。
- `doc_search` 只索引 Markdown 文档，不覆盖 `error-codes/*.yml`、DDL/配置等内容；这类问题改用 `search_code` 或直接读取对应 yml / sql 文件。
- `doc_search` 返回空结果或关闭提示时，按 `message` 处理，不要静默当作“没有该业务概念”；可再用 `search_code` 查实体、常量、枚举或注释作为佐证。
- 检索结果明显跑题时换用表名、类名、接口路径、错误码或中文业务词重试，或缩小 `pathPrefix`；仍无结果或索引不可用时再降级到 `rg` / Read，而不是一开始就全仓库 grep。
- 搜索结果里的文件路径是绝对路径，读取源码/文档用对应的读文件工具。
- 如果 `find_callers` / `trace_call_chain` 返回“import map 未加载”警告，先运行 `index_code` 再重试以启用精确解析。

## Common pitfalls

- **索引滞后**：索引快照可能早于最近提交，`doc_search` / `search_code` 会返回已被修改的旧口径或旧实现；未核对就作答会给出“自信但过期”的结论。
- **文档多版本**：`docs/superpowers/specs` 中的早期设计可能被后续设计明确修正，检索不识别“已废止”状态；必须按日期和替代声明选最新。
- **文档与实现边界**：Markdown 文档给业务语义与规则，源码/mapper/yml 给实现与错误码，二者需交叉验证。
- **大块返回**：命中整个类或长章节时正文开销很大。默认 `contentMode` 已按「提纲 / 截断」返回；需要全文时显式 `contentMode: "full"`，且不要对同一文件重复检索。
- **提纲不是全文**：提纲只给类/方法签名与顶部 javadoc。业务口径若写在方法体中段，须按行区间 Read 原文再引用。

## ADR 决策记忆（需 ADR_ENABLED=true）

- 改代码前，先用 `search_adr_by_file` 看这个文件是否有决策记录覆盖；有则先读约束再动手。
- `search_code` 结果末尾若出现「相关决策:」一行，说明命中的文件被 ADR 覆盖，先 `load_constraints` 再改代码。
- 做出设计决策（新功能/重构/架构变更/新依赖）后，用 `create_adr` 记录原因。
- 改了被 ADR 覆盖的代码后，用 `update_adr` 更新对应 ADR 的 code_anchors。
- 收尾前跑一次 `check_adr_consistency`（默认只报告，不写盘）。

写盘工具（`create_adr` / `update_adr` / `index_specs dryRun=false` / `check_adr_consistency fix=true`）默认被拒。
遇到 `E_ADR_WRITE_DISABLED` 不要重试，直接把需要开的开关名 `CONTEXT_MILVUS_ADR_WRITE=true` 告诉用户。
