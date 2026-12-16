---
id: SPEC-2026-12-17-sql-xml-yaml-and-doc-search-design
type: spec
status: active
created: '2026-12-17'
updated: '2026-12-17'
author: dsh-context-milvus
supersedes: null
superseded_by: null
code_anchors: []
trigger:
  task_id: null
  requirement_summary: 让 search_code 能检索 SQL/XML/YAML 资产，并新增 doc_search 工具检索 Markdown 文档
  change_type: feature
related_decisions: []
auto_generated: true
---

# SQL/XML/YAML in search_code + doc_search for Markdown — Design Specification

## Context

`dsh-context-milvus` indexes source code into Milvus and serves semantic search
through `search_code`. The chunker supports 13 languages via tree-sitter or a
regex fallback. Everything that is not a "code" file is invisible to the index.

In a real repository (measured on `aibos`, a multi-module Java/TS monorepo):

| Kind | Files | Where |
|------|-------|-------|
| `.sql` | 52 | `aibos-db-migration/.../db/migration`, `error-codes/`, and 31 under `build/local/sql` + `build/sql/prod` |
| `.xml` | 322 | mostly MyBatis mappers under `*/src/main/resources/mapper/**`; 15 under `build/` |
| `.yml` / `.yaml` | 52 | `*/src/main/resources/*.yml`, `error-codes/`, CI and compose files; 15 under `build/` |
| `.md` | 732 | `docs/db-schema/**` (497 per-table schema docs), `docs/superpowers/**` (218) |

The `build/`-resident files are **not** indexed by default: `DEFAULT_IGNORE_PATTERNS`
contains `build/**` and the bare directory name `build`, and `IgnoreMatcher` prunes
an ignored directory before its children are ever tested. Of the numbers above,
the default-indexed corpus is 21 `.sql`, 307 `.xml`, 37 `.yml` and all 732 `.md`.
Section 2.3 gives the opt-in recipe for the rest.

Consequences today:

- The DDL that defines a table is unreachable, so an agent asked "how is the
  stock table defined" cannot find the migration that created it.
- The MyBatis mapper that queries a table is unreachable, so an agent cannot
  map a Java DAO to its SQL.
- 497 hand-written per-table schema docs are unreachable — and they are exactly
  the kind of prose an embedding model handles best.
- `docs/superpowers/specs|plans` (218 files) are only reachable when ADR is
  enabled *and* the file carries ADR-style frontmatter *and* the filename
  matches `SPEC_FILE_RE`/`PLAN_FILE_RE`.

## Goals

1. `search_code` retrieves SQL, XML and YAML assets. They land in the existing
   `code_embeddings` collection, so no second tool and no second embedding
   space for code-side assets.
2. A new `doc_search` tool retrieves Markdown documents, backed by a new
   `doc_embeddings` collection.
3. Both adapters expose it: the DSH plugin (Cordis) and the Codex MCP server.
4. Chunking is structure-aware, not fixed-size windows — a statement, a mapper
   element, a YAML key block and a Markdown section are the unit.

## Non-goals

- No change to the `code_embeddings` schema. `language` and `chunk_type` are
  free-form VarChar(64) and already carry the new values.
- No per-language filtering UI on `search_code` (a `languages` filter is a
  plausible follow-up, not part of this change).
- No change to the ADR pipeline: `search_adr`, `create_adr`, `update_adr`,
  `load_constraints` and the anchor index keep their current behaviour.
- No parsing of Java/Kotlin annotations, no table-structure extraction from
  Markdown, no code-block extraction from Markdown.
- No `.json`, `.toml`, `.properties`, `.proto`, `.graphql` support. The
  extension table stays opt-in via `indexExtensions` for anything not listed.
- No change to the ignore rules. `build/**` stays excluded by default; the
  opt-in recipe in section 2.3 is documentation, not an engine change.

## Constraints

- `packages/core/src` must not import `@deepseek-ai/*`, `@modelcontextprotocol/*`
  or `zod`, and must not call `console.log/warn/info` — logging goes through the
  injected `Logger`. Asserted by `packages/core/test/core-boundary.spec.ts`.
- Dependency direction is one-way: `dsh` → `core`, `codex` → `core`. Adapters
  never import each other.
- `packages/dsh/test/public-surface.spec.ts` freezes the DSH tool list (13) and
  the config key list (27). Both grow here, deliberately, and the test is
  updated in the same change.
- `packages/codex/test/mcp-smoke.spec.ts` asserts the exact MCP tool list for
  ADR-off and ADR-on. Both lists grow.
- The Milvus SDK cannot be imported inside Jest's ESM runtime; every spec that
  touches the core barrel at runtime must stub
  `@zilliz/milvus2-sdk-node` first (see
  `packages/codex/test/helpers/milvus-sdk-mock.ts`).
- No tree-sitter grammar exists for SQL, XML or YAML in `node_modules`, and
  adding one is out of scope — the chunkers are hand-written.

## Approaches

### Where SQL/XML/YAML live

**A. Same `code_embeddings` collection, same `search_code` tool — chosen.**

The user's request is literally "support sql xml yml in search_code". One
collection means one index run, one Merkle tracker, one embedding space for
code-side assets, and no new tool for the agent to choose between. The
`language` field (`sql` / `xml` / `yaml`) and `chunk_type` field let a caller
tell what came back.

*Cost*: the code embedding space now contains non-code assets, so a code query
may surface a mapper XML ahead of a Java class. Mitigated by chunk `name`
(see below) and by the reranker's name-match boost.

**B. A separate `asset_embeddings` collection and a separate tool.** Cleaner
separation, but two tools for "find something in the repo", a second index run
and a second tracker, for no gain the user asked for. Rejected.

**C. Same collection, filtered by `language` at query time.** Rejected: it
keeps A's dilution (the chunks still compete for the same ANN space) while
adding filter plumbing to every search call.

### Where Markdown lives

**A. A separate `doc_embeddings` collection with its own tracker — chosen.**

This mirrors the ADR pipeline exactly (`adr_embeddings` + its own
`deriveAdrTrackerPath` tracker + its own `search_adr` tool), so the pattern is
already established and reviewable. Independent reindex: a doc-only change
does not churn the code index. Code search results are untouched by doc
chunks. The `doc_search` tool can filter by path prefix without fighting the
code corpus.

**B. Same `code_embeddings` collection, filtered by `language == 'markdown'`.**
Rejected: one index run and one tracker are genuinely simpler, but Markdown
chunks (long prose) would dilute the code ANN space, and every `search_code`
call would need an exclusion filter to stay clean. The ADR precedent argues
for separation.

### How SQL/XML/YAML/Markdown are chunked

**A. Structure-aware chunking — chosen.**

- SQL → one chunk per statement (`;`-terminated), leading comments attached.
- XML → one chunk per child element of the root (`<select id="...">`,
  `<resultMap id="...">`, `<dependency>` in `pom.xml`).
- YAML → one chunk per top-level key, subdivided at second-level keys when the
  block is long.
- Markdown → one chunk per heading section.

Each chunk carries a meaningful `name` (`getTakeStockPlanAreaDetailList`,
`spring.datasource.url`, `Stock > Column definitions`). That name is what the
reranker's name-match boost keys on, and it is what makes a search result
legible ("which mapper statement is this?").

**B. Fixed-size line windows (e.g. 50 lines, 10 overlap) — rejected.**

Much less code, and uniform. But it cuts statements mid-SELECT, produces
chunks with no name (so the reranker loses its strongest signal), and embeds
window fragments rather than coherent units. For the corpus at hand — MyBatis
mappers with a dozen `<select>` elements each, and per-table Markdown docs
with a rigid table layout — boundaries are the whole point.

## Design

### 1. Structured text chunkers — new core module

New file `packages/core/src/text-chunker.ts` exporting four pure functions:

```
chunkSql(filePath, content): CodeChunk[]
chunkXml(filePath, content): CodeChunk[]
chunkYaml(filePath, content): CodeChunk[]
chunkMarkdown(filePath, content): CodeChunk[]
```

All four produce `CodeChunk` with `language` ∈ {`sql`, `xml`, `yaml`,
`markdown`} and a `chunkType` naming the unit.

**`chunkSql`** — line scanner. Tracks single-quote strings (with `''`
escaping), double-quoted identifiers, `--` line comments and `/* */` block
comments. A statement ends at the first `;` outside a string/comment. Comment
lines immediately preceding a statement are attached to it, so "why does this
column exist" survives. A statement longer than 120 lines is split into
80-line windows with 20-line overlap, the later ones suffixed `#2`, `#3`.
`name` is the primary object: `CREATE TABLE x` / `ALTER TABLE x` /
`INSERT INTO x` / `UPDATE x` / `DELETE FROM x` / `CREATE [UNIQUE] INDEX x` /
`DROP TABLE x` → that identifier; `SELECT` → `select`; otherwise the first 40
characters of the statement, sanitised to identifier characters.

**`chunkXml`** — find the root element (skipping `<?xml ...?>`, `<!DOCTYPE
...>` and comments). For each direct child element, capture the element text
(start tag to matching end tag, self-closing tags included). `name` is the
`id` attribute when present; otherwise the first child element's tag plus its
trimmed text (`artifactId:my-lib`); otherwise the tag name. `chunkType` is the
tag name (`select`, `insert`, `update`, `delete`, `sql`, `resultMap`,
`dependency`, …). When the root's `namespace` attribute exists, a
`namespace: <value>` line is prepended to the chunk content so the embedding
sees the mapper's Java package — the `name` stays the short id so the
reranker's name-match boost stays useful. A root with no element children
yields one chunk named after the file stem.

**`chunkYaml`** — split on `---` document separators first. Within a document,
split at indent-0 keys (`^([A-Za-z_][\w.-]*):`). A top-level block whose body
exceeds 80 lines is subdivided at indent-2 keys; `name` is the dotted path
(`spring.datasource.url`). `chunkType` is `yaml_section`.

**`chunkMarkdown`** — split at ATX headings (`^(#{1,6})\s+`). `name` is the
heading path, parents joined by ` > ` (`Stock > Column definitions`); a
preamble before the first heading becomes one chunk named after the file stem.
`chunkType` is `markdown_section`. Heading lines are included in the chunk
content.

**Size cap — shared by all four chunkers.** `code_content` and the proposed doc
`content` field are `VarChar(65535)`, and Milvus rejects a row whose string
field exceeds the declared maximum. Every chunker's output is therefore capped
at **60,000 bytes**. A chunk over the cap is split further into line windows
that each fit under it (10 lines of overlap), never truncated and never
skipped — a truncated SQL statement or a cut-off Markdown table is worse than
two chunks. This applies to the SQL/XML/YAML chunkers as well as Markdown:
the 497 per-table schema docs have large table sections, and a long single
line can exceed the cap on its own.

A file whose chunking throws is **not** recorded in the tracker, so it is
retried on the next run — the same semantics `runIndex` has today. A file
that legitimately yields no chunks is recorded with 0 chunks.

### 2. Wiring SQL/XML/YAML into the code index

- `packages/core/src/chunker.ts`: register `.sql` → `sql`, `.xml` → `xml`,
  `.yml`/`.yaml` → `yaml` in the extension table, dispatching to
  `text-chunker.ts`. No tree-sitter parser, no regex fallback path — these are
  hand-written chunkers.
- `packages/core/src/config.ts`: `DEFAULT_EXTENSIONS` gains
  `sql: ['.sql']`, `xml: ['.xml']`, `yaml: ['.yml', '.yaml']`. These flow into
  the default `indexExtensions`, so `runIndex` picks the files up with no
  config change. A user who sets `INDEX_EXTENSIONS` explicitly is unaffected —
  their list wins.
- No change to the `code_embeddings` schema, the walk, the Merkle delta or the
  insert path. `search_code` finds these files like any other chunk.

Markdown is deliberately **not** added to `DEFAULT_EXTENSIONS`: it must not
enter `code_embeddings`.

### 2.3 Ignore rules — `build/` stays excluded, with an opt-in recipe

The default ignore set excludes `build/` (both `build/**` and the bare
directory name `build`). `IgnoreMatcher` prunes an ignored directory before
its children are tested, and it checks the bare path before the
trailing-slash form, so gitignore negation alone does **not** re-include
`build/`: `ignores('build')` matches first and returns true.

The engine is therefore **not** changed. A workspace that wants the
`build/`-resident SQL and config files opts in through the existing
`ignorePatterns` config key, which the matcher appends *after* the defaults.
The recipe (verified against the `ignore` package) is one negation per
directory level, in both bare and trailing-slash form, plus the file glob:

```
ignorePatterns: "build/local/sql,build/local/config"
```

is **not** sufficient; the working form is:

```
!build,!build/,!build/local,!build/local/,!build/local/sql,!build/local/sql/,!build/local/sql/**
```

The repo's own `.gitignore` is applied after `ignorePatterns`, so a workspace
that ignores `build/local/run/` still does not index it. This is documented in
the user-facing docs, not implemented as a new feature.

### 3. The doc pipeline — new core modules

**`packages/core/src/doc-indexer.ts`**

```
runDocIndex(config, milvus, tracker, options?): Promise<DocIndexResult>
getDocIndexStatus(tracker): DocIndexStatus
```

Mirrors `adr-indexer.ts` step for step: scan → hash → Merkle delta → delete
rows of removed files → chunk → embed → insert → save tracker. `mode:
'full'` re-indexes every document and still drops rows for documents that are
gone.

Two properties the ADR pipeline does not have, and which this pipeline adds
because a document corpus is an order of magnitude larger than a spec corpus:

- **Checkpointing.** The doc tracker is saved every 50 files (reusing
  `DEFAULT_CHECKPOINT_EVERY`), so an interrupted run does not pay for the same
  embeddings twice. The CLI also saves it on SIGINT, next to the code
  tracker.
- **Its own deferral threshold.** `.md` files do **not** count toward the
  code index's `LARGE_WORKSPACE_FILE_LIMIT` — that limit measures the code
  corpus, and mixing corpora into one metric would change when the code index
  defers today. The doc index has its own limits,
  `LARGE_DOC_FILE_LIMIT = 2000` files and `LARGE_DOC_BYTE_LIMIT = 8 MiB`. A
  workspace above them gets `deferred: true` from `runDocIndex`, and the
  adapter answers with the paste-ready CLI command instead of embedding
  thousands of documents inside a tool call. The CLI has no session timeout,
  so it completes the work.

Corpus: every `.md` file under `indexRoot`, walked with the same
`IgnoreMatcher` as the code index (so `.gitignore`, `.ignore` and
`~/.context/.contextignore` all apply). Excluded subtrees:

- `adrRoot` — always. Decision records are served by `search_adr`.
- `specRoot` and `planRoot` — only when `adrEnabled` is true, since the ADR
  pipeline already indexes them.

**Root resolution — settled in core, so both adapters agree.** `adrRoot`,
`specRoot` and `planRoot` are relative to `indexRoot` in the config
(`docs/decisions`, `docs/superpowers/specs`). Core is currently inconsistent
about this: `probeSpecCorpus` documents that it expects absolute paths,
while `runAdrIndex` assumes its caller resolved them. The doc indexer
resolves them itself with `path.resolve(config.indexRoot, config.adrRoot)` —
`path.resolve` leaves an already-absolute value untouched, so both
conventions work — and the exclusion is applied to each candidate file's
path relative to `indexRoot`. A non-existent exclusion directory is a no-op.
No adapter needs to pre-resolve anything.

**`packages/core/src/config.ts`** — two new keys:

| Key | Env var | Type | Default | Meaning |
|-----|---------|------|---------|---------|
| `docEnabled` | `DOC_ENABLED` | boolean | `true` | Index and serve Markdown documents |
| `docCollection` | `DOC_COLLECTION` | string | `'doc_embeddings'` | Milvus collection for document chunks |

`docRoot` is deliberately **not** a key: the corpus is the whole workspace, per
the chosen scope.

`docEnabled` is read as **enabled unless explicitly false**
(`config.docEnabled !== false`), not as truthy. A `run-config.json` written by
a previous release has no `docEnabled` field at all, and a truthy check would
silently disable document indexing for every existing workspace that runs the
CLI against a stored run-config. `DOC_ENABLED` is parsed with the existing
tri-state `parseBoolEnv` helper, so `DOC_ENABLED=false` is the opt-out and an
unset variable means enabled. The MCP adapter defaults to enabled as well —
one mental model across adapters — with `DOC_ENABLED=false` to opt out.

DSH's `Config` schema gains both fields, each `.volatile()`, so the settings
panel shows them and a change takes effect without a restart.

**Tracker path** — `deriveDocTrackerPath(indexRoot)` in `config.ts`, defined as
`deriveMerkleFilePath(indexRoot).replace('merkle', 'doc-merkle')`, mirroring
`deriveAdrTrackerPath`. The doc index has its own Merkle state file, so
document churn never rewrites the code index's state.

**`packages/core/src/milvus-service.ts`** — a third collection, mirroring the
ADR collection's lifecycle (`ensureDocCollection()`, `insertDocChunks()`,
`deleteDocByFilePath()`, `searchDocs()`). Schema:

```
id            Int64   primary key, autoID
vector        FloatVector(dim)
sparse_vector SparseFloatVector        (hybrid only)
file_path     VarChar(1024)
title         VarChar(512)             heading path
section       VarChar(256)             heading text
content       VarChar(65535)           (analyzed in hybrid mode)
start_line    Int32
end_line      Int32
```

`searchDocs(query, topK, pathPrefix?)` embeds the query, runs the same
hybrid/dense split as `search()`, applies `buildFilePathLike(pathPrefix)` when
a prefix is given, applies `expandQuery` (same as `search()`), and reranks with
the shared `rerankResults` — mapped onto `{score, content, name}` so the
name-match boost works on document titles.

**Hybrid-mode downgrade is isolated to the doc collection.** The ADR
collection's init failure path mutates the shared `MilvusService` state
(`this.hybridMode = false; this.effectiveHybridMode = false`), which
downgrades the **code** collection's search to dense-only as a side effect
and changes `search_code`'s `scoreKind` from `rrf` to `similarity`. The doc
collection does **not** clone that: it keeps its own `docEffectiveHybridMode`
flag, so a doc collection that cannot be created with a BM25 function
degrades doc search alone and leaves code search's semantics untouched. The
existing ADR behaviour is a pre-existing bug; it is left as-is here (fixing it
changes shared semantics and is out of scope), but it is explicitly not
copied.

**`packages/core/src/types.ts`** — `DocChunk`, `DocSearchResult`, `DocIndexStatus`.

**`packages/core/src/index.ts`** — export the new engine surface to the
adapters.

### 4. The `doc_search` tool

**Parameters.**

| Parameter | DSH | Codex | Meaning |
|-----------|-----|-------|---------|
| `query` | required | required | Natural-language query |
| `topK` | optional, 5 | optional, 5 | Number of results |
| `path` | optional prefix scope | optional workspace root | DSH: path prefix to search. Codex: workspace root, resolved by `resolveWorkspaceRoot` — identical to Codex's `search_code` |
| `pathPrefix` | — | optional | Codex only: relative subdirectory under the workspace root, identical to Codex's `search_code` |

**Workspace isolation is mandatory.** `doc_embeddings` is a single global
collection while the tracker is per-workspace, so two workspaces share one
collection. The search is therefore always scoped to the resolved workspace
root: the scope passed to Milvus is `path.join(root, pathPrefix)` — the
root when no prefix is given — never a caller-supplied absolute path that
could reach outside. This is exactly what Codex's `search_code` already does,
and the DSH tool does the same via its existing `resolvePath` fallback chain.

**Output.** An object, not a bare array:

```
{ results: [{ filePath, title, section, content, score, scoreKind, startLine, endLine }],
  message: string }
```

`message` is empty on a normal search. The object shape (rather than
`search_code`'s bare array) is what gives the disabled / never-indexed case
somewhere to live: `search_code`'s schema is `type: 'array'`, so a message
would have nowhere to go.

**Disabled / never-indexed semantics.** The tool never returns an empty
result without saying why:

| Situation | `message` |
|-----------|-----------|
| `docEnabled` is false | 文档索引已关闭（设置 docEnabled / DOC_ENABLED 开启） |
| The doc tracker holds no files | 尚未索引文档，请先运行 index_code |
| Milvus reports the collection does not exist | 同上（尚未索引文档，请先运行 index_code） |

"Never indexed" is detected from the doc tracker's file count — a local
read, no round trip — and the Milvus "collection not found" error raised
during the search is caught and converted to the same message. On the Codex
side this is a **success**, not an error: `isError` stays false and
`structuredContent` still matches the declared shape. No new entry is added to
the `ErrorCode` table, because the condition is a state, not a failure.

The text rendering shows the message when present, then the path, the heading
path, the rank (RRF) or similarity, and the content in a fenced block.

**DSH adapter** — a `doc_search` tool in
`packages/dsh/src/plugins/dsh-context-milvus/tools.ts`, registered
unconditionally (unlike the ADR tools, which are gated on `adrEnabled`).
`packages/dsh/test/public-surface.spec.ts` grows to 14 tool names and 29
config keys.

**Codex adapter** — `packages/codex/src/handlers.ts` gains `handleDocSearch`;
`packages/codex/src/schemas.ts` gains `docSearchSchema` (zod);
`packages/codex/src/result-format.ts` gains `formatDocSearch`;
`packages/codex/src/server.ts` registers the tool **unconditionally** — it is
not ADR-gated, because MCP's tool list is fixed at boot and a docs tool that
appears only under a second env var is a trap. `packages/codex/test/mcp-smoke.spec.ts`
grows both expected lists (5 → 6 with ADR off, 13 → 14 with ADR on).

### 5. Indexing trigger

`index_code` in both adapters, and the standalone CLI, run the code index
first and then the doc index, reporting both counts.

- DSH: `packages/dsh/src/plugins/dsh-context-milvus/tools.ts` (`index_code`).
- Codex: `packages/codex/src/handlers.ts` (`handleIndexCode`).
- CLI: `packages/core/src/cli.ts` gains a `--no-docs` flag; `--dry-run` reports
  the document file count and chunk estimate alongside the code numbers.

**Deferral interaction.** The doc index runs only after the code index
completes *without* deferring. When the code index defers, `index_code` keeps
its existing early return — it prints a paste-ready CLI command, and that
command now covers the documents too, so the two never half-run inside a tool
call. When the *doc* index alone exceeds its own limits, it returns
`deferred: true` and the adapter prints the same paste-ready CLI command
shape for the document pass. The CLI runs the doc index without a session
timeout, checkpointing as it goes.

**Back-compat with existing run-configs.** `run-config.ts` serializes the
whole `PluginConfig`, so the new fields flow to the CLI automatically. A
`run-config.json` written by an earlier release carries no `docEnabled` field;
the CLI must treat that as *enabled* (section 3's `!== false` rule), or every
existing workspace would silently never index its documents.

**`index_status`** in both adapters additionally reports the document file
count and chunk count.

**Schema and signature details that would otherwise be missed.** The DSH
`index_code` and `index_status` output schemas use `additionalProperties:
false`, so the new document-count fields must be added to the **schema**, not
just to the returned object — otherwise the tool result fails validation. The
DSH plugin's `serviceSignature` must include `docCollection`, or changing the
collection name in the settings panel will not rebuild the Milvus service and
the old collection keeps being searched.

### 6. Telemetry

`doc_search` logs one telemetry line mirroring `search_code`
(`tool: 'doc_search'`, query, topK, result count, score kind, duration).

## Testing

**core**

- `text-chunker.spec.ts` — SQL: statement boundaries, `;` inside a string
  literal does not split, leading comments attach to the right statement,
  `CREATE TABLE` name extraction. XML: `<select id>` becomes the chunk name,
  namespace is prepended, `pom.xml` dependencies get `artifactId:…` names.
  YAML: top-level and nested key paths, long-block subdivision. Markdown:
  heading paths, preamble chunk.
- `doc-indexer.spec.ts` — corpus selection (`.md` only, ADR root excluded),
  delta behaviour, delete-on-removal, `mode: 'full'` idempotence.
- `chunker.spec.ts` / `config.spec.ts` — the new extensions are registered and
  reachable through `chunkCode`.
- `core-boundary.spec.ts` — unchanged, must still pass: the new modules
  import nothing forbidden.

**dsh**

- `public-surface.spec.ts` — updated to 14 tools / 29 config keys. The two new
  fields must carry `.volatile()`, or the settings panel hides them (the test
  enforces this).
- `test-all-tools.mjs` — asserts `toolNames[0..2] === 'index_code',
  'index_status', 'search_code'` against the **sorted** tool list. A new
  `doc_search` tool shifts those positions, so the assertions must be updated,
  not just the tool count.
- A `doc_search` tool spec: parameters, output schema, disabled-state message.
- An `index_status` spec: the new document-count fields are present in the
  output schema, not only in the returned object.

**codex**

- `handlers.spec.ts` — `handleDocSearch` returns results and honours the path
  prefix, and scopes the search to the workspace root.
- `mcp-smoke.spec.ts` — updated tool lists (5 → 6 with ADR off, 13 → 14 with
  ADR on).
- A `doc_search` spec for the never-indexed message: an empty doc tracker
  produces the guidance message, not an empty result.

## Rollout and risk

- **Index growth.** Existing workspaces will pick up `.sql`/`.xml`/`.yml` on
  their next incremental run. In `aibos` that is 21 `.sql`, 307 `.xml` and
  37 `.yml` by default (the `build/`-resident remainder needs the section 2.3
  opt-in); the Markdown corpus adds 732 files and roughly 1–2k chunks, one
  extra embedding pass, paid once.
- **Collection count.** Milvus now holds up to three collections
  (`code_embeddings`, `adr_embeddings`, `doc_embeddings`). Each is created
  lazily on first use.
- **Noise in `search_code`.** SQL/XML chunks can outrank Java chunks for a
  code query. The structured `name` on every chunk is the mitigation. A
  follow-up `languages` filter on `search_code` would remove the remaining
  ambiguity; it is deliberately out of scope here.
- **Duplicate documents.** With ADR enabled, `specRoot`/`planRoot` are
  indexed by both the ADR and the doc pipeline — two collections, one file.
  Accepted: `search_adr` and `doc_search` are different retrieval surfaces,
  and the document corpus is excluded from those subtrees so the duplication
  is visible rather than accidental.
- **Hybrid semantics.** The doc collection's downgrade state is its own, so
  document search can never change `search_code`'s `scoreKind`. The pre-existing
  ADR behaviour, where a failed ADR collection init downgrades the *code*
  collection's search, is left untouched and explicitly not cloned.
- **Frozen contracts.** The DSH tool list, the DSH config key list and the
  MCP tool lists all change. Each has a test that must be updated in the same
  commit, deliberately, per `CLAUDE.md`. `packages/dsh/test/test-all-tools.mjs`
  additionally asserts tool names by position in the sorted list, so it moves
  even though its tool count is not pinned.
