# SQL/XML/YAML in search_code + doc_search Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让 `search_code` 能检索 SQL/XML/YAML 资产，并新增 `doc_search` 工具检索 Markdown 文档（独立 `doc_embeddings` 集合）。

**Architecture:** 两个互不干扰的管道。SQL/XML/YAML 走**现有**代码管道：`DEFAULT_EXTENSIONS` 增加三个扩展名，`chunker.ts` 把它们分派给新增的 `packages/core/src/text-chunker.ts`（手写结构化分块器，无 tree-sitter 语法可用）。Markdown 走**新**文档管道：新增 `packages/core/src/doc-indexer.ts` + `packages/core/src/text-chunker.ts` 的 `chunkMarkdown`，写入新的 `doc_embeddings` 集合（自己的 Merkle tracker、自己的阈值、自己的混合降级状态），由 `doc_search` 工具检索。两个适配器（DSH 插件 / Codex MCP）各自暴露工具与索引触发。

**Tech Stack:** TypeScript（ESM / NodeNext / `strict`）、jest（`unstable_mockModule` + 顶层 `await import`）、`@zilliz/milvus2-sdk-node`（gRPC）、`@deepseek-ai/dsh-tools` (`defineTool`)、`@modelcontextprotocol/sdk` (`McpServer`)。

**Spec:** `docs/superpowers/specs/2026-12-17-sql-xml-yaml-and-doc-search-design.md` — 执行者必须先读它；本计划是它的实现分解，两者一起读。

## Global Constraints

- **核心 spec**：`docs/superpowers/specs/2026-12-17-sql-xml-yaml-and-doc-search-design.md`（id `SPEC-2026-12-17-sql-xml-yaml-and-doc-search-design`）。所有设计决定源于此。
- **核心边界**：`packages/core/src` 不得 import `@deepseek-ai/*`、`@modelcontextprotocol/*`、`zod`；除 `logger.ts` 外不得出现 `console.log/warn/info`。由 `packages/core/test/core-boundary.spec.ts` 守护。
- **依赖方向**：`dsh` → `core`，`codex` → `core`，两个适配器**互不 import**。引擎能力一律经 `dsh-context-milvus-core` barrel 暴露。
- **冻结契约（必须 deliberate 更新对应 spec）**：
  - `packages/dsh/test/public-surface.spec.ts`：13 → **14** 个工具名，27 → **29** 个 `Config` 键；新字段必须带 `.volatile()`。
  - `packages/codex/test/mcp-smoke.spec.ts`：ADR-off 5 → **6**，ADR-on 13 → **14**。
  - `packages/dsh/test/test-all-tools.mjs`：按**排序后位置**断言工具名，位置会移动，必须改断言而非只改数量。
- **ESM / Jest**：`npx jest` 在本仓库**不可用**。单文件测试命令：`node --experimental-vm-modules node_modules/.bin/jest <path>`。全量：`npm test`；类型检查：`npm run typecheck`（先构建 core）；构建：`npm run build`。
- **Milvus SDK 在 Jest ESM 运行时不可加载**：任何在运行时 import core barrel 的 spec 必须先 `jest.unstable_mockModule('@zilliz/milvus2-sdk-node', milvusSdkMockExports)`（`packages/codex/test/helpers/milvus-sdk-mock.ts`）。**mock 引擎模块要指向源文件路径**（`../../core/src/xxx.js`），不是包名。
- **i18n**：所有用户可见字符串用中文（项目惯例）。
- **commit 风格**：conventional commits（`feat(core):` / `feat(dsh):` / `feat(codex):` / `test(core):` / `docs(plan):`）。
- **默认值钉死**（spec 原文）：`docEnabled` 默认 `true`、`docCollection` 默认 `'doc_embeddings'`、`LARGE_DOC_FILE_LIMIT = 2000`、`LARGE_DOC_BYTE_LIMIT = 8 MiB`、chunk 上限 `60,000` 字节、`DOC_ENABLED` / `DOC_COLLECTION` 环境变量名。
- **`docEnabled` 语义**：读作「除非显式为 false，否则启用」——`config.docEnabled !== false`。旧的 `run-config.json` 没有该字段，不得被当成禁用。

## Review Focus

以下 5 类输入 spec 提到了但没有任务覆盖，是最可能咬人的地方。每条都指定了钉住它的任务与测试。

1. **SQL 字符串字面量里的分号**——`WHERE name = 'a;b'` 不能把语句切成两半（Task 1，`splits on semicolons outside string literals`）。
2. **MyBatis mapper 的嵌套元素**——`<select>` 内部的 `<if>` / `<foreach>` 不能被当成 chunk 边界，只有根元素的**直接子元素**才是（Task 2，`keeps nested mapper elements inside one chunk`）。
3. **没有任何标题的 Markdown**——必须产出 1 个 chunk（用文件名做 title），不能产出 0 个 chunk 让文档静默消失（Task 3，`emits one chunk for a document without headings`）。
4. **纯列表的 YAML**（`- item`，没有顶层 key）——必须产出 1 个 chunk，不能产出 0 个（Task 3，`emits one chunk for a list-only YAML document`）。
5. **超过 60,000 字节的 Markdown 章节**——必须切成多块而不是截断（Milvus `VarChar(65535)` 拒收超长行）（Task 3，`splits an oversized markdown section instead of truncating`）。

---

### Task 1: SQL 结构化分块器

**Files:**
- Create: `packages/core/src/text-chunker.ts`
- Create: `packages/core/test/text-chunker.spec.ts`

**Interfaces:**
- Produces:
  - `export const MAX_CHUNK_BYTES = 60000`
  - `export function chunkSql(filePath: string, content: string): CodeChunk[]`
  - `export function splitOversizedChunks(chunks: CodeChunk[]): CodeChunk[]` — 供 Task 2/3 复用的 60,000 字节切分器
- Consumes: `CodeChunk`（`packages/core/src/types.ts`，已存在，字段 `filePath/content/startLine/endLine/language/chunkType/name/references?`）

- [ ] **Step 1: 写失败测试**

创建 `packages/core/test/text-chunker.spec.ts`：

```ts
import { chunkSql, MAX_CHUNK_BYTES } from '../src/text-chunker.js'

const SQL = `-- 库存表
CREATE TABLE bwi_stock (
  id BIGINT PRIMARY KEY,
  name VARCHAR(64)
);

INSERT INTO bwi_stock (id, name) VALUES (1, 'a;b');
`

describe('chunkSql', () => {
  it('splits statements and keeps a semicolon inside a string literal', () => {
    const chunks = chunkSql('/w/schema.sql', SQL)
    expect(chunks).toHaveLength(2)
    expect(chunks[0].language).toBe('sql')
    expect(chunks[0].chunkType).toBe('sql_statement')
    expect(chunks[0].name).toBe('bwi_stock')
    expect(chunks[0].content).toContain('-- 库存表')
    expect(chunks[0].content).toContain('CREATE TABLE')
    expect(chunks[0].startLine).toBe(1)
    expect(chunks[1].name).toBe('bwi_stock')
    expect(chunks[1].content).toContain("VALUES (1, 'a;b')")
  })

  it('derives the name from the primary object of each statement', () => {
    const chunks = chunkSql('/w/x.sql', 'ALTER TABLE t ADD COLUMN c INT;\nUPDATE t SET c = 1;\nDELETE FROM t;\n')
    expect(chunks.map(c => c.name)).toEqual(['t', 't', 't'])
  })

  it('emits no chunk for a file with no statement', () => {
    const chunks = chunkSql('/w/empty.sql', '-- only a comment\n')
    expect(chunks).toHaveLength(0)
  })
})
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node --experimental-vm-modules node_modules/.bin/jest packages/core/test/text-chunker.spec.ts`
Expected: FAIL — `Cannot find module '../src/text-chunker.js'`

- [ ] **Step 3: 实现 `packages/core/src/text-chunker.ts`**

```ts
import type { CodeChunk } from './types.js'

export const MAX_CHUNK_BYTES = 60000
```

实现要点（签名与测试已定死，算法如下）：

- `chunkSql` 逐行扫描，维护三个状态：`inSingleQuote`（`''` 为转义）、`inDoubleQuote`（`"..."` 标识符）、`inBlockComment`（`/* ... */`）。`--` 起的行注释只在不在字符串内时生效。
- 累积「待归属语句」的行缓冲；遇到**字符串/注释之外**的 `;` 即结束一条语句。
- 紧邻语句之前的连续注释行并入该语句的 chunk content（保持行号正确）。
- `name` 提取（对 chunk 首行去掉注释后、trim 后匹配）：
  - `CREATE TABLE [IF NOT EXISTS] <x>` / `ALTER TABLE <x>` / `INSERT INTO <x>` / `UPDATE <x>` / `DELETE FROM <x>` / `DROP TABLE <x>` / `CREATE [UNIQUE] INDEX <x>` → `<x>`（去掉反引号与结尾的 `(`）
  - `SELECT` 开头 → `'select'`
  - 其它 → 语句前 40 个字符，把非 `[A-Za-z0-9_]` 换成 `_`
- `language: 'sql'`，`chunkType: 'sql_statement'`。
- 只含注释、无语句的文件返回 `[]`（不产出 chunk）。
- `splitOversizedChunks(chunks)`：对每个 chunk，若 `Buffer.byteLength(content, 'utf-8') > MAX_CHUNK_BYTES`，按行切成每块 ≤ 60,000 字节的窗口（相邻窗口重叠 10 行），`name` 后缀 `#2`、`#3`…，`startLine`/`endLine` 相应调整，`chunkType` 不变。**单行本身就超过上限时**（例如一条 70,000 字符的长行），按字节硬切该行，绝不截断。

- [ ] **Step 4: 运行测试确认通过**

Run: `node --experimental-vm-modules node_modules/.bin/jest packages/core/test/text-chunker.spec.ts`
Expected: PASS（3 个用例）

- [ ] **Step 5: 提交**

```bash
git add packages/core/src/text-chunker.ts packages/core/test/text-chunker.spec.ts
git commit -m "feat(core): 结构化 SQL 分块器（按语句切分，字符串内分号不切）"
```

---

### Task 2: XML 结构化分块器

**Files:**
- Modify: `packages/core/src/text-chunker.ts`
- Modify: `packages/core/test/text-chunker.spec.ts`

**Interfaces:**
- Produces: `export function chunkXml(filePath: string, content: string): CodeChunk[]`
- Consumes: Task 1 的 `chunkSql`、`splitOversizedChunks`

- [ ] **Step 1: 写失败测试**

追加到 `packages/core/test/text-chunker.spec.ts`：

```ts
import { chunkXml } from '../src/text-chunker.js'

const MAPPER = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE mapper PUBLIC "-//mybatis.org//DTD Mapper 3.0//EN" "http://mybatis.org/dtd/mybatis-3-mapper.dtd">
<mapper namespace="cn.totaltrust.wms.mapper.PlanMapper">
    <resultMap id="BaseResultMap" type="cn.totaltrust.PO">
        <id column="GID" property="gid"/>
    </resultMap>
    <select id="getPlanList" resultMap="BaseResultMap">
        select * from bwi_plan where 1 = 1
        <if test="gid != null">and gid = #{gid}</if>
    </select>
</mapper>
`

describe('chunkXml', () => {
  it('emits one chunk per direct child of the root element', () => {
    const chunks = chunkXml('/w/PlanMapper.xml', MAPPER)
    expect(chunks.map(c => c.name)).toEqual(['BaseResultMap', 'getPlanList'])
    expect(chunks.map(c => c.chunkType)).toEqual(['resultMap', 'select'])
    expect(chunks[0].language).toBe('xml')
  })

  it('keeps nested mapper elements inside one chunk', () => {
    const chunks = chunkXml('/w/PlanMapper.xml', MAPPER)
    expect(chunks[1].content).toContain('<if test=')
    expect(chunks[1].content).toContain('</select>')
  })

  it('prepends the namespace to the chunk content but not to the name', () => {
    const chunks = chunkXml('/w/PlanMapper.xml', MAPPER)
    expect(chunks[1].content.startsWith('namespace: cn.totaltrust.wms.mapper.PlanMapper')).toBe(true)
    expect(chunks[1].name).toBe('getPlanList')
  })

  it('names an element without an id after its first child', () => {
    const chunks = chunkXml('/w/pom.xml', '<project><dependencies><dependency><artifactId>my-lib</artifactId></dependency></dependencies></project>')
    expect(chunks[0].name).toBe('artifactId:my-lib')
    expect(chunks[0].chunkType).toBe('dependency')
  })

  it('emits a single chunk for a root without element children', () => {
    const chunks = chunkXml('/w/one.xml', '<root><value>1</value></root>')
    expect(chunks).toHaveLength(1)
  })
})
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node --experimental-vm-modules node_modules/.bin/jest packages/core/test/text-chunker.spec.ts`
Expected: FAIL — `chunkXml` 未导出（SyntaxError / undefined）

- [ ] **Step 3: 实现 `chunkXml`**

算法：

- 跳过 `<?xml ... ?>`、`<!DOCTYPE ...>`、`<!-- ... -->` 找根元素起始标签。
- 只取根元素的**直接子元素**：扫描标签时维护深度，深度回到 1（根的子级）时开始捕获，回到 2 时结束。自闭合标签（`<x/>`）单独处理。
- `name`：有 `id` 属性 → `id`；否则取第一个子元素的标签名 + `:` + 其文本（trim，最多 40 字符），如 `artifactId:my-lib`；否则用标签名。
- `chunkType` = 元素标签名（`select` / `resultMap` / `dependency` …）。
- 根元素有 `namespace` 属性时，在 chunk content 开头加一行 `namespace: <值>\n`。
- 根元素没有元素子节点 → 整个文件作为 1 个 chunk，`name` = 文件名去扩展名。
- `language: 'xml'`。输出走 `splitOversizedChunks`。

- [ ] **Step 4: 运行测试确认通过**

Run: `node --experimental-vm-modules node_modules/.bin/jest packages/core/test/text-chunker.spec.ts`
Expected: PASS（8 个用例）

- [ ] **Step 5: 提交**

```bash
git add packages/core/src/text-chunker.ts packages/core/test/text-chunker.spec.ts
git commit -m "feat(core): 结构化 XML 分块器（按根元素直接子元素切分）"
```

---

### Task 3: YAML 与 Markdown 结构化分块器

**Files:**
- Modify: `packages/core/src/text-chunker.ts`
- Modify: `packages/core/test/text-chunker.spec.ts`

**Interfaces:**
- Produces:
  - `export function chunkYaml(filePath: string, content: string): CodeChunk[]`
  - `export function chunkMarkdown(filePath: string, content: string): CodeChunk[]`
- Consumes: Task 1 的 `splitOversizedChunks`

- [ ] **Step 1: 写失败测试**

追加到 `packages/core/test/text-chunker.spec.ts`：

```ts
import { chunkYaml, chunkMarkdown } from '../src/text-chunker.js'

describe('chunkYaml', () => {
  it('emits one chunk per top-level key', () => {
    const chunks = chunkYaml('/w/app.yml', 'server:\n  port: 8080\nspring:\n  profiles:\n    active: dev\n')
    expect(chunks.map(c => c.name)).toEqual(['server', 'spring'])
    expect(chunks[0].language).toBe('yaml')
    expect(chunks[0].chunkType).toBe('yaml_section')
    expect(chunks[1].content).toContain('active: dev')
  })

  it('subdivides a long top-level block at second-level keys', () => {
    const long = 'spring:\n' + Array.from({ length: 100 }, (_, i) => `  k${i}: v${i}`).join('\n') + '\n'
    const chunks = chunkYaml('/w/app.yml', long)
    expect(chunks.length).toBeGreaterThan(1)
    expect(chunks[0].name).toBe('spring.k0')
  })

  it('emits one chunk for a list-only YAML document', () => {
    const chunks = chunkYaml('/w/list.yml', '- one\n- two\n')
    expect(chunks).toHaveLength(1)
  })
})

describe('chunkMarkdown', () => {
  it('builds the heading path from level-2 ancestors', () => {
    const md = '# Title\n\nintro\n\n## Stock\n\ntext\n\n### Columns\n\n| a | b |\n'
    const chunks = chunkMarkdown('/w/doc.md', md)
    expect(chunks.map(c => c.name)).toEqual(['Title', 'Stock', 'Stock > Columns'])
    expect(chunks[0].language).toBe('markdown')
    expect(chunks[0].chunkType).toBe('markdown_section')
  })

  it('emits one chunk for a document without headings', () => {
    const chunks = chunkMarkdown('/w/plain.md', 'just text\n')
    expect(chunks).toHaveLength(1)
    expect(chunks[0].name).toBe('plain')
  })

  it('splits an oversized markdown section instead of truncating', () => {
    const body = Array.from({ length: 700 }, (_, i) => `line ${i} ${'x'.repeat(100)}`).join('\n')
    const chunks = chunkMarkdown('/w/big.md', `# T\n\n${body}\n`)
    expect(chunks.length).toBeGreaterThan(1)
    for (const c of chunks) expect(Buffer.byteLength(c.content, 'utf-8')).toBeLessThanOrEqual(60000)
  })

  it('hard-splits a single line longer than the cap instead of truncating it', () => {
    const chunks = chunkMarkdown('/w/line.md', `# T\n\n${'y'.repeat(70000)}\n`)
    expect(chunks.length).toBeGreaterThan(1)
    for (const c of chunks) expect(Buffer.byteLength(c.content, 'utf-8')).toBeLessThanOrEqual(60000)
  })
})
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node --experimental-vm-modules node_modules/.bin/jest packages/core/test/text-chunker.spec.ts`
Expected: FAIL — `chunkYaml` / `chunkMarkdown` 未导出

- [ ] **Step 3: 实现两个分块器**

`chunkYaml`：

- 先按 `^---$` 行切分多文档。
- 每个文档内按**顶格 key**（`^([A-Za-z_][\w.-]*):`）切块；顶层 key 行本身属于该块。
- 顶层块正文 > 80 行 → 在**缩进 2 的 key**处再切；每个二级 key 成为一个 chunk，`name = '<父key>.<子key>'`；不属于任何二级 key 的直属标量行归入一个 `name = '<父key>'` 的 chunk。
- 没有任何顶格 key（纯列表）→ 整个文档作为 1 个 chunk，`name` = 文件名去扩展名。
- `language: 'yaml'`，`chunkType: 'yaml_section'`。

`chunkMarkdown`：

- 按 ATX 标题（`^(#{1,6})\s+`）切分。
- **heading path 规则**：路径 = 从最近的**二级**祖先到该标题自身的链，用 ` > ` 连接；**一级标题不进路径**。所以 `## Stock` → `Stock`，其下 `### Columns` → `Stock > Columns`，`# Title` → `Title`，`### Foo`（只有一级祖先）→ `Foo`。
- 一级标题之前的内容（preamble）作为 1 个 chunk，`name` = 文件名去扩展名。
- 标题行本身包含在 chunk content 里；`startLine` 是标题所在行。
- `language: 'markdown'`，`chunkType: 'markdown_section'`。
- 两个函数输出都过 `splitOversizedChunks`。

- [ ] **Step 4: 运行测试确认通过**

Run: `node --experimental-vm-modules node_modules/.bin/jest packages/core/test/text-chunker.spec.ts`
Expected: PASS（14 个用例）

- [ ] **Step 5: 提交**

```bash
git add packages/core/src/text-chunker.ts packages/core/test/text-chunker.spec.ts
git commit -m "feat(core): 结构化 YAML / Markdown 分块器（键路径与标题路径）"
```

---

### Task 4: 把 .sql/.xml/.yml/.yaml 接进代码索引管道

**Files:**
- Modify: `packages/core/src/chunker.ts`（`LANGUAGES` 表 + `chunkCode` 分派）
- Modify: `packages/core/src/config.ts`（`DEFAULT_EXTENSIONS`）
- Modify: `packages/core/test/dsh-context-remdb.spec.ts`（既有 chunkCode 断言块）

**Interfaces:**
- Consumes: Task 1–3 的 `chunkSql` / `chunkXml` / `chunkYaml`
- Produces: `chunkCode(filePath, content, '.sql' | '.xml' | '.yml' | '.yaml', opts)` 返回对应语言的 chunk；`getSupportedExtensions()` 包含这四个扩展名；`DEFAULT_EXTENSIONS` 新增 `sql` / `xml` / `yaml` 三个键

- [ ] **Step 1: 写失败测试**

在 `packages/core/test/dsh-context-remdb.spec.ts` 的 `describe('chunkCode (tree-sitter)')` 块之后追加：

```ts
describe('chunkCode (structured text)', () => {
  it('routes the new extensions to the structured chunkers', async () => {
    const { chunkCode } = await import('../src/chunker.js')
    const sql = await chunkCode('/w/a.sql', 'CREATE TABLE t (id INT);', '.sql')
    expect(sql[0].language).toBe('sql')
    const xml = await chunkCode('/w/a.xml', '<root><a id="x"/></root>', '.xml')
    expect(xml[0].language).toBe('xml')
    const yaml = await chunkCode('/w/a.yml', 'k: v\n', '.yml')
    expect(yaml[0].language).toBe('yaml')
  })
})
```

并在同文件既有 `getSupportedExtensions` 断言旁补：

```ts
expect(getSupportedExtensions()).toContain('.sql')
expect(getSupportedExtensions()).toContain('.xml')
expect(getSupportedExtensions()).toContain('.yml')
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node --experimental-vm-modules node_modules/.bin/jest packages/core/test/dsh-context-remdb.spec.ts`
Expected: FAIL — `.sql` 不在受支持扩展名里，`chunkCode` 对 `.sql` 抛 `Unsupported file extension`

- [ ] **Step 3: 实现接线**

`packages/core/src/chunker.ts`：

- 在 `LANGUAGES` 数组尾部追加三个条目（**不设 `loadTs`**，因此 `hasTsParser` 为 false，不会走 tree-sitter）：
  ```ts
  { config: { name: 'sql', extensions: ['.sql'], chunkNodeTypes: [] } },
  { config: { name: 'xml', extensions: ['.xml'], chunkNodeTypes: [] } },
  { config: { name: 'yaml', extensions: ['.yml', '.yaml'], chunkNodeTypes: [] } },
  ```
- `chunkCode` 在 `hasTsParser(ext)` 为 false 且语言 ∈ {sql, xml, yaml} 时，分派到 `chunkSql` / `chunkXml` / `chunkYaml`（从 `./text-chunker.js` import），**不进 regex fallback**（`REGEX_PATTERNS` 里没有这三个语言，会返回 `[]`）。

`packages/core/src/config.ts` — `DEFAULT_EXTENSIONS` 增加：

```ts
sql: ['.sql'],
xml: ['.xml'],
yaml: ['.yml', '.yaml'],
```

`.md` **不加入** `DEFAULT_EXTENSIONS`（Markdown 走独立文档集合）。

- [ ] **Step 4: 运行测试确认通过**

Run: `node --experimental-vm-modules node_modules/.bin/jest packages/core/test/dsh-context-remdb.spec.ts`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add packages/core/src/chunker.ts packages/core/src/config.ts packages/core/test/dsh-context-remdb.spec.ts
git commit -m "feat(core): 代码索引支持 .sql/.xml/.yml/.yaml"
```

---

### Task 5: 文档管道的配置、类型与 tracker 路径

**Files:**
- Modify: `packages/core/src/config.ts`
- Modify: `packages/core/src/types.ts`
- Modify: `packages/core/src/index.ts`（barrel）
- Modify: `packages/core/test/config.spec.ts`

**Interfaces:**
- Produces:
  - `CordisConfig.docEnabled?: boolean`、`CordisConfig.docCollection?: string`
  - `PluginConfig.docEnabled: boolean`、`PluginConfig.docCollection: string`
  - `export function deriveDocTrackerPath(indexRoot: string): string`
  - `export interface DocChunk { filePath, content, startLine, endLine, title, section }`
  - `export interface DocSearchResult { filePath, title, section, content, score, scoreKind?, startLine, endLine }`
  - `export interface DocIndexStatus { totalFiles, totalChunks, lastIndexed }`
  - barrel 导出 `deriveDocTrackerPath`、`DocChunk`、`DocSearchResult`、`DocIndexStatus`

- [ ] **Step 1: 写失败测试**

在 `packages/core/test/config.spec.ts` 追加：

```ts
describe('document pipeline config', () => {
  it('defaults document indexing on with the stock collection name', () => {
    const c = getConfig()
    expect(c.docEnabled).toBe(true)
    expect(c.docCollection).toBe('doc_embeddings')
  })

  it('reads DOC_ENABLED and DOC_COLLECTION from the environment', () => {
    process.env.DOC_ENABLED = 'false'
    process.env.DOC_COLLECTION = 'team_docs'
    const c = getConfig()
    expect(c.docEnabled).toBe(false)
    expect(c.docCollection).toBe('team_docs')
  })

  it('treats an absent docEnabled as enabled, not as false', () => {
    // A run-config.json written before this feature has no docEnabled field.
    expect(getConfig({ indexRoot: '/tmp/x' }).docEnabled).toBe(true)
    expect(getConfig({ indexRoot: '/tmp/x', docEnabled: false }).docEnabled).toBe(false)
  })

  it('derives a per-workspace doc tracker path', () => {
    const p = deriveDocTrackerPath('/tmp/ws')
    expect(p).toContain('doc-merkle-')
    expect(p).not.toContain('/merkle-')
  })
})
```

并在该文件顶部把 import 改为：

```ts
import { getConfig, deriveMerkleFilePath, deriveDocTrackerPath } from '../src/config.js'
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node --experimental-vm-modules node_modules/.bin/jest packages/core/test/config.spec.ts`
Expected: FAIL — `deriveDocTrackerPath` 未导出

- [ ] **Step 3: 实现**

`packages/core/src/config.ts`：

- `CordisConfig` 增加 `docEnabled?: boolean`（注释：启用文档索引）与 `docCollection?: string`（注释：文档向量集合名）。
- `PluginConfig` 增加 `docEnabled: boolean` 与 `docCollection: string`。
- `getConfig` 中：
  ```ts
  docEnabled: overrides?.docEnabled ?? (parseBoolEnv(process.env.DOC_ENABLED) ?? true),
  docCollection: overrides?.docCollection ?? process.env.DOC_COLLECTION ?? 'doc_embeddings',
  ```
  注意 `parseBoolEnv` 对空串返回 `undefined`，因此 `DOC_ENABLED=''` → 启用。
- 新增：
  ```ts
  export function deriveDocTrackerPath(indexRoot: string): string {
    return deriveMerkleFilePath(indexRoot).replace('merkle', 'doc-merkle')
  }
  ```

`packages/core/src/types.ts` 追加三个接口（字段见上）。

`packages/core/src/index.ts` 追加导出：`deriveDocTrackerPath`（config 导出行）、`DocChunk` / `DocSearchResult` / `DocIndexStatus`（types 是 `export *`，无需改动）。

- [ ] **Step 4: 运行测试确认通过**

Run: `node --experimental-vm-modules node_modules/.bin/jest packages/core/test/config.spec.ts`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add packages/core/src/config.ts packages/core/src/types.ts packages/core/src/index.ts packages/core/test/config.spec.ts
git commit -m "feat(core): 文档管道配置（docEnabled/docCollection）与类型"
```

---

### Task 6: Milvus 文档集合

**Files:**
- Modify: `packages/core/src/milvus-service.ts`
- Create: `packages/core/test/doc-collection.spec.ts`

**Interfaces:**
- Produces（`MilvusService` 新增）：
  - 构造参数 `docCollection?: string`（默认 `'doc_embeddings'`）
  - `ensureDocCollection(): Promise<void>`
  - `insertDocChunks(chunks: Array<DocChunk & { vector: number[] }>): Promise<number>`
  - `deleteDocByFilePath(filePath: string): Promise<number>`
  - `searchDocs(query: string, topK: number, pathPrefix?: string): Promise<DocSearchResult[]>`
- Consumes: `DocChunk` / `DocSearchResult`（Task 5）、`buildFilePathLike` / `buildFilePathEq`（`packages/core/src/path-normalize.js`，已存在）、`expandQuery`、`rerankResults`

- [ ] **Step 1: 写失败测试**

创建 `packages/core/test/doc-collection.spec.ts`：

```ts
import { jest } from '@jest/globals'

const mockHasCollection = jest.fn()
const mockCreateCollection = jest.fn()
const mockCreateIndex = jest.fn()
const mockLoadCollectionSync = jest.fn()
const mockInsert = jest.fn()
const mockDelete = jest.fn()
const mockSearch = jest.fn()
const mockHybridSearch = jest.fn()

jest.unstable_mockModule('@zilliz/milvus2-sdk-node', () => ({
  MilvusClient: jest.fn(() => ({
    connectPromise: Promise.resolve(),
    hasCollection: mockHasCollection,
    createCollection: mockCreateCollection,
    createIndex: mockCreateIndex,
    loadCollectionSync: mockLoadCollectionSync,
    insert: mockInsert,
    delete: mockDelete,
    search: mockSearch,
    hybridSearch: mockHybridSearch,
  })),
  DataType: { Int64: 5, FloatVector: 101, VarChar: 21, Int32: 4, SparseFloatVector: 104 },
  MetricType: { COSINE: 'COSINE', BM25: 'BM25' },
  FunctionType: { BM25: 'BM25' },
  RANKER_TYPE: { RRF: 'rrf' },
  ErrorCode: { SUCCESS: 'Success' },
}))

const { MilvusService } = await import('../src/milvus-service.js')

const embeddingClient = { embed: jest.fn(async () => [[0.1, 0.2, 0.3]]) } as any

beforeEach(() => {
  jest.clearAllMocks()
  mockHasCollection.mockResolvedValue({ value: false })
  mockCreateCollection.mockResolvedValue({})
  mockCreateIndex.mockResolvedValue({})
  mockLoadCollectionSync.mockResolvedValue({})
  mockInsert.mockResolvedValue({ insert_cnt: 1 })
  mockDelete.mockResolvedValue({ delete_cnt: 1 })
})

function svc(overrides: any = {}) {
  return new MilvusService({
    address: 'localhost:19530', token: undefined, collection: 'code_embeddings',
    dim: 3, embeddingClient, hybridMode: false, docCollection: 'doc_embeddings', ...overrides,
  })
}

describe('doc collection', () => {
  it('creates the doc collection with the documented schema', async () => {
    const s = svc()
    await s.ensureDocCollection()
    const fields = mockCreateCollection.mock.calls[0][0].fields.map((f: any) => f.name)
    expect(fields).toEqual(['id', 'vector', 'file_path', 'title', 'section', 'content', 'start_line', 'end_line'])
  })

  it('inserts doc chunks with the title and section fields', async () => {
    const s = svc()
    await s.insertDocChunks([{ filePath: '/w/a.md', content: 'c', startLine: 1, endLine: 2, title: 'T > S', section: 'S', vector: [0.1, 0.2, 0.3] }])
    const row = mockInsert.mock.calls[0][0].data[0]
    expect(row.title).toBe('T > S')
    expect(row.section).toBe('S')
  })

  it('deletes doc rows by file path', async () => {
    const s = svc()
    await s.deleteDocByFilePath('/w/a.md')
    expect(mockDelete.mock.calls[0][0].collection_name).toBe('doc_embeddings')
  })

  it('searches docs and maps the row shape to DocSearchResult', async () => {
    mockSearch.mockResolvedValue({ results: [{
      file_path: '/w/a.md', title: 'T > S', section: 'S', content: 'c',
      start_line: 3, end_line: 9, score: 0.42,
    }] })
    const s = svc()
    const out = await s.searchDocs('q', 5, '/w')
    expect(out[0]).toMatchObject({ filePath: '/w/a.md', title: 'T > S', section: 'S', score: 0.42, startLine: 3, endLine: 9 })
    expect(mockSearch.mock.calls[0][0].filter).toContain('/w')
  })

  it('keeps its own hybrid downgrade state', async () => {
    mockHasCollection.mockResolvedValue({ value: false })
    mockCreateCollection.mockRejectedValueOnce(new Error('BM25 unsupported'))
    const s = svc({ hybridMode: true })
    await s.ensureDocCollection()
    // The doc collection downgraded itself; the code collection must not have.
    expect((s as any).docEffectiveHybridMode).toBe(false)
    expect((s as any).effectiveHybridMode).toBe(true)
  })
})
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node --experimental-vm-modules node_modules/.bin/jest packages/core/test/doc-collection.spec.ts`
Expected: FAIL — `ensureDocCollection` 不存在

- [ ] **Step 3: 实现**

`packages/core/src/milvus-service.ts`：

- 构造参数加 `docCollection?: string`，存为 `this.docCollection = config.docCollection ?? 'doc_embeddings'`。
- 新增私有字段 `docEffectiveHybridMode`（初值 = `this.hybridMode`）与 `docCollectionReady` / `docInitPromise`。
- `ensureDocCollection()`：与 `ensureAdrCollection()` 同构（连接、`hasCollection` → 已有则返回），**但降级只写 `this.docEffectiveHybridMode = false`**，不改 `this.hybridMode` / `this.effectiveHybridMode`。集合名用 `this.docCollection`。
- `createDocCollectionWithSchema()`：字段顺序**严格**为 `id`（Int64 主键 autoID）、`vector`（FloatVector dim）、`file_path`（VarChar 1024）、`title`（VarChar 512）、`section`（VarChar 256）、`content`（VarChar 65535，hybrid 时带 `enable_analyzer`）、`start_line`（Int32）、`end_line`（Int32）；hybrid 时在**末尾**追加 `sparse_vector`（SparseFloatVector）并挂 BM25 function（输入 `content`，输出 `sparse_vector`）。
- `insertDocChunks()`：按 100 条分批 insert，字段名同 schema；写策略同 `insertAdrChunks`（`withClient(..., false)`，写不重试）。
- `deleteDocByFilePath()`：`delete({ collection_name: this.docCollection, filter: buildFilePathEq(filePath) })`。
- `searchDocs(query, topK, pathPrefix?)`：
  - `const effectiveQuery = this.queryExpansion ? expandQuery(query) : query`，再 embedding。
  - hybrid 分支用 `this.docEffectiveHybridMode`（**不是** `this.effectiveHybridMode`），`sparse_vector` 的 data 传 `effectiveQuery`。
  - dense 分支用 `client.search`，`pathPrefix` 存在时 `filter = buildFilePathLike(pathPrefix)`。
  - 结果映射为 `DocSearchResult`，`scoreKind` 取 `this.docEffectiveHybridMode ? 'rrf' : 'similarity'`。
  - 最后用 `rerankResults` 重排：把每条结果映射成 `{ score, content, name: title }`，用共享的 `rerankResults` 排序后再映回 `DocSearchResult`。
  - `output_fields` = `['file_path', 'title', 'section', 'content', 'start_line', 'end_line']`。

- [ ] **Step 4: 运行测试确认通过**

Run: `node --experimental-vm-modules node_modules/.bin/jest packages/core/test/doc-collection.spec.ts`
Expected: PASS（5 个用例）

- [ ] **Step 5: 提交**

```bash
git add packages/core/src/milvus-service.ts packages/core/test/doc-collection.spec.ts
git commit -m "feat(core): doc_embeddings 集合与文档检索"
```

---

### Task 7: 文档索引器

**Files:**
- Create: `packages/core/src/doc-indexer.ts`
- Create: `packages/core/test/doc-indexer.spec.ts`
- Modify: `packages/core/src/index.ts`（barrel 导出）

**Interfaces:**
- Produces:
  - `export const LARGE_DOC_FILE_LIMIT = 2000`
  - `export const LARGE_DOC_BYTE_LIMIT = 8 * 1024 * 1024`
  - `export interface DocIndexResult { filesIndexed, chunksIndexed, filesRemoved, chunksRemoved, filesSkipped, durationMs, deferred?, workspaceFiles?, workspaceBytes?, pendingFiles?, pendingBytes? }`
  - `export async function runDocIndex(config: PluginConfig, milvus: MilvusService, tracker: HashTracker, options?: { mode?: 'full' | 'incremental'; progress?: (msg: string) => void; logger?: Logger; deferLargeWorkspace?: boolean; checkpointEvery?: number }): Promise<DocIndexResult>`
  - `export async function getDocIndexStatus(tracker: HashTracker): Promise<DocIndexStatus>`
- Consumes: Task 3 的 `chunkMarkdown`、Task 5 的 `deriveDocTrackerPath` / `DocIndexStatus`、Task 6 的 `milvus.ensureDocCollection()` / `insertDocChunks()` / `deleteDocByFilePath()`、`HashTracker`、`IgnoreMatcher`、`DEFAULT_IGNORE_PATTERNS`

- [ ] **Step 1: 写失败测试**

创建 `packages/core/test/doc-indexer.spec.ts`：

```ts
import { jest } from '@jest/globals'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import * as path from 'node:path'
import { tmpdir } from 'node:os'

jest.unstable_mockModule('@zilliz/milvus2-sdk-node', () => ({
  MilvusClient: jest.fn(() => ({ connectPromise: Promise.resolve() })),
  DataType: { Int64: 5, FloatVector: 101, VarChar: 21, Int32: 4, SparseFloatVector: 104 },
  MetricType: { COSINE: 'COSINE', BM25: 'BM25' },
  FunctionType: { BM25: 'BM25' },
  RANKER_TYPE: { RRF: 'rrf' },
  ErrorCode: { SUCCESS: 'Success' },
}))

const { runDocIndex, getDocIndexStatus } = await import('../src/doc-indexer.js')
const { HashTracker } = await import('../src/merkle.js')
const { getConfig } = await import('../src/config.js')

const inserted: any[] = []
const deleted: string[] = []
function fakeMilvus(): any {
  return {
    ensureDocCollection: jest.fn(async () => {}),
    insertDocChunks: jest.fn(async (chunks: any[]) => { inserted.push(...chunks); return chunks.length }),
    deleteDocByFilePath: jest.fn(async (p: string) => { deleted.push(p); return 1 }),
  }
}

let tmp: string
beforeEach(async () => {
  inserted.length = 0; deleted.length = 0
  globalThis.fetch = jest.fn<any>().mockResolvedValue({
    ok: true, json: async () => ({ data: [{ embedding: [0.1, 0.2, 0.3] }] }),
  }) as any
  tmp = await mkdtemp(path.join(tmpdir(), 'doc-idx-'))
})
afterEach(async () => { await rm(tmp, { recursive: true, force: true }) })

async function write(rel: string, content: string) {
  const full = path.join(tmp, rel)
  await mkdir(path.dirname(full), { recursive: true })
  await writeFile(full, content, 'utf-8')
}

function cfg() {
  return {
    ...getConfig({}),
    indexRoot: tmp,
    adrRoot: 'docs/decisions',
    specRoot: 'docs/superpowers/specs',
    planRoot: 'docs/superpowers/plans',
    adrEnabled: false,
  } as any
}

describe('runDocIndex', () => {
  it('indexes only markdown files', async () => {
    await write('docs/a.md', '# A\n\ntext\n')
    await write('src/b.ts', 'export const b = 1\n')
    const tracker = new HashTracker(path.join(tmp, 'merkle.json'))
    const r = await runDocIndex(cfg(), fakeMilvus(), tracker)
    expect(r.filesIndexed).toBe(1)
    expect(inserted[0].filePath).toContain('docs/a.md')
  })

  it('excludes the ADR root, and the spec/plan roots when ADR is enabled', async () => {
    await write('docs/decisions/ADR-0001-x.md', '# D\n')
    await write('docs/superpowers/specs/2026-01-01-x-design.md', '# S\n')
    await write('docs/keep.md', '# K\n')
    const tracker = new HashTracker(path.join(tmp, 'merkle.json'))
    const r = await runDocIndex({ ...cfg(), adrEnabled: true }, fakeMilvus(), tracker)
    const paths = inserted.map(c => c.filePath)
    expect(paths.some(p => p.includes('decisions'))).toBe(false)
    expect(paths.some(p => p.includes('specs'))).toBe(false)
    expect(paths.some(p => p.includes('docs/keep.md'))).toBe(true)
  })

  it('removes rows for deleted documents', async () => {
    await write('docs/a.md', '# A\n')
    const tracker = new HashTracker(path.join(tmp, 'merkle.json'))
    await runDocIndex(cfg(), fakeMilvus(), tracker)
    await rm(path.join(tmp, 'docs', 'a.md'))
    const r = await runDocIndex(cfg(), fakeMilvus(), tracker)
    expect(r.filesRemoved).toBe(1)
    expect(deleted.some(p => p.includes('docs/a.md'))).toBe(true)
  })

  it('defers when the document corpus exceeds its own limits', async () => {
    await write('docs/a.md', '# A\n')
    const tracker = new HashTracker(path.join(tmp, 'merkle.json'))
    const r = await runDocIndex(cfg(), fakeMilvus(), tracker, { deferLargeWorkspace: { files: 0, bytes: 1 } })
    expect(r.deferred).toBe(true)
    expect(inserted).toHaveLength(0)
  })

  it('reports the document index status', async () => {
    const tracker = new HashTracker(path.join(tmp, 'merkle.json'))
    const s = await getDocIndexStatus(tracker)
    expect(s.totalFiles).toBe(0)
    expect(s.lastIndexed).toBeNull()
  })
})
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node --experimental-vm-modules node_modules/.bin/jest packages/core/test/doc-indexer.spec.ts`
Expected: FAIL — `Cannot find module '../src/doc-indexer.js'`

- [ ] **Step 3: 实现 `packages/core/src/doc-indexer.ts`**

算法（照 `adr-indexer.ts` 的结构写，但按 spec 调整）：

- `scanDocFiles(config)`：递归收集 `indexRoot` 下所有 `.md` 文件。
  - 用 `IgnoreMatcher`（`DEFAULT_IGNORE_PATTERNS` + `config.ignorePatterns` + 仓库内 ignore 文件 + `~/.context/.contextignore`）过滤，目录被忽略则整棵剪掉（与 `probeWorkspace` 同语义）。
  - 排除子树：`path.resolve(config.indexRoot, config.adrRoot)` **总是**排除；`specRoot` / `planRoot` 仅当 `config.adrEnabled` 为真时排除。`path.resolve` 对绝对路径原样返回，两种约定都成立；目录不存在即无操作。
  - 返回 `Map<absolutePath, hash>` 与每个文件的字节数。
- `runDocIndex`：
  1. `config.docEnabled === false` → 直接返回全 0 结果（与 `runAdrIndex` 的 `adrEnabled` 分支同构）。
  2. `await milvus.ensureDocCollection()`。
  3. 扫描 + 计算 delta；`mode === 'full'` 时 `toIndex` = 全部文件，仍删除 `toRemove`。
  4. **超阈判定**：`deferLargeWorkspace` 为真时，用 `pendingFiles`（本次待索引文件数）与 `pendingBytes` 对比 `LARGE_DOC_FILE_LIMIT` / `LARGE_DOC_BYTE_LIMIT`（可由 `deferLargeWorkspace` 传对象覆盖阈值，形状同 `LargeWorkspaceLimits`）。超阈 → 返回 `{ deferred: true, ... }`，**不连接 Milvus、不分块、不 embedding**。
  5. 删除 `toRemove` 对应的行：`milvus.deleteDocByFilePath(p)`，并 `tracker.removeRecords(...)`。
  6. 逐文件：`chunkMarkdown(filePath, content)` → 0 个 chunk 时 `tracker.updateRecord(filePath, hash, 0)` 并 continue；否则 embedding → `milvus.insertDocChunks(...)` → `tracker.updateRecord(filePath, hash, inserted)`。
  7. **checkpoint**：每处理 `checkpointEvery`（默认 50，来自 `DEFAULT_CHECKPOINT_EVERY`）个文件 `await tracker.save()`。
  8. 结尾 `await tracker.save()`。
- `getDocIndexStatus(tracker)`：读 `tracker.getStats()` 与 `tracker.getLastIndexedTimestamp()`，返回 `{ totalFiles, totalChunks, lastIndexed }`（`lastIndexed` 为 `null` 而非 `undefined`，保持 lossless JSON）。
- barrel `packages/core/src/index.ts` 导出上述符号与 `DocIndexResult` 类型。

- [ ] **Step 4: 运行测试确认通过**

Run: `node --experimental-vm-modules node_modules/.bin/jest packages/core/test/doc-indexer.spec.ts`
Expected: PASS（5 个用例）

- [ ] **Step 5: 提交**

```bash
git add packages/core/src/doc-indexer.ts packages/core/src/index.ts packages/core/test/doc-indexer.spec.ts
git commit -m "feat(core): 文档索引器（语料选择、超阈降级、checkpoint）"
```

---

### Task 8: 独立 CLI 索引文档

**Files:**
- Modify: `packages/core/src/cli.ts`
- Modify: `packages/core/test/cli.spec.ts`

**Interfaces:**
- Consumes: Task 7 的 `runDocIndex`、`deriveDocTrackerPath`；Task 5 的 `DocIndexStatus`
- Produces: CLI 新参数 `--no-docs`；`CLI_USAGE` 文案更新；`runIndexCli` 在代码索引之后跑文档索引

- [ ] **Step 1: 写失败测试**

在 `packages/core/test/cli.spec.ts` 追加：

```ts
describe('CLI document indexing', () => {
  it('rejects the unknown --no-docs typo and accepts --no-docs', () => {
    expect(parseCliArgs(['--no-doc']).error).toBeTruthy()
    expect(parseCliArgs(['--no-docs'])).toEqual({ args: expect.objectContaining({ noDocs: true }) })
  })
})
```

（若 `parseCliArgs` 返回值结构与既有断言不同，沿用该文件既有写法；关键断言是 `--no-docs` 被接受且置位 `noDocs: true`，`--no-doc` 仍报 `未知参数`。）

- [ ] **Step 2: 运行测试确认失败**

Run: `node --experimental-vm-modules node_modules/.bin/jest packages/core/test/cli.spec.ts`
Expected: FAIL — `--no-docs` 报未知参数

- [ ] **Step 3: 实现**

`packages/core/src/cli.ts`：

- `CliArgs` 增加 `noDocs: boolean`（默认 `false`）；`parseCliArgs` 识别 `--no-docs`；`CLI_USAGE` 增加一行：`  --no-docs        跳过 Markdown 文档索引`。
- `runIndexCli` 主流程：代码索引完成后，若 `!args.noDocs && config.docEnabled !== false`：
  - 构造文档 tracker：`new HashTracker(deriveDocTrackerPath(config.indexRoot))`，`await tracker.load().catch(() => {})`；
  - `const docResult = await runDocIndex(config, milvus, docTracker, { mode: args.mode, progress: (m) => io.out(`[docs] ${m}`) })`；
  - 输出 `[docs] 完成: N 个文件 / M 个代码块`；若 `docResult.deferred` 则输出提示走同一命令的说明。
- `--dry-run`（`runDryRun`）额外统计 `.md` 文件数与预估 chunk 数，输出 `[dry-run] 可索引文档: N` 与 `[dry-run] 预估文档块: M`。
- SIGINT 处理：`onSigint` 里同时 `docTracker.save()`（若已创建），再 `process.exit(130)`。

- [ ] **Step 4: 运行测试确认通过**

Run: `node --experimental-vm-modules node_modules/.bin/jest packages/core/test/cli.spec.ts`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add packages/core/src/cli.ts packages/core/test/cli.spec.ts
git commit -m "feat(core): 独立 CLI 索引 Markdown 文档（--no-docs 可跳过）"
```

---

### Task 9: DSH 适配器 —— doc_search 工具与索引触发

**Files:**
- Modify: `packages/dsh/src/plugins/dsh-context-milvus/tools.ts`
- Modify: `packages/dsh/src/plugins/dsh-context-milvus/index.ts`
- Modify: `packages/dsh/test/public-surface.spec.ts`
- Modify: `packages/dsh/test/test-all-tools.mjs`
- Create: `packages/dsh/test/doc-search-tool.spec.ts`

**Interfaces:**
- Consumes: Task 7 的 `runDocIndex` / `getDocIndexStatus`、Task 5 的 `deriveDocTrackerPath`、Task 6 的 `milvus.searchDocs()`
- Produces: DSH 工具 `doc_search`；`Config` 新增 `docEnabled` / `docCollection` 两个键

- [ ] **Step 1: 写失败测试**

创建 `packages/dsh/test/doc-search-tool.spec.ts`，仿照 `packages/dsh/test/adr-tools.spec.ts` 的 mock 骨架（mock `@deepseek-ai/dsh-tools` 的 `defineTool`、mock `@zilliz/milvus2-sdk-node`、mock `../../core/src/doc-indexer.js`），核心断言：

```ts
it('registers a doc_search tool', () => {
  const names = registered.map(t => t.name)
  expect(names).toContain('doc_search')
})

it('returns the guidance message when no document has been indexed', async () => {
  mockGetDocIndexStatus.mockResolvedValue({ totalFiles: 0, totalChunks: 0, lastIndexed: null })
  const out = await docSearchTool.execute({ query: '库存表结构' })
  expect(out.results).toEqual([])
  expect(out.message).toContain('index_code')
})

it('searches the doc collection scoped to the workspace root', async () => {
  mockGetDocIndexStatus.mockResolvedValue({ totalFiles: 3, totalChunks: 9, lastIndexed: '2026-12-17T00:00:00.000Z' })
  mockSearchDocs.mockResolvedValue([{ filePath: '/w/docs/a.md', title: 'T', section: 'S', content: 'c', score: 0.5, startLine: 1, endLine: 2 }])
  const out = await docSearchTool.execute({ query: '库存表结构' })
  expect(mockSearchDocs).toHaveBeenCalledWith('库存表结构', 5, expect.any(String))
  expect(out.results).toHaveLength(1)
})
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node --experimental-vm-modules node_modules/.bin/jest packages/dsh/test/doc-search-tool.spec.ts`
Expected: FAIL — 没有 `doc_search` 工具

- [ ] **Step 3: 实现 DSH 侧**

`packages/dsh/src/plugins/dsh-context-milvus/index.ts`：

- `Config` 增加两个字段，各带 `.volatile()`：
  ```ts
  docEnabled: z.boolean().default(true)
    .description('启用 Markdown 文档索引（doc_search 工具）')
    .volatile(),
  docCollection: z.string().default('doc_embeddings')
    .description('Milvus 集合名称，用于存储文档向量')
    .volatile(),
  ```
- `serviceSignature(c)` 的数组里追加 `c.docCollection`（**必须**，否则改集合名不会重建 Milvus 服务）。
- 构造 `MilvusService` 时传 `docCollection: cfg.docCollection`。

`packages/dsh/src/plugins/dsh-context-milvus/tools.ts`：

- 新增 `doc_search` 工具（**无条件注册**，不像 ADR 工具那样受 `adrEnabled` 门控）：
  - `parameters`: `query`（required string）、`topK`（number）、`path`（string，路径前缀范围，留空用当前工作区）。
  - `output.schema`：`type: 'object'`，`properties: { results: { type: 'array', items: { type: 'object', properties: { filePath, title, section, content, score, scoreKind, startLine, endLine }, additionalProperties: false } }, message: { type: 'string' } }`，`additionalProperties: false`。
  - `execute`：
    1. `const config = resolveConfig()`；
    2. `if (config.docEnabled === false) return { results: [], message: '文档索引已关闭（设置 docEnabled / DOC_ENABLED 开启）' }`；
    3. 用 `resolvePath(params, exec)` 解析作用域；文档 tracker 用 `deriveDocTrackerPath(scope)` 派生（scope 为被索引根）；
    4. `const status = getDocIndexStatus(docTracker)`；`if (status.totalFiles === 0) return { results: [], message: '尚未索引文档，请先运行 index_code' }`；
    5. `await milvus.ensureDocCollection()`；`const results = await milvus.searchDocs(query, topK, scope)`；
    6. **遥测**：调用已有的 `telemetry.log({...})`，字段与 `search_code` 同款，`tool: 'doc_search'`、`query: sanitizeQuery(query)`、`topK`、`path: scope`、`resultCount`、`topScore`、`scoreKind`（`results[0].scoreKind ?? 'similarity'`，无结果时 `null`）、`durationMs`；
    7. 返回 `{ results, message: '' }`。
  - `render`：有 `message` 时先输出 message，再输出结果（格式仿 `formatSearchResults`：文件路径、标题路径、排序或相关度、内容代码块）。
- `index_code` 工具：代码索引**未降级**之后（`codeResult.deferred` 的早返回之后），若 `effectiveConfig.docEnabled !== false`：
  - 文档 tracker：`deriveDocTrackerPath(effectiveConfig.indexRoot)`；
  - `const docResult = await runDocIndex(effectiveConfig, milvus, docTracker, { mode, progress })`；
  - 结果并入返回值：`docFilesIndexed` / `docChunksIndexed`；**同时把这两个字段加进 `index_code` 的 output schema**（该 schema 是 `additionalProperties: false`，不加会校验失败）。
  - `docResult.deferred` 为真时，返回值里带 `deferred: true` 与 `nextCommand`（复用 `buildIndexCommand`）。
- `index_status` 工具：新增 `docTotalFiles` / `docTotalChunks` 两个返回字段，**并加进 output schema**；`render` 追加两行 `文档文件: N` / `文档块: M`。

- [ ] **Step 4: 更新冻结契约的 spec**

`packages/dsh/test/public-surface.spec.ts`：

- `EXPECTED_TOOLS` 增加 `'doc_search'`（共 14 个）。
- `EXPECTED_CONFIG_KEYS` 增加 `'docEnabled'`、`'docCollection'`（共 29 个）。
- 断言文案 `keeps all 13 tool names` → `keeps all 14 tool names`。

`packages/dsh/test/test-all-tools.mjs`（独立脚本，非 jest 用例，依赖真实 Milvus）：现有断言是 `registeredTools.length === 3` + 排序后**位置**断言 `toolNames[0]==='index_code'`、`[1]==='index_status'`、`[2]==='search_code'`。新增 `doc_search` 后排序结果变为 `['doc_search','index_code','index_status','search_code']`，位置断言全部失效——把长度改成 4，并把位置断言改成**集合包含**断言（`toolNames.includes('index_code')` 等）。

- [ ] **Step 5: 运行测试确认通过**

Run: `node --experimental-vm-modules node_modules/.bin/jest packages/dsh/test/doc-search-tool.spec.ts packages/dsh/test/public-surface.spec.ts`
Expected: PASS

- [ ] **Step 6: 提交**

```bash
git add packages/dsh/src/plugins/dsh-context-milvus/tools.ts packages/dsh/src/plugins/dsh-context-milvus/index.ts packages/dsh/test/public-surface.spec.ts packages/dsh/test/test-all-tools.mjs packages/dsh/test/doc-search-tool.spec.ts
git commit -m "feat(dsh): 新增 doc_search 工具与文档索引触发"
```

---

### Task 10: Codex MCP 适配器 —— doc_search 工具

**Files:**
- Modify: `packages/codex/src/schemas.ts`
- Modify: `packages/codex/src/handlers.ts`
- Modify: `packages/codex/src/result-format.ts`
- Modify: `packages/codex/src/server.ts`
- Modify: `packages/codex/src/workspace-services.ts`
- Modify: `packages/codex/test/handlers.spec.ts`
- Modify: `packages/codex/test/mcp-smoke.spec.ts`

**Interfaces:**
- Consumes: Task 6 的 `milvus.searchDocs()`、Task 7 的 `runDocIndex` / `getDocIndexStatus`、Task 5 的 `deriveDocTrackerPath`
- Produces: `docSearchSchema`、`handleDocSearch`、`formatDocSearch`、MCP 工具 `doc_search`（**无条件注册**）

- [ ] **Step 1: 写失败测试**

在 `packages/codex/test/handlers.spec.ts` 追加：

```ts
describe('handleDocSearch', () => {
  it('scopes the doc search to the workspace root', async () => {
    process.chdir(root)
    const services = makeServices()
    services.milvus.ensureDocCollection = jest.fn(async () => {})
    services.milvus.searchDocs = jest.fn(async () => ([{
      filePath: path.join(root, 'docs/a.md'), title: 'T', section: 'S',
      content: 'c', score: 0.5, startLine: 1, endLine: 2,
    }]))
    const out = await handleDocSearch(async () => services, silentLogger, { query: 'q' })
    expect(services.milvus.searchDocs).toHaveBeenCalledWith('q', 5, root)
    expect(out.results).toHaveLength(1)
  })
})
```

（`handleDocSearch` 自行派生并加载文档 tracker，**不**要求 `makeServices()` 补字段；测试里 `services.milvus` 需要补上 `ensureDocCollection` 与 `searchDocs` 两个方法。）

`packages/codex/test/mcp-smoke.spec.ts`：`CORE_TOOLS` 增加 `'doc_search'`（6 个），ADR-on 的期望列表增加 `'doc_search'`（14 个）。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --experimental-vm-modules node_modules/.bin/jest packages/codex/test/handlers.spec.ts`
Expected: FAIL — `handleDocSearch` 未导出

- [ ] **Step 3: 实现 Codex 侧**

`packages/codex/src/schemas.ts`：

```ts
export const docSearchSchema = {
  query: z.string().describe('自然语言查询，如"库存表结构说明"'),
  topK: z.number().int().positive().optional().describe('返回结果数，默认 5'),
  path: z.string().optional().describe('工作区根目录，省略则自动发现'),
  pathPrefix: z.string().optional().describe('限定子目录（相对工作区根）'),
}
```

`packages/codex/src/handlers.ts`：

- `MilvusPort` 增加可选方法：`ensureDocCollection?(): Promise<void>`、`searchDocs?(query: string, topK: number, pathPrefix?: string): Promise<DocSearchResult[]>`。
- 新增：
  ```ts
  export async function handleDocSearch(
    provider: ServiceProvider,
    logger: Logger,
    args: { query: string; topK?: number; path?: string; pathPrefix?: string },
  ): Promise<{ root: string; source: WorkspaceSource; results: DocSearchResult[]; message: string }>
  ```
  行为：`resolveWorkspaceRoot(args.path)` → `services` → `const scope = args.pathPrefix ? path.join(root, args.pathPrefix) : root`（**永远在 root 之下**，防止跨工作区串结果）→ `config.docEnabled === false` → `{ results: [], message: '文档索引已关闭（设置 DOC_ENABLED=true 开启）' }` → 读文档 tracker 状态，`totalFiles === 0` → `{ results: [], message: '尚未索引文档，请先运行 index_code' }` → `await services.milvus.ensureDocCollection?.()` → `const results = await services.milvus.searchDocs?.(args.query, args.topK ?? 5, scope) ?? []` → 返回 `{ results, message: '' }`。
- `handleIndexCode`：代码索引后追加文档索引（同 DSH），返回 `{ root, source, result, docFilesIndexed, docChunksIndexed }`。
- `handleIndexStatus`：在 `getIndexStatus(...)` 的结果上追加 `docTotalFiles` / `docTotalChunks`（读 `deriveDocTrackerPath(root)` 派生的文档 tracker 状态；读不到时为 0）。
- `handleDocSearch` 自行派生文档 tracker：`new HashTracker(deriveDocTrackerPath(root))` + `await tracker.load().catch(() => {})`，**不**在 `HandlerServices` 上新增字段。

`packages/codex/src/result-format.ts`：

- 新增 `export function formatDocSearch(results: DocSearchResult[], message: string): string`：`message` 非空时先输出 message 再输出 `未找到匹配的文档。`；否则按 `formatSearchResults` 的同款版式输出（文件路径、标题、排序或相关度、内容代码块）。
- `formatStatus(status)` 追加文档计数两行——若 `status` 上有 `docTotalFiles` 则输出。

`packages/codex/src/server.ts`：

- **在 `if (adrEnabled)` 块之外**注册 `doc_search`（MCP 工具列表在启动时固定，`doc_search` 不能被 ADR 开关牵连）：
  ```ts
  server.registerTool('doc_search', {
    description: '在 Markdown 文档中做语义搜索（README、设计文档、数据库表结构说明等）。',
    inputSchema: docSearchSchema,
  }, async (args: any) => wrap(async () => {
    const out = await handleDocSearch(resolveServices, logger, args)
    return { payload: { root: out.root, results: out.results, message: out.message },
             text: formatDocSearch(out.results, out.message) }
  }))
  ```

`packages/codex/src/workspace-services.ts`：构造 `MilvusService` 时传 `docCollection: config.docCollection`。

- [ ] **Step 4: 运行测试确认通过**

Run: `node --experimental-vm-modules node_modules/.bin/jest packages/codex/test/handlers.spec.ts packages/codex/test/result-format.spec.ts`
Expected: PASS

- [ ] **Step 5: 构建并跑 MCP 冒烟测试**

Run: `npm run build && node --experimental-vm-modules node_modules/.bin/jest packages/codex/test/mcp-smoke.spec.ts`
Expected: PASS（`mcp-smoke.spec.ts` 会 spawn 真实 `bin/mcp.js`，**必须先 build**）

- [ ] **Step 6: 提交**

```bash
git add packages/codex/src/schemas.ts packages/codex/src/handlers.ts packages/codex/src/result-format.ts packages/codex/src/server.ts packages/codex/src/workspace-services.ts packages/codex/test/handlers.spec.ts packages/codex/test/mcp-smoke.spec.ts
git commit -m "feat(codex): MCP 新增 doc_search 工具"
```

---

### Task 11: 全量验证与文档

**Files:**
- Modify: `CLAUDE.md`（语言表与工具清单）
- Modify: `README.md`（若存在工具清单章节）

**Interfaces:**
- Consumes: 全部前置任务
- Produces: 无新接口

- [ ] **Step 1: 更新项目文档**

`CLAUDE.md`：

- 「Supported languages」表增加三行：SQL（`.sql`，结构化分块：按语句）、XML（`.xml`，按根元素直接子元素）、YAML（`.yml`/`.yaml`，按顶层键）；并加一行 Markdown（`.md`，独立集合 `doc_embeddings`，经 `doc_search` 检索，**不在 `search_code` 里**）。
- 「The core engine」文件清单加 `text-chunker.ts` 与 `doc-indexer.ts`。
- 「The DSH adapter」段：`13 tools` → `14 tools`，并列出 `doc_search`。
- 「The Codex adapter」段：`5 tools` → `6 tools`，并列出 `doc_search`。
- 「Key design decisions」加一条：Markdown 走独立集合与独立 tracker。
- 「Ignore patterns」段补一段 **`build/` 的 opt-in 配方**（spec §2.3）：默认 `build/` 被忽略；需要索引 `build/local/sql` 时，在 `ignorePatterns` 里写
  ```
  !build,!build/,!build/local,!build/local/,!build/local/sql,!build/local/sql/,!build/local/sql/**
  ```
  （每个目录层级都要同时给「带斜杠」和「不带斜杠」两种形式，否则 `IgnoreMatcher` 会在检查子目录之前就把整棵树剪掉）。

- [ ] **Step 2: 跑类型检查**

Run: `npm run typecheck`
Expected: PASS，无 TS 错误

- [ ] **Step 3: 跑全量测试**

Run: `npm test`
Expected: 全部通过。特别确认 `packages/core/test/core-boundary.spec.ts`（核心边界）、`packages/dsh/test/public-surface.spec.ts`（14 工具 / 29 配置键）、`packages/codex/test/mcp-smoke.spec.ts`（6 / 14 工具）。

- [ ] **Step 4: 构建**

Run: `npm run build`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add CLAUDE.md README.md
git commit -m "docs: 记录 SQL/XML/YAML 与 doc_search 支持"
```
