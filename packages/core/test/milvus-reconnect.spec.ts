/**
 * Regression tests for the poisoned MilvusClient.
 *
 * A client built while Milvus was down keeps the SDK's rejected handshake
 * (`connectPromise`) on the instance forever, so every later call replays the
 * original ECONNREFUSED without touching the network. The service must drop
 * that instance instead of reusing it, and must also recover from a channel
 * that dies later (Milvus restart) without a process restart.
 *
 * The SDK mock hands out a fresh object per construction so a rebuild is
 * observable: `created[i]` is the i-th client the service built.
 */

import { jest } from '@jest/globals'

interface FakeClient {
  connectPromise: Promise<void>
  hasCollection: jest.Mock
  createCollection: jest.Mock
  createIndex: jest.Mock
  loadCollectionSync: jest.Mock
  describeCollection: jest.Mock
  search: jest.Mock
  hybridSearch: jest.Mock
  query: jest.Mock
  insert: jest.Mock
  delete: jest.Mock
  closeConnection: jest.Mock
}

/** Overrides applied to the next constructed client. */
const queued: Array<Partial<FakeClient>> = []
/** Every client the service constructed, in order. */
const created: FakeClient[] = []

jest.unstable_mockModule('@zilliz/milvus2-sdk-node', () => ({
  MilvusClient: jest.fn(() => {
    const client: FakeClient = {
      connectPromise: Promise.resolve(),
      hasCollection: jest.fn(async () => ({ value: true, status: { error_code: 'Success' } })),
      createCollection: jest.fn(async () => ({ error_code: 'Success' })),
      createIndex: jest.fn(async () => ({ error_code: 'Success' })),
      loadCollectionSync: jest.fn(async () => ({ error_code: 'Success' })),
      describeCollection: jest.fn(async () => ({ schema: { fields: [] } })),
      search: jest.fn(async () => ({ results: [] })),
      hybridSearch: jest.fn(async () => ({ results: [] })),
      query: jest.fn(async () => ({ data: [] })),
      insert: jest.fn(async () => ({ insert_cnt: '1' })),
      delete: jest.fn(async () => ({ delete_cnt: '1' })),
      closeConnection: jest.fn(async () => 'SHUTDOWN'),
      ...queued.shift(),
    }
    created.push(client)
    return client
  }),
  DataType: { Int64: 5, FloatVector: 101, VarChar: 21, Int32: 4, SparseFloatVector: 104 },
  MetricType: { L2: 'L2', IP: 'IP', COSINE: 'COSINE', BM25: 'BM25' },
  FunctionType: { BM25: 'BM25' },
  RANKER_TYPE: { RRF: 'rrf', WEIGHTED: 'weighted' },
  ErrorCode: { SUCCESS: 'Success', IndexNotExist: 'IndexNotExist', UnexpectedError: 'UnexpectedError' },
}))

const { MilvusService } = await import('../src/milvus-service.js')
const { silentLogger } = await import('../src/logger.js')

/** A rejected handshake; `.catch` keeps Node from flagging an unhandled rejection. */
function rejectedHandshake(message: string): Promise<void> {
  const err = Object.assign(new Error(message), { code: 14 })
  const p = Promise.reject(err)
  p.catch(() => {})
  return p
}

const unavailable = () =>
  Object.assign(new Error('14 UNAVAILABLE: No connection established. Last error: connect ECONNREFUSED'), {
    code: 14,
  })

const chunk = (name: string) => ({
  filePath: `${name}.ts`,
  content: `export function ${name}() {}`,
  startLine: 1,
  endLine: 2,
  language: 'typescript',
  chunkType: 'function_declaration',
  name,
  vector: [0.1, 0.2, 0.3],
})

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

beforeEach(() => {
  queued.length = 0
  created.length = 0
  jest.clearAllMocks()
})

describe('MilvusService client recovery', () => {
  it('drops a client whose handshake failed instead of replaying the rejection forever', async () => {
    queued.push({
      connectPromise: rejectedHandshake(
        '14 UNAVAILABLE: No connection established. Last error: connect ECONNREFUSED 127.0.0.1:19530',
      ),
    })

    const service = new MilvusService(baseConfig())
    await expect(service.ensureCollection()).rejects.toThrow('No connection established')

    // The dead instance must not survive: the SDK can never clear its
    // connectPromise, so reusing it replays the original error until restart.
    expect(created).toHaveLength(1)
    expect(created[0].closeConnection).toHaveBeenCalledTimes(1)

    // Milvus is back; the next call builds a new client and succeeds.
    await service.ensureCollection()
    expect(created).toHaveLength(2)
    expect(created[1].hasCollection).toHaveBeenCalled()
  })

  it('applies the same recovery to the ADR collection', async () => {
    queued.push({ connectPromise: rejectedHandshake('14 UNAVAILABLE: No connection established') })

    const service = new MilvusService({ ...baseConfig(), adrCollection: 'adr_embeddings' })
    await expect(service.ensureAdrCollection()).rejects.toThrow('No connection established')

    await service.ensureAdrCollection()
    expect(created).toHaveLength(2)
    expect(created[1].hasCollection).toHaveBeenCalledWith({ collection_name: 'adr_embeddings' })
  })

  it('retries a read once on a fresh client when the channel died after a successful connect', async () => {
    const service = new MilvusService(baseConfig())
    await service.ensureCollection()
    expect(created).toHaveLength(1)

    // Milvus restarted underneath a healthy client: the collection is still
    // known, but the channel is gone.
    created[0].search.mockRejectedValueOnce(unavailable())
    const results = await service.search('login', 5)

    expect(results).toEqual([])
    expect(created).toHaveLength(2)
    expect(created[0].search).toHaveBeenCalledTimes(1)
    expect(created[0].closeConnection).toHaveBeenCalledTimes(1)
    expect(created[1].search).toHaveBeenCalledTimes(1)

    // The replacement client is not trusted as ready: the next tool call's
    // ensureCollection() re-validates the collection against the server.
    expect(created[1].hasCollection).not.toHaveBeenCalled()
    await service.ensureCollection()
    expect(created[1].hasCollection).toHaveBeenCalledTimes(1)
  })

  it('does not retry the handshake while the server is still down', async () => {
    queued.push({ connectPromise: rejectedHandshake('14 UNAVAILABLE: No connection established') })

    const service = new MilvusService(baseConfig())
    await expect(service.search('login', 5)).rejects.toThrow('No connection established')

    // One handshake attempt per failing call: retrying immediately would only
    // wait out the same outage and would double the tool's latency.
    expect(created).toHaveLength(1)
  })

  it('does not rebuild the client for a request-level error', async () => {
    const service = new MilvusService(baseConfig())
    await service.ensureCollection()

    created[0].search.mockRejectedValueOnce(new Error('cannot parse expression: bad_field'))
    await expect(service.search('login', 5)).rejects.toThrow('cannot parse expression')

    expect(created).toHaveLength(1)
    expect(created[0].closeConnection).not.toHaveBeenCalled()
  })

  it('never retries a write (no duplicate rows) but drops the dead client for the next call', async () => {
    const service = new MilvusService(baseConfig())
    await service.ensureCollection()

    created[0].insert.mockRejectedValueOnce(unavailable())
    await expect(service.insertChunks([chunk('alpha')])).rejects.toThrow('UNAVAILABLE')

    // Exactly one insert attempt: replaying it could duplicate chunks.
    expect(created[0].insert).toHaveBeenCalledTimes(1)
    expect(created).toHaveLength(1)
    expect(created[0].closeConnection).toHaveBeenCalledTimes(1)

    // The following tool call reconnects instead of failing forever.
    const inserted = await service.insertChunks([chunk('beta')])
    expect(inserted).toBe(1)
    expect(created).toHaveLength(2)
    expect(created[1].insert).toHaveBeenCalledTimes(1)
  })
})
