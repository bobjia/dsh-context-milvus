# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
# Install (peer conflict between @deepseek-ai/dsh-llm and @deepseek-ai/dsh-settings
# over @deepseek-ai/dsh-brand predates this layout — the flag is required)
npm ci --legacy-peer-deps          # or: npm install --legacy-peer-deps

# Build all three packages in dependency order (core → dsh → codex)
npm run build

# Typecheck (builds core first: dsh/codex resolve it via its emitted dist/*.d.ts)
npm run typecheck

# Test everything (ESM: jest must run under --experimental-vm-modules)
npm test

# Test a single file — `npx jest <file>` does NOT work in this repo
node --experimental-vm-modules node_modules/.bin/jest packages/core/test/core-boundary.spec.ts

# Test with coverage
npm run test:coverage

# Retrieval / agent / telemetry evaluation harness (lives at repo root)
npm run test:eval
npm run eval:telemetry
```

Release artifacts are three npm packages published from this workspace: `dsh-context-milvus-core` (unscoped, public), `dsh-context-milvus` (the DSH plugin, existing name), and `codex-context-milvus` (the MCP server + CLI).

## Architecture

This is a **private npm workspace** (`packages/*`) holding one retrieval engine and two adapters. It indexes code into a **Milvus vector database** and searches it via natural-language queries.

```
packages/core     dsh-context-milvus-core     framework-agnostic engine
packages/dsh      dsh-context-milvus          DSH (Cordis) plugin adapter, 14 tools
packages/codex    codex-context-milvus        MCP stdio server for OpenAI Codex, 6 tools (+8 ADR tools when ADR_ENABLED)
```

Dependency direction is one-way: `dsh` → `core` and `codex` → `core`. Adapters never import each other.

### core boundary is enforced

`packages/core/src` must not import `@deepseek-ai/*`, `@modelcontextprotocol/*` or `zod`, and must not call `console.log/warn/info` directly — logging goes through the injected `Logger` port (`consoleLogger`, `silentLogger`, or an adapter sink such as the MCP server's stderr logger). Both rules are asserted by `packages/core/test/core-boundary.spec.ts`.

### The core engine

```
packages/core/src/
  index.ts             — public barrel (the only import surface for adapters)
  config.ts            — getConfig(): overrides > env vars > defaults; deriveMerkleFilePath/deriveImportMapFilePath/deriveDocTrackerPath
  types.ts             — all shared types, including the ADR and document types
  milvus-service.ts    — Milvus client (collection init, hybrid search, insert/delete, ADR + doc collections)
  embedding.ts         — OpenAI-compatible embedding client
  query-expansion.ts   — synonym expansion before embedding
  reranker.ts          — two-stage proportional rerank over a topK × multiplier pool
  indexer.ts           — runIndex(): walk → hash delta → chunk → embed → insert; getIndexStatus()
  result-shape.ts      — 检索结果塑形：提纲/截断/去重（search_code 默认 outline，doc_search 默认 snippet）
  chunker.ts           — tree-sitter AST chunking + regex fallback; dispatches SQL/XML/YAML
  text-chunker.ts      — structure-aware SQL/XML/YAML/Markdown chunkers (60,000-byte cap)
  doc-indexer.ts       — runDocIndex()/getDocIndexStatus(): Markdown pipeline with its own tracker/limits
  merkle.ts            — HashTracker: SHA-256 per-file state, produces toIndex/toRemove/unchanged
  ignore-matcher.ts    — three-layer gitignore-style matching
  import-resolver.ts   — persistent import/export map for cross-file symbol resolution
  code-relations.ts    — findCallers / traceChain (BFS) over the relation data
  telemetry.ts         — opt-in JSONL telemetry
  logger.ts            — Logger port (consoleLogger / silentLogger)

  adr-frontmatter.ts       — YAML frontmatter parsing
  adr-chunker.ts           — Markdown section chunking
  adr-anchor-index.ts      — code_anchors reverse index
  adr-anchor-generator.ts  — anchor generation for spec documents
  adr-service.ts           — ADR CRUD, status management, anchor stripping
  adr-indexer.ts           — ADR indexing pipeline
  adr-bundle.ts            — createAdrBundle(): one assembly point for both adapters
```

The ADR engine lives here too, so both adapters read and write the *same* decision
records: `createAdrBundle()` resolves the ADR root and the two state files (anchor index,
ADR hash tracker) identically for DSH and MCP. It performs no network call and never
creates a missing ADR directory — only DSH opts into that (`createWhenMissing: true`),
preserving its historical behaviour.

### The DSH adapter (`packages/dsh/src/plugins/dsh-context-milvus/`)

`index.ts` is the Cordis entry: `apply()` bootstraps services, installs the settings section, and registers **14 tools** — `search_code`, `doc_search`, `index_code`, `index_status`, `find_callers`, `trace_call_chain` plus the 8 ADR tools (`search_adr`, `search_adr_by_file`, `create_adr`, `update_adr`, `list_adrs`, `load_constraints`, `check_adr_consistency`, `index_specs`). `tools.ts` and `adr-tools.ts` hold the tool definitions; every engine import goes through `dsh-context-milvus-core`.

Only the DSH-facing wrappers stay here: `adr-tools.ts` (the 8 tool definitions) and
`constraint-injector.ts` (system prompt injection + per-step constraint re-injection).
The engine behind them is in core.

ADR is off by default (`adrEnabled: false`); enable it in the DSH settings panel. Milvus keeps ADR data in a separate `adr_embeddings` collection and Markdown documents in `doc_embeddings` (`docEnabled` defaults to true).

**Frozen public contract**: `packages/dsh/test/public-surface.spec.ts` pins all 14 tool names and the 29 `Config` keys, and `packages/dsh/package.json` keeps `main: dist/plugins/dsh-context-milvus/index.js`. Changing any of those requires updating that test deliberately — it exists to make such a change loud.

### The Codex adapter (`packages/codex/src/`)

MCP stdio server + CLI (`bin/cli.js`: `mcp` | `init` | `doctor`; `bin/mcp.js` starts the server directly).

```
workspace-resolver.ts  — explicit path → nearest ancestor .git → cwd
context.ts             — createStderrLogger(): stdout is reserved for JSON-RPC
workspace-services.ts  — per-workspace service cache (config, Milvus, tracker, import resolver)
result-format.ts       — text + structuredContent envelope, ErrorCode table, formatters
handlers.ts            — the 6 code/doc tool handlers, framework-free and unit-testable
adr-handlers.ts        — the 8 ADR tool handlers (4 read-only, 4 write-capable)
adr-gate.ts            — AdrError + the CONTEXT_MILVUS_ADR_WRITE write gate
schemas.ts             — zod input schemas
server.ts              — McpServer wiring + error classification
init-wizard.ts         — upsert [mcp_servers.context-milvus] into <repo>/.codex/config.toml
doctor.ts              — connectivity probes for embedding + Milvus
```

The 8 ADR tools are registered **at startup only when `ADR_ENABLED` is set** — MCP cannot grow its tool list mid-session, so there is no runtime config hot-reload and no settings panel. There is likewise no constraint injection: Codex has no hook that can write into a conversation, so the reminder is a single `相关决策:` line appended to `search_code` results (byte-identical output when no hit is ADR-covered). The four write-capable ADR tools are refused unless `CONTEXT_MILVUS_ADR_WRITE=true`, checked against the actual write intent, with both guards running before any disk or network access.

## Key design decisions

- **Config precedence**: adapter config (Cordis config, or MCP `env`) > environment variables > defaults. Authoritative mapping lives in `packages/core/src/config.ts`.
- **Workspace isolation**: Merkle state and import maps are stored per workspace under `~/.milvus-index/`, keyed by a hash of the absolute path (`deriveMerkleFilePath()` / `deriveImportMapFilePath()`). An index built by one adapter is therefore reused by the other.
- **Incremental indexing**: `HashTracker` compares current hashes against stored ones to produce a delta (toIndex / toRemove / unchanged); `mode: "full"` re-indexes everything and removes nothing.
- **Ignore patterns**: `IgnoreMatcher` layers built-in defaults, codebase ignore files (.gitignore, .ignore, .xxxignore), and a global `~/.context/.contextignore`. `build/` stays excluded by default; a workspace that wants `build/local/sql` opts in through `ignorePatterns`:
  ```
  !build,!build/,!build/local,!build/local/,!build/local/sql,!build/local/sql/,!build/local/sql/**
  ```
  Every directory level needs both the bare and trailing-slash negation, otherwise `IgnoreMatcher` prunes the whole tree before checking children.
- **Markdown documents use a separate collection and tracker**: `doc_embeddings` + `deriveDocTrackerPath()` + `runDocIndex()` (own `LARGE_DOC_*` limits and checkpointing), so doc churn never touches `code_embeddings` or its Merkle state. SQL/XML/YAML stay in `code_embeddings` and are served by `search_code`; Markdown is only served by `doc_search`.
- **Milvus schema**: `{id, vector, file_path, code_content, start_line, end_line, language, chunk_type, name}` with COSINE metric, plus a `sparse_vector` field in hybrid mode; `@zilliz/milvus2-sdk-node` (gRPC). Inserts batch at 100 rows, deletes are per-file. Legacy dense-only collections are renamed to `*_legacy_*` and recreated.
- **stderr-only logging in the MCP adapter**, because MCP stdio reserves stdout for JSON-RPC.
- **ESM everywhere**: `"type": "module"`, `target: ES2022`, `module/moduleResolution: NodeNext`, `strict: true`. Each package has its own `tsconfig.json` extending `tsconfig.base.json`.

## Supported languages

| Language | Extensions | Chunking method |
|----------|-----------|-----------------|
| TypeScript | .ts, .tsx, .mts, .cts | tree-sitter |
| JavaScript | .js, .jsx, .mjs, .cjs | tree-sitter |
| Python | .py | tree-sitter |
| Java | .java | tree-sitter |
| Go | .go | tree-sitter |
| Rust | .rs | tree-sitter |
| C | .c, .inc | tree-sitter |
| C++ | .cpp, .cxx, .cc, .hpp, .h, .hh | tree-sitter |
| C# | .cs | tree-sitter |
| Scala | .scala | tree-sitter |
| Kotlin | .kt, .kts | tree-sitter |
| PHP | .php | regex fallback |
| SQL | .sql | structured (per statement) |
| XML | .xml | structured (root's direct child elements) |
| YAML | .yml, .yaml | structured (top-level keys) |
| Markdown | .md | structured (heading sections); separate `doc_embeddings` collection, served by `doc_search`, **not** by `search_code` |

## Test structure

Specs live next to their package: `packages/{core,dsh,codex}/test/*.spec.ts`, matched by the single root `jest.config.js` (`roots: ['<rootDir>/packages']`). That config maps `dsh-context-milvus-core` to `packages/core/src/index.ts`, so tests run against sources with no prior build.

Two things catch people working here:

- **The real Milvus SDK cannot be loaded inside Jest's ESM runtime** (`@zilliz/milvus2-sdk-node` → parquetjs → thrift → uuid, and uuid is ESM-only). Any spec that imports the core barrel at runtime must stub the SDK first: `jest.unstable_mockModule('@zilliz/milvus2-sdk-node', milvusSdkMockExports)` via `packages/codex/test/helpers/milvus-sdk-mock.ts`.
- **Mocks of engine modules must target the source path** (`../../core/src/merkle.js`), not the package name: jest resolves both to the same module, so stubbing the source file still intercepts the barrel's re-export, whereas stubbing the package name would force you to fake every other core export.

Core specs mock modules (`jest.unstable_mockModule`) rather than any framework, and `EmbeddingClient` tests override `globalThis.fetch`. `packages/codex/test/mcp-smoke.spec.ts` is the exception that proves the integration: it spawns the built `bin/mcp.js` and speaks real JSON-RPC over stdio, so `npm run build` must precede it.

`docs/codex-mcp-manual-verification.md` and `docs/codex-adr-port-verification.md` record what automated checks cover and which steps still need a real Milvus + Codex session.
