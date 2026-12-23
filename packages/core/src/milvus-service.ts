/**
 * Milvus service — client wrapper for collection management, search, and indexing.
 *
 * Provides vector search and chunk insert/delete operations
 * for the indexing pipeline using the @zilliz/milvus2-sdk-node.
 */

import { MilvusClient, DataType, MetricType, FunctionType, ErrorCode, RANKER_TYPE } from '@zilliz/milvus2-sdk-node'
import type { SearchResultData, SearchSimpleReq } from '@zilliz/milvus2-sdk-node'
import type { SearchResult, CodeChunk, AdrChunk, AdrSearchResult, DocChunk, DocSearchResult, ScoreKind } from './types.js'
import { EmbeddingClient } from './embedding.js'
import { expandQuery } from './query-expansion.js'
import { rerankResults, type RerankConfig } from './reranker.js'
import { buildFilePathLike, buildFilePathEq } from './path-normalize.js'
import { consoleLogger, type Logger } from './logger.js'

/**
 * gRPC status code for "transport is gone" (server down, restarted, or the
 * channel was dropped). Kept as a literal so core does not depend on
 * `@grpc/grpc-js`, which only reaches us through the Milvus SDK.
 */
const GRPC_UNAVAILABLE = 14

/**
 * True when `err` is a transport failure rather than a rejected request.
 *
 * Only transport failures justify throwing the SDK client away: a bad filter
 * expression or a missing collection is the caller's problem, and rebuilding
 * the connection would not change the answer.
 */
export function isConnectionLoss(err: unknown): boolean {
  if (err === null || typeof err !== 'object') return false
  const { code, message } = err as { code?: unknown; message?: unknown }
  if (code === GRPC_UNAVAILABLE) return true
  const text = typeof message === 'string' ? message : ''
  return (
    /14 UNAVAILABLE/.test(text) ||
    /No connection established/i.test(text) ||
    /ECONNREFUSED|ECONNRESET|EPIPE/.test(text) ||
    /connection (?:closed|reset|refused|dropped)/i.test(text) ||
    /channel closed|socket closed|GOAWAY/i.test(text)
  )
}

/** Search metadata captured during each search() call */
export interface SearchMeta {
  /** Whether query expansion was applied */
  queryExpansionApplied: boolean
  /** The original query (before expansion) */
  originalQuery: string
  /** The effective query (after expansion, if enabled) */
  effectiveQuery: string
  /** Whether the reranker was active */
  rerankEnabled: boolean
  /** Whether the top-1 result changed after reranking */
  rerankTop1Flipped: boolean
  /** How many of the top-K results changed position after reranking */
  rerankFlipCount: number
  /** File paths of the top-K results (for offline labeling, no source code) */
  resultFilePaths: string[]
}

export class MilvusService {
  private client: MilvusClient | null = null
  /** Bumped on every client replacement; stale async work compares against it. */
  private clientGeneration = 0
  private collectionReady = false
  private initPromise: Promise<void> | null = null
  private readonly address: string
  private readonly token: string | undefined
  private readonly collection: string
  private readonly dim: number
  private readonly embeddingClient: EmbeddingClient
  private hybridMode: boolean
  private readonly bm25RrfK: number
  private effectiveHybridMode = false
  private readonly adrCollection: string
  private adrCollectionReady = false
  private adrInitPromise: Promise<void> | null = null
  private readonly docCollection: string
  private docCollectionReady = false
  private docInitPromise: Promise<void> | null = null
  /** Hybrid flag isolated to the doc collection — never mutates code search. */
  private docEffectiveHybridMode = false
  private readonly queryExpansion: boolean
  private readonly rerankConfig: RerankConfig
  private readonly logger: Logger
  /** Metadata from the most recent search() call (used by telemetry) */
  lastSearchMeta: SearchMeta | null = null

  constructor(config: {
    address: string
    token: string | undefined
    collection: string
    dim: number
    embeddingClient: EmbeddingClient
    hybridMode?: boolean
    bm25RrfK?: number
    adrCollection?: string
    docCollection?: string
    queryExpansion?: boolean
    rerankConfig?: Partial<RerankConfig>
    logger?: Logger
  }) {
    this.address = config.address
    this.token = config.token
    this.collection = config.collection
    this.dim = config.dim
    this.embeddingClient = config.embeddingClient
    this.hybridMode = config.hybridMode ?? false
    this.bm25RrfK = config.bm25RrfK ?? 60
    this.effectiveHybridMode = this.hybridMode
    this.adrCollection = config.adrCollection ?? 'adr_embeddings'
    this.docCollection = config.docCollection ?? 'doc_embeddings'
    this.docEffectiveHybridMode = this.hybridMode
    this.queryExpansion = config.queryExpansion ?? true
    this.rerankConfig = {
      enabled: config.rerankConfig?.enabled ?? true,
      multiplier: config.rerankConfig?.multiplier ?? 3,
    }
    this.logger = config.logger ?? consoleLogger
  }

  // ── Client lifecycle ──────────────────────────────────────────────────

  private getClient(): MilvusClient {
    if (!this.client) {
      this.client = new MilvusClient({
        address: this.address,
        ...(this.token ? { token: this.token } : {}),
      })
    }
    return this.client
  }

  /**
   * Return a client whose handshake has completed, building one if needed.
   *
   * The SDK stores its handshake on the instance as `connectPromise` and never
   * clears it: once that promise rejects — the plugin started while Milvus was
   * down — the instance is dead for good. Every later `checkHealth`,
   * `getVersion` or `createCollection` replays the original rejection without
   * touching the network, so no amount of Milvus uptime helps. Dropping the
   * instance is the only way out.
   */
  private async connectClient(): Promise<MilvusClient> {
    const client = this.getClient()
    try {
      await client.connectPromise
      return client
    } catch (err) {
      this.discardClient(err)
      throw err
    }
  }

  /**
   * Throw the current client away so the next call builds a fresh one.
   *
   * Also clears the readiness flags: they were earned by the dead client, and
   * the replacement must re-check the collection before it is trusted.
   */
  private discardClient(err: unknown): void {
    const stale = this.client
    if (!stale) return
    this.client = null
    this.clientGeneration += 1
    this.collectionReady = false
    this.adrCollectionReady = false
    this.initPromise = null
    this.adrInitPromise = null

    // Fire-and-forget: the channels are already unusable, and draining a
    // wedged pool can block on in-flight calls. Closing is cleanup, not a
    // precondition for the replacement.
    void Promise.resolve(stale.closeConnection?.()).catch(() => {})

    const reason = err instanceof Error ? err.message : String(err)
    this.logger.warn(
      `Milvus 连接已失效，已丢弃旧客户端，下次调用将重新连接: ${reason.split('\n')[0]}`,
    )
  }

  /**
   * Run `fn` against a client whose handshake has completed, replacing the
   * client once if the transport dies mid-session.
   *
   * Reads retry: after a Milvus restart the first call fails with UNAVAILABLE,
   * the dead client is dropped, and the retry lands on a fresh connection — so
   * one tool call heals instead of poisoning the process.
   *
   * Writes pass `retryOnConnectionLoss = false`: the request may have reached
   * the server before the channel broke, and replaying an insert would
   * duplicate chunks (deletes are idempotent, but stay conservative). The dead
   * client is still dropped so the *next* call reconnects.
   *
   * A failed handshake is never retried here — connectClient() already dropped
   * that client, and an immediate retry would only wait out the same outage.
   * Collection readiness stays the caller's job (every tool calls
   * ensureCollection() first); a discarded client leaves the flag false so the
   * next tool call re-validates against the server.
   */
  private async withClient<T>(
    fn: (client: MilvusClient) => Promise<T>,
    retryOnConnectionLoss = true,
  ): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      const client = await this.connectClient()
      const generation = this.clientGeneration
      try {
        return await fn(client)
      } catch (err) {
        if (!isConnectionLoss(err)) throw err
        // A concurrent call may already have replaced this generation.
        if (generation === this.clientGeneration) this.discardClient(err)
        if (!retryOnConnectionLoss || attempt >= 1) throw err
      }
    }
  }

  // ── Collection initialization ─────────────────────────────────────────

  async ensureCollection(): Promise<void> {
    if (this.collectionReady) return
    if (this.initPromise) return this.initPromise

    const generation = this.clientGeneration
    const pending = this.initCollection()
    this.initPromise = pending
    try {
      await pending
      // A concurrent call may have replaced the client while this init ran;
      // leave the flag off so the fresh client re-checks the collection.
      if (generation === this.clientGeneration) this.collectionReady = true
    } catch (err) {
      // A collection probe can be the first thing to notice a dead channel.
      if (generation === this.clientGeneration && isConnectionLoss(err)) {
        this.discardClient(err)
      }
      throw err
    } finally {
      // Only clear our own handle: a discard may have started a new init.
      if (this.initPromise === pending) this.initPromise = null
    }
  }

  private async initCollection(): Promise<void> {
    // A failed handshake drops the client (see connectClient), so readiness is
    // never recorded against a connection that does not exist.
    const client = await this.connectClient()
    const { collection } = this

    // Check if collection already exists
    const hasRes = await client.hasCollection({ collection_name: collection })
    if (hasRes.value) {
      // Hybrid mode needs the BM25 sparse field. Detect a legacy dense-only
      // collection and rename it so we can recreate with the hybrid schema.
      if (this.hybridMode) {
        const desc = await client.describeCollection({ collection_name: collection })
        const fields = (desc?.schema?.fields ?? []) as Array<{ name: string }>
        const hasSparse = fields.some((f) => f.name === 'sparse_vector')
        if (!hasSparse) {
          const legacyName = `${collection}_legacy_${Date.now()}`
          this.logger.info(
            `检测到旧版纯向量集合 "${collection}"，` +
              `已重命名为 "${legacyName}" 并重建混合索引。` +
              `请运行 index_code(mode=full) 重新索引。`,
          )
          await client.renameCollection({
            collection_name: collection,
            new_collection_name: legacyName,
          } as any)
          // fall through to create the hybrid collection under the original name
        } else {
          return
        }
      } else {
        return
      }
    }

    if (!this.hybridMode) {
      await this.createCollectionWithSchema()
      return
    }

    try {
      await this.createCollectionWithSchema()
    } catch (err) {
      this.logger.warn(
        `服务器不支持 BM25 function 字段，已降级为纯向量检索: ` +
          `${(err as Error).message}`,
      )
      this.effectiveHybridMode = false
      this.hybridMode = false
      await this.createCollectionWithSchema()
    }
  }

  private async createCollectionWithSchema(): Promise<void> {
    const client = this.getClient()
    const { collection, dim } = this

    const hybridFields: any[] = this.hybridMode
      ? [{ name: 'sparse_vector', data_type: DataType.SparseFloatVector }]
      : []

    await client.createCollection({
      collection_name: collection,
      fields: [
        {
          name: 'id',
          data_type: DataType.Int64,
          is_primary_key: true,
          autoID: true,
        },
        {
          name: 'vector',
          data_type: DataType.FloatVector,
          dim,
        },
        {
          name: 'file_path',
          data_type: DataType.VarChar,
          max_length: 1024,
        },
        {
          name: 'code_content',
          data_type: DataType.VarChar,
          max_length: 65535,
          ...(this.hybridMode ? { type_params: { enable_analyzer: 'true' } } : {}),
        },
        {
          name: 'start_line',
          data_type: DataType.Int32,
        },
        {
          name: 'end_line',
          data_type: DataType.Int32,
        },
        {
          name: 'language',
          data_type: DataType.VarChar,
          max_length: 64,
        },
        {
          name: 'chunk_type',
          data_type: DataType.VarChar,
          max_length: 64,
        },
        {
          name: 'name',
          data_type: DataType.VarChar,
          max_length: 256,
        },
        ...hybridFields,
      ],
      enable_dynamic_field: true,
      ...(this.hybridMode
        ? {
            functions: [
              {
                name: 'bm25_fn',
                type: FunctionType.BM25,
                input_field_names: ['code_content'],
                output_field_names: ['sparse_vector'],
                params: {},
              },
            ],
          }
        : {}),
    } as any)

    await client.createIndex({
      collection_name: collection,
      field_name: 'vector',
      metric_type: MetricType.COSINE,
      index_name: 'idx_vector',
    } as any)

    if (this.hybridMode) {
      await client.createIndex({
        collection_name: collection,
        field_name: 'sparse_vector',
        index_type: 'SPARSE_INVERTED_INDEX',
        metric_type: MetricType.BM25,
        index_name: 'idx_sparse_bm25',
      } as any)
    }

    await client.loadCollectionSync({
      collection_name: collection,
    })
  }

  // ── Text search (via vector embedding) ────────────────────────────────

  /**
   * Execute a semantic text search.
   * Queries are embedded locally, then vector search is performed via the SDK.
   *
   * @param query - Natural language query text
   * @param topK - Number of results to return
   * @param pathPrefix - Optional path prefix filter (e.g., "/workspace/project")
   *                     Only results with file_path starting with this prefix will be returned.
   */
  async search(query: string, topK: number, pathPrefix?: string): Promise<SearchResult[]> {
    const { collection } = this

    // Apply query expansion if enabled (embedding + BM25 both benefit)
    const effectiveQuery = this.queryExpansion ? expandQuery(query) : query

    // Embed the query text using the configured embedding API
    const vectors = await this.embeddingClient.embed([effectiveQuery])
    if (vectors.length === 0) return []
    const vector = vectors[0]

    const outputFields = [
      'file_path', 'code_content', 'start_line', 'end_line',
      'language', 'chunk_type', 'name',
    ]

    // Stage 1: fetch a larger pool (topK × multiplier) for reranking
    const fetchLimit = this.rerankConfig.enabled
      ? Math.min(topK * this.rerankConfig.multiplier, 100)
      : topK

    // withClient: a channel that died since the last successful call (Milvus
    // restart) is replaced and the search retried once, inside this call.
    const response: any = await this.withClient((client) => {
      // Read the mode inside the closure: ensureCollection() may have just
      // downgraded hybrid → dense while rebuilding.
      if (this.effectiveHybridMode) {
        return client.hybridSearch({
          collection_name: collection,
          data: [
            { anns_field: 'vector', data: vector, params: { metric_type: 'COSINE' } },
            { anns_field: 'sparse_vector', data: effectiveQuery, params: { metric_type: 'BM25' } },
          ],
          rerank: { strategy: RANKER_TYPE.RRF, params: { k: this.bm25RrfK } },
          limit: fetchLimit,
          output_fields: outputFields,
          ...(pathPrefix ? { filter: buildFilePathLike(pathPrefix) } : {}),
        } as any)
      }
      const searchParams: SearchSimpleReq = {
        collection_name: collection,
        vector: vector,
        limit: fetchLimit,
        output_fields: outputFields,
      }
      if (pathPrefix) {
        searchParams.filter = buildFilePathLike(pathPrefix)
      }
      return client.search(searchParams)
    })

    // Milvus returns SearchResultData[] for nq === 1; guard against the
    // nested form the SDK types allow for multi-vector hybrid queries.
    const raw = (response.results ?? []) as unknown
    const items = Array.isArray(raw) && raw.length > 0 && Array.isArray((raw as any[])[0])
      ? (raw as any[][]).flat()
      : (raw as any[])

    const results = items.map((item: any) => ({
      filePath: item.file_path ?? '',
      content: item.code_content ?? '',
      score: item.score,
      // RRF 融合分只编码名次，不是相似度——渲染层据此决定显示数值还是名次。
      // 用 effectiveHybridMode：BM25 不可用而降级为纯向量集合时返回的是余弦分。
      scoreKind: (this.effectiveHybridMode ? 'rrf' : 'similarity') as ScoreKind,
      language: item.language ?? '',
      startLine: Number(item.start_line ?? 0),
      endLine: Number(item.end_line ?? 0),
      name: item.name ?? '',
      chunkType: item.chunk_type ?? '',
    }))

    // Stage 2: rerank the pool down to topK, and capture telemetry meta
    const queryExpansionApplied = this.queryExpansion && effectiveQuery !== query
    let finalResults: SearchResult[]
    if (this.rerankConfig.enabled && results.length > topK) {
      const preRerankTopK = results.slice(0, topK)
      finalResults = rerankResults(query, results, topK)
      const prePaths = preRerankTopK.map((r) => r.filePath)
      const postPaths = finalResults.map((r) => r.filePath)
      this.lastSearchMeta = {
        queryExpansionApplied,
        originalQuery: query,
        effectiveQuery,
        rerankEnabled: true,
        rerankTop1Flipped: prePaths[0] !== postPaths[0],
        rerankFlipCount: prePaths.filter((p, i) => p !== postPaths[i]).length,
        resultFilePaths: finalResults.map((r) => r.filePath),
      }
    } else {
      finalResults = results.slice(0, topK)
      this.lastSearchMeta = {
        queryExpansionApplied,
        originalQuery: query,
        effectiveQuery,
        rerankEnabled: false,
        rerankTop1Flipped: false,
        rerankFlipCount: 0,
        resultFilePaths: finalResults.map((r) => r.filePath),
      }
    }
    return finalResults
  }

  // ── Bulk insert (for indexing) ────────────────────────────────────────

  /**
   * Insert code chunks with their embedding vectors into the collection.
   *
   * @param chunks - Array of code chunks with pre-computed embedding vectors
   */
  async insertChunks(
    chunks: Array<CodeChunk & { vector: number[] }>,
  ): Promise<number> {
    if (chunks.length === 0) return 0

    const { collection } = this

    // Writes are not retried (a replayed insert can duplicate chunks); the dead
    // client is dropped so the next call reconnects.
    return this.withClient(async (client) => {
      // Insert in batches of 100
      let totalInserted = 0
      const batchSize = 100

      for (let i = 0; i < chunks.length; i += batchSize) {
        const batch = chunks.slice(i, i + batchSize)
        const response = await client.insert({
          collection_name: collection,
          data: batch.map((chunk) => ({
            vector: chunk.vector,
            file_path: chunk.filePath,
            code_content: chunk.content,
            start_line: chunk.startLine,
            end_line: chunk.endLine,
            language: chunk.language,
            chunk_type: chunk.chunkType,
            name: chunk.name,
            references: chunk.references ?? [],
          })),
        })
        totalInserted += Number(response.insert_cnt ?? 0)
      }

      return totalInserted
    }, false)
  }

  // ── Delete by file path (for incremental index) ───────────────────────

  /**
   * Delete all chunks associated with a given file path.
   *
   * @param filePath - The file path to remove from the index
   * @returns Number of deleted chunks
   */
  async deleteByFilePath(filePath: string): Promise<number> {
    const { collection } = this

    return this.withClient(async (client) => {
      const response = await client.delete({
        collection_name: collection,
        filter: buildFilePathEq(filePath),
      })

      return Number(response.delete_cnt ?? 0)
    }, false)
  }

  /**
   * Delete all chunks for multiple file paths.
   *
   * @param filePaths - Array of file paths to remove
   * @returns Total number of deleted chunks
   */
  async deleteByFilePaths(filePaths: string[]): Promise<number> {
    if (filePaths.length === 0) return 0

    let totalDeleted = 0
    for (const filePath of filePaths) {
      totalDeleted += await this.deleteByFilePath(filePath)
    }
    return totalDeleted
  }

  // ── Code relationship queries ─────────────────────────────────────────

  /**
   * Find code chunks that reference a given symbol.
   * Uses Milvus query() with json_contains expression filter.
   */
  async queryByReference(symbol: string, limit: number = 20, pathPrefix?: string): Promise<SearchResult[]> {
    const { collection } = this

    const filter = `json_contains(references, "${symbol}")`
    const expr = pathPrefix ? `${buildFilePathLike(pathPrefix)} and ${filter}` : filter

    const response = await this.withClient((client) => client.query({
      collection_name: collection,
      expr,
      output_fields: ['file_path', 'code_content', 'start_line', 'end_line', 'language', 'chunk_type', 'name', 'references'],
      limit,
    } as any))

    const items = (response.data ?? []) as any[]
    return items.map((item: any) => ({
      filePath: item.file_path ?? '',
      content: item.code_content ?? '',
      score: 1,  // not a similarity search — all results are exact matches
      language: item.language ?? '',
      startLine: Number(item.start_line ?? 0),
      endLine: Number(item.end_line ?? 0),
      name: item.name ?? '',
      chunkType: item.chunk_type ?? '',
    }))
  }

  /**
   * Find code chunks with an exact name match.
   * Used for forward-direction analysis (find callees of a function).
   */
  async queryByName(name: string, limit: number = 20, pathPrefix?: string): Promise<SearchResult[]> {
    const { collection } = this

    const filter = `name == "${name}"`
    const expr = pathPrefix ? `${buildFilePathLike(pathPrefix)} and ${filter}` : filter

    const response = await this.withClient((client) => client.query({
      collection_name: collection,
      expr,
      output_fields: ['file_path', 'code_content', 'start_line', 'end_line', 'language', 'chunk_type', 'name', 'references'],
      limit,
    } as any))

    const items = (response.data ?? []) as any[]
    return items.map((item: any) => ({
      filePath: item.file_path ?? '',
      content: item.code_content ?? '',
      score: 1,
      language: item.language ?? '',
      startLine: Number(item.start_line ?? 0),
      endLine: Number(item.end_line ?? 0),
      name: item.name ?? '',
      chunkType: item.chunk_type ?? '',
      // `references` is a dynamic field (enable_dynamic_field: true), not part
      // of the declared schema. The gRPC SDK nests dynamic fields under
      // `$meta`; keep reading the top-level form too for older/rest responses.
      references: item.references ?? item.$meta?.references ?? [],
    }))
  }

  // ── ADR collection ────────────────────────────────────────────────────

  async ensureAdrCollection(): Promise<void> {
    if (this.adrCollectionReady) return
    if (this.adrInitPromise) return this.adrInitPromise
    const generation = this.clientGeneration
    const pending = this.initAdrCollection()
    this.adrInitPromise = pending
    try {
      await pending
      if (generation === this.clientGeneration) this.adrCollectionReady = true
    } catch (err) {
      if (generation === this.clientGeneration && isConnectionLoss(err)) {
        this.discardClient(err)
      }
      throw err
    } finally {
      if (this.adrInitPromise === pending) this.adrInitPromise = null
    }
  }

  private async initAdrCollection(): Promise<void> {
    const client = await this.connectClient()
    const adrCollection = this.adrCollection

    const hasRes = await client.hasCollection({ collection_name: adrCollection })
    if (hasRes.value) {
      return
    }

    if (!this.hybridMode) {
      await this.createAdrCollectionWithSchema()
      return
    }

    try {
      await this.createAdrCollectionWithSchema()
    } catch (err) {
      this.logger.warn(
        `服务器不支持 BM25 function 字段，已降级为纯向量检索: ` +
          `${(err as Error).message}`,
      )
      this.effectiveHybridMode = false
      this.hybridMode = false
      await this.createAdrCollectionWithSchema()
    }
  }

  private async createAdrCollectionWithSchema(): Promise<void> {
    const client = this.getClient()
    const adrCollection = this.adrCollection

    await client.createCollection({
      collection_name: adrCollection,
      fields: [
        { name: 'id', data_type: DataType.Int64, is_primary_key: true, autoID: true },
        { name: 'vector', data_type: DataType.FloatVector, dim: this.dim },
        ...(this.hybridMode ? [{ name: 'sparse_vector', data_type: DataType.SparseFloatVector }] : []),
        { name: 'adr_id', data_type: DataType.VarChar, max_length: 256 },
        { name: 'doc_type', data_type: DataType.VarChar, max_length: 32, default_value: 'adr' },
        { name: 'file_path', data_type: DataType.VarChar, max_length: 1024 },
        { name: 'status', data_type: DataType.VarChar, max_length: 32 },
        { name: 'section', data_type: DataType.VarChar, max_length: 64 },
        { name: 'content', data_type: DataType.VarChar, max_length: 65535, ...(this.hybridMode ? { type_params: { enable_analyzer: 'true' } } : {}) },
        { name: 'start_line', data_type: DataType.Int32 },
        { name: 'end_line', data_type: DataType.Int32 },
        { name: 'code_anchors', data_type: DataType.VarChar, max_length: 1024 },
        { name: 'trigger_type', data_type: DataType.VarChar, max_length: 64 },
      ],
      enable_dynamic_field: true,
      ...(this.hybridMode ? {
        functions: [{
          name: 'bm25_fn', type: FunctionType.BM25,
          input_field_names: ['content'], output_field_names: ['sparse_vector'], params: {},
        }],
      } : {}),
    } as any)

    await client.createIndex({
      collection_name: adrCollection, field_name: 'vector',
      metric_type: MetricType.COSINE, index_name: 'idx_vector',
    } as any)
    if (this.hybridMode) {
      await client.createIndex({
        collection_name: adrCollection, field_name: 'sparse_vector',
        index_type: 'SPARSE_INVERTED_INDEX', metric_type: MetricType.BM25, index_name: 'idx_sparse_bm25',
      } as any)
    }
    await client.loadCollectionSync({ collection_name: adrCollection })
  }

  // ── ADR insert ────────────────────────────────────────────────────────

  async insertAdrChunks(
    chunks: Array<AdrChunk & { vector: number[] }>,
  ): Promise<number> {
    if (chunks.length === 0) return 0
    // Same write policy as insertChunks: no retry, but drop a dead client.
    return this.withClient(async (client) => {
      let totalInserted = 0
      const batchSize = 100
      for (let i = 0; i < chunks.length; i += batchSize) {
        const batch = chunks.slice(i, i + batchSize)
        const response = await client.insert({
          collection_name: this.adrCollection,
          data: batch.map(chunk => ({
            vector: chunk.vector,
            adr_id: chunk.adrId,
            doc_type: chunk.docType || 'adr',
            file_path: chunk.filePath,
            status: chunk.status,
            section: chunk.section,
            content: chunk.content,
            start_line: chunk.startLine,
            end_line: chunk.endLine,
            code_anchors: JSON.stringify(chunk.codeAnchors),
            trigger_type: chunk.triggerType,
          })),
        })
        totalInserted += Number(response.insert_cnt ?? 0)
      }
      return totalInserted
    }, false)
  }

  // ── ADR search ────────────────────────────────────────────────────────

  async searchAdr(
    query: string,
    topK: number,
    filters?: { status?: string; pathPrefix?: string },
  ): Promise<AdrSearchResult[]> {
    const vectors = await this.embeddingClient.embed([query])
    if (vectors.length === 0) return []
    const vector = vectors[0]

    const outputFields = [
      'adr_id', 'doc_type', 'file_path', 'status', 'section', 'content',
      'start_line', 'end_line', 'code_anchors', 'trigger_type',
    ]

    // Build filter expression
    let filterExpr = ''
    if (filters?.status && filters.status !== 'all') {
      filterExpr = `status == "${filters.status}"`
    }
    if (filters?.pathPrefix) {
      const pathFilter = buildFilePathLike(filters.pathPrefix)
      filterExpr = filterExpr ? `${filterExpr} and ${pathFilter}` : pathFilter
    }

    const response: any = await this.withClient((client) => {
      if (this.effectiveHybridMode) {
        return client.hybridSearch({
          collection_name: this.adrCollection,
          data: [
            { anns_field: 'vector', data: vector, params: { metric_type: 'COSINE' } },
            { anns_field: 'sparse_vector', data: query, params: { metric_type: 'BM25' } },
          ],
          rerank: { strategy: RANKER_TYPE.RRF, params: { k: this.bm25RrfK } },
          limit: topK,
          output_fields: outputFields,
          ...(filterExpr ? { filter: filterExpr } : {}),
        } as any)
      }
      const searchParams: any = {
        collection_name: this.adrCollection,
        vector,
        limit: topK,
        output_fields: outputFields,
      }
      if (filterExpr) searchParams.filter = filterExpr
      return client.search(searchParams)
    })

    const raw = (response.results ?? []) as unknown
    const items = Array.isArray(raw) && raw.length > 0 && Array.isArray((raw as any[])[0])
      ? (raw as any[][]).flat() : (raw as any[])

    return items.map((item: any) => ({
      adrId: item.adr_id ?? '',
      docType: item.doc_type ?? 'adr',
      filePath: item.file_path ?? '',
      status: item.status ?? '',
      section: item.section ?? '',
      content: item.content ?? '',
      score: item.score ?? 0,
      // 同 search()：混合分支返回的是 RRF 名次编码，降级后才是余弦分。
      scoreKind: (this.effectiveHybridMode ? 'rrf' : 'similarity') as ScoreKind,
      triggerType: item.trigger_type ?? '',
      codeAnchors: (() => {
        try { return JSON.parse(item.code_anchors ?? '[]') } catch { return [] }
      })(),
    }))
  }

  // ── ADR delete ────────────────────────────────────────────────────────

  async deleteAdrByFilePath(filePath: string): Promise<number> {
    return this.withClient(async (client) => {
      const response = await client.delete({
        collection_name: this.adrCollection,
        filter: buildFilePathEq(filePath),
      })
      return Number(response.delete_cnt ?? 0)
    }, false)
  }

  // ── Document collection ───────────────────────────────────────────────

  async ensureDocCollection(): Promise<void> {
    if (this.docCollectionReady) return
    if (this.docInitPromise) return this.docInitPromise
    const generation = this.clientGeneration
    const pending = this.initDocCollection()
    this.docInitPromise = pending
    try {
      await pending
      if (generation === this.clientGeneration) this.docCollectionReady = true
    } catch (err) {
      if (generation === this.clientGeneration && isConnectionLoss(err)) {
        this.discardClient(err)
      }
      throw err
    } finally {
      if (this.docInitPromise === pending) this.docInitPromise = null
    }
  }

  private async initDocCollection(): Promise<void> {
    const client = await this.connectClient()
    const docCollection = this.docCollection

    const hasRes = await client.hasCollection({ collection_name: docCollection })
    if (hasRes.value) {
      return
    }

    if (!this.docEffectiveHybridMode) {
      await this.createDocCollectionWithSchema()
      return
    }

    try {
      await this.createDocCollectionWithSchema()
    } catch (err) {
      this.logger.warn(
        `文档集合不支持 BM25 function 字段，已降级为纯向量检索: ` +
          `${(err as Error).message}`,
      )
      // Only the doc collection degrades; code search keeps its own semantics.
      this.docEffectiveHybridMode = false
      await this.createDocCollectionWithSchema()
    }
  }

  private async createDocCollectionWithSchema(): Promise<void> {
    const client = this.getClient()
    const docCollection = this.docCollection
    const hybrid = this.docEffectiveHybridMode

    await client.createCollection({
      collection_name: docCollection,
      fields: [
        { name: 'id', data_type: DataType.Int64, is_primary_key: true, autoID: true },
        { name: 'vector', data_type: DataType.FloatVector, dim: this.dim },
        { name: 'file_path', data_type: DataType.VarChar, max_length: 1024 },
        { name: 'title', data_type: DataType.VarChar, max_length: 512 },
        { name: 'section', data_type: DataType.VarChar, max_length: 256 },
        {
          name: 'content', data_type: DataType.VarChar, max_length: 65535,
          ...(hybrid ? { type_params: { enable_analyzer: 'true' } } : {}),
        },
        { name: 'start_line', data_type: DataType.Int32 },
        { name: 'end_line', data_type: DataType.Int32 },
        ...(hybrid ? [{ name: 'sparse_vector', data_type: DataType.SparseFloatVector }] : []),
      ],
      enable_dynamic_field: true,
      ...(hybrid ? {
        functions: [{
          name: 'bm25_doc_fn', type: FunctionType.BM25,
          input_field_names: ['content'], output_field_names: ['sparse_vector'], params: {},
        }],
      } : {}),
    } as any)

    await client.createIndex({
      collection_name: docCollection, field_name: 'vector',
      metric_type: MetricType.COSINE, index_name: 'idx_vector',
    } as any)
    if (hybrid) {
      await client.createIndex({
        collection_name: docCollection, field_name: 'sparse_vector',
        index_type: 'SPARSE_INVERTED_INDEX', metric_type: MetricType.BM25, index_name: 'idx_sparse_bm25',
      } as any)
    }
    await client.loadCollectionSync({ collection_name: docCollection })
  }

  async insertDocChunks(
    chunks: Array<DocChunk & { vector: number[] }>,
  ): Promise<number> {
    if (chunks.length === 0) return 0
    return this.withClient(async (client) => {
      let totalInserted = 0
      const batchSize = 100
      for (let i = 0; i < chunks.length; i += batchSize) {
        const batch = chunks.slice(i, i + batchSize)
        const response = await client.insert({
          collection_name: this.docCollection,
          data: batch.map((chunk) => ({
            vector: chunk.vector,
            file_path: chunk.filePath,
            title: chunk.title,
            section: chunk.section,
            content: chunk.content,
            start_line: chunk.startLine,
            end_line: chunk.endLine,
          })),
        })
        totalInserted += Number(response.insert_cnt ?? 0)
      }
      return totalInserted
    }, false)
  }

  async deleteDocByFilePath(filePath: string): Promise<number> {
    return this.withClient(async (client) => {
      const response = await client.delete({
        collection_name: this.docCollection,
        filter: buildFilePathEq(filePath),
      })
      return Number(response.delete_cnt ?? 0)
    }, false)
  }

  async searchDocs(
    query: string,
    topK: number,
    pathPrefix?: string,
  ): Promise<DocSearchResult[]> {
    const effectiveQuery = this.queryExpansion ? expandQuery(query) : query
    const vectors = await this.embeddingClient.embed([effectiveQuery])
    if (vectors.length === 0) return []
    const vector = vectors[0]

    const outputFields = ['file_path', 'title', 'section', 'content', 'start_line', 'end_line']
    const fetchLimit = this.rerankConfig.enabled
      ? Math.min(topK * this.rerankConfig.multiplier, 100)
      : topK

    const response: any = await this.withClient((client) => {
      if (this.docEffectiveHybridMode) {
        return client.hybridSearch({
          collection_name: this.docCollection,
          data: [
            { anns_field: 'vector', data: vector, params: { metric_type: 'COSINE' } },
            { anns_field: 'sparse_vector', data: effectiveQuery, params: { metric_type: 'BM25' } },
          ],
          rerank: { strategy: RANKER_TYPE.RRF, params: { k: this.bm25RrfK } },
          limit: fetchLimit,
          output_fields: outputFields,
          ...(pathPrefix ? { filter: buildFilePathLike(pathPrefix) } : {}),
        } as any)
      }
      const searchParams: SearchSimpleReq = {
        collection_name: this.docCollection,
        vector,
        limit: fetchLimit,
        output_fields: outputFields,
      }
      if (pathPrefix) searchParams.filter = buildFilePathLike(pathPrefix)
      return client.search(searchParams)
    })

    const raw = (response.results ?? []) as unknown
    const items = Array.isArray(raw) && raw.length > 0 && Array.isArray((raw as any[])[0])
      ? (raw as any[][]).flat()
      : (raw as any[])

    const results: DocSearchResult[] = items.map((item: any) => ({
      filePath: item.file_path ?? '',
      title: item.title ?? '',
      section: item.section ?? '',
      content: item.content ?? '',
      score: item.score ?? 0,
      scoreKind: (this.docEffectiveHybridMode ? 'rrf' : 'similarity') as ScoreKind,
      startLine: Number(item.start_line ?? 0),
      endLine: Number(item.end_line ?? 0),
    }))

    if (this.rerankConfig.enabled && results.length > 1) {
      const pool = results.map((r, index) => ({
        filePath: r.filePath,
        content: r.content,
        score: r.score,
        language: 'markdown',
        startLine: r.startLine,
        endLine: r.endLine,
        name: r.title,
        chunkType: 'markdown_section',
        __docIndex: index,
      } as any))
      const reranked = rerankResults(query, pool, topK)
      return reranked.map((r: any) => results[r.__docIndex])
    }

    return results.slice(0, topK)
  }
}
