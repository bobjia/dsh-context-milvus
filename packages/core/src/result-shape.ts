import type { SearchResult, DocSearchResult } from './types.js'

/**
 * 结果塑形层：把 Milvus 原始命中压成「够定位、不灌水」的形态。
 *
 * 背景：`search_code` 命中 `class_declaration` chunk 时返回**整个类体**（约 10KB/类），
 * `topK=5` 的多个命中又常来自同一文件且行区间重叠，一次检索正文可达 15KB+；
 * 而同样目标用 grep 命中一次约 1KB。语义检索因此只适合当**定位器**，不当**读取器**。
 *
 * 三种形态（`contentMode`）：
 * - `outline`（代码默认）：顶部片段 + 类/方法/字段签名提纲，~1KB，保留「这个类做什么、有哪些成员」；
 * - `snippet`（文档默认）：正文按 `maxContentChars` 按行截断，markdown 小节通常原本就小于该值；
 * - `full`：原样返回（旧行为，需要完整类体时显式指定）。
 */

/** 代码提纲：类/接口/枚举/结构体声明。 */
const CLASS_RE = /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(?:public\s+|private\s+|protected\s+)?(?:final\s+)?(?:class|interface|enum|record|struct|trait|impl|object)\s+[A-Za-z_$]/
/** 代码提纲：方法/函数声明（Java/TS/JS/Python/Go 常见形态）。 */
const METHOD_RE = /^\s*(?:(?:public|protected|private|static|final|abstract|synchronized|override|async|export|default|pub|internal|function|def|func|fn)\s+)*[^=;{}]*\w+\s*\([^;]*\)\s*(?:throws\s+[\w,\s.]+)?\s*\{?\s*$/
/** 代码提纲：字段/常量声明。 */
const FIELD_RE = /^\s*(?:(?:public|protected|private|static|final|readonly|const|val|var|export)\s+)+[^(){};]*\w+\s*(?:=[^;]*)?;\s*$/
/** markdown 标题。 */
const HEADING_RE = /^\s{0,3}#{1,6}\s+\S/
/** 控制流/调用片段不是成员声明，排除。 */
const NOT_DECL_RE = /^\s*(?:if|for|while|switch|catch|try|else|do|return|throw|new|assert|break|continue|case|yield|await|when|unless)\b/
/** 以这些符号开头的行是续行或链式调用，排除。 */
const CONTINUATION_RE = /^\s*[.)\]}=>|&+*?:]/

interface OutlineOptions {
  mode: ContentMode
  maxChars: number
  headLines: number
  maxDecls: number
  declBudget: number
  headBudget: number
}

const DEFAULTS: Record<'code' | 'doc', OutlineOptions> = {
  code: { mode: 'outline', maxChars: 1600, headLines: 12, maxDecls: 40, declBudget: 700, headBudget: 600 },
  doc: { mode: 'snippet', maxChars: 1500, headLines: 12, maxDecls: 40, declBudget: 700, headBudget: 600 },
}

export type ContentMode = 'outline' | 'snippet' | 'full'

export interface ShapeArgs {
  /** 结果形态，默认代码 `outline`、文档 `snippet`。 */
  contentMode?: ContentMode
  /** 单条正文字符上限，0 表示不截断。 */
  maxContentChars?: number
  /** 同文件区间重叠的命中只保留一条，默认 true。 */
  dedupe?: boolean
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(Math.max(n, min), max)
}

function resolveMode(args: ShapeArgs | undefined, fallback: ContentMode): ContentMode {
  const mode = args?.contentMode
  return mode === 'full' || mode === 'snippet' || mode === 'outline' ? mode : fallback
}

function resolveMaxChars(args: ShapeArgs | undefined, fallback: number): number {
  const raw = args?.maxContentChars
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback
  if (raw <= 0) return Number.POSITIVE_INFINITY
  return clamp(raw, 100, 20000)
}

/** 按行边界截断：避免把一行从中间切开，截断标记单独成行。 */
export function truncateLines(text: string, maxChars: number): string {
  if (typeof text !== 'string' || text.length <= maxChars || !Number.isFinite(maxChars)) return text ?? ''
  const kept: string[] = []
  let used = 0
  for (const line of text.split('\n')) {
    if (used + line.length + 1 > maxChars) break
    kept.push(line)
    used += line.length + 1
  }
  const dropped = text.length - used
  return `${kept.join('\n')}\n…[已截断约 ${dropped} 字符，完整内容按上面行区间用 Read 读取]`
}

/** 括号不配对的行是被折行的调用续行，不是声明。 */
function parensBalanced(line: string): boolean {
  let depth = 0
  for (const ch of line) {
    if (ch === '(') depth += 1
    else if (ch === ')') depth -= 1
    if (depth < 0) return false
  }
  return depth === 0
}

/**
 * 同文件区间重叠的命中只保留排位靠前的一条，避免同一份正文重复进入上下文。
 * 不重叠的命中（例如同一文件的不同方法）全部保留。
 */
export function dedupeOverlapping<T extends { filePath: string; startLine: number; endLine: number }>(results: T[]): T[] {
  const kept: T[] = []
  const byFile = new Map<string, T[]>()
  for (const item of results) {
    const list = byFile.get(item.filePath) ?? []
    const overlaps = list.some((k) => !(item.endLine < k.startLine || item.startLine > k.endLine))
    if (overlaps) continue
    kept.push(item)
    list.push(item)
    byFile.set(item.filePath, list)
  }
  return kept
}

/** 注释行（含 javadoc）与注解行。 */
function isDocOrAnnotation(line: string): boolean {
  const t = line.trim()
  return t.startsWith('*') || t.startsWith('/*') || t.startsWith('//') || t.startsWith('#') || t.startsWith('@')
}

/** 声明行（类/方法/字段），并排除控制流、链式续行与括号不配对的折行。 */
function isMemberDeclaration(line: string): boolean {
  if (line.length > 200) return false
  if (NOT_DECL_RE.test(line) || CONTINUATION_RE.test(line)) return false
  if (!parensBalanced(line)) return false
  return CLASS_RE.test(line) || METHOD_RE.test(line) || FIELD_RE.test(line)
}

/**
 * 片段开头只取「注释 + 注解 + 声明」，遇到第一行方法体就停：
 * 这样带出的是 javadoc（业务口径常写在这里）与签名，而不是方法体里的控制流。
 *
 * chunk 常从类的中间开始（首行是 `}` 或方法体），此时前缀里没有声明：
 * 退化为「找第一条成员声明 + 它前面紧邻的注释」，而不是原样截前若干行。
 */
function collectHead(lines: string[], maxLines: number): string[] {
  const head: string[] = []
  for (const line of lines) {
    if (head.length >= maxLines) break
    const t = line.trim()
    if (t === '') continue
    if (isDocOrAnnotation(line) || isMemberDeclaration(line)) {
      head.push(line)
      continue
    }
    break
  }
  if (head.length > 0) return head

  // chunk 从方法体中间开始：定位第一条成员声明，并带上它前面紧邻的注释
  for (let i = 0; i < lines.length; i += 1) {
    if (!isMemberDeclaration(lines[i])) continue
    const doc: string[] = []
    for (let j = i - 1; j >= 0; j -= 1) {
      if (lines[j].trim() === '') continue
      if (!isDocOrAnnotation(lines[j])) break
      doc.unshift(lines[j])
    }
    return [...doc, lines[i]].slice(0, maxLines)
  }

  // 整个 chunk 里没有声明：只取前几行，避免灌入方法体
  const plain: string[] = []
  for (const line of lines) {
    if (plain.length >= Math.min(3, maxLines)) break
    if (line.trim() === '') continue
    plain.push(line)
  }
  return plain
}

function buildCodeOutline(item: SearchResult, opts: OutlineOptions): string {
  const lines = (item.content ?? '').split('\n')
  const base = item.startLine ?? 1
  const head = collectHead(lines, opts.headLines)
  const decls: string[] = []
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (isMemberDeclaration(line)) {
      decls.push(`L${base + i}  ${line.trim()}`)
      if (decls.length >= opts.maxDecls) break
    }
  }
  // 成员提纲放在前面：它最紧凑、信息密度最高，不应被顶部片段挤掉。
  const parts: string[] = [
    `[提纲] ${item.filePath} 第 ${item.startLine}-${item.endLine} 行${item.name ? ` 「${item.name}」` : ''}（完整正文请用 Read 按行区间读取）`,
  ]
  if (decls.length > 0) {
    parts.push('成员提纲:', truncateLines(decls.join('\n'), opts.declBudget))
  }
  parts.push(
    '片段开头:',
    '```' + (item.language || ''),
    truncateLines(head.join('\n'), opts.headBudget),
    '```',
  )
  return parts.join('\n')
}

function buildDocOutline(item: DocSearchResult, opts: OutlineOptions): string {
  const lines = (item.content ?? '').split('\n')
  const base = item.startLine ?? 1
  const headings: string[] = []
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (HEADING_RE.test(line)) {
      headings.push(`L${base + i}  ${line.trim()}`)
      if (headings.length >= opts.maxDecls) break
    }
  }
  const firstPara: string[] = []
  for (const line of lines) {
    const t = line.trim()
    if (t === '' || HEADING_RE.test(line)) continue
    firstPara.push(line)
    if (firstPara.join('\n').length > 600) break
  }
  const parts: string[] = [
    `[提纲] ${item.filePath} 第 ${item.startLine}-${item.endLine} 行${item.title ? ` 「${item.title}」` : ''}`,
  ]
  if (headings.length > 0) parts.push('标题层级:', ...headings)
  parts.push('首段:', firstPara.join('\n'))
  return parts.join('\n')
}

function shapeResults<T extends { filePath: string; content: string; startLine: number; endLine: number }>(
  results: T[] | undefined,
  args: ShapeArgs | undefined,
  kind: 'code' | 'doc',
): T[] {
  const opts = DEFAULTS[kind]
  const mode = resolveMode(args, opts.mode)
  const maxChars = resolveMaxChars(args, opts.maxChars)
  const dedupe = args?.dedupe !== false
  const list = Array.isArray(results) ? results : []
  const source = dedupe ? dedupeOverlapping(list) : list
  return source.map((item) => {
    const shaped = { ...item }
    if (mode === 'full') return shaped
    if (mode === 'outline') {
      shaped.content = kind === 'doc'
        ? buildDocOutline(item as unknown as DocSearchResult, opts)
        : buildCodeOutline(item as unknown as SearchResult, opts)
    }
    shaped.content = truncateLines(shaped.content, maxChars)
    return shaped
  })
}

/** 代码检索结果塑形。 */
export function shapeSearchResults(results: SearchResult[] | undefined, args?: ShapeArgs): SearchResult[] {
  return shapeResults(results, args, 'code')
}

/** 文档检索结果塑形。 */
export function shapeDocResults(results: DocSearchResult[] | undefined, args?: ShapeArgs): DocSearchResult[] {
  return shapeResults(results, args, 'doc')
}
