/**
 * Markdown document indexing pipeline.
 *
 * Mirrors adr-indexer.ts (scan → hash → Merkle delta → delete → chunk → embed
 * → insert → save) with two additions for a corpus an order of magnitude
 * larger than specs: periodic checkpoints and its own large-corpus deferral.
 */
import { readFile, readdir, stat } from 'node:fs/promises'
import * as path from 'node:path'
import { HashTracker } from './merkle.js'
import { EmbeddingClient } from './embedding.js'
import { chunkMarkdown } from './text-chunker.js'
import { DEFAULT_IGNORE_PATTERNS, type PluginConfig } from './config.js'
import { IgnoreMatcher } from './ignore-matcher.js'
import { DEFAULT_CHECKPOINT_EVERY } from './indexer.js'
import type { MilvusService } from './milvus-service.js'
import type { Logger } from './logger.js'
import type { DocIndexStatus, LargeWorkspaceLimits } from './types.js'

/** Document corpus thresholds — separate from the code-index limits. */
export const LARGE_DOC_FILE_LIMIT = 2000
export const LARGE_DOC_BYTE_LIMIT = 8 * 1024 * 1024

export interface DocIndexResult {
  filesIndexed: number
  chunksIndexed: number
  filesRemoved: number
  chunksRemoved: number
  filesSkipped: number
  durationMs: number
  deferred?: boolean
  workspaceFiles?: number
  workspaceBytes?: number
  pendingFiles?: number
  pendingBytes?: number
}

export interface DocCorpusScan {
  files: Map<string, string>
  sizes: Map<string, number>
  totalBytes: number
  fileCount: number
}

function exceedsLargeDocCorpus(
  fileCount: number,
  totalBytes: number,
  limits?: LargeWorkspaceLimits,
): boolean {
  const fileLimit = limits?.files ?? LARGE_DOC_FILE_LIMIT
  const byteLimit = limits?.bytes ?? LARGE_DOC_BYTE_LIMIT
  return fileCount > fileLimit || totalBytes > byteLimit
}

async function findIgnoreFiles(codebasePath: string): Promise<string[]> {
  let entries: string[]
  try {
    entries = await readdir(codebasePath)
  } catch {
    return []
  }
  const ignoreFiles: string[] = []
  for (const entry of entries) {
    if (entry.startsWith('.') && entry.endsWith('ignore')) {
      ignoreFiles.push(path.join(codebasePath, entry))
    }
  }
  return ignoreFiles
}

async function readIgnoreFile(filePath: string): Promise<string[]> {
  try {
    const content = await readFile(filePath, 'utf-8')
    return content
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#'))
  } catch {
    return []
  }
}

async function loadGlobalIgnoreFile(): Promise<string[]> {
  try {
    const homeDir = process.env.HOME || process.env.USERPROFILE || ''
    if (!homeDir) return []
    return await readIgnoreFile(path.join(homeDir, '.context', '.contextignore'))
  } catch {
    return []
  }
}

async function buildIgnoreMatcher(config: PluginConfig): Promise<IgnoreMatcher> {
  const matcher = new IgnoreMatcher([
    ...DEFAULT_IGNORE_PATTERNS,
    ...(config.ignorePatterns ?? []),
  ])
  for (const ignoreFile of await findIgnoreFiles(config.indexRoot)) {
    matcher.addPatterns(await readIgnoreFile(ignoreFile))
  }
  matcher.addPatterns(await loadGlobalIgnoreFile())
  return matcher
}

function excludedDocumentRoots(config: PluginConfig): string[] {
  const roots: string[] = []
  if (config.adrRoot) roots.push(path.resolve(config.indexRoot, config.adrRoot))
  if (config.adrEnabled) {
    if (config.specRoot) roots.push(path.resolve(config.indexRoot, config.specRoot))
    if (config.planRoot) roots.push(path.resolve(config.indexRoot, config.planRoot))
  }
  return roots
}

function isUnderExcluded(candidate: string, excluded: string[]): boolean {
  const resolved = path.resolve(candidate)
  return excluded.some((root) => resolved === root || resolved.startsWith(root + path.sep))
}

/** Walk the workspace for `.md` files using the same ignore layers as code indexing. */
export async function scanDocFiles(config: PluginConfig): Promise<DocCorpusScan> {
  const ignoreMatcher = await buildIgnoreMatcher(config)
  const excluded = excludedDocumentRoots(config)
  const files = new Map<string, string>()
  const sizes = new Map<string, number>()
  let totalBytes = 0

  async function walk(dir: string): Promise<void> {
    let entries: string[]
    try {
      entries = await readdir(dir)
    } catch {
      return
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry)
      if (isUnderExcluded(fullPath, excluded)) continue
      let stats: any
      try {
        stats = await stat(fullPath)
      } catch {
        continue
      }
      const relativePath = path.relative(config.indexRoot, fullPath)
      if (ignoreMatcher.ignores(relativePath, stats.isDirectory())) continue

      if (stats.isDirectory()) {
        await walk(fullPath)
      } else if (stats.isFile() && path.extname(fullPath).toLowerCase() === '.md') {
        try {
          const content = await readFile(fullPath, 'utf-8')
          files.set(fullPath, HashTracker.hashContent(content))
          const bytes = Buffer.byteLength(content, 'utf-8')
          sizes.set(fullPath, bytes)
          totalBytes += bytes
        } catch {
          // Skip unreadable files
        }
      }
    }
  }

  await walk(config.indexRoot)
  return { files, sizes, totalBytes, fileCount: files.size }
}

function sectionFromTitle(title: string): string {
  const parts = title.split(' > ')
  return parts[parts.length - 1] || title
}

/** Run the Markdown document indexing pipeline. */
export async function runDocIndex(
  config: PluginConfig,
  milvus: MilvusService,
  tracker: HashTracker,
  options?: {
    mode?: 'full' | 'incremental'
    progress?: (msg: string) => void
    logger?: Logger
    deferLargeWorkspace?: boolean | LargeWorkspaceLimits
    checkpointEvery?: number
  },
): Promise<DocIndexResult> {
  const mode = options?.mode ?? 'incremental'
  const log = options?.logger
  const progress = options?.progress ?? ((msg: string) => { if (log) log.info(msg) })
  const startTime = Date.now()

  if (config.docEnabled === false) {
    return {
      filesIndexed: 0, chunksIndexed: 0, filesRemoved: 0, chunksRemoved: 0,
      filesSkipped: 0, durationMs: 0,
    }
  }

  progress('扫描 Markdown 文档...')
  const scan = await scanDocFiles(config)
  const currentFiles = scan.files

  const computed = tracker.computeDelta(currentFiles)
  let delta: { toIndex: string[]; toRemove: string[]; unchanged: string[] }
  if (mode === 'full') {
    delta = { toIndex: Array.from(currentFiles.keys()), toRemove: computed.toRemove, unchanged: [] }
  } else {
    delta = computed
  }

  const defer = options?.deferLargeWorkspace
  if (defer) {
    const limits = typeof defer === 'object' ? defer : undefined
    const pending = delta.toIndex
    let pendingBytes = 0
    for (const filePath of pending) pendingBytes += scan.sizes.get(filePath) ?? 0
    if (exceedsLargeDocCorpus(pending.length, pendingBytes, limits)) {
      return {
        filesIndexed: 0,
        chunksIndexed: 0,
        filesRemoved: 0,
        chunksRemoved: 0,
        filesSkipped: pending.length,
        durationMs: Date.now() - startTime,
        deferred: true,
        workspaceFiles: scan.fileCount,
        workspaceBytes: scan.totalBytes,
        pendingFiles: pending.length,
        pendingBytes,
      }
    }
  }

  progress('检查 Milvus 文档集合...')
  await milvus.ensureDocCollection()

  let chunksRemoved = 0
  if (delta.toRemove.length > 0) {
    progress(`移除已删除文档: ${delta.toRemove.length} 个...`)
    for (const filePath of delta.toRemove) {
      chunksRemoved += await milvus.deleteDocByFilePath(filePath)
    }
    tracker.removeRecords(delta.toRemove)
  }

  const embeddingClient = new EmbeddingClient(config.embedding)
  const checkpointEvery = options?.checkpointEvery ?? DEFAULT_CHECKPOINT_EVERY
  let filesIndexed = 0
  let chunksIndexed = 0

  if (delta.toIndex.length > 0) {
    progress(`索引 ${delta.toIndex.length} 个文档...`)
    for (const filePath of delta.toIndex) {
      try {
        const content = await readFile(filePath, 'utf-8')
        const hash = currentFiles.get(filePath) ?? HashTracker.hashContent(content)
        const chunks = chunkMarkdown(filePath, content)

        // Replace semantics: drop this file's previous rows before inserting.
        await milvus.deleteDocByFilePath(filePath)

        if (chunks.length === 0) {
          tracker.updateRecord(filePath, hash, 0)
          continue
        }

        const texts = chunks.map((c) => c.content)
        const vectors = await embeddingClient.embed(texts)
        if (vectors.length !== chunks.length) {
          throw new Error(
            `Embedding mismatch: got ${vectors.length} vectors for ${chunks.length} chunks`,
          )
        }

        const chunksWithVectors = chunks.map((chunk, i) => ({
          filePath: chunk.filePath,
          content: chunk.content,
          startLine: chunk.startLine,
          endLine: chunk.endLine,
          title: chunk.name,
          section: sectionFromTitle(chunk.name),
          vector: vectors[i],
        }))
        const inserted = await milvus.insertDocChunks(chunksWithVectors)
        tracker.updateRecord(filePath, hash, inserted)
        filesIndexed++
        chunksIndexed += inserted

        if (checkpointEvery > 0 && filesIndexed % checkpointEvery === 0) {
          await tracker.save()
        }
      } catch (err) {
        progress(`  失败: ${path.basename(filePath)} — ${(err as Error).message}`)
      }
    }
  }

  await tracker.save()

  return {
    filesIndexed,
    chunksIndexed,
    filesRemoved: delta.toRemove.length,
    chunksRemoved,
    filesSkipped: delta.unchanged.length,
    durationMs: Date.now() - startTime,
  }
}

/** Get current document index status. */
export async function getDocIndexStatus(tracker: HashTracker): Promise<DocIndexStatus> {
  const stats = tracker.getStats()
  const lastIndexedTs = tracker.getLastIndexedTimestamp()
  return {
    totalFiles: stats.totalFiles,
    totalChunks: stats.totalChunks,
    lastIndexed: lastIndexedTs ? new Date(lastIndexedTs).toISOString() : null,
  }
}
