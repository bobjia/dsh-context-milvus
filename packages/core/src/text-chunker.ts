/**
 * Structure-aware chunkers for text formats without a tree-sitter grammar.
 *
 * All chunkers share a hard 60,000-byte cap per chunk (Milvus VarChar(65535)
 * rejects longer values); oversized chunks are split further, never truncated.
 */
import * as path from 'node:path'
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


// ── XML ────────────────────────────────────────────────────────────────

type XmlTokenKind = 'open' | 'self' | 'close' | 'comment' | 'cdata' | 'pi' | 'decl'

interface XmlToken {
  kind: XmlTokenKind
  name: string
  attrs: Record<string, string>
  start: number
  end: number
  raw: string
}

/** Wrapper elements whose children are the real per-item chunks (pom.xml). */
const XML_CONTAINER_TAGS = new Set([
  'dependencies', 'dependencyManagement', 'plugins', 'pluginManagement',
  'build', 'profiles', 'configuration', 'repositories', 'servers', 'exclusions',
])

/** Find the closing `>` of a tag, ignoring `>` inside quoted attribute values. */
function findXmlTagEnd(content: string, start: number): number {
  let quote: string | null = null
  for (let i = start + 1; i < content.length; i++) {
    const ch = content[i]
    if (quote) {
      if (ch === quote) quote = null
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '>') {
      return i
    }
  }
  return -1
}

function parseXmlAttrs(rawTag: string, tagName: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  const body = rawTag.slice(1 + tagName.length, rawTag.length - 1)
  const re = /([A-Za-z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g
  let match: RegExpExecArray | null
  while ((match = re.exec(body)) !== null) {
    attrs[match[1]] = match[2] ?? match[3] ?? ''
  }
  return attrs
}

function tokenizeXml(content: string): XmlToken[] {
  const tokens: XmlToken[] = []
  let pos = 0
  while (pos < content.length) {
    const lt = content.indexOf('<', pos)
    if (lt < 0) break

    if (content.startsWith('<!--', lt)) {
      const close = content.indexOf('-->', lt + 4)
      const end = close < 0 ? content.length : close + 3
      tokens.push({ kind: 'comment', name: '', attrs: {}, start: lt, end, raw: content.slice(lt, end) })
      pos = end
      continue
    }
    if (content.startsWith('<![CDATA[', lt)) {
      const close = content.indexOf(']]>', lt + 9)
      const end = close < 0 ? content.length : close + 3
      tokens.push({ kind: 'cdata', name: '', attrs: {}, start: lt, end, raw: content.slice(lt, end) })
      pos = end
      continue
    }
    if (content.startsWith('<?', lt)) {
      const close = content.indexOf('?>', lt + 2)
      const end = close < 0 ? content.length : close + 2
      tokens.push({ kind: 'pi', name: '', attrs: {}, start: lt, end, raw: content.slice(lt, end) })
      pos = end
      continue
    }
    if (content.startsWith('<!', lt)) {
      const gt = findXmlTagEnd(content, lt)
      const end = gt < 0 ? content.length : gt + 1
      tokens.push({ kind: 'decl', name: '', attrs: {}, start: lt, end, raw: content.slice(lt, end) })
      pos = end
      continue
    }

    const gt = findXmlTagEnd(content, lt)
    if (gt < 0) break
    const raw = content.slice(lt, gt + 1)
    const end = gt + 1

    if (raw.startsWith('</')) {
      const m = raw.match(/^<\/\s*([A-Za-z_][\w:.-]*)/)
      tokens.push({ kind: 'close', name: m?.[1] ?? '', attrs: {}, start: lt, end, raw })
    } else {
      const m = raw.match(/^<([A-Za-z_][\w:.-]*)/)
      if (!m) {
        pos = end
        continue
      }
      const name = m[1]
      const selfClosing = /\/\s*>$/.test(raw)
      tokens.push({
        kind: selfClosing ? 'self' : 'open',
        name,
        attrs: parseXmlAttrs(raw, name),
        start: lt,
        end,
        raw,
      })
    }
    pos = end
  }
  return tokens
}

interface XmlChild {
  open: number
  close: number
}

function directXmlChildren(tokens: XmlToken[], matchClose: Map<number, number>, openIdx: number, closeIdx: number): XmlChild[] {
  const children: XmlChild[] = []
  for (let i = openIdx + 1; i < closeIdx; i++) {
    const tok = tokens[i]
    if (tok.kind === 'self') {
      children.push({ open: i, close: i })
    } else if (tok.kind === 'open') {
      const close = matchClose.get(i)
      if (close === undefined || close > closeIdx) continue
      children.push({ open: i, close })
      i = close
    }
  }
  return children
}

function expandXmlChildren(tokens: XmlToken[], matchClose: Map<number, number>, children: XmlChild[]): XmlChild[] {
  const out: XmlChild[] = []
  for (const child of children) {
    const tok = tokens[child.open]
    if (
      Boolean(tok.attrs.id) === false &&
      XML_CONTAINER_TAGS.has(tok.name) &&
      child.open !== child.close
    ) {
      const inner = directXmlChildren(tokens, matchClose, child.open, child.close)
      if (inner.length > 0) {
        out.push(...expandXmlChildren(tokens, matchClose, inner))
        continue
      }
    }
    out.push(child)
  }
  return out
}

function xmlElementName(tag: string, attrs: Record<string, string>, raw: string): string {
  if (attrs.id) return attrs.id
  const openEnd = raw.indexOf('>')
  const closeStart = raw.lastIndexOf('</')
  const inner = raw.slice(openEnd + 1, closeStart > openEnd ? closeStart : raw.length)
  const child = inner.match(/<([A-Za-z_][\w:.-]*)\b[^>]*>([\s\S]*?)<\/\1>/)
  if (child) {
    const text = child[2].replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40)
    if (text) return `${child[1]}:${text}`
  }
  return tag
}

function lineLookup(content: string): (offset: number) => number {
  const starts = [0]
  for (let i = 0; i < content.length; i++) {
    if (content[i] === '\n') starts.push(i + 1)
  }
  return (offset: number) => {
    let lo = 0
    let hi = starts.length - 1
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2)
      if (starts[mid] <= offset) lo = mid
      else hi = mid - 1
    }
    return lo + 1
  }
}

/** Split an XML file into one chunk per direct child element of the root. */
export function chunkXml(filePath: string, content: string): CodeChunk[] {
  const tokens = tokenizeXml(content)
  const rootIdx = tokens.findIndex((t) => t.kind === 'open' || t.kind === 'self')
  if (rootIdx < 0) return []

  const rootTok = tokens[rootIdx]
  const matchClose = new Map<number, number>()
  const stack: number[] = []
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]
    if (tok.kind === 'open') stack.push(i)
    else if (tok.kind === 'close' && stack.length > 0) {
      const openIdx = stack.pop()!
      matchClose.set(openIdx, i)
    }
  }

  const lineAt = lineLookup(content)
  const namespace = rootTok.attrs.namespace
  const namespaceLine = namespace ? `namespace: ${namespace}\n` : ''
  const rawChunks: CodeChunk[] = []

  const rootClose = matchClose.get(rootIdx)
  let children: XmlChild[] = []
  if (rootTok.kind === 'open' && rootClose !== undefined) {
    children = expandXmlChildren(
      tokens,
      matchClose,
      directXmlChildren(tokens, matchClose, rootIdx, rootClose),
    )
  }

  if (children.length === 0) {
    const stem = path.basename(filePath, path.extname(filePath))
    const contentText = content.trim()
    if (!contentText) return []
    rawChunks.push({
      filePath,
      content: namespaceLine + contentText,
      startLine: 1,
      endLine: lineAt(content.length),
      language: 'xml',
      chunkType: rootTok.name,
      name: stem,
    })
  } else {
    for (const child of children) {
      const openTok = tokens[child.open]
      const closeTok = tokens[child.close]
      const raw = content.slice(openTok.start, closeTok.end)
      if (!raw.trim()) continue
      rawChunks.push({
        filePath,
        content: namespaceLine + raw,
        startLine: lineAt(openTok.start),
        endLine: lineAt(Math.max(openTok.start, closeTok.end - 1)),
        language: 'xml',
        chunkType: openTok.name,
        name: xmlElementName(openTok.name, openTok.attrs, raw),
      })
    }
  }

  return splitOversizedChunks(rawChunks)
}


// ── YAML ───────────────────────────────────────────────────────────────

const YAML_TOP_KEY_RE = /^([A-Za-z_][\w.-]*):/
const YAML_SECOND_KEY_RE = /^ {2}([A-Za-z_][\w.-]*):/

function trimBlankRange(lines: string[], start: number, end: number): { first: number; last: number } | null {
  let first = start
  let last = end - 1
  while (first < end && lines[first].trim() === '') first++
  while (last >= first && lines[last].trim() === '') last--
  if (first > last) return null
  return { first, last }
}

/** Split a YAML file into chunks per top-level key (long blocks subdivide at indent-2 keys). */
export function chunkYaml(filePath: string, content: string): CodeChunk[] {
  const lines = content.split('\n')
  const stem = path.basename(filePath, path.extname(filePath))
  const chunks: CodeChunk[] = []

  const docs: Array<{ start: number; end: number }> = []
  let docStart = 0
  for (let i = 0; i < lines.length; i++) {
    if (/^---\s*$/.test(lines[i])) {
      if (i > docStart) docs.push({ start: docStart, end: i })
      docStart = i + 1
    }
  }
  if (docStart < lines.length) docs.push({ start: docStart, end: lines.length })

  for (const doc of docs) {
    const range = trimBlankRange(lines, doc.start, doc.end)
    if (!range) continue

    const topKeys: Array<{ idx: number; key: string }> = []
    for (let i = range.first; i <= range.last; i++) {
      const match = lines[i].match(YAML_TOP_KEY_RE)
      if (match) topKeys.push({ idx: i, key: match[1] })
    }

    if (topKeys.length === 0) {
      chunks.push({
        filePath,
        content: lines.slice(range.first, range.last + 1).join('\n'),
        startLine: range.first + 1,
        endLine: range.last + 1,
        language: 'yaml',
        chunkType: 'yaml_section',
        name: stem,
      })
      continue
    }

    for (let k = 0; k < topKeys.length; k++) {
      const { idx: blockStart, key } = topKeys[k]
      const rawEnd = k + 1 < topKeys.length ? topKeys[k + 1].idx : range.last + 1
      let blockLast = rawEnd - 1
      while (blockLast > blockStart && lines[blockLast].trim() === '') blockLast--

      const bodyLines = blockLast - blockStart
      if (bodyLines <= 80) {
        chunks.push({
          filePath,
          content: lines.slice(blockStart, blockLast + 1).join('\n'),
          startLine: blockStart + 1,
          endLine: blockLast + 1,
          language: 'yaml',
          chunkType: 'yaml_section',
          name: key,
        })
        continue
      }

      const secondKeys: Array<{ idx: number; key: string }> = []
      for (let i = blockStart + 1; i <= blockLast; i++) {
        const match = lines[i].match(YAML_SECOND_KEY_RE)
        if (match) secondKeys.push({ idx: i, key: match[1] })
      }

      if (secondKeys.length === 0) {
        chunks.push({
          filePath,
          content: lines.slice(blockStart, blockLast + 1).join('\n'),
          startLine: blockStart + 1,
          endLine: blockLast + 1,
          language: 'yaml',
          chunkType: 'yaml_section',
          name: key,
        })
        continue
      }

      // Direct scalar lines before the first second-level key belong to the parent chunk.
      const preStart = blockStart + 1
      const preEnd = secondKeys[0].idx
      let preLast = preEnd - 1
      while (preLast >= preStart && lines[preLast].trim() === '') preLast--
      if (preLast >= preStart) {
        chunks.push({
          filePath,
          content: lines.slice(blockStart, preLast + 1).join('\n'),
          startLine: blockStart + 1,
          endLine: preLast + 1,
          language: 'yaml',
          chunkType: 'yaml_section',
          name: key,
        })
      }

      for (let s = 0; s < secondKeys.length; s++) {
        const { idx: childStart, key: childKey } = secondKeys[s]
        const childEnd = s + 1 < secondKeys.length ? secondKeys[s + 1].idx : blockLast + 1
        let childLast = childEnd - 1
        while (childLast > childStart && lines[childLast].trim() === '') childLast--
        chunks.push({
          filePath,
          content: lines.slice(childStart, childLast + 1).join('\n'),
          startLine: childStart + 1,
          endLine: childLast + 1,
          language: 'yaml',
          chunkType: 'yaml_section',
          name: `${key}.${childKey}`,
        })
      }
    }
  }

  return splitOversizedChunks(chunks)
}

// ── Markdown ───────────────────────────────────────────────────────────

const MD_HEADING_RE = /^(#{1,6})\s+(.*)$/

/** Split a Markdown file into one chunk per ATX heading section. */
export function chunkMarkdown(filePath: string, content: string): CodeChunk[] {
  const lines = content.split('\n')
  const stem = path.basename(filePath, path.extname(filePath))
  const chunks: CodeChunk[] = []

  const headings: Array<{ idx: number; level: number; title: string }> = []
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(MD_HEADING_RE)
    if (match) {
      headings.push({ idx: i, level: match[1].length, title: match[2].trim() })
    }
  }

  if (headings.length === 0) {
    const range = trimBlankRange(lines, 0, lines.length)
    if (!range) return []
    chunks.push({
      filePath,
      content: lines.slice(range.first, range.last + 1).join('\n'),
      startLine: range.first + 1,
      endLine: range.last + 1,
      language: 'markdown',
      chunkType: 'markdown_section',
      name: stem,
    })
    return splitOversizedChunks(chunks)
  }

  // Preamble before the first heading.
  const preambleRange = trimBlankRange(lines, 0, headings[0].idx)
  if (preambleRange) {
    chunks.push({
      filePath,
      content: lines.slice(preambleRange.first, preambleRange.last + 1).join('\n'),
      startLine: preambleRange.first + 1,
      endLine: preambleRange.last + 1,
      language: 'markdown',
      chunkType: 'markdown_section',
      name: stem,
    })
  }

  const stack: Array<{ level: number; title: string }> = []
  for (let h = 0; h < headings.length; h++) {
    const heading = headings[h]
    const rawEnd = h + 1 < headings.length ? headings[h + 1].idx : lines.length
    let last = rawEnd - 1
    while (last > heading.idx && lines[last].trim() === '') last--

    let name: string
    if (heading.level === 1) {
      stack.length = 0
      name = heading.title
    } else {
      while (stack.length > 0 && stack[stack.length - 1].level >= heading.level) stack.pop()
      stack.push({ level: heading.level, title: heading.title })
      name = stack.map((s) => s.title).join(' > ')
    }

    chunks.push({
      filePath,
      content: lines.slice(heading.idx, last + 1).join('\n'),
      startLine: heading.idx + 1,
      endLine: last + 1,
      language: 'markdown',
      chunkType: 'markdown_section',
      name,
    })
  }

  return splitOversizedChunks(chunks)
}
