import { jest } from '@jest/globals'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import * as path from 'node:path'
import { tmpdir } from 'node:os'

jest.unstable_mockModule('@zilliz/milvus2-sdk-node', () => ({
  MilvusClient: jest.fn(() => ({ connectPromise: Promise.resolve() })),
  DataType: { Int64: 5, FloatVector: 101, VarChar: 21, Int32: 4, SparseFloatVector: 104 },
  MetricType: { COSINE: 'COSINE', BM25: 'BM25' },
  FunctionType: { BM25: 'BM25' },
  RANKER_TYPE: { RRF: 'rrf' },
  ErrorCode: { SUCCESS: 'Success' },
}))

const { runDocIndex, getDocIndexStatus } = await import('../src/doc-indexer.js')
const { HashTracker } = await import('../src/merkle.js')
const { getConfig } = await import('../src/config.js')

const inserted: any[] = []
const deleted: string[] = []
function fakeMilvus(): any {
  return {
    ensureDocCollection: jest.fn(async () => {}),
    insertDocChunks: jest.fn(async (chunks: any[]) => { inserted.push(...chunks); return chunks.length }),
    deleteDocByFilePath: jest.fn(async (p: string) => { deleted.push(p); return 1 }),
  }
}

let tmp: string
beforeEach(async () => {
  inserted.length = 0; deleted.length = 0
  globalThis.fetch = jest.fn<any>().mockResolvedValue({
    ok: true, json: async () => ({ data: [{ embedding: [0.1, 0.2, 0.3] }] }),
  }) as any
  tmp = await mkdtemp(path.join(tmpdir(), 'doc-idx-'))
})
afterEach(async () => { await rm(tmp, { recursive: true, force: true }) })

async function write(rel: string, content: string) {
  const full = path.join(tmp, rel)
  await mkdir(path.dirname(full), { recursive: true })
  await writeFile(full, content, 'utf-8')
}

function cfg() {
  return {
    ...getConfig({}),
    indexRoot: tmp,
    adrRoot: 'docs/decisions',
    specRoot: 'docs/superpowers/specs',
    planRoot: 'docs/superpowers/plans',
    adrEnabled: false,
  } as any
}

describe('runDocIndex', () => {
  it('indexes only markdown files', async () => {
    await write('docs/a.md', '# A\n\ntext\n')
    await write('src/b.ts', 'export const b = 1\n')
    const tracker = new HashTracker(path.join(tmp, 'merkle.json'))
    const r = await runDocIndex(cfg(), fakeMilvus(), tracker)
    expect(r.filesIndexed).toBe(1)
    expect(inserted[0].filePath).toContain('docs/a.md')
  })

  it('excludes the ADR root, and the spec/plan roots when ADR is enabled', async () => {
    await write('docs/decisions/ADR-0001-x.md', '# D\n')
    await write('docs/superpowers/specs/2026-01-01-x-design.md', '# S\n')
    await write('docs/keep.md', '# K\n')
    const tracker = new HashTracker(path.join(tmp, 'merkle.json'))
    const r = await runDocIndex({ ...cfg(), adrEnabled: true }, fakeMilvus(), tracker)
    const paths = inserted.map(c => c.filePath)
    expect(paths.some(p => p.includes('decisions'))).toBe(false)
    expect(paths.some(p => p.includes('specs'))).toBe(false)
    expect(paths.some(p => p.includes('docs/keep.md'))).toBe(true)
  })

  it('removes rows for deleted documents', async () => {
    await write('docs/a.md', '# A\n')
    const tracker = new HashTracker(path.join(tmp, 'merkle.json'))
    await runDocIndex(cfg(), fakeMilvus(), tracker)
    await rm(path.join(tmp, 'docs', 'a.md'))
    const r = await runDocIndex(cfg(), fakeMilvus(), tracker)
    expect(r.filesRemoved).toBe(1)
    expect(deleted.some(p => p.includes('docs/a.md'))).toBe(true)
  })

  it('defers when the document corpus exceeds its own limits', async () => {
    await write('docs/a.md', '# A\n')
    const tracker = new HashTracker(path.join(tmp, 'merkle.json'))
    const r = await runDocIndex(cfg(), fakeMilvus(), tracker, { deferLargeWorkspace: { files: 0, bytes: 1 } })
    expect(r.deferred).toBe(true)
    expect(inserted).toHaveLength(0)
  })

  it('re-indexes every document in full mode without duplicating rows', async () => {
    await write('docs/a.md', '# A\n')
    const tracker = new HashTracker(path.join(tmp, 'merkle.json'))
    const milvus = fakeMilvus()
    await runDocIndex(cfg(), milvus, tracker)
    const r = await runDocIndex(cfg(), milvus, tracker, { mode: 'full' })
    expect(r.filesIndexed).toBe(1)
    expect(milvus.deleteDocByFilePath).toHaveBeenCalledWith(expect.stringContaining('docs/a.md'))
    expect(inserted).toHaveLength(2)
  })

  it('reports the document index status', async () => {
    const tracker = new HashTracker(path.join(tmp, 'merkle.json'))
    const s = await getDocIndexStatus(tracker)
    expect(s.totalFiles).toBe(0)
    expect(s.lastIndexed).toBeNull()
  })
})
