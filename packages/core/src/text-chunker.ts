/**
 * Structure-aware chunkers for text formats without a tree-sitter grammar.
 *
 * All chunkers share a hard 60,000-byte cap per chunk (Milvus VarChar(65535)
 * rejects longer values); oversized chunks are split further, never truncated.
 */
import type { CodeChunk } from './types.js'

export const MAX_CHUNK_BYTES = 60000

/** Byte length of a string in UTF-8. */
function byteLength(value: string): number {
  return Buffer.byteLength(value, 'utf-8')
}

/** Split one line into pieces that each fit under `maxBytes` (code-point safe). */
function hardSplitLine(line: string, maxBytes: number): string[] {
  const pieces: string[] = []
  let current = ''
  let currentBytes = 0
  for (const ch of line) {
    const chBytes = byteLength(ch)
    if (currentBytes + chBytes > maxBytes && current.length > 0) {
      pieces.push(current)
      current = ''
      currentBytes = 0
    }
    current += ch
    currentBytes += chBytes
  }
  if (current.length > 0) pieces.push(current)
  return pieces
}

interface LineSegment {
  text: string
  lineNo: number
}

/**
 * Split chunks whose UTF-8 content exceeds MAX_CHUNK_BYTES into line windows
 * (adjacent windows overlap 10 lines). A single oversized line is hard-split by
 * bytes instead of being truncated. Shared by all structured chunkers.
 */
export function splitOversizedChunks(chunks: CodeChunk[]): CodeChunk[] {
  const result: CodeChunk[] = []

  for (const chunk of chunks) {
    if (byteLength(chunk.content) <= MAX_CHUNK_BYTES) {
      result.push(chunk)
      continue
    }

    const segments: LineSegment[] = []
    const lines = chunk.content.split('\n')
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      const lineNo = chunk.startLine + i
      if (byteLength(line) <= MAX_CHUNK_BYTES) {
        segments.push({ text: line, lineNo })
      } else {
        for (const piece of hardSplitLine(line, MAX_CHUNK_BYTES)) {
          segments.push({ text: piece, lineNo })
        }
      }
    }

    const overlap = 10
    let start = 0
    let emitted = 0
    while (start < segments.length) {
      // A window never starts on blank-only lines (from overlap or padding).
      while (start < segments.length && segments[start].text.trim() === '') start++
      if (start >= segments.length) break

      let end = start
      let bytes = 0
      while (end < segments.length) {
        const segBytes = byteLength(segments[end].text)
        const added = (end === start ? 0 : 1) + segBytes
        if (bytes + added > MAX_CHUNK_BYTES) break
        bytes += added
        end++
      }
      if (end === start) end = start + 1

      let trimmedEnd = end
      while (trimmedEnd > start + 1 && segments[trimmedEnd - 1].text.trim() === '') {
        trimmedEnd--
      }
      const slice = segments.slice(start, trimmedEnd)
      const content = slice.map((s) => s.text).join('\n')
      if (content.trim().length > 0) {
        emitted++
        result.push({
          ...chunk,
          content,
          startLine: slice[0].lineNo,
          endLine: slice[slice.length - 1].lineNo,
          name: emitted === 1 ? chunk.name : `${chunk.name}#${emitted}`,
        })
      }

      if (end >= segments.length) break
      const next = end - overlap
      start = next > start ? next : start + 1
    }
  }

  return result
}

// ── SQL ────────────────────────────────────────────────────────────────

interface RawChunk {
  content: string
  startLine: number
  endLine: number
}

/** Strip leading line/block comments so the statement keyword can be matched. */
function stripLeadingSqlComments(statement: string): string {
  let s = statement.trimStart()
  for (;;) {
    if (s.startsWith('--')) {
      const nl = s.indexOf('\n')
      if (nl < 0) return ''
      s = s.slice(nl + 1).trimStart()
      continue
    }
    if (s.startsWith('/*')) {
      const end = s.indexOf('*/')
      if (end < 0) return ''
      s = s.slice(end + 2).trimStart()
      continue
    }
    return s
  }
}

function cleanSqlIdentifier(raw: string): string {
  return raw
    .replace(/[`"\[\]]/g, '')
    .replace(/\(+$/, '')
}

/** Derive a chunk name from the primary object of a SQL statement. */
function sqlName(statement: string): string {
  const code = stripLeadingSqlComments(statement).trim()
  const identifier = '[`"\\[\\]A-Za-z0-9_$.]+'
  const patterns = [
    new RegExp(`^CREATE\\s+(?:OR\\s+REPLACE\\s+)?(?:TEMP(?:ORARY)?\\s+)?TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(${identifier})`, 'i'),
    new RegExp(`^ALTER\\s+TABLE\\s+(?:ONLY\\s+)?(${identifier})`, 'i'),
    new RegExp(`^INSERT\\s+(?:IGNORE\\s+)?INTO\\s+(${identifier})`, 'i'),
    new RegExp(`^UPDATE\\s+(?:IGNORE\\s+)?(${identifier})`, 'i'),
    new RegExp(`^DELETE\\s+FROM\\s+(${identifier})`, 'i'),
    new RegExp(`^DROP\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(${identifier})`, 'i'),
    new RegExp(`^CREATE\\s+(?:UNIQUE\\s+)?INDEX\\s+(?:CONCURRENTLY\\s+)?(?:IF\\s+NOT\\s+EXISTS\\s+)?(${identifier})`, 'i'),
  ]
  for (const re of patterns) {
    const match = code.match(re)
    if (match) return cleanSqlIdentifier(match[1])
  }
  if (/^SELECT\b/i.test(code)) return 'select'
  return code.slice(0, 40).replace(/[^A-Za-z0-9_]/g, '_')
}

/**
 * Scan SQL text into statements. Semicolons inside single-quoted strings,
 * double-quoted identifiers, `--` comments and block comments do not end a
 * statement. Continuous comment lines preceding a statement stay attached.
 */
function scanSqlStatements(content: string): RawChunk[] {
  const statements: RawChunk[] = []

  let buf = ''
  let hasCode = false
  let startLine: number | null = null
  let endLine = 1
  let line = 1
  let inSingle = false
  let inDouble = false
  let inBlock = false
  let inLineComment = false

  const finish = () => {
    if (hasCode) {
      const text = buf.trim()
      if (text.length > 0) {
        statements.push({ content: text, startLine: startLine ?? endLine, endLine })
      }
    }
    buf = ''
    hasCode = false
    startLine = null
  }

  for (let i = 0; i < content.length; i++) {
    const ch = content[i]
    const next = content[i + 1]

    if (inLineComment) {
      buf += ch
      if (ch === '\n') {
        inLineComment = false
        line++
      }
      continue
    }

    if (inBlock) {
      if (ch === '*' && next === '/') {
        buf += '*/'
        i++
        endLine = line
        inBlock = false
        continue
      }
      buf += ch
      if (ch === '\n') line++
      else if (!/\s/.test(ch)) endLine = line
      continue
    }

    if (inSingle) {
      buf += ch
      if (ch === '\n') {
        line++
        continue
      }
      endLine = line
      if (ch === "'") {
        if (next === "'") {
          buf += "'"
          i++
        } else {
          inSingle = false
        }
      }
      continue
    }

    if (inDouble) {
      buf += ch
      if (ch === '\n') {
        line++
        continue
      }
      endLine = line
      if (ch === '"') {
        if (next === '"') {
          buf += '"'
          i++
        } else {
          inDouble = false
        }
      }
      continue
    }

    // Outside strings and comments.
    if (ch === '-' && next === '-') {
      if (startLine === null) startLine = line
      buf += '--'
      i++
      endLine = line
      inLineComment = true
      continue
    }
    if (ch === '/' && next === '*') {
      if (startLine === null) startLine = line
      buf += '/*'
      i++
      endLine = line
      inBlock = true
      continue
    }
    if (ch === "'") {
      hasCode = true
      if (startLine === null) startLine = line
      endLine = line
      inSingle = true
      buf += ch
      continue
    }
    if (ch === '"') {
      hasCode = true
      if (startLine === null) startLine = line
      endLine = line
      inDouble = true
      buf += ch
      continue
    }
    if (ch === ';') {
      hasCode = true
      if (startLine === null) startLine = line
      endLine = line
      buf += ch
      finish()
      continue
    }
    if (ch === '\n') {
      line++
      buf += ch
      continue
    }
    if (/\s/.test(ch)) {
      buf += ch
      continue
    }

    hasCode = true
    if (startLine === null) startLine = line
    endLine = line
    buf += ch
  }

  // A trailing statement without a closing semicolon still counts, unless the
  // buffer held only comments (hasCode stays false for comments).
  if (hasCode) finish()

  return statements
}

function splitLongSqlStatement(stmt: RawChunk, baseName: string): Array<RawChunk & { name: string }> {
  const lines = stmt.content.split('\n')
  if (lines.length <= 120) {
    return [{ ...stmt, name: baseName }]
  }
  const window = 80
  const step = 60 // 20-line overlap
  const out: Array<RawChunk & { name: string }> = []
  for (let start = 0; start < lines.length; start += step) {
    const slice = lines.slice(start, start + window)
    if (slice.length === 0) break
    const index = out.length
    out.push({
      content: slice.join('\n'),
      startLine: stmt.startLine + start,
      endLine: stmt.startLine + start + slice.length - 1,
      name: index === 0 ? baseName : `${baseName}#${index + 1}`,
    })
    if (start + window >= lines.length) break
  }
  return out
}

/** Split SQL text into one chunk per statement. */
export function chunkSql(filePath: string, content: string): CodeChunk[] {
  const chunks: CodeChunk[] = []
  for (const statement of scanSqlStatements(content)) {
    const baseName = sqlName(statement.content)
    for (const part of splitLongSqlStatement(statement, baseName)) {
      chunks.push({
        filePath,
        content: part.content,
        startLine: part.startLine,
        endLine: part.endLine,
        language: 'sql',
        chunkType: 'sql_statement',
        name: part.name,
      })
    }
  }
  return splitOversizedChunks(chunks)
}
