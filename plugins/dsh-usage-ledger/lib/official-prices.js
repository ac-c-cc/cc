/**
 * Read DeepSeek's published price table.
 *
 * Kept apart from `scripts/check-prices.mjs` so tests can parse a fixture without
 * running the CLI (that script fetches and exits).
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

/**
 * Extract the flash peak/off-peak prices and the peak-window sentence.
 * @param markdown - the pricing page source.
 * @returns `{ prices: { peak, offPeak }, window, complete }`.
 */
export function parseOfficialPrices(markdown) {
  const prices = { peak: {}, offPeak: {} }
  let window = null
  for (const line of markdown.split(/\r?\n/u)) {
    const cells = line.split('|').map((cell) => cell.trim())
    if (cells.length < 6) continue
    if (cells[1].startsWith('价格')) {
      const metric = METRICS.find((entry) => cells[2].includes(entry.label))
      if (metric === undefined) continue
      const period = cells[3].includes('空闲') ? 'offPeak' : cells[3].includes('高峰') ? 'peak' : null
      if (period === null) continue
      const value = Number.parseFloat(cells[4].replace(/[^\d.]/gu, ''))
      if (Number.isFinite(value)) prices[period][metric.key] = value
    }
  }
  if (window === null) {
    // The peak definition lives in a footnote paragraph, not in a table row.
    const sentence = /空闲时段价格为高峰时段价格的一半[^\n]*/u.exec(markdown)
    if (sentence !== null) window = sentence[0]
  }
  const complete = METRICS.every(
    (metric) => typeof prices.peak[metric.key] === 'number' && typeof prices.offPeak[metric.key] === 'number',
  )
  return { prices, window, complete }
}
