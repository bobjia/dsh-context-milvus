import { chunkSql, chunkXml, MAX_CHUNK_BYTES } from '../src/text-chunker.js'

const SQL = `-- 库存表
CREATE TABLE bwi_stock (
  id BIGINT PRIMARY KEY,
  name VARCHAR(64)
);

INSERT INTO bwi_stock (id, name) VALUES (1, 'a;b');
`

describe('chunkSql', () => {
  it('splits statements and keeps a semicolon inside a string literal', () => {
    const chunks = chunkSql('/w/schema.sql', SQL)
    expect(chunks).toHaveLength(2)
    expect(chunks[0].language).toBe('sql')
    expect(chunks[0].chunkType).toBe('sql_statement')
    expect(chunks[0].name).toBe('bwi_stock')
    expect(chunks[0].content).toContain('-- 库存表')
    expect(chunks[0].content).toContain('CREATE TABLE')
    expect(chunks[0].startLine).toBe(1)
    expect(chunks[1].name).toBe('bwi_stock')
    expect(chunks[1].content).toContain("VALUES (1, 'a;b')")
  })

  it('derives the name from the primary object of each statement', () => {
    const chunks = chunkSql('/w/x.sql', 'ALTER TABLE t ADD COLUMN c INT;\nUPDATE t SET c = 1;\nDELETE FROM t;\n')
    expect(chunks.map(c => c.name)).toEqual(['t', 't', 't'])
  })

  it('emits no chunk for a file with no statement', () => {
    const chunks = chunkSql('/w/empty.sql', '-- only a comment\n')
    expect(chunks).toHaveLength(0)
  })

  it('splits a statement longer than 120 lines into 80-line windows with 20-line overlap', () => {
    const lines = Array.from({ length: 130 }, (_, i) => `col_${i}`)
    const statement = `SELECT\n${lines.join(',\n')}\nFROM t;\n`
    const chunks = chunkSql('/w/long.sql', statement)
    expect(chunks).toHaveLength(2)
    expect(chunks[0].name).toBe('select')
    expect(chunks[1].name).toBe('select#2')
    expect(chunks[0].content.split('\n')).toHaveLength(80)
    expect(chunks[1].content.split('\n')).toHaveLength(72)
    expect(chunks[0].content).toContain('col_59')
    expect(chunks[1].content.startsWith('col_59')).toBe(true)
  })

  it('caps output at MAX_CHUNK_BYTES even for a single oversized line', () => {
    const long = `SELECT '${'x'.repeat(70000)}';`
    const chunks = chunkSql('/w/huge.sql', long)
    expect(chunks.length).toBeGreaterThan(1)
    for (const c of chunks) {
      expect(Buffer.byteLength(c.content, 'utf-8')).toBeLessThanOrEqual(MAX_CHUNK_BYTES)
    }
  })
})

const MAPPER = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE mapper PUBLIC "-//mybatis.org//DTD Mapper 3.0//EN" "http://mybatis.org/dtd/mybatis-3-mapper.dtd">
<mapper namespace="cn.totaltrust.wms.mapper.PlanMapper">
    <resultMap id="BaseResultMap" type="cn.totaltrust.PO">
        <id column="GID" property="gid"/>
    </resultMap>
    <select id="getPlanList" resultMap="BaseResultMap">
        select * from bwi_plan where 1 = 1
        <if test="gid != null">and gid = #{gid}</if>
    </select>
</mapper>
`

describe('chunkXml', () => {
  it('emits one chunk per direct child of the root element', () => {
    const chunks = chunkXml('/w/PlanMapper.xml', MAPPER)
    expect(chunks.map(c => c.name)).toEqual(['BaseResultMap', 'getPlanList'])
    expect(chunks.map(c => c.chunkType)).toEqual(['resultMap', 'select'])
    expect(chunks[0].language).toBe('xml')
  })

  it('keeps nested mapper elements inside one chunk', () => {
    const chunks = chunkXml('/w/PlanMapper.xml', MAPPER)
    expect(chunks[1].content).toContain('<if test=')
    expect(chunks[1].content).toContain('</select>')
  })

  it('prepends the namespace to the chunk content but not to the name', () => {
    const chunks = chunkXml('/w/PlanMapper.xml', MAPPER)
    expect(chunks[1].content.startsWith('namespace: cn.totaltrust.wms.mapper.PlanMapper')).toBe(true)
    expect(chunks[1].name).toBe('getPlanList')
  })

  it('names an element without an id after its first child', () => {
    const chunks = chunkXml('/w/pom.xml', '<project><dependencies><dependency><artifactId>my-lib</artifactId></dependency></dependencies></project>')
    expect(chunks[0].name).toBe('artifactId:my-lib')
    expect(chunks[0].chunkType).toBe('dependency')
  })

  it('emits a single chunk for a root without element children', () => {
    const chunks = chunkXml('/w/one.xml', '<root><value>1</value></root>')
    expect(chunks).toHaveLength(1)
  })
})
