// format.js：永辉风格 SQL 格式化（缩进统一 4 空格、幂等）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { formatSql } from '../../plugin/src/client/format.js'

/** 每行行首空格数（制表按 4 计）。 */
function indentWidths(text) {
  return text.split('\n').map(function (line) { return /^[ \t]*/.exec(line)[0].replace(/\t/g, '    ').length })
}
/** 所有缩进都必须是 4 的倍数、不能有制表符。 */
function assertFourSpace(text, label) {
  assert.ok(!/\t/.test(text), label + '：不应残留制表符')
  indentWidths(text).forEach(function (w, i) {
    assert.equal(w % 4, 0, label + '：第 ' + (i + 1) + ' 行缩进 ' + w + ' 不是 4 的倍数')
  })
}
/** 归一化（去每行行首尾空白）后再比较。 */
function trimLines(text) {
  return text.split('\n').map(function (l) { return l.trim() }).join('\n')
}

const SAMPLES = [
  'select a,b,c from t where x=1 and y=2',
  'select a,\n b,\n c\nfrom t1\ninner join t2 on t1.id=t2.id\nleft join t3 on t3.id=t1.id\nwhere t1.dt >= \'2026-01-01\' and (a=1 or b=2)\ngroup by a, b, c\norder by a desc',
  'select sum(a) as sa, count(distinct b) cnt from t group by c',
  'with x as (select a,b from t) select * from x',
  'with a as (select x from t1), b as (select y from t2) select x, y from a join b on a.x=b.y',
  'select a from t where exists (select 1 from s where s.id=t.id)',
  'select a from t1 left semi join t2 on t1.id=t2.id',
  'select a from t1 full outer join t2 on t1.id=t2.id and t2.x=1',
  'select a from t1 left anti join t2 on t1.id=t2.id',
  'insert into t select a,b from s where x=1',
  'create table if not exists tmp.t (a int, b string)',
  'select a\nfrom t\nunion all\nselect b from t2',
  'select (a+b) as x, count(*) y from t',
  'select a from t where dt between \'2026-01-01\' and \'2026-01-02\'',
  'select a, b from t group by 1, 2, 3',
  'select a from t group by substr(shop_id,1,1), b',
  "select a from t group by case when d.setl_flag='3' then 'P100' else m.pur_org_id end, a.vendor_id, a.catg_m_id",
  'select a from t group by case when a=1 then 1 else 2 end, b',
]

test('所有输出缩进都是 4 的倍数、无制表符', () => {
  SAMPLES.forEach(function (sql) { assertFourSpace(formatSql(sql), sql.slice(0, 30)) })
})

test('格式化幂等：反复格式化结果不变', () => {
  SAMPLES.forEach(function (sql) {
    const once = formatSql(sql)
    assert.equal(formatSql(once), once, '不幂等：' + sql.slice(0, 40))
  })
})

test('输入缩进无关：1 空格 / 制表 / 无缩进的同一 SQL 输出一致', () => {
  const plain = 'select a,\nb,\nc\nfrom t\nwhere x=1 and y=2'
  const oneSpace = 'select a,\n b,\n c\nfrom t\n where x=1\n and y=2'
  const tabbed = 'select a,\n\tb,\n\tc\nfrom t\n\twhere x=1\n\tand y=2'
  assert.equal(formatSql(oneSpace), formatSql(plain))
  assert.equal(formatSql(tabbed), formatSql(plain))
})

test('select 字段缩进 4，from/where 等顶层子句顶格', () => {
  const out = formatSql('select a,b from t where x=1')
  assert.deepEqual(out.split('\n'), ['select', '    a', '    ,b', 'from t', 'where x=1'])
})

test('where 多条件缩进 4；group by 只有字段名时不换行', () => {
  const out = formatSql('select a from t where x=1 and y=2 group by a, b')
  const lines = out.split('\n')
  assert.ok(lines.includes('    x=1'))
  assert.ok(lines.includes('    and y=2'))
  assert.ok(lines.includes('group by a, b'), 'group by 简单字段应单行：' + JSON.stringify(out))
})

test('group by 只有数字/字段名不换行（含限定字段名）', () => {
  assert.ok(formatSql('select a from t group by 1, 2, 3').split('\n').includes('group by 1, 2, 3'))
  assert.ok(formatSql('select a from t group by a, b, t.c').split('\n').includes('group by a, b, t.c'))
  assert.ok(formatSql('select a from t group by b').split('\n').includes('group by b'))
  assert.ok(formatSql('select a from t group by 1').split('\n').includes('group by 1'))
})

test('group by 含关键字/函数等表达式时逐行显示（逗号在前，函数内逗号不拆）', () => {
  const byFunc = formatSql('select a from t group by substr(shop_id,1,1), b')
  const byFuncLines = byFunc.split('\n')
  assert.ok(byFuncLines.includes('group by'))
  assert.ok(byFuncLines.includes('    substr(shop_id,1,1)'))
  assert.ok(byFuncLines.includes('    ,b'))
  assert.ok(byFunc.includes('substr(shop_id,1,1)'), '函数参数里的逗号不应被拆开')
  const byCase = formatSql('select a from t group by case when a=1 then 1 else 2 end')
  assert.ok(byCase.split('\n').includes('group by'))
  assert.ok(byCase.split('\n').includes('    case when a=1 then 1 else 2 end'))
})

test('group by 混合：表达式单独一行，简单项合并成一行（逗号在前）', () => {
  const out = formatSql("select a from t group by case when d.setl_flag='3' then 'P100' else m.pur_org_id end, a.vendor_id, a.catg_m_id")
  const lines = out.split('\n')
  assert.ok(lines.includes('group by'))
  assert.ok(lines.includes("    case when d.setl_flag='3' then 'P100' else m.pur_org_id end"))
  assert.ok(lines.includes('    ,a.vendor_id, a.catg_m_id'), '相邻简单项应合并为一行：' + JSON.stringify(out))
  // 简单项在前时同样合并，表达式行自带前置逗号
  const out2 = formatSql('select a from t group by a, b, case when a=1 then 1 else 2 end')
  const lines2 = out2.split('\n')
  assert.ok(lines2.includes('    a, b'))
  assert.ok(lines2.includes('    ,case when a=1 then 1 else 2 end'))
  assert.equal(out, formatSql(out), '混合 group by 应保持幂等')
})

test('CTE 体缩进 4，嵌套 select 字段缩进 8', () => {
  const out = formatSql('with x as (select a,b from t) select * from x')
  assert.ok(out.includes('\nx as (\n    select\n        a\n        ,b\n    from t\n)'))
})

test('内联子查询的续行缩进是 4 的倍数且深于父层', () => {
  const out = formatSql('select a from t where exists (select 1 from s where s.id=t.id)')
  assertFourSpace(out, 'exists 子查询')
  const lines = out.split('\n')
  const oneLine = lines.find(function (l) { return l.includes('exists (select') })
  assert.ok(oneLine, 'where 行应保留 exists (select')
  const inner = lines.filter(function (l) { return l.includes('1') || l.includes('from s') })
  inner.forEach(function (l) {
    const w = indentWidths(l)[0]
    assert.ok(w >= 4, '子查询续行缩进应 >= 4：' + JSON.stringify(l))
  })
})

test('CTE 列表沿用逗号在前：逗号在 CTE 名称行首，不在上一个 CTE 的 ) 行尾', () => {
  const out = formatSql('with a as (select x from t1), b as (select y from t2), c as (select z from t3) select * from a join b on a.x=b.y join c on a.x=c.z')
  const lines = out.split('\n')
  assert.ok(lines.includes(',b as ('), '第二个 CTE 名称行应以逗号开头：' + JSON.stringify(out))
  assert.ok(lines.includes(',c as ('), '第三个 CTE 名称行应以逗号开头')
  assert.ok(!lines.some(function (l) { return /^\),$/.test(l) }), 'CTE 结束行不应以逗号结尾')
  assert.equal(out, formatSql(out), 'CTE 逗号前置后应保持幂等')
})

test('left semi / left anti / full outer join 不被拆成两行', () => {
  assert.ok(formatSql('select a from t1 left semi join t2 on t1.id=t2.id').includes('left semi join t2'))
  assert.ok(formatSql('select a from t1 left anti join t2 on t1.id=t2.id').includes('left anti join t2'))
  assert.ok(formatSql('select a from t1 full outer join t2 on t1.id=t2.id').includes('full outer join t2'))
})

test('不丢字符：select 字段以括号开头时保留括号', () => {
  const out = formatSql('select (a+b) as x, count(*) y from t')
  assert.ok(out.includes('    (a+b) as x'))
  assert.equal(trimLines(out), 'select\n(a+b) as x\n,count(*) y\nfrom t')
})

test('字符串 / 双引号标识符 / 注释里的空白与内容原样保留', () => {
  const out = formatSql("select 'a  b' as x, \"c  d\" as y from t /* note  two */")
  assert.ok(out.includes("'a  b'"))
  assert.ok(out.includes('"c  d"'))
  assert.ok(out.includes('/* note  two */'))
})

test('括号平衡不被破坏', () => {
  const sql = 'select (a+b) as x, count(distinct c) y from t where (a=1 or b=2) and c in (1,2)'
  const count = function (t, ch) { return (t.match(new RegExp('\\' + ch, 'g')) || []).length }
  const out = formatSql(sql)
  assert.equal(count(out, '('), count(sql, '('))
  assert.equal(count(out, ')'), count(sql, ')'))
})

test('空输入 / 非 select 语句不抛错且幂等', () => {
  assert.equal(formatSql(''), '')
  assert.equal(formatSql('   '), '   ')
  const ddl = 'create table if not exists tmp.t (a int, b string)'
  assert.equal(formatSql(ddl), formatSql(formatSql(ddl)))
})
