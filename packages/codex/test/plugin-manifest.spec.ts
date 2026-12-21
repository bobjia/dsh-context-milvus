import { readFileSync } from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PKG_DIR = path.resolve(HERE, '..')
const REPO_ROOT = path.resolve(PKG_DIR, '../..')

const pkg = JSON.parse(readFileSync(path.join(PKG_DIR, 'package.json'), 'utf8')) as { version: string }
const VERSION = pkg.version

/** 文档里固定版本的安装指令：这些 pin 必须跟着发布一起更新。 */
const PINNED_DOCS = ['README.md', 'README.zh.md', 'packages/codex/README.md']

describe('codex plugin manifest', () => {
  it('plugin.json 的版本与 package.json 一致', () => {
    const manifest = JSON.parse(
      readFileSync(path.join(PKG_DIR, '.codex-plugin/plugin.json'), 'utf8'),
    ) as { version: string }
    expect(manifest.version).toBe(VERSION)
  })

  it('文档里固定的 codex-context-milvus 版本与 package.json 一致', () => {
    const found: string[] = []
    for (const rel of PINNED_DOCS) {
      const text = readFileSync(path.join(REPO_ROOT, rel), 'utf8')
      for (const m of text.matchAll(/codex-context-milvus[=@](\d+\.\d+\.\d+)/g)) {
        found.push(`${rel} -> ${m[1]}`)
      }
    }
    // 至少要检出一处 pin，否则说明扫描规则失效了（而不是「恰好没漂移」）。
    expect(found.length).toBeGreaterThan(0)
    const stale = found.filter((p) => !p.endsWith(`-> ${VERSION}`))
    expect(stale).toEqual([])
  })
})
