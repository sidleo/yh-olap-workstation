// 圆括号内的选区：双击 ( 或 ) 字形、或双击括号内任意空白（空格/制表/换行/行尾空白区），
// 选中这一对括号之间的全部文本（不含括号本身）；嵌套时取最内层包含点击位置的括号对。
//
// 纯函数，便于单测。扫描时跳过字符串、引号标识符与注释里的括号/空白：
// - 单引号字符串 '...'、双引号/反引号标识符 "..." / `...`（Impala/Hive 的反斜杠转义、SQL 的 '' 双写转义）
// - -- 行注释、// 行注释（与 CM dialect slashComments: true 对齐）、/* */ 块注释
// 未配对的括号（括号不闭合、落在字符串/注释里）、内容为空或纯空白 → 不触发（调用方回退默认行为）。

/** 空白字符：空格 / 制表 / 换行 / 回车。 */
function isSpaceChar(ch) {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r'
}

/**
 * 扫描全文，返回括号配对与字符串/注释区间。
 * pairs: Map<括号字符索引, 配对括号字符索引>（( 和 ) 双向都可查）；
 * literals: [from, to) 字符串/引号标识符/注释区间（按 from 升序；行注释到换行前，换行符按普通空白处理）。
 */
function scanSql(text) {
  const src = String(text || '')
  const pairs = new Map()
  const literals = []
  const open = []
  const n = src.length
  let i = 0
  while (i < n) {
    const ch = src[i]
    if (ch === "'" || ch === '"' || ch === '`') {
      const start = i
      const quote = ch
      i++
      while (i < n) {
        const c = src[i]
        if (c === '\\') { i += 2; continue }
        if (c === quote) {
          if (src[i + 1] === quote) { i += 2; continue }
          i++
          break
        }
        i++
      }
      literals.push([start, i])
      continue
    }
    if (ch === '-' && src[i + 1] === '-') {
      const start = i
      const nl = src.indexOf('\n', i + 2)
      i = nl < 0 ? n : nl
      literals.push([start, i])
      continue
    }
    if (ch === '/' && src[i + 1] === '/') {
      // 与 CM dialect 的 slashComments: true 对齐：// 之后到行尾也算注释。
      const start = i
      const nl = src.indexOf('\n', i + 2)
      i = nl < 0 ? n : nl
      literals.push([start, i])
      continue
    }
    if (ch === '/' && src[i + 1] === '*') {
      const start = i
      const end = src.indexOf('*/', i + 2)
      i = end < 0 ? n : end + 2
      literals.push([start, i])
      continue
    }
    if (ch === '(') { open.push(i); i++; continue }
    if (ch === ')') {
      const start = open.pop()
      if (start != null) { pairs.set(start, i); pairs.set(i, start) }
      i++
      continue
    }
    i++
  }
  return { pairs, literals }
}

/** 扫描全文，返回 Map<括号字符索引, 配对括号字符索引>（( 和 ) 双向都可查）。 */
export function bracketPairs(text) {
  return scanSql(text).pairs
}

/** index 所在的字符串/注释区间（无则 null）。literals 按 from 升序，可提前结束。 */
function literalAt(literals, index) {
  for (const range of literals) {
    if (range[0] > index) break
    if (index < range[1]) return range
  }
  return null
}

/** 括号对内的选区（from = 左括号后，to = 右括号）；空/纯空白内区间返回 null。 */
function pairInnerRange(src, pairs, bracketIndex) {
  const match = pairs.get(bracketIndex)
  if (match == null) return null
  const from = Math.min(bracketIndex, match) + 1
  const to = Math.max(bracketIndex, match)
  if (to <= from) return null
  if (!src.slice(from, to).trim()) return null
  return { from, to }
}

/**
 * 括号内的选区（不含括号本身）。
 * index 不是 ( 或 )、括号未配对、括号内为空或只有空白 → null（调用方回退默认行为）。
 */
export function bracketInnerRange(text, index) {
  const src = String(text || '')
  const ch = src[index]
  if (ch !== '(' && ch !== ')') return null
  return pairInnerRange(src, bracketPairs(src), index)
}

/** 最内层（左括号最靠右）且内容区间覆盖 index 的括号对左括号索引；没有返回 -1。 */
function innermostOpenIndex(pairs, index) {
  let best = -1
  for (const [pos, match] of pairs) {
    if (pos > match) continue // 只遍历左括号条目
    if (pos + 1 <= index && index < match && pos > best) best = pos
  }
  return best
}

/**
 * 双击命中要选中的区间（不含括号本身）。
 * index 可以是 ( 或 ) 字符本身，也可以是括号内的空白字符（空格/制表/换行）；
 * 其它字符、字符串/注释里的位置、未配对括号、内容为空或纯空白 → null（回退默认行为）。
 */
export function bracketHitRange(text, index) {
  const src = String(text || '')
  if (!Number.isInteger(index) || index < 0 || index >= src.length) return null
  const ch = src[index]
  const onBracket = ch === '(' || ch === ')'
  if (!onBracket && !isSpaceChar(ch)) return null
  const scan = scanSql(src)
  if (onBracket) return pairInnerRange(src, scan.pairs, index)
  if (literalAt(scan.literals, index)) return null
  const open = innermostOpenIndex(scan.pairs, index)
  return open < 0 ? null : pairInnerRange(src, scan.pairs, open)
}
