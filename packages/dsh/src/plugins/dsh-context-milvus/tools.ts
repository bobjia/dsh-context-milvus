/**
 * DSH tool definitions for dsh-context-milvus.
 *
 * Registers three tools:
 * - search_code: Semantic code search
 * - index_code: Codebase indexing
 * - index_status: Index status check
 */

import * as path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { MilvusService } from 'dsh-context-milvus-core'
import type { PluginConfig } from 'dsh-context-milvus-core'
import { deriveMerkleFilePath, deriveImportMapFilePath, deriveDocTrackerPath, toPosixPath } from 'dsh-context-milvus-core'
import { HashTracker } from 'dsh-context-milvus-core'
import { ImportResolver } from 'dsh-context-milvus-core'
import {
  runIndex, getIndexStatus, writeRunConfig,
  LARGE_WORKSPACE_FILE_LIMIT, LARGE_WORKSPACE_BYTE_LIMIT,
} from 'dsh-context-milvus-core'
import { runAdrIndex, getAdrIndexStatus as getAdrIndexStatusFn } from 'dsh-context-milvus-core'
import { runDocIndex, getDocIndexStatus as getDocIndexStatusFn } from 'dsh-context-milvus-core'
import { findCallers, traceChain } from 'dsh-context-milvus-core'
import type { FindBySymbol } from 'dsh-context-milvus-core'
import { createTelemetry, sanitizeQuery } from 'dsh-context-milvus-core'
import { shapeSearchResults, shapeDocResults } from 'dsh-context-milvus-core'
import type { AdrRuntimeResolver } from './adr-runtime.js'
import { buildIndexCommand } from './index-command.js'
import { resolveWorkspaceRoot } from './workspace-root.js'

/**
 * Load the import map on demand if it was absent when the plugin started.
 * index_code may build it later in another process, so `isLoaded() === false`
 * must not stay stuck for the lifetime of the DSH process.
 */
async function ensureImportMapLoaded(resolver: ImportResolver | undefined): Promise<void> {
  if (resolver && !resolver.isLoaded()) {
    await resolver.load().catch(() => {
      // Still no import map — callers degrade to name matching.
    })
  }
}

/**
 * 以某个工作区根构造最小的 DSH 会话 exec，供 {@link AdrRuntimeResolver.forExec} 解析。
 *
 * index_code / index_status 支持显式 `path` 覆盖工作区根，此时被索引的根不是
 * `exec.agent.session.header.cwd`。ADR 的 tracker / anchorIndex / adrRoot 必须与
 * **被索引的根**同源，否则会写错工作区的 anchors-*.json。无 path 覆盖时
 * `effectiveConfig.indexRoot` 就等于会话根，与直接传 exec 完全等价。
 */
function execForWorkspaceRoot(workspaceRoot: string): any {
  return { agent: { session: { header: { cwd: path.resolve(workspaceRoot) } } } }
}

/** 混合检索说明行：每个输出只出现一次，位于第一条结果之前。 */
const RRF_NOTE = '（混合检索：结果按 RRF 融合排序，仅提供名次，不提供绝对相似度分值。）'

/** Format search results for model consumption */
function formatSearchResults(value: any[]): string {
  if (value.length === 0) return '未找到匹配的代码片段。'

  const lines = value.map((item: any, i: number) => {
    const lang = item.language ? ` (${item.language})` : ''
    const nameInfo = item.name ? `「${item.name}」` : ''
    // 缺失或未知的 scoreKind 一律按 similarity 处理（向后兼容，绝不抛错）。
    const kind = item.scoreKind ?? 'similarity'
    return [
      `[结果 ${i + 1}] 文件: ${item.filePath}${lang}, 第 ${item.startLine}-${item.endLine} 行 ${nameInfo}`,
      // RRF 分是 1/(k+名次) 的名次编码，不是相似度：只报名次。
      kind === 'rrf' ? `排序: ${i + 1}/${value.length}` : `相关度: ${item.score.toFixed(4)}`,
      `类型: ${item.chunkType || '未知'}`,
      '内容:',
      '```' + (item.language || ''),
      item.content,
      '```',
    ].join('\n')
  })

  const body = lines.join('\n---\n')
  return value.some((item: any) => (item.scoreKind ?? 'similarity') === 'rrf')
    ? `${RRF_NOTE}\n${body}`
    : body
}

/** Format document search results for model consumption */
function formatDocSearchResults(value: any): string {
  const results: any[] = value.results ?? []
  const message = typeof value.message === 'string' ? value.message : ''
  if (results.length === 0) {
    if (message) return message
    return '未找到匹配的文档。'
  }

  const body = results.map((item: any, i: number) => {
    const kind = item.scoreKind ?? 'similarity'
    return [
      `[结果 ${i + 1}] 文件: ${item.filePath}, 第 ${item.startLine}-${item.endLine} 行 「${item.title || item.section || ''}」`,
      kind === 'rrf' ? `排序: ${i + 1}/${results.length}` : `相关度: ${Number(item.score ?? 0).toFixed(4)}`,
      ...(item.section ? [`章节: ${item.section}`] : []),
      '内容:',
      '```markdown',
      item.content,
      '```',
    ].join('\n')
  }).join('\n---\n')
  const withNote = results.some((item: any) => (item.scoreKind ?? 'similarity') === 'rrf')
    ? `${RRF_NOTE}\n${body}`
    : body
  return message ? `${message}\n${withNote}` : withNote
}

function isMissingCollectionError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err)
  return /collection.*not.*(?:exist|found)|not found.*collection|does not exist|不存在/i.test(message)
}

/** Format index result for model consumption */
function formatIndexResult(result: any): string {
  const lines = [
    `索引完成 (${(result.durationMs / 1000).toFixed(1)}s)`,
    `  - 新增/修改: ${result.filesIndexed} 个文件, ${result.chunksIndexed} 个代码块`,
    `  - 已删除: ${result.filesRemoved} 个文件, ${result.chunksRemoved} 个代码块`,
    `  - 未变更跳过: ${result.filesSkipped} 个文件`,
  ]
  if (result.adrFilesIndexed !== undefined) {
    lines.push(`  - ADR 新增/修改: ${result.adrFilesIndexed} 个文件, ${result.adrChunksIndexed} 个代码块`)
  }
  if (result.docFilesIndexed !== undefined) {
    lines.push(`  - 文档新增/修改: ${result.docFilesIndexed} 个文件, ${result.docChunksIndexed} 个文档块`)
  }
  return lines.join('\n')
}

/** Message shown when index_code refused to index a large workspace inline. */
function formatDeferredIndexResult(value: any): string {
  // 判定依据是本次待索引量；旧结果里没有 pending* 时退回工作区规模。
  const pendingFiles = value.pendingFiles ?? value.workspaceFiles
  const pendingBytes = value.pendingBytes ?? value.workspaceBytes
  const pendingMib = (pendingBytes / (1024 * 1024)).toFixed(1)
  const lines = [
    `⚠️ 本次索引量较大（${pendingFiles} 个待索引文件 / ${pendingMib} MiB 源码；` +
    `阈值 ${LARGE_WORKSPACE_FILE_LIMIT} 文件 / ${LARGE_WORKSPACE_BYTE_LIMIT / 1024} KiB），` +
    '已跳过 Embedding 与 Milvus 上传。',
  ]
  if (pendingFiles !== value.workspaceFiles) {
    const workspaceMib = (value.workspaceBytes / (1024 * 1024)).toFixed(1)
    lines.push(
      `（工作区共 ${value.workspaceFiles} 个文件 / ${workspaceMib} MiB，` +
      `本次需处理 ${pendingFiles} 个。）`,
    )
  }
  lines.push(
    '本次未做任何向量化，不产生 embedding 费用，索引也未更新。',
    '',
    '请在终端单独运行以下命令完成索引：',
    `  ${value.nextCommand}`,
    '',
    '可先加 --dry-run 查看规模；Ctrl-C 可中断，重跑会自动续传。',
    '若命令报错找不到配置，请先在 DSH 中重跑 index_code 生成配置，或改用环境变量运行。',
    '完成后 search_code / find_callers 才能检索到这个工作区。',
  )
  return lines.join('\n')
}

/**
 * Create a hash tracker for a specific workspace path.
 * If the path matches the default config's indexRoot, use the default tracker.
 * Otherwise, create a new tracker with a workspace-specific merkle file.
 *
 * Makes sure the tracker is loaded before returning.
 */
async function createTrackerForPath(
  config: PluginConfig,
  targetPath: string | undefined,
  defaultTracker: HashTracker,
): Promise<HashTracker> {
  if (!targetPath) {
    return defaultTracker
  }

  const normalizedTarget = targetPath.replace(/\/$/, '')
  const normalizedDefault = config.indexRoot.replace(/\/$/, '')

  // If the target path is the same as the default, use the default tracker
  if (normalizedTarget === normalizedDefault) {
    return defaultTracker
  }

  // Create a workspace-specific merkle file path
  const merklePath = deriveMerkleFilePath(targetPath)
  const tracker = new HashTracker(merklePath)
  // Load existing state
  await tracker.load().catch(() => {
    // No state file yet — fresh start
  })
  return tracker
}

/**
 * Register all DSH tools.
 *
 * @param ctx - Cordis context
 * @param resolveConfig - thunk returning the latest PluginConfig; called on
 *   each tool execution so GUI config edits take effect without restart
 * @param resolveMilvus - thunk returning the current Milvus service; called on
 *   each tool execution so a service rebuilt after a settings edit is used
 * @param resolveTracker - thunk returning the current default HashTracker
 * @param resolveImportResolver - thunk returning the current ImportResolver for
 *   cross-file import/export analysis (undefined when none is available)
 * @param adrRuntime - optional session-rooted ADR runtime resolver; ADR indexing
 *   and status must use the same root as the workspace being indexed
 */
export function registerTools(
  ctx: Context,
  resolveConfig: () => PluginConfig,
  resolveMilvus: () => MilvusService,
  resolveTracker: () => HashTracker,
  resolveImportResolver?: () => ImportResolver | undefined,
  adrRuntime?: AdrRuntimeResolver,
  startupCwd: string = '',
): void {
  // 本地遥测（opt-in）：每次调用实时解析配置
  const telemetry = createTelemetry(() => {
    const c = resolveConfig()
    return { telemetryEnabled: c.telemetryEnabled, telemetryFile: c.telemetryFile }
  })

  // 5 级 fallback 闭包：params.path > session.header.cwd > config.indexRoot >
  // startupCwd > process.cwd()。startupCwd 由 index.ts 在 apply() 顶部捕获。
  const resolvePath = (params: any, exec?: any): string =>
    resolveWorkspaceRoot(resolveConfig(), exec, startupCwd, params.path)

  // ── search_code ───────────────────────────────────────────────────────

  ctx.tools.register(
    defineTool({
      name: 'search_code',
      description:
        '在代码库中执行语义搜索。当用户提出模糊的功能需求、' +
        '询问代码逻辑或需要根据自然语言描述查找代码时，使用此工具。',

      parameters: {
        query: {
          type: 'string',
          required: true,
          description: '用户的自然语言查询，例如："处理用户认证的函数在哪里？"',
        },
        topK: {
          type: 'number',
          description: '返回最相关的结果数量，默认为 3。',
        },
        contentMode: {
          type: 'string',
          description:
            '结果形态：outline=只回提纲（省 token，代码检索默认）；snippet=截断正文（文档检索默认）；full=完整 chunk。',
        },
        maxContentChars: {
          type: 'number',
          description: '单个命中正文字符上限，0 表示不截断。',
        },
        dedupe: {
          type: 'boolean',
          description: '同文件区间重叠的命中只保留一条，默认 true。',
        },
        path: {
          type: 'string',
          description:
            '指定要搜索的路径范围，留空则自动使用当前 DSH 工作区目录。' +
            '例如 "/workspace/project" 只搜索该路径下的代码。',
        },
      },

      output: {
        schema: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              filePath: { type: 'string' },
              content: { type: 'string' },
              score: { type: 'number' },
              // 'similarity' | 'rrf' —— 分数语义，渲染层据此选择显示数值还是名次。
              scoreKind: { type: 'string' },
              language: { type: 'string' },
              startLine: { type: 'number' },
              endLine: { type: 'number' },
              name: { type: 'string' },
              chunkType: { type: 'string' },
            },
            additionalProperties: false,
          },
        },
        render: (_args: any, value: any) => {
          return [{ type: 'text' as const, text: formatSearchResults(value as any[]) }]
        },
      },

      async execute(params: any, exec?: any) {
        const started = Date.now()
        const query = params.query
        const topK = params.topK ?? 3
        // 5 级 fallback：params.path > session.header.cwd > config.indexRoot >
        // startupCwd > process.cwd()
        const path = resolvePath(params, exec)

        const milvus = resolveMilvus()
        await milvus.ensureCollection()
        const results = shapeSearchResults(await milvus.search(query, topK, path), params)
        const meta = milvus.lastSearchMeta
        telemetry.log({
          ts: new Date().toISOString(),
          tool: 'search_code',
          query: sanitizeQuery(query),
          topK,
          path: path ?? '',
          resultCount: results.length,
          topScore: results.length > 0 ? results[0].score : null,
          // RRF 分是名次编码（Σ 1/(k+名次)），不是相似度。不把语义与 k 一起
          // 记下来，事后无法反解（k 在分数上不可辨识）——ADR-0009 只覆盖了
          // 渲染层，遥测层当时留了缺口。
          scoreKind: results.length > 0 ? (results[0].scoreKind ?? 'similarity') : null,
          bm25RrfK: resolveConfig().bm25RrfK,
          durationMs: Date.now() - started,
          // Telemetry meta (from MilvusService)
          queryExpansionApplied: meta?.queryExpansionApplied ?? false,
          rerankEnabled: meta?.rerankEnabled ?? false,
          rerankTop1Flipped: meta?.rerankTop1Flipped ?? false,
          rerankFlipCount: meta?.rerankFlipCount ?? 0,
          resultFilePaths: meta?.resultFilePaths ?? [],
        })
        return results
      },
    }),
  )

  // ── doc_search ────────────────────────────────────────────────────────

  ctx.tools.register(
    defineTool({
      name: 'doc_search',
      description:
        '在 Markdown 文档中做语义搜索（README、设计文档、数据库表结构说明等）。' +
        '当用户询问文档性内容或需要查找业务/表结构说明时使用。',

      parameters: {
        query: {
          type: 'string',
          required: true,
          description: '自然语言查询，例如："库存表结构说明"',
        },
        topK: {
          type: 'number',
          description: '返回最相关的结果数量，默认为 3。',
        },
        contentMode: {
          type: 'string',
          description:
            '结果形态：outline=只回提纲（省 token，代码检索默认）；snippet=截断正文（文档检索默认）；full=完整 chunk。',
        },
        maxContentChars: {
          type: 'number',
          description: '单个命中正文字符上限，0 表示不截断。',
        },
        dedupe: {
          type: 'boolean',
          description: '同文件区间重叠的命中只保留一条，默认 true。',
        },
        path: {
          type: 'string',
          description:
            '指定要搜索的路径范围，留空则自动使用当前 DSH 工作区目录。',
        },
      },

      output: {
        schema: {
          type: 'object',
          properties: {
            results: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  filePath: { type: 'string' },
                  title: { type: 'string' },
                  section: { type: 'string' },
                  content: { type: 'string' },
                  score: { type: 'number' },
                  scoreKind: { type: 'string' },
                  startLine: { type: 'number' },
                  endLine: { type: 'number' },
                },
                additionalProperties: false,
              },
            },
            message: { type: 'string' },
          },
          additionalProperties: false,
        },
        render: (_args: any, value: any) => {
          return [{ type: 'text' as const, text: formatDocSearchResults(value) }]
        },
      },

      async execute(params: any, exec?: any) {
        const started = Date.now()
        const config = resolveConfig()
        const query = params.query
        const topK = params.topK ?? 3
        const scope = resolvePath(params, exec)

        if (config.docEnabled === false) {
          return { results: [], message: '文档索引已关闭（设置 docEnabled / DOC_ENABLED 开启）' }
        }

        let docTracker = new HashTracker(deriveDocTrackerPath(scope))
        await docTracker.load().catch(() => {})
        let status = await getDocIndexStatusFn(docTracker)
        if (status.totalFiles === 0) {
          // `path` is a search prefix (a subdirectory is valid), while the doc
          // tracker lives at the indexed workspace root. Fall back to that root
          // before concluding nothing has been indexed.
          const workspaceRoot = resolveWorkspaceRoot(config, exec, startupCwd)
          if (workspaceRoot !== scope) {
            const rootTracker = new HashTracker(deriveDocTrackerPath(workspaceRoot))
            await rootTracker.load().catch(() => {})
            const rootStatus = await getDocIndexStatusFn(rootTracker)
            if (rootStatus.totalFiles > 0) {
              docTracker = rootTracker
              status = rootStatus
            }
          }
        }
        if (status.totalFiles === 0) {
          return { results: [], message: '尚未索引文档，请先运行 index_code' }
        }

        const milvus = resolveMilvus()
        let results: any[]
        try {
          await milvus.ensureDocCollection()
          results = shapeDocResults(await milvus.searchDocs(query, topK, scope), params)
        } catch (err) {
          if (isMissingCollectionError(err)) {
            return { results: [], message: '尚未索引文档，请先运行 index_code' }
          }
          throw err
        }

        telemetry.log({
          ts: new Date().toISOString(),
          tool: 'doc_search',
          query: sanitizeQuery(query),
          topK,
          path: scope ?? '',
          resultCount: results.length,
          topScore: results.length > 0 ? results[0].score : null,
          scoreKind: results.length > 0 ? (results[0].scoreKind ?? 'similarity') : null,
          bm25RrfK: config.bm25RrfK,
          durationMs: Date.now() - started,
        })

        return { results, message: '' }
      },
    }),
  )

  // ── index_code ────────────────────────────────────────────────────────

  ctx.tools.register(
    defineTool({
      name: 'index_code',
      description:
        '索引代码仓库到向量数据库中。全量模式重新索引所有文件，' +
        '增量模式只索引变更的文件。在首次使用 search_code 前必须先执行一次索引。',

      parameters: {
        mode: {
          type: 'string',
          description:
            '索引模式: "full" 全量重新索引, "incremental" 增量更新（默认）。',
        },
        path: {
          type: 'string',
          description:
            '指定要索引的路径，留空则自动使用当前 DSH 工作区目录。' +
            '不同路径会使用独立的 Merkle 状态文件，互不干扰。',
        },
      },

      output: {
        schema: {
          type: 'object',
          properties: {
            filesIndexed: { type: 'number' },
            chunksIndexed: { type: 'number' },
            filesRemoved: { type: 'number' },
            chunksRemoved: { type: 'number' },
            filesSkipped: { type: 'number' },
            durationMs: { type: 'number' },
            adrFilesIndexed: { type: 'number' },
            adrChunksIndexed: { type: 'number' },
            docFilesIndexed: { type: 'number' },
            docChunksIndexed: { type: 'number' },
            // Large-workspace deferral: nothing was indexed this call.
            deferred: { type: 'boolean' },
            workspaceFiles: { type: 'number' },
            workspaceBytes: { type: 'number' },
            pendingFiles: { type: 'number' },
            pendingBytes: { type: 'number' },
            nextCommand: { type: 'string' },
          },
          additionalProperties: false,
        },
        render: (_args: any, value: any) => {
          if (value.deferred) {
            return [{ type: 'text' as const, text: formatDeferredIndexResult(value) }]
          }
          return [{ type: 'text' as const, text: formatIndexResult(value) }]
        },
      },

      async execute(params: any, exec?: any) {
        const mode = (params.mode as 'full' | 'incremental' | undefined) ?? 'incremental'
        // 5 级 fallback：params.path > session.header.cwd > config.indexRoot >
        // startupCwd > process.cwd()
        const overridePath = resolvePath(params, exec)

        // Snapshot latest config at execution time
        const config = resolveConfig()

        // Create effective config with optional path override
        const effectiveConfig = overridePath
          ? {
              ...config,
              indexRoot: overridePath,
              // Derive workspace-specific merkle file path
              merkleFilePath: deriveMerkleFilePath(overridePath),
            }
          : config

        // Use a workspace-specific tracker if the path is different from default
        const effectiveTracker = await createTrackerForPath(config, overridePath, resolveTracker())

        // The standalone script writes this same Merkle file from another
        // process; reload so its progress is visible here (load() replaces the
        // in-memory state wholesale and save() is a no-op unless dirty).
        await effectiveTracker.load().catch(() => {
          // Missing or unreadable state file — treat as a fresh start
        })

        // Use a workspace-specific import resolver if the path is different from default
        const effectiveImportResolver = overridePath
          ? new ImportResolver(deriveImportMapFilePath(overridePath))
          : resolveImportResolver?.()
        if (overridePath && effectiveImportResolver) {
          await effectiveImportResolver.load().catch(() => {
            // No import map yet — fresh start
          })
        }

        // Progress callback for indexing logs
        const progress = (msg: string) => console.log(`[index_code] ${msg}`)

        const milvus = resolveMilvus()
        const codeResult = await runIndex(effectiveConfig, milvus, effectiveTracker, {
          mode,
          progress,
          importResolver: effectiveImportResolver,
          deferLargeWorkspace: true,
        })

        // Large workspace: nothing was chunked, embedded or written. Persist the
        // resolved config (so the script runs with identical settings) and hand
        // the user a paste-ready command instead.
        if (codeResult.deferred) {
          try {
            await writeRunConfig(effectiveConfig)
          } catch (err) {
            console.warn(
              `[dsh-context-milvus] run-config 落盘失败: ${(err as Error).message}`,
            )
          }

          telemetry.log({
            ts: new Date().toISOString(),
            tool: 'index_code',
            mode,
            path: effectiveConfig.indexRoot,
            filesIndexed: 0,
            chunksIndexed: 0,
            filesSkipped: codeResult.filesSkipped,
            durationMs: codeResult.durationMs,
            deferred: true,
          })

          return {
            ...codeResult,
            nextCommand: buildIndexCommand(effectiveConfig.indexRoot, { mode }),
          }
        }

        // After code indexing, also index ADRs if enabled
        let adrFilesIndexed: number | undefined
        let adrChunksIndexed: number | undefined
        if (adrRuntime && effectiveConfig.adrEnabled) {
          // 三者同根：ADR 索引的 tracker / anchorIndex / adrRoot 都跟着**被索引的
          // 工作区根**走（修复前 tracker 与 anchorIndex 固定在启动根）。
          const rt = await adrRuntime.forExec(execForWorkspaceRoot(effectiveConfig.indexRoot))
          const adrConfig = {
            ...effectiveConfig,
            adrRoot: rt.root,
            specRoot: path.resolve(effectiveConfig.indexRoot, effectiveConfig.specRoot),
            planRoot: path.resolve(effectiveConfig.indexRoot, effectiveConfig.planRoot),
          }
          const adrResult = await runAdrIndex(
            adrConfig, milvus, rt.tracker, rt.anchorIndex,
            { mode, progress },
          )
          adrFilesIndexed = adrResult.filesIndexed
          adrChunksIndexed = adrResult.chunksIndexed
          progress(`  ADR 索引: ${adrResult.filesIndexed} 个文件, ${adrResult.chunksIndexed} 个代码块`)
        }

        // After code indexing, run the document index unless explicitly disabled.
        let docFilesIndexed: number | undefined
        let docChunksIndexed: number | undefined
        let docDeferredFields: Record<string, unknown> = {}
        if (effectiveConfig.docEnabled !== false) {
          const docTracker = new HashTracker(deriveDocTrackerPath(effectiveConfig.indexRoot))
          await docTracker.load().catch(() => {})
          const docResult = await runDocIndex(effectiveConfig, milvus, docTracker, {
            mode,
            progress,
            deferLargeWorkspace: true,
          })
          docFilesIndexed = docResult.filesIndexed
          docChunksIndexed = docResult.chunksIndexed
          if (docResult.deferred) {
            docDeferredFields = {
              deferred: true,
              workspaceFiles: docResult.workspaceFiles,
              workspaceBytes: docResult.workspaceBytes,
              pendingFiles: docResult.pendingFiles,
              pendingBytes: docResult.pendingBytes,
              nextCommand: buildIndexCommand(effectiveConfig.indexRoot, { mode }),
            }
          } else {
            progress(`  文档索引: ${docResult.filesIndexed} 个文件, ${docResult.chunksIndexed} 个文档块`)
          }
        }

        telemetry.log({
          ts: new Date().toISOString(),
          tool: 'index_code',
          mode,
          path: effectiveConfig.indexRoot,
          filesIndexed: codeResult.filesIndexed,
          chunksIndexed: codeResult.chunksIndexed,
          filesSkipped: codeResult.filesSkipped,
          durationMs: codeResult.durationMs,
        })

        return {
          ...codeResult,
          ...(adrFilesIndexed !== undefined ? { adrFilesIndexed, adrChunksIndexed } : {}),
          ...(docFilesIndexed !== undefined ? { docFilesIndexed, docChunksIndexed } : {}),
          ...docDeferredFields,
        }
      },
    }),
  )

  // ── index_status ──────────────────────────────────────────────────────

  ctx.tools.register(
    defineTool({
      name: 'index_status',
      description: '查看当前代码索引的状态，包括已索引文件数、代码块数、最后索引时间。',

      parameters: {
        path: {
          type: 'string',
          description:
            '指定要查看状态的路径，留空则自动使用当前 DSH 工作区目录。' +
            '不同路径的索引状态是独立的。',
        },
      },

      output: {
        schema: {
          type: 'object',
          properties: {
            totalFiles: { type: 'number' },
            totalChunks: { type: 'number' },
            // null is the never-indexed marker (see ADR-0011); dsh-tools schema
            // subset has no `nullable` keyword, so model `string | null` as
            // a oneOf over the two primitive branches.
            lastIndexed: { oneOf: [{ type: 'string' }, { type: 'null' }] },
            indexedExtensions: { type: 'array', items: { type: 'string' } },
            adrTotalAdrs: { type: 'number' },
            adrActiveAdrs: { type: 'number' },
            // ADR's getAdrIndexStatus() returns '' (not null) when never indexed,
            // so a plain `string` constraint already accepts both cases.
            adrLastIndexed: { type: 'string' },
            docTotalFiles: { type: 'number' },
            docTotalChunks: { type: 'number' },
          },
          additionalProperties: false,
        },
        render: (_args: any, value: any) => {
          const v = value as any
          const lines = [
            '📊 索引状态',
            `  已索引文件: ${v.totalFiles}`,
            `  代码块总数: ${v.totalChunks}`,
            `  最后索引: ${v.lastIndexed || '从未索引'}`,
            `  支持的文件类型: ${(v.indexedExtensions || []).join(', ')}`,
          ]
          if (v.adrTotalAdrs !== undefined) {
            lines.push(
              `  ADR 决策记录: ${v.adrTotalAdrs} 个`,
              `  Active ADR: ${v.adrActiveAdrs} 个`,
              `  ADR 最后索引: ${v.adrLastIndexed || '从未索引'}`,
            )
          }
          if (v.docTotalFiles !== undefined) {
            lines.push(
              `  文档文件: ${v.docTotalFiles}`,
              `  文档块: ${v.docTotalChunks ?? 0}`,
            )
          }
          return [{ type: 'text' as const, text: lines.join('\n') }]
        },
      },

      async execute(params: any, exec?: any) {
        // 5 级 fallback：params.path > session.header.cwd > config.indexRoot >
        // startupCwd > process.cwd()
        const overridePath = resolvePath(params, exec)

        // Snapshot latest config at execution time
        const config = resolveConfig()

        // Use a workspace-specific tracker if a path is provided
        const effectiveTracker = await createTrackerForPath(config, overridePath, resolveTracker())

        // Create effective config with optional path override for status
        const effectiveConfig = overridePath
          ? {
              ...config,
              indexRoot: overridePath,
              merkleFilePath: deriveMerkleFilePath(overridePath),
            }
          : config

        const status = await getIndexStatus(effectiveConfig, effectiveTracker)
        const v = status as any

        // Append ADR status if available — same root as the workspace being reported on.
        if (adrRuntime && config.adrEnabled) {
          const rt = await adrRuntime.forExec(execForWorkspaceRoot(effectiveConfig.indexRoot))
          const adrStatus = await getAdrIndexStatusFn(rt.tracker, rt.service)
          v.adrTotalAdrs = adrStatus.totalAdrs
          v.adrActiveAdrs = adrStatus.activeAdrs
          v.adrLastIndexed = adrStatus.lastIndexed
        }

        const docTracker = new HashTracker(deriveDocTrackerPath(effectiveConfig.indexRoot))
        await docTracker.load().catch(() => {})
        const docStatus = await getDocIndexStatusFn(docTracker)
        v.docTotalFiles = docStatus.totalFiles
        v.docTotalChunks = docStatus.totalChunks

        telemetry.log({
          ts: new Date().toISOString(),
          tool: 'index_status',
          path: effectiveConfig.indexRoot,
          totalFiles: v.totalFiles,
          totalChunks: v.totalChunks,
          lastIndexed: v.lastIndexed ?? '',
        })

        return v
      },
    }),
  )

  // ── find_callers ────────────────────────────────────────────────────

  ctx.tools.register(
    defineTool({
      name: 'find_callers',
      description:
        '查找代码中引用某个符号（函数/变量/类）的所有位置。' +
        '用于代码修改影响分析：改了某个函数，看它被哪些地方调用了。' +
        'direction=backward 找引用者（影响面），direction=forward 找被调用者（依赖面）。',

      parameters: {
        symbol: {
          type: 'string',
          required: true,
          description: '要查找的符号名（函数名、变量名、类名）',
        },
        direction: {
          type: 'string',
          description: 'backward=谁引用了我（影响面，默认）；forward=我引用了谁（依赖面）',
        },
        maxResults: {
          type: 'number',
          description: '最大返回结果数，默认 20',
        },
        sourceFile: {
          type: 'string',
          description: '限定定义文件路径（显式消歧，只返回从该文件导入该符号的调用者）',
        },
        resolve: {
          type: 'boolean',
          description: '是否启用 import 解析（默认 true，设为 false 回退到 V1 名称匹配）',
        },
      },

      output: {
        schema: {
          type: 'object',
          properties: {
            chunks: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  filePath: { type: 'string' },
                  content: { type: 'string' },
                  startLine: { type: 'number' },
                  endLine: { type: 'number' },
                  chunkType: { type: 'string' },
                  name: { type: 'string' },
                  references: { type: 'array', items: { type: 'string' } },
                  resolution: {
                    type: 'object',
                    properties: {
                      status: { type: 'string', enum: ['resolved', 'local', 'unresolved'] },
                      targetFile: { type: 'string' },
                      exportedAs: { type: 'string' },
                    },
                    additionalProperties: false,
                  },
                },
                additionalProperties: false,
              },
            },
            warning: { type: 'string' },
          },
          additionalProperties: false,
        },
        render: (_args: any, value: any) => {
          const result = value as { chunks: any[]; warning?: string }
          if (result.chunks.length === 0) {
            const text = result.warning
              ? `未找到引用该符号的代码。${result.warning}`
              : '未找到引用该符号的代码。'
            return [{ type: 'text' as const, text }]
          }
          const lines = result.chunks.map((c: any, i: number) => {
            return [
              `[${i + 1}] ${c.filePath}:${c.startLine}-${c.endLine}`,
              `    ${c.chunkType}「${c.name}」`,
              c.content.length > 200 ? c.content.slice(0, 200) + '...' : c.content,
            ].join('\n')
          })
          const header = result.warning
            ? `找到 ${result.chunks.length} 个引用位置：${result.warning}\n\n`
            : `找到 ${result.chunks.length} 个引用位置：\n\n`
          return [{ type: 'text' as const, text: header + lines.join('\n---\n') }]
        },
      },

      async execute(params: any, exec?: any) {
        const milvus = resolveMilvus()
        await milvus.ensureCollection()
        const direction = params.direction === 'forward' ? 'forward' as const : 'backward' as const
        const maxResults = params.maxResults ?? 20
        const sourceFile = params.sourceFile ? path.resolve(params.sourceFile as string) : undefined
        const resolve = params.resolve !== false

        // Load import resolver if resolve is enabled
        const importResolver = resolveImportResolver?.()
        if (resolve) await ensureImportMapLoaded(importResolver)
        const resolver = resolve && importResolver?.isLoaded() ? importResolver : undefined

        // Warn when sourceFile is provided but resolver is not available
        let sourceFileWarning = ''
        if (params.sourceFile && !resolver) {
          sourceFileWarning = '（注意：import map 未加载，sourceFile 参数已降级为按文件路径过滤）'
        }

        const findBySymbol: FindBySymbol = async (symbol, dir, limit) => {
          if (dir === 'backward') {
            const results = await milvus.queryByReference(symbol, limit)
            return results.map(r => ({
              filePath: r.filePath,
              content: r.content,
              startLine: r.startLine,
              endLine: r.endLine,
              chunkType: r.chunkType,
              name: r.name,
            }))
          } else {
            // Forward: find the definition, then collect its references
            const results = await milvus.queryByName(symbol, limit)
            // Return the definition chunks with their references (callees)
            return results.map(r => ({
              filePath: r.filePath,
              content: r.content,
              startLine: r.startLine,
              endLine: r.endLine,
              chunkType: r.chunkType,
              name: r.name,
              references: (r as any).references ?? [],
            }))
          }
        }

        const result = await findCallers(findBySymbol, params.symbol, direction, {
          maxResults,
          sourceFile,
          resolver: resolver ? {
            resolve: (fp, sym) => resolver.resolve(fp, sym),
            getExports: (fp) => resolver.getExports(fp),
          } : undefined,
        })

        // Fallback: when sourceFile is provided but resolver is not available,
        // filter by chunk filePath as a simple path match. filePath from Milvus
        // and sourceFile from path.resolve both carry the native separator on
        // Windows — compare in posix form so separators cannot mask a match.
        if (sourceFile && !resolver && result.chunks) {
          const posixSource = toPosixPath(sourceFile)
          result.chunks = result.chunks.filter((c: any) => {
            const posixPath = toPosixPath(c.filePath)
            return posixPath === posixSource || posixPath.startsWith(posixSource + '/')
          })
        }

        if (sourceFileWarning) {
          result.warning = sourceFileWarning
        }
        return result
      },
    }),
  )

  // ── trace_call_chain ────────────────────────────────────────────────

  ctx.tools.register(
    defineTool({
      name: 'trace_call_chain',
      description:
        '从入口符号出发，沿引用关系 BFS 追踪调用链。' +
        'direction=backward 做影响分析（找谁调用了入口），direction=forward 做依赖分析（入口调用了谁）。',

      parameters: {
        entry: {
          type: 'string',
          required: true,
          description: '入口符号名',
        },
        direction: {
          type: 'string',
          description: 'backward=影响分析（找调用者，默认）；forward=依赖分析（找被调用者）',
        },
        maxDepth: {
          type: 'number',
          description: '最大递归深度，默认 3',
        },
        maxResults: {
          type: 'number',
          description: '每层最大结果数，默认 10',
        },
        resolve: {
          type: 'boolean',
          description: '是否启用 import 解析（默认 true，设为 false 回退到 V1 名称匹配）',
        },
      },

      output: {
        schema: {
          type: 'object',
          properties: {
            chain: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  depth: { type: 'number' },
                  symbol: { type: 'string' },
                  filePath: { type: 'string' },
                  startLine: { type: 'number' },
                  endLine: { type: 'number' },
                  callers: {
                    type: 'array',
                    items: { type: 'string' },
                  },
                },
                additionalProperties: false,
              },
            },
          },
          additionalProperties: false,
        },
        render: (_args: any, value: any) => {
          const result = value as { chain: any[] }
          if (result.chain.length === 0) {
            return [{ type: 'text' as const, text: '未找到调用链。' }]
          }
          const lines = result.chain.map((n: any) => {
            const indent = '  '.repeat(n.depth)
            const callerList = n.callers.length > 0
              ? `\n${indent}  └─ 调用者: ${n.callers.join(', ')}`
              : ''
            return `${indent}${n.symbol} (${n.filePath}:${n.startLine}-${n.endLine})${callerList}`
          })
          return [{
            type: 'text' as const,
            text: `调用链 (${result.chain.length} 层):\n\n${lines.join('\n')}`,
          }]
        },
      },

      async execute(params: any, exec?: any) {
        const milvus = resolveMilvus()
        await milvus.ensureCollection()
        const direction = params.direction === 'forward' ? 'forward' as const : 'backward' as const
        const maxDepth = params.maxDepth ?? 3
        const maxResults = params.maxResults ?? 10
        const resolve = params.resolve !== false

        const importResolver = resolveImportResolver?.()
        if (resolve) await ensureImportMapLoaded(importResolver)
        const resolver = resolve && importResolver?.isLoaded() ? importResolver : undefined

        const findBySymbol: FindBySymbol = async (symbol, dir, limit) => {
          if (dir === 'backward') {
            const results = await milvus.queryByReference(symbol, limit)
            return results.map(r => ({
              filePath: r.filePath,
              content: r.content,
              startLine: r.startLine,
              endLine: r.endLine,
              chunkType: r.chunkType,
              name: r.name,
            }))
          } else {
            const results = await milvus.queryByName(symbol, limit)
            return results.map(r => ({
              filePath: r.filePath,
              content: r.content,
              startLine: r.startLine,
              endLine: r.endLine,
              chunkType: r.chunkType,
              name: r.name,
              references: (r as any).references ?? [],
            }))
          }
        }

        return traceChain(findBySymbol, params.entry, {
          direction, maxDepth, maxResults,
          resolver: resolver ? {
            resolve: (fp, sym) => resolver.resolve(fp, sym),
            getExports: (fp) => resolver.getExports(fp),
          } : undefined,
        })
      },
    }),
  )
}
