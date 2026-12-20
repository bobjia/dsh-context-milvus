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
