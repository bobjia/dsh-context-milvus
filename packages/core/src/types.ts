/**
 * Shared types for dsh-context-milvus
 */

/** 代码块（从 AST 中提取的语义单元） */
export interface CodeChunk {
  filePath: string
  content: string
  startLine: number
  endLine: number
  language: string
  chunkType: string   // e.g. 'function', 'class', 'method', 'interface'
  name: string        // e.g. function name, class name
  references?: string[]  // symbols referenced by this chunk (for code relationship analysis)
}

/** Resolution status for a cross-file reference */
export type ResolutionStatus = 'resolved' | 'local' | 'unresolved'

/** Cross-file resolution info for a code reference */
export interface ResolutionInfo {
  status: ResolutionStatus
  targetFile?: string   // The file where the symbol is defined (resolved only)
  exportedAs?: string   // The exported symbol name in the target file (resolved only)
}

/** 分数语义：similarity = 绝对相似度（余弦，0~1）；rrf = 融合排序分（仅表名次）。 */
export type ScoreKind = 'similarity' | 'rrf'

/** 搜索结果（供 Agent 消费） */
export interface SearchResult {
  filePath: string
  content: string
  score: number
  /** 缺失时视为 'similarity'（向后兼容）。 */
  scoreKind?: ScoreKind
  language: string
  startLine: number
  endLine: number
  name: string
  chunkType: string
  references?: string[]  // symbols referenced by this chunk (for code relationship analysis)
  resolution?: ResolutionInfo  // NEW: cross-file resolution info
}

/** 索引状态 */
export interface IndexStatus {
  totalFiles: number
  totalChunks: number
  /** ISO timestamp; null when the workspace has never been indexed (never undefined — must stay lossless JSON) */
  lastIndexed: string | null
  indexedExtensions: string[]
}

/** 文件哈希记录（Merkle 状态） */
export interface HashRecord {
  filePath: string
  hash: string
  lastIndexed: number    // Unix timestamp ms
  chunkCount: number
  adrId?: string         // frontmatter-derived id (spec/plan files); set during index
}

/** Merkle 状态快照 */
export interface MerkleState {
  version: number
  records: HashRecord[]
}

/** Embedding 配置 */
export interface EmbeddingConfig {
  endpoint: string
  apiKey?: string
  model: string
  dim: number
}

/** 语言配置 */
export interface LanguageConfig {
  name: string
  extensions: string[]
  chunkNodeTypes: string[]
  chunkNodeFilter?: (node: any) => boolean  // NEW: only chunk nodes passing this filter
  referenceNodeTypes?: string[]  // AST node types to collect as references
  importNodeTypes?: string[]    // NEW: AST node types for import statements
  exportNodeTypes?: string[]    // NEW: AST node types for export statements
  resolveImportPath?: (importPath: string, sourceFile: string) => string | null  // NEW
}

/** ADR code anchor — links a decision to a code location */
export interface AdrCodeAnchor {
  file: string
  symbols: string[]
  lines: [number, number]
  git_commit: string
}

/** ADR trigger — the requirement that drove this decision */
export interface AdrTrigger {
  task_id: string | null
  requirement_summary: string
  change_type: string
}

/** Parsed ADR frontmatter */
export interface AdrFrontmatter {
  id: string
  type: string
  status: 'active' | 'superseded' | 'deprecated'
  created: string
  updated: string
  author: string
  supersedes: string | null
  superseded_by: string | null
  code_anchors: AdrCodeAnchor[]
  trigger: AdrTrigger
  related_decisions: string[]
  auto_generated: boolean
  confidence_levels?: Record<string, string>
}

/** ADR section chunk (extends CodeChunk with ADR-specific fields) */
export interface AdrChunk {
  filePath: string
  adrId: string
  docType: string
  section: string
  content: string
  startLine: number
  endLine: number
  status: string
  codeAnchors: string[]
  triggerType: string
}

/** ADR search result */
export interface AdrSearchResult {
  adrId: string
  docType: string
  filePath: string
  status: string
  section: string
  content: string
  score: number
  /** 缺失时视为 'similarity'（向后兼容）。 */
  scoreKind?: ScoreKind
  triggerType: string
  codeAnchors: string[]
}

/** ADR list item (for list_adrs tool) */
export interface AdrListItem {
  id: string
  filePath: string
  status: string
  created: string
  updated: string
  anchorCount: number
  summary: string
  changeType: string
}

/** Constraint summary (for load_constraints and re-injection) */
export interface ConstraintSummary {
  adrId: string
  adrTitle: string
  constraints: string[]
  hiddenConstraints: Array<{ name: string; content: string; consequence: string }>
  rejectedPatterns: string[]
  status: string
}

/** ADR index status */
export interface AdrIndexStatus {
  totalAdrs: number
  totalChunks: number
  lastIndexed: string
  activeAdrs: number
}

/** ADR filter params */
export interface AdrFilter {
  status?: string
  changeType?: string
  limit?: number
}

/** Create ADR params */
export interface CreateAdrParams {
  title: string
  requirement?: string
  changeType?: string
  supersedes?: string
  content?: string
}

/** Update ADR params */
export interface UpdateAdrParams {
  content?: string
  status?: string
  supersededBy?: string
  merge?: boolean
}

/** ADR document (fully parsed) */
export interface AdrDocument {
  frontmatter: AdrFrontmatter
  sections: Record<string, string>
  rawContent: string
  filePath: string
}

/** ADR anchor index stats */
export interface AnchorIndexStats {
  adrCount: number
  anchorCount: number
}

/**
 * 可注入的规模阈值。生产调用不传，走各模块的默认常量；
 * 测试传小数值即可用很小的目录覆盖超阈分支。
 */
export interface LargeWorkspaceLimits {
  files?: number
  bytes?: number
}

/** 文档块（Markdown 章节） */
export interface DocChunk {
  filePath: string
  content: string
  startLine: number
  endLine: number
  title: string
  section: string
}

/** 文档搜索结果 */
export interface DocSearchResult {
  filePath: string
  title: string
  section: string
  content: string
  score: number
  /** 缺失时视为 'similarity'。 */
  scoreKind?: ScoreKind
  startLine: number
  endLine: number
}

/** 文档索引状态 */
export interface DocIndexStatus {
  totalFiles: number
  totalChunks: number
  /** ISO timestamp; null when never indexed (lossless JSON). */
  lastIndexed: string | null
}
