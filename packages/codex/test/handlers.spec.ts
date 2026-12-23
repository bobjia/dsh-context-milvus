import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { jest } from '@jest/globals'
import { milvusSdkMockExports } from './helpers/milvus-sdk-mock.js'

// handlers.ts imports the core barrel (runIndex, findCallers, ...), which
// loads the Milvus SDK at module load — stub it (see helper for why).
jest.unstable_mockModule('@zilliz/milvus2-sdk-node', milvusSdkMockExports)

const { silentLogger, getConfig, deriveDocTrackerPath } = await import('dsh-context-milvus-core')
const { handleSearchCode, handleIndexCode, handleIndexStatus,
        handleFindCallers, handleTraceCallChain, handleDocSearch } = await import('../src/handlers.js')
type HandlerServices = import('../src/handlers.js').HandlerServices

let root: string
const cwdBefore = process.cwd()
let homeBefore: string | undefined
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'ctx-h-'))
  homeBefore = process.env.HOME
  process.env.HOME = root
})
afterEach(async () => {
  process.chdir(cwdBefore)
  if (homeBefore === undefined) delete process.env.HOME
  else process.env.HOME = homeBefore
  await rm(root, { recursive: true, force: true })
})

async function seedDocTracker(workspace: string) {
  const trackerPath = deriveDocTrackerPath(workspace)
  await mkdir(path.dirname(trackerPath), { recursive: true })
  await writeFile(trackerPath, JSON.stringify({
    version: 1,
    records: [{
      filePath: path.join(workspace, 'docs/a.md'),
      hash: 'h', lastIndexed: Date.now(), chunkCount: 1,
    }],
  }), 'utf-8')
}

function makeServices(): HandlerServices {
  return {
    root,
    // A real PluginConfig: runIndex spreads config.ignorePatterns and reads
    // config.embedding, so a hand-rolled partial object is not enough.
    config: getConfig({ indexRoot: root, indexExtensions: '.ts' }),
    milvus: {
      ensureCollection: jest.fn(async () => {}),
      ensureDocCollection: jest.fn(async () => {}),
      search: jest.fn(async () => ([{
        filePath: path.join(root, 'a.ts'), content: 'code', score: 0.5,
        language: 'typescript', startLine: 1, endLine: 2, name: 'a', chunkType: 'function',
      }])),
    } as any,
    tracker: { getStats: () => ({ totalFiles: 1, totalChunks: 1 }),
               getLastIndexedTimestamp: () => Date.now(),
               computeDelta: () => ({ toIndex: [], toRemove: [], unchanged: [] }),
               load: async () => true, save: async () => {} } as any,
    importResolver: { save: async () => {}, removeFile: () => {} } as any,
  }
}

describe('handleSearchCode', () => {
  it('scopes the search to the workspace root by default', async () => {
    // The handler discovers the workspace from cwd, exactly like the MCP
    // server does when Codex launches it in the session directory.
    process.chdir(root)
    const services = makeServices()
    const out = await handleSearchCode(async () => services, silentLogger, { query: 'auth' })
    expect(services.milvus.search).toHaveBeenCalledWith('auth', 3, root)  // 默认 topK 由 5 收紧为 3（省 token）
    expect(out.root).toBe(root)
    expect(out.source).toBe('cwd')
    expect(out.results).toHaveLength(1)
  })

  it('默认按提纲返回（省 token），contentMode=full 时回原文', async () => {
    const services = makeServices()
    services.milvus.search = jest.fn(async () => ([{
      filePath: path.join(root, 'a.ts'),
      content: 'export function parseConfig() {\n  return 1\n}',
      score: 0.5, language: 'typescript', startLine: 1, endLine: 3,
      name: 'parseConfig', chunkType: 'function_declaration',
    }])) as any
    process.chdir(root)

    const outlined = await handleSearchCode(async () => services, silentLogger, { query: 'auth' })
    expect(outlined.results[0].content).toContain('[提纲]')
    expect(outlined.results[0].content).toContain('parseConfig')

    const full = await handleSearchCode(async () => services, silentLogger,
      { query: 'auth', contentMode: 'full' })
    expect(full.results[0].content).toContain('export function parseConfig()')
  })

  it('joins pathPrefix onto the workspace root', async () => {
    const services = makeServices()
    await handleSearchCode(async () => services, silentLogger,
      { query: 'auth', topK: 3, path: root, pathPrefix: 'src/api' })
    expect(services.milvus.search).toHaveBeenCalledWith('auth', 3, path.join(root, 'src/api'))
  })
})

describe('handleIndexStatus', () => {
  it('returns tracker stats', async () => {
    const services = makeServices()
    const out = await handleIndexStatus(async () => services, silentLogger, { path: root })
    expect(out.status.totalFiles).toBe(1)
    expect(out.root).toBe(root)
  })
})

describe('handleIndexCode', () => {
  it('runs an incremental index by default', async () => {
    const services = makeServices()
    const out = await handleIndexCode(async () => services, silentLogger, { path: root })
    expect(out.result.filesSkipped).toBeGreaterThanOrEqual(0)
  })
})

describe('handleFindCallers', () => {
  it('warns and degrades when the import map is not loaded', async () => {
    const services = makeServices()
    services.importResolver = { isLoaded: () => false, load: jest.fn(async () => {}) } as any
    services.milvus = {
      ensureCollection: jest.fn(async () => {}),
      search: jest.fn(),
      queryByReference: jest.fn(async () => ([{
        filePath: path.join(root, 'a.ts'), content: 'c', startLine: 1, endLine: 2,
        chunkType: 'function', name: 'caller',
      }])),
      queryByName: jest.fn(async () => []),
    } as any
    const out = await handleFindCallers(async () => services, silentLogger, { symbol: 'parseConfig' })
    expect(out.result.chunks).toHaveLength(1)
    expect(out.result.warning).toContain('import map')
  })

  it('loads an import map that appeared after service startup', async () => {
    const services = makeServices()
    const resolver = {
      loaded: false,
      isLoaded: jest.fn(() => resolver.loaded),
      load: jest.fn(async () => { resolver.loaded = true }),
      resolve: jest.fn(() => ({ target: path.join(root, 'src/b.ts'), exportedAs: 'parseConfig' })),
      getExports: jest.fn(() => []),
    }
    services.importResolver = resolver as any
    services.milvus = {
      ensureCollection: jest.fn(async () => {}),
      search: jest.fn(),
      queryByReference: jest.fn(async () => ([{
        filePath: path.join(root, 'src/a.ts'), content: 'c', startLine: 1, endLine: 2,
        chunkType: 'function', name: 'caller',
      }])),
      queryByName: jest.fn(async () => []),
    } as any

    const out = await handleFindCallers(async () => services, silentLogger, {
      symbol: 'parseConfig', sourceFile: 'src/b.ts', path: root,
    })

    expect(resolver.load).toHaveBeenCalledTimes(1)
    expect(out.result.warning).toBeUndefined()
    expect(out.result.chunks).toHaveLength(1)
  })
})

describe('handleTraceCallChain', () => {
  it('returns a chain payload', async () => {
    const services = makeServices()
    services.importResolver = { isLoaded: () => false, load: jest.fn(async () => {}) } as any
    services.milvus = {
      ensureCollection: jest.fn(async () => {}),
      search: jest.fn(),
      queryByReference: jest.fn(async () => []),
      queryByName: jest.fn(async () => []),
    } as any
    const out = await handleTraceCallChain(async () => services, silentLogger, { entry: 'run' })
    // core's traceChain always seeds a depth-0 node for the entry symbol, even
    // when nothing references it; only its callers list stays empty.
    expect(out.result.chain).toEqual([
      { depth: 0, symbol: 'run', filePath: '', startLine: 0, endLine: 0, callers: [] },
    ])
  })
})

describe('handleDocSearch', () => {
  it('scopes the doc search to the workspace root', async () => {
    process.chdir(root)
    const services = makeServices()
    await seedDocTracker(root)
    services.milvus.ensureDocCollection = jest.fn(async () => {})
    services.milvus.searchDocs = jest.fn(async () => ([{
      filePath: path.join(root, 'docs/a.md'), title: 'T', section: 'S',
      content: 'c', score: 0.5, startLine: 1, endLine: 2,
    }]))
    const out = await handleDocSearch(async () => services, silentLogger, { query: 'q' })
    expect(services.milvus.searchDocs).toHaveBeenCalledWith('q', 3, root)  // 默认 topK 由 5 收紧为 3（省 token）
    expect(out.results).toHaveLength(1)
  })

  it('joins pathPrefix under the workspace root', async () => {
    const services = makeServices()
    await seedDocTracker(root)
    services.milvus.searchDocs = jest.fn(async () => [])
    await handleDocSearch(async () => services, silentLogger,
      { query: 'q', topK: 3, path: root, pathPrefix: 'docs' })
    expect(services.milvus.searchDocs).toHaveBeenCalledWith('q', 3, path.join(root, 'docs'))
  })

  it('returns the guidance message when the doc tracker is empty', async () => {
    const services = makeServices()
    services.milvus.searchDocs = jest.fn(async () => [])
    const out = await handleDocSearch(async () => services, silentLogger, { query: 'q', path: root })
    expect(out.results).toEqual([])
    expect(out.message).toContain('index_code')
    expect(services.milvus.searchDocs).not.toHaveBeenCalled()
  })

  it('reports when document indexing is disabled', async () => {
    const services = makeServices()
    services.config = { ...services.config, docEnabled: false }
    services.milvus.searchDocs = jest.fn(async () => [])
    const out = await handleDocSearch(async () => services, silentLogger, { query: 'q', path: root })
    expect(out.results).toEqual([])
    expect(out.message).toContain('文档索引已关闭')
    expect(services.milvus.searchDocs).not.toHaveBeenCalled()
  })

  it('turns a missing collection error into the guidance message', async () => {
    const services = makeServices()
    await seedDocTracker(root)
    services.milvus.searchDocs = jest.fn(async () => {
      throw new Error('collection not found: doc_embeddings')
    })
    const out = await handleDocSearch(async () => services, silentLogger, { query: 'q', path: root })
    expect(out.results).toEqual([])
    expect(out.message).toContain('index_code')
  })
})
