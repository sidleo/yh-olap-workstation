// editor-brackets：双击括号选内容的纯函数（括号配对 / 括号内选区 / 空白命中）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { bracketPairs, bracketInnerRange, bracketHitRange } from '../../plugin/src/client/editor-brackets.js'

/** 第 nth 次出现的 needle 的索引。 */
function nthIndex(sql, needle, nth) {
  let at = -1
  for (let i = 0; i <= nth; i++) at = sql.indexOf(needle, at + 1)
  return at
}
/** 第 nth 个 needle 位置对应的括号内文本；不触发时返回 null。 */
function innerAt(sql, needle, nth) {
  const r = bracketInnerRange(sql, nthIndex(sql, needle, nth || 0))
  return r ? sql.slice(r.from, r.to) : null
}
/** index 处双击命中的选区文本；不触发时返回 null。 */
function hitAt(sql, index) {
  const r = bracketHitRange(sql, index)
  return r ? sql.slice(r.from, r.to) : null
}

test('括号配对：( 和 ) 双向可查', () => {
  const sql = 'select (a+b) from t'
  const open = sql.indexOf('(')
  const close = sql.indexOf(')')
  const pairs = bracketPairs(sql)
  assert.equal(pairs.get(open), close)
  assert.equal(pairs.get(close), open)
  assert.equal(pairs.size, 2)
})

test('括号内选区：不含括号本身，点 ( 或 ) 结果一致', () => {
  const sql = 'select (a+b) from t'
  assert.equal(innerAt(sql, '('), 'a+b')
  assert.equal(innerAt(sql, ')'), 'a+b')
})

test('点在括号外的字符上不触发', () => {
  const sql = 'select (a+b) from t'
  assert.equal(bracketInnerRange(sql, sql.indexOf('a')), null)
  assert.equal(bracketInnerRange(sql, sql.indexOf('select')), null)
  assert.equal(bracketInnerRange(sql, sql.length - 1), null)
})

test('嵌套：双击外层选全部，双击内层选最内层', () => {
  const sql = 'f(g(a), b)'
  assert.equal(innerAt(sql, '(', 0), 'g(a), b')
  assert.equal(innerAt(sql, '(', 1), 'a')
  assert.equal(innerAt(sql, ')', 0), 'a')
})

test('字符串里的括号不算括号：单引号 / 双引号 / 反引号', () => {
  assert.equal(innerAt("select 'f(x)', (y)", '('), null)
  assert.equal(innerAt("select 'f(x)', (y)", '(', 1), 'y')
  assert.equal(innerAt('select "f(x)", (y)', '('), null)
  assert.equal(innerAt('select `f(x)`, (y)', '('), null)
})

test('转义引号里的括号也不触发：反斜杠转义与 \'\' 双写转义', () => {
  const backslash = "select 'a\\' (x) b', (y)"
  assert.equal(innerAt(backslash, '('), null)
  assert.equal(innerAt(backslash, '(', 1), 'y')
  const doubled = "select 'it''s (x)', (y)"
  assert.equal(innerAt(doubled, '('), null)
  assert.equal(innerAt(doubled, '(', 1), 'y')
})

test('注释里的括号不算括号', () => {
  assert.equal(innerAt('select 1 -- f(x)\n', '('), null)
  assert.equal(innerAt('select /* (x) */ 1, (y)', '('), null)
  assert.equal(innerAt('select /* (x) */ 1, (y)', '(', 1), 'y')
})

test('未配对括号不触发', () => {
  assert.equal(bracketInnerRange('select (a', 7), null)
  assert.equal(bracketInnerRange('select a)', 8), null)
  // 外层 ( 未闭合，内层 (a) 仍可配对
  assert.equal(innerAt('((a)', '(', 1), 'a')
  assert.equal(innerAt('((a)', '(', 0), null)
})

test('空括号 / 只有空白不触发', () => {
  assert.equal(innerAt('count()', '('), null)
  assert.equal(innerAt('count(  )', '('), null)
})

test('跨行括号照常选中', () => {
  const sql = 'select count(\n  a,\n  b\n) from t'
  assert.equal(innerAt(sql, '('), '\n  a,\n  b\n')
})

test('非括号字符 / 越界索引返回 null', () => {
  assert.equal(bracketInnerRange('select 1', 0), null)
  assert.equal(bracketInnerRange('select 1', 99), null)
  assert.equal(bracketInnerRange('', 0), null)
})

// ---------- 双击命中范围：括号字形 + 括号内空白（bracketHitRange） ----------

test('命中范围：括号字形与括号内任意空白选中同一段括号内文本', () => {
  const sql = 'select ( aa + bb ) as cc from t'
  const open = sql.indexOf('(')
  const close = sql.indexOf(')')
  const want = ' aa + bb '
  assert.equal(hitAt(sql, open), want)
  assert.equal(hitAt(sql, close), want)
  assert.equal(hitAt(sql, open + 1), want) // ( 后紧邻空格
  assert.equal(hitAt(sql, open + 4), want) // aa 与 + 之间
  assert.equal(hitAt(sql, open + 6), want) // + 与 bb 之间
  assert.equal(hitAt(sql, close - 1), want) // ) 前紧邻空格
})

test('命中范围：制表符空白', () => {
  const sql = 'f(\ta\t)'
  const want = '\ta\t'
  assert.equal(hitAt(sql, 2), want)
  assert.equal(hitAt(sql, 4), want)
})

test('命中范围：换行 / 行首缩进 / 行尾空白（跨行括号）', () => {
  const sql = 'select count(\n  a,\n  b\n) from t'
  const open = sql.indexOf('(')
  const close = sql.indexOf(')')
  const want = '\n  a,\n  b\n'
  assert.equal(hitAt(sql, open + 1), want) // ( 后换行
  assert.equal(hitAt(sql, close - 1), want) // ) 前换行
  assert.equal(hitAt(sql, open + 2), want) // 第二行行首缩进空格
  assert.equal(hitAt(sql, sql.indexOf('a,') + 2), want) // a, 后的换行（行尾空白区）
})

test('命中范围：括号内非空白文字不触发（保持默认选词）', () => {
  const sql = 'select (a + bb) from t'
  assert.equal(hitAt(sql, sql.indexOf('a')), null)
  assert.equal(hitAt(sql, sql.indexOf('bb')), null)
  assert.equal(hitAt(sql, sql.indexOf('from')), null)
})

test('命中范围：括号外的空白不触发', () => {
  const sql = 'select (a + b) from t'
  assert.equal(hitAt(sql, sql.indexOf(' ')), null) // select 后
  assert.equal(hitAt(sql, sql.indexOf('from') + 4), null) // from 与 t 之间
  assert.equal(hitAt(sql, sql.indexOf(')') + 1), null) // ) 后空格
})

test('命中范围：字符串里的空白与括号不触发，字符串外的空白照常触发', () => {
  const sql = "f('a b c', d)"
  const open = sql.indexOf('(')
  assert.equal(hitAt(sql, sql.indexOf(' b') + 1), null)
  assert.equal(hitAt(sql, sql.indexOf(' c') + 1), null)
  assert.equal(hitAt("f('(x)')", 3), null) // 字符串里的 (
  assert.equal(hitAt(sql, sql.indexOf(', d') + 1), "'a b c', d") // 字符串后的空白
  assert.equal(hitAt(sql, open), "'a b c', d")
})

test('命中范围：注释里的空白与括号不触发', () => {
  const block = 'f(a /* x y */, b)'
  const commentAt = block.indexOf('/*')
  assert.equal(hitAt(block, commentAt + 2), null) // 块注释里的空格
  assert.equal(hitAt(block, commentAt + 4), null) // 块注释里的空格
  assert.equal(hitAt('f(a /* (x) */, b)', 'f(a /* (x) */, b)'.indexOf('(x)')), null) // 块注释里的 (
  const line = 'f(a, -- x y\n b)'
  assert.equal(hitAt(line, line.indexOf('--') + 4), null) // 行注释里的空格
  assert.equal(hitAt('f(a) -- (\n', 8), null) // 行注释里的 (
})

test('命中范围：// 行注释里的空白与括号不触发（与 CM dialect slashComments 对齐）', () => {
  const sql = 'f(a, // note (x)\n b)'
  const slashes = sql.indexOf('//')
  assert.equal(hitAt(sql, slashes + 4), null) // // 后空白
  assert.equal(hitAt(sql, sql.indexOf('(x)')), null) // 注释里的 (
  assert.equal(hitAt(sql, sql.indexOf('\n b') + 1), 'a, // note (x)\n b') // 换行后的缩进空白仍属括号内
})

test('命中范围：嵌套取最内层包含点击位置的括号对', () => {
  const sql = 'f( g( a ), b )'
  assert.equal(hitAt(sql, 2), ' g( a ), b ') // 外层 ( 后空格 → 外层
  assert.equal(hitAt(sql, 5), ' a ') // 内层 ( 后空格 → 内层
  assert.equal(hitAt(sql, 10), ' g( a ), b ') // , 后空格 → 外层
  assert.equal(hitAt(sql, 12), ' g( a ), b ') // 外层 ) 前空格 → 外层
  assert.equal(hitAt(sql, 4), ' a ') // 内层 ( 字形 → 内层
  assert.equal(hitAt(sql, 1), ' g( a ), b ') // 外层 ( 字形 → 外层
  assert.equal(hitAt('f(g(a), b)', 7), 'g(a), b') // 内层 ) 后空格 → 外层
})

test('命中范围：未配对括号的空白不触发', () => {
  assert.equal(hitAt('f( a', 2), null)
  assert.equal(hitAt('f a) ', 4), null)
  assert.equal(hitAt('(( a', 2), null) // 两个 ( 都未配对
  assert.equal(hitAt('f(( a )', 3), ' a ') // 内层配对，外层未配对
})

test('命中范围：空括号 / 纯空白括号不触发', () => {
  assert.equal(hitAt('f( )', 2), null)
  assert.equal(hitAt('f(\t\t)', 2), null)
  // 纯空白的内层括号不回退到外层
  assert.equal(hitAt('f(g(  ))', 4), null)
  assert.equal(hitAt('f(g(  ))', 5), null)
})

test('命中范围：越界 / 非法索引返回 null', () => {
  assert.equal(bracketHitRange('select 1', 0), null)
  assert.equal(bracketHitRange('select 1', 99), null)
  assert.equal(bracketHitRange('', 0), null)
  assert.equal(bracketHitRange('(a)', -1), null)
  assert.equal(bracketHitRange('(a)', 1.5), null)
})

