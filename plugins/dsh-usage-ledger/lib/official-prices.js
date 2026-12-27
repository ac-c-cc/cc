/**
 * Read DeepSeek's published price table, and audit a profile's price config
 * against it.
 *
 * Kept apart from `scripts/check-prices.mjs` so tests can parse a fixture and
 * audit a config without running the CLI (that script fetches and exits).
 */

/** The machine-friendly pricing page; it renders as Markdown tables. */
export const OFFICIAL_PRICING_SOURCE = 'https://api-docs.deepseek.com/zh-cn/quick_start/pricing.md'

/** Model whose numbers the local routes are billed at. */
export const OFFICIAL_MODEL = 'deepseek-flash'

/** Metrics in the published table, keyed by how they read. */
const METRICS = [
  { key: 'cacheRead', label: '缓存命中' },
  { key: 'input', label: '缓存未命中' },
  { key: 'output', label: '输出' },
]

/** Metrics the audit compares; order is the display order. */
const AUDITED = ['input', 'cacheRead', 'output']

/** `"9:00"` → 540; anything unparseable → null. */
export function minutesOf(value) {
  const matched = /^(\d{1,2}):(\d{2})$/u.exec(String(value ?? '').trim())
  if (matched === null) return null
  const hours = Number(matched[1])
  const minutes = Number(matched[2])
  if (hours > 23 || minutes > 59) return null
  return hours * 60 + minutes
}

/** 540 → `"09:00"`. */
function clockText(minutes) {
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`
}

/**
 * Read the peak definition out of the footnote paragraph.
 *
 * The page states the peak hours in prose ("北京时间周一至周五（不含中国法定
 * 节假日）9:00 - 12:00、14:00 - 18:00 为高峰时段"), so the windows and the
 * weekday rule are parsed from that sentence rather than from a table row.
 * @param markdown - the pricing page source.
 * @returns `{ windows, weekdays, sentence }`.
 */
export function parsePeakWindows(markdown) {
  const sentence = /空闲时段价格为高峰时段价格的一半[^\n]*/u.exec(markdown)?.[0] ?? null
  const windows = []
  if (sentence !== null) {
    for (const matched of sentence.matchAll(/(\d{1,2}:\d{2})\s*[-–—~至]\s*(\d{1,2}:\d{2})/gu)) {
      const from = minutesOf(matched[1])
      const until = minutesOf(matched[2])
      if (from !== null && until !== null) windows.push({ from, until })
    }
  }
  const weekdays = sentence !== null && /周一至周五/u.test(sentence) ? [1, 2, 3, 4, 5] : null
  return { windows, weekdays, sentence }
}

/**
 * Extract the flash peak/off-peak prices and the peak definition.
 *
 * The value column is located from the model header row (`deepseek-flash`), not
 * from a hard-coded index, and a page without that header is rejected instead of
 * being parsed positionally: an inserted column must not shift the numbers.
 * @param markdown - the pricing page source.
 * @returns `{ prices, windows, weekdays, window, complete, reason }`.
 */
export function parseOfficialPrices(markdown) {
  const lines = markdown.split(/\r?\n/u)
  const rows = lines.map((line) => line.split('|').map((cell) => cell.trim()))
  const header = rows.find((cells) => cells.some((cell) => cell.startsWith(OFFICIAL_MODEL)))
  const valueIndex = header === undefined ? -1 : header.findIndex((cell) => cell.startsWith(OFFICIAL_MODEL))
  const { windows, weekdays, sentence } = parsePeakWindows(markdown)
  const prices = { peak: {}, offPeak: {} }
  if (valueIndex < 0) {
    return { prices, windows, weekdays, window: sentence, complete: false, reason: 'missing-model-column' }
  }
  for (const cells of rows) {
    if (cells.length <= valueIndex) continue
    if (!cells.some((cell) => cell.startsWith('价格'))) continue
    const metric = METRICS.find((entry) => cells.some((cell) => cell.includes(entry.label)))
    const period = cells.some((cell) => cell.includes('空闲时段'))
      ? 'offPeak'
      : cells.some((cell) => cell.includes('高峰时段'))
        ? 'peak'
        : null
    if (metric === undefined || period === null) continue
    const value = Number.parseFloat(cells[valueIndex].replace(/[^\d.]/gu, ''))
    if (Number.isFinite(value)) prices[period][metric.key] = value
  }
  const complete = METRICS.every(
    (metric) => typeof prices.peak[metric.key] === 'number' && typeof prices.offPeak[metric.key] === 'number',
  )
  return { prices, windows, weekdays, window: sentence, complete, reason: complete ? null : 'incomplete-table' }
}

/** The comparable numbers of one configured period. */
function tupleOf(period) {
  return { input: period.input, cacheRead: period.cacheRead ?? 0, output: period.output }
}

const sameTuple = (left, right) => AUDITED.every((key) => Number(left[key]) === Number(right[key]))
const show = (tuple) => `${tuple.input}/${tuple.cacheRead}/${tuple.output}`

/**
 * Audit one route's configured periods against the official table.
 *
 * The official scheme is `空闲价 = 兜底` (no `daily`, covers every hour the peak
 * windows leave out) plus one `高峰价` period per published window, limited to
 * the official weekdays. Both are checked: a config that inverts the two roles,
 * or that only prices part of the peak windows, would silently mis-bill.
 * @param periods - the route's price periods, in configured order.
 * @param official - a parsed official table.
 * @returns a list of human-readable problems (empty means in sync).
 */
export function auditRoutePeriods(periods, official) {
  const problems = []
  const peakPrices = official.prices.peak
  const offPeakPrices = official.prices.offPeak
  const roles = periods.map((period) => {
    const tuple = tupleOf(period)
    if (sameTuple(tuple, offPeakPrices)) return 'offPeak'
    if (sameTuple(tuple, peakPrices)) return 'peak'
    return 'unknown'
  })

  periods.forEach((period, index) => {
    if (roles[index] === 'unknown') {
      problems.push(
        `档位 ${show(tupleOf(period))} 既不是官方空闲 ${show(offPeakPrices)} 也不是官方高峰 ${show(peakPrices)}`,
      )
    }
    if (period.currency !== undefined && period.currency !== 'CNY') {
      problems.push(`币种应为 CNY（官方为人民币价），实际 ${period.currency}`)
    }
  })

  const fallback = periods.filter((period) => period.daily === undefined)
  if (fallback.length !== 1) problems.push(`兜底档（不带 daily）应恰好 1 条，实际 ${fallback.length} 条`)
  for (const period of fallback) {
    if (!sameTuple(tupleOf(period), offPeakPrices)) {
      problems.push(`兜底档应为官方空闲价 ${show(offPeakPrices)}，实际 ${show(tupleOf(period))}`)
    }
  }

  const declared = []
  for (const [index, period] of periods.entries()) {
    if (roles[index] !== 'peak') continue
    if (period.daily === undefined) {
      problems.push(`高峰价档 ${show(tupleOf(period))} 缺 daily 窗口：不写窗口会全天按高峰价计`)
      continue
    }
    const from = minutesOf(period.daily.from)
    const until = minutesOf(period.daily.until)
    if (from === null || until === null) {
      problems.push(`高峰档 daily 窗口无法解析：${period.daily.from}–${period.daily.until}`)
      continue
    }
    declared.push({ from, until })
    const weekdays = Array.isArray(period.daily.weekdays)
      ? period.daily.weekdays.map(Number).sort((left, right) => left - right)
      : null
    if (official.weekdays !== null) {
      const wanted = official.weekdays.join(',')
      const actual = weekdays === null ? '未设置' : weekdays.join(',')
      if (actual !== wanted) {
        problems.push(`高峰档 ${clockText(from)}–${clockText(until)} 的 weekdays 应为 ${wanted}（官方周一至周五），实际 ${actual}`)
      }
    }
    if (period.daily.excludeDates !== undefined && !Array.isArray(period.daily.excludeDates)) {
      problems.push('excludeDates 必须是日期数组')
    }
  }

  if (official.windows.length > 0) {
    const text = (window) => `${clockText(window.from)}–${clockText(window.until)}`
    const wanted = official.windows.map(text).sort()
    const actual = declared.map(text).sort()
    if (actual.join('、') !== wanted.join('、')) {
      problems.push(`高峰窗口应覆盖 ${wanted.join('、')}，实际 ${actual.length === 0 ? '无' : actual.join('、')}`)
    }
  }

  for (const [index, period] of periods.entries()) {
    if (period.daily !== undefined && roles[index] === 'offPeak') {
      problems.push(`空闲价档 ${show(tupleOf(period))} 不应带 daily：空闲价应作为不带窗口的兜底`)
    }
  }

  return problems
}
