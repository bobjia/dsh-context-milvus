import { shapeSearchResults, shapeDocResults, dedupeOverlapping, truncateLines } from '../src/result-shape.js'
import type { SearchResult, DocSearchResult } from '../src/types.js'

function codeResult(overrides: Partial<SearchResult> = {}): SearchResult {
  return {
    filePath: '/repo/src/Service.java',
    content: [
      '/** 门禁判定：按线边实到量核对整单需求。 */',
      '@Service',
      'public class KittingGateService {',
      '    private static final String REWORK = "10";',
      '    private final KittingAvailabilityService availabilityService;',
      '    public void assertLineSideKitted(Long orderId, String orderNo) {',
      '        if (orderId == null) {',
      '            return;',
      '        }',
      '    }',
      '}',
    ].join('\n'),
    score: 0.5,
    language: 'java',
    startLine: 26,
    endLine: 211,
    name: 'KittingGateService',
    chunkType: 'class_declaration',
    ...overrides,
  }
}

describe('shapeSearchResults', () => {
  it('默认返回提纲：给出文件、行区间与成员签名，不回灌整个类体', () => {
    const shaped = shapeSearchResults([codeResult()])
    expect(shaped).toHaveLength(1)
    const content = shaped[0].content
    expect(content).toContain('[提纲]')
    expect(content).toContain('/repo/src/Service.java')
    expect(content).toContain('第 26-211 行')
    expect(content).toContain('public void assertLineSideKitted')
    expect(content).toContain('private static final String REWORK')
    // 原始类体不再整段返回
    expect(content).not.toContain('return;\n        }')
  })

  it('提纲排除控制流语句与被折行的调用续行', () => {
    const content = shapeSearchResults([codeResult()])[0].content
    expect(content).not.toMatch(/^\s*if \(orderId == null\)/m)
    expect(content).not.toMatch(/^\s*return;/m)
  })

  it('chunk 从类的中间开始时，片段开头退化为「成员声明 + 其前注释」，不灌方法体', () => {
    const shaped = shapeSearchResults([codeResult({
      content: [
        '    }',
        '',
        '    private void requireWmsSuccess(String result) {',
        '        if ("N".equals(result)) {',
        '            throw new MesErrorCodeException("WMS 调用失败");',
        '        }',
        '    }',
      ].join('\n'),
      startLine: 342,
      endLine: 352,
    })])
    const content = shaped[0].content
    expect(content).toContain('private void requireWmsSuccess')
    expect(content).not.toContain('MesErrorCodeException')
  })

  it('保留起始 javadoc（业务口径常写在注释里）', () => {
    const content = shapeSearchResults([codeResult()])[0].content
    expect(content).toContain('按线边实到量核对整单需求')
  })

  it('contentMode=full 原样返回 chunk 正文', () => {
    const original = codeResult()
    const shaped = shapeSearchResults([original], { contentMode: 'full' })
    expect(shaped[0].content).toBe(original.content)
  })

  it('contentMode=snippet 按行边界截断，不从行中间切开', () => {
    const shaped = shapeSearchResults([codeResult()], { contentMode: 'snippet', maxContentChars: 120 })
    const content = shaped[0].content
    expect(content.length).toBeLessThan(400)
    expect(content).toContain('[已截断')
    // 截断标记必须自成一行
    for (const line of content.split('\n')) {
      if (line.includes('[已截断')) expect(line.startsWith('…[')).toBe(true)
    }
  })

  it('同文件区间重叠的命中只保留一条', () => {
    const results = shapeSearchResults([
      codeResult({ startLine: 26, endLine: 211 }),
      codeResult({ startLine: 30, endLine: 120 }),
    ])
    expect(results).toHaveLength(1)
  })

  it('同文件不重叠的命中全部保留', () => {
    const results = shapeSearchResults([
      codeResult({ startLine: 26, endLine: 100 }),
      codeResult({ startLine: 200, endLine: 260 }),
    ])
    expect(results).toHaveLength(2)
  })

  it('dedupe=false 时不去重', () => {
    const results = shapeSearchResults([
      codeResult({ startLine: 26, endLine: 211 }),
      codeResult({ startLine: 30, endLine: 120 }),
    ], { dedupe: false })
    expect(results).toHaveLength(2)
  })

  it('不改动其它字段（score / 行区间 / 文件名）', () => {
    const shaped = shapeSearchResults([codeResult()])[0]
    expect(shaped.filePath).toBe('/repo/src/Service.java')
    expect(shaped.startLine).toBe(26)
    expect(shaped.endLine).toBe(211)
    expect(shaped.score).toBe(0.5)
    expect(shaped.name).toBe('KittingGateService')
  })

  it('空结果返回空数组', () => {
    expect(shapeSearchResults([])).toEqual([])
    expect(shapeSearchResults(undefined)).toEqual([])
  })
})

describe('shapeDocResults', () => {
  const doc: DocSearchResult = {
    filePath: '/repo/docs/design.md',
    title: '2.7 门禁口径',
    section: '2.7 门禁口径',
    content: '### 2.7 门禁口径\n\n| 口径 | 定义 |\n| --- | --- |\n| 严 | 只认已躺在库存的量 |',
    score: 0.4,
    startLine: 123,
    endLine: 130,
  }

  it('默认 snippet：保留完整业务小节（未超限时原样）', () => {
    const shaped = shapeDocResults([doc])
    expect(shaped[0].content).toContain('只认已躺在库存的量')
    expect(shaped[0].filePath).toBe('/repo/docs/design.md')
  })

  it('contentMode=outline 给出标题层级与首段', () => {
    const shaped = shapeDocResults([doc], { contentMode: 'outline' })
    expect(shaped[0].content).toContain('[提纲]')
    expect(shaped[0].content).toContain('### 2.7 门禁口径')
  })

  it('contentMode=full 原样返回', () => {
    expect(shapeDocResults([doc], { contentMode: 'full' })[0].content).toBe(doc.content)
  })
})

describe('truncateLines', () => {
  it('不超限时原样返回', () => {
    expect(truncateLines('abc', 10)).toBe('abc')
  })

  it('超限时按行截断并给出剩余字符数', () => {
    const out = truncateLines('a\nb\nc\nd', 4)
    expect(out).toContain('a\nb')
    expect(out).toMatch(/\[已截断约 \d+ 字符/)
  })
})

describe('dedupeOverlapping', () => {
  it('保留排位靠前的一条', () => {
    const kept = dedupeOverlapping([
      { filePath: '/a', startLine: 1, endLine: 10 },
      { filePath: '/a', startLine: 5, endLine: 20 },
    ])
    expect(kept).toHaveLength(1)
    expect(kept[0].startLine).toBe(1)
  })
})
