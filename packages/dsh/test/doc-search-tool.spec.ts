import { jest } from '@jest/globals'

const mockRegister = jest.fn(() => jest.fn())
const mockDefineTool = jest.fn((opts: any) => opts)

jest.unstable_mockModule('@deepseek-ai/dsh-tools', () => ({
  defineTool: mockDefineTool,
}))

jest.unstable_mockModule('@zilliz/milvus2-sdk-node', () => ({
  MilvusClient: jest.fn(() => ({})),
  DataType: { Int64: 5, FloatVector: 101, VarChar: 21, Int32: 4, SparseFloatVector: 104 },
  MetricType: { COSINE: 'COSINE', BM25: 'BM25' },
  FunctionType: { BM25: 'BM25' },
  RANKER_TYPE: { RRF: 'rrf' },
  ErrorCode: { SUCCESS: 'Success' },
}))

const actualDocIndexer = await import('../../core/src/doc-indexer.js')
const mockRunDocIndex = jest.fn()
const mockGetDocIndexStatus = jest.fn()
jest.unstable_mockModule('../../core/src/doc-indexer.js', () => ({
  ...actualDocIndexer,
  runDocIndex: mockRunDocIndex,
  getDocIndexStatus: mockGetDocIndexStatus,
}))

const actualIndexer = await import('../../core/src/indexer.js')
const mockRunIndex = jest.fn()
const mockGetIndexStatus = jest.fn()
jest.unstable_mockModule('../../core/src/indexer.js', () => ({
  ...actualIndexer,
  runIndex: mockRunIndex,
  getIndexStatus: mockGetIndexStatus,
}))

class MockHashTracker {
  constructor(_path: string) {}
  async load() {}
  async save() {}
  computeDelta() { return { toIndex: [], toRemove: [], unchanged: [] } }
  getStats() { return { totalFiles: 0, totalChunks: 0 } }
  getLastIndexedTimestamp() { return null }
  static hashContent() { return 'h' }
}
jest.unstable_mockModule('../../core/src/merkle.js', () => ({ HashTracker: MockHashTracker }))

const { registerTools } = await import('../src/plugins/dsh-context-milvus/tools.js')

describe('DSH doc_search and document indexing', () => {
  let ctx: any
  let milvus: any
  let config: any

  beforeEach(() => {
    jest.clearAllMocks()
    ctx = { tools: { register: mockRegister } }
    config = {
      adrEnabled: false,
      docEnabled: true,
      indexRoot: '/tmp/ws',
      docCollection: 'doc_embeddings',
      bm25RrfK: 60,
      telemetryEnabled: false,
      adrRoot: 'docs/decisions',
      specRoot: 'docs/superpowers/specs',
      planRoot: 'docs/superpowers/plans',
      indexExtensions: ['.md'],
      ignorePatterns: [],
      chunkContextLines: 2,
    }
    milvus = {
      ensureCollection: jest.fn(async () => {}),
      ensureDocCollection: jest.fn(async () => {}),
      searchDocs: jest.fn(async () => []),
    }
  })

  function register() {
    mockRegister.mockClear()
    registerTools(ctx, () => config, () => milvus, () => new MockHashTracker('x') as any)
  }

  function toolDef(name: string) {
    const def = mockRegister.mock.calls.find((c: any) => c[0].name === name)?.[0]
    expect(def).toBeDefined()
    return def
  }

  it('registers a doc_search tool', () => {
    register()
    const names = mockRegister.mock.calls.map((c: any) => c[0].name)
    expect(names).toContain('doc_search')
  })

  it('returns the guidance message when no document has been indexed', async () => {
    mockGetDocIndexStatus.mockResolvedValue({ totalFiles: 0, totalChunks: 0, lastIndexed: null })
    register()
    const out = await toolDef('doc_search').execute({ query: '库存表结构' })
    expect(out.results).toEqual([])
    expect(out.message).toContain('index_code')
    expect(milvus.searchDocs).not.toHaveBeenCalled()
  })

  it('searches the doc collection scoped to the workspace root', async () => {
    mockGetDocIndexStatus.mockResolvedValue({ totalFiles: 3, totalChunks: 9, lastIndexed: '2026-12-17T00:00:00.000Z' })
    milvus.searchDocs.mockResolvedValue([{
      filePath: '/tmp/ws/docs/a.md', title: 'T', section: 'S', content: 'c',
      score: 0.5, startLine: 1, endLine: 2,
    }])
    register()
    const out = await toolDef('doc_search').execute({ query: '库存表结构' })
    expect(milvus.searchDocs).toHaveBeenCalledWith('库存表结构', 3, expect.any(String))  // 默认 topK 由 5 收紧为 3（省 token）
    expect(out.results).toHaveLength(1)
  })

  it('falls back to the workspace-root tracker when path is a subdirectory prefix', async () => {
    mockGetDocIndexStatus
      .mockResolvedValueOnce({ totalFiles: 0, totalChunks: 0, lastIndexed: null })
      .mockResolvedValueOnce({ totalFiles: 3, totalChunks: 9, lastIndexed: '2026-12-17T00:00:00.000Z' })
    milvus.searchDocs.mockResolvedValue([{
      filePath: '/tmp/ws/docs/a.md', title: 'T', section: 'S', content: 'c',
      score: 0.5, startLine: 1, endLine: 2,
    }])
    register()
    const out = await toolDef('doc_search').execute({ query: 'q', path: '/tmp/ws/docs' })
    expect(out.message).toBe('')
    expect(out.results).toHaveLength(1)
    expect(milvus.searchDocs).toHaveBeenCalledWith('q', 3, '/tmp/ws/docs')  // 默认 topK 由 5 收紧为 3（省 token）
  })

  it('says why it is disabled when docEnabled is false', async () => {
    config.docEnabled = false
    register()
    const out = await toolDef('doc_search').execute({ query: 'q' })
    expect(out.results).toEqual([])
    expect(out.message).toContain('文档索引已关闭')
    expect(milvus.searchDocs).not.toHaveBeenCalled()
  })

  it('converts a missing collection error into the guidance message', async () => {
    mockGetDocIndexStatus.mockResolvedValue({ totalFiles: 2, totalChunks: 4, lastIndexed: '2026-12-17T00:00:00.000Z' })
    milvus.searchDocs.mockRejectedValue(new Error('collection not found: doc_embeddings'))
    register()
    const out = await toolDef('doc_search').execute({ query: 'q' })
    expect(out.results).toEqual([])
    expect(out.message).toContain('index_code')
  })

  it('declares the document counts in the index_status output schema', async () => {
    mockGetIndexStatus.mockResolvedValue({
      totalFiles: 1, totalChunks: 2, lastIndexed: '2026-12-17T00:00:00.000Z', indexedExtensions: ['.ts'],
    })
    mockGetDocIndexStatus.mockResolvedValue({ totalFiles: 3, totalChunks: 9, lastIndexed: null })
    register()
    const def = toolDef('index_status')
    expect(def.output.schema.properties.docTotalFiles).toEqual({ type: 'number' })
    expect(def.output.schema.properties.docTotalChunks).toEqual({ type: 'number' })

    const out = await def.execute({})
    expect(out.docTotalFiles).toBe(3)
    expect(out.docTotalChunks).toBe(9)
    const text = def.output.render({}, out)[0].text
    expect(text).toContain('文档文件: 3')
    expect(text).toContain('文档块: 9')
  })

  it('runs the document index after the code index and declares its output fields', async () => {
    mockRunIndex.mockResolvedValue({
      filesIndexed: 1, chunksIndexed: 3, filesRemoved: 0, chunksRemoved: 0,
      filesSkipped: 0, durationMs: 5,
    })
    mockRunDocIndex.mockResolvedValue({
      filesIndexed: 2, chunksIndexed: 5, filesRemoved: 0, chunksRemoved: 0,
      filesSkipped: 0, durationMs: 6,
    })
    register()
    const def = toolDef('index_code')
    expect(def.output.schema.properties.docFilesIndexed).toEqual({ type: 'number' })
    expect(def.output.schema.properties.docChunksIndexed).toEqual({ type: 'number' })

    const out = await def.execute({ mode: 'incremental' })
    expect(mockRunDocIndex).toHaveBeenCalled()
    expect(out.docFilesIndexed).toBe(2)
    expect(out.docChunksIndexed).toBe(5)
  })
})
