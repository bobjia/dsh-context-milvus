import { jest } from '@jest/globals'

const mockRegister = jest.fn(() => jest.fn())

jest.unstable_mockModule('@deepseek-ai/dsh-tools', () => ({
  defineTool: (opts: any) => opts,
}))

jest.unstable_mockModule('@zilliz/milvus2-sdk-node', () => ({
  MilvusClient: jest.fn(() => ({})),
  DataType: { Int64: 5, FloatVector: 101, VarChar: 21, Int32: 4, SparseFloatVector: 104 },
  MetricType: { COSINE: 'COSINE', BM25: 'BM25' },
  FunctionType: { BM25: 'BM25' },
  RANKER_TYPE: { RRF: 'rrf' },
  ErrorCode: { SUCCESS: 'Success' },
}))

const { registerTools } = await import('../src/plugins/dsh-context-milvus/tools.js')

describe('find_callers / trace_call_chain import-map handling', () => {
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
      telemetryEnabled: false,
    }
    milvus = {
      ensureCollection: jest.fn(async () => {}),
      queryByReference: jest.fn(async () => []),
      queryByName: jest.fn(async () => []),
    }
  })

  function register(resolver?: any) {
    mockRegister.mockClear()
    registerTools(
      ctx,
      () => config,
      () => milvus,
      () => ({}) as any,
      resolver ? () => resolver : undefined,
    )
  }

  function toolDef(name: string) {
    const def = mockRegister.mock.calls.find((c: any) => c[0].name === name)?.[0]
    expect(def).toBeDefined()
    return def
  }

  it('declares warning in the find_callers output schema', () => {
    register()
    expect(toolDef('find_callers').output.schema.properties.warning).toEqual({ type: 'string' })
  })

  it('loads an import map that appeared after plugin startup', async () => {
    const resolver = {
      loaded: false,
      isLoaded: jest.fn(() => resolver.loaded),
      load: jest.fn(async () => { resolver.loaded = true }),
      resolve: jest.fn(() => ({ target: '/tmp/ws/src/b.ts', exportedAs: 'foo' })),
      getExports: jest.fn(() => []),
    }
    milvus.queryByReference.mockResolvedValue([{
      filePath: '/tmp/ws/src/a.ts', content: 'foo()', startLine: 1, endLine: 2,
      chunkType: 'function_declaration', name: 'caller',
    }])
    register(resolver)

    const out = await toolDef('find_callers').execute({
      symbol: 'foo',
      sourceFile: '/tmp/ws/src/b.ts',
    })

    expect(resolver.load).toHaveBeenCalledTimes(1)
    expect(out.warning).toBeUndefined()
    expect(out.chunks).toHaveLength(1)
  })

  it('lazy-loads the import map for trace_call_chain too', async () => {
    const resolver = {
      loaded: false,
      isLoaded: jest.fn(() => resolver.loaded),
      load: jest.fn(async () => { resolver.loaded = true }),
      resolve: jest.fn(() => null),
      getExports: jest.fn(() => []),
    }
    milvus.queryByName.mockResolvedValue([{
      filePath: '/tmp/ws/src/a.ts', content: 'foo()', startLine: 1, endLine: 2,
      chunkType: 'function_declaration', name: 'foo', references: ['bar'],
    }])
    register(resolver)

    const out = await toolDef('trace_call_chain').execute({
      entry: 'foo',
      direction: 'forward',
    })

    expect(resolver.load).toHaveBeenCalledTimes(1)
    expect(out.chain[0].callers).toEqual(['bar'])
  })
})
