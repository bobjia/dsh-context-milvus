/**
 * Regression tests for relation queries over the dynamic `references` field.
 *
 * The collection stores `references` as a dynamic field (`enable_dynamic_field:
 * true`), not as a declared schema field. The Milvus gRPC SDK returns dynamic
 * fields inside `$meta`, so reading only `item.references` silently yields an
 * empty list and forward-direction analysis loses every callee.
 */

import { jest } from '@jest/globals'

const query = jest.fn()

jest.unstable_mockModule('@zilliz/milvus2-sdk-node', () => ({
  MilvusClient: jest.fn(() => ({
    connectPromise: Promise.resolve(),
    hasCollection: jest.fn(async () => ({ value: true })),
    createCollection: jest.fn(async () => ({ error_code: 'Success' })),
    createIndex: jest.fn(async () => ({ error_code: 'Success' })),
    loadCollectionSync: jest.fn(async () => ({ error_code: 'Success' })),
    describeCollection: jest.fn(async () => ({ schema: { fields: [] } })),
    search: jest.fn(async () => ({ results: [] })),
    hybridSearch: jest.fn(async () => ({ results: [] })),
    query,
    insert: jest.fn(async () => ({ insert_cnt: '1' })),
    delete: jest.fn(async () => ({ delete_cnt: '1' })),
    closeConnection: jest.fn(async () => 'SHUTDOWN'),
  })),
  DataType: { Int64: 5, FloatVector: 101, VarChar: 21, Int32: 4, SparseFloatVector: 104 },
  MetricType: { L2: 'L2', IP: 'IP', COSINE: 'COSINE', BM25: 'BM25' },
  FunctionType: { BM25: 'BM25' },
  RANKER_TYPE: { RRF: 'rrf', WEIGHTED: 'weighted' },
  ErrorCode: { SUCCESS: 'Success', IndexNotExist: 'IndexNotExist', UnexpectedError: 'UnexpectedError' },
}))

const { MilvusService } = await import('../src/milvus-service.js')
const { silentLogger } = await import('../src/logger.js')

const baseConfig = () => ({
  address: 'localhost:19530',
  token: undefined as string | undefined,
  collection: 'code_embeddings',
  dim: 768,
  embeddingClient: { embed: jest.fn(async () => [[0.1, 0.2, 0.3]]) } as any,
  hybridMode: false,
  queryExpansion: false,
  rerankConfig: { enabled: false },
  logger: silentLogger,
})

const row = (extra: Record<string, unknown>) => ({
  file_path: 'src/a.ts',
  code_content: 'export function foo() { bar() }',
  start_line: 1,
  end_line: 2,
  language: 'typescript',
  chunk_type: 'function_declaration',
  name: 'foo',
  ...extra,
})

beforeEach(() => {
  jest.clearAllMocks()
})

describe('MilvusService.queryByName dynamic references', () => {
  it('reads references returned under the SDK dynamic-field envelope', async () => {
    query.mockResolvedValueOnce({
      data: [row({ $meta: { references: ['bar', 'baz'] } })],
    })
    const service = new MilvusService(baseConfig())
    await service.ensureCollection()

    const results = await service.queryByName('foo', 5)

    expect(results).toHaveLength(1)
    expect(results[0].references).toEqual(['bar', 'baz'])
  })

  it('keeps accepting a top-level references array', async () => {
    query.mockResolvedValueOnce({
      data: [row({ references: ['bar'] })],
    })
    const service = new MilvusService(baseConfig())
    await service.ensureCollection()

    const results = await service.queryByName('foo', 5)

    expect(results[0].references).toEqual(['bar'])
  })
})
