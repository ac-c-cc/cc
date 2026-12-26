/**
 * dsh-usage-ledger — per-Turn token + cost ledger for the DeepSeek Harness Host.
 *
 * Two halves share one fold of the durable `session/event` stream:
 *
 * - the `usageLedger` session projection (client-visible) carries the per-Turn
 *   rows to the Web client, where this package's client half renders them under
 *   the composer;
 * - an append-only JSONL writer records the same rows for machine readers.
 *
 * Cost is priced by *effective time*: every Turn is priced with the price period
 * that was in force when that Turn ended, so a price change reprices the history
 * on the next publish instead of freezing one unit price forever. The projection
 * keeps tokens only, and `wire.view` adds the money, which is why editing the
 * price table reprices every row without replaying any session.
 *
 * @module dsh-usage-ledger
 */

import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { buildLedgerReport, costArray, ledgerRowKey, parseLedgerText, reconcileVoidedRows } from './report.js'

/** Cordis plugin name. */
export const name = 'usage-ledger'

/** The projection registry carries the client-visible rows; without it the fiber stays pending. */
export const inject = ['sessionProjections']

/** Client-visible projection key. The client half reads exactly this key. */
const LEDGER_KEY = 'usageLedger'

/** How many finished Turns the view ships as detail rows; the session total prices all of them. */
const MAX_TURNS = 20

/** Bumped when the state shape or fold semantics change; old checkpoints are discarded. */
const STATE_VERSION = 5

/** Currency assumed when a price period does not name one. */
const DEFAULT_CURRENCY = 'CNY'

/** Ledger defaults; a row of `cordis.patch.yml` overrides them. */
const DEFAULTS = Object.freeze({
  path: '~/.dsh/usage/token-ledger.jsonl',
  includeSubagents: true,
  includeZeroTurns: false,
  log: true,
  prices: undefined,
  timezone: undefined,
  // Settled Turns keep the money they cost; this flag is the explicit opt-out.
  repriceHistory: false,
})

/** Accepted configuration keys, so a typo fails loudly instead of silently. */
const CONFIG_KEYS = new Set(['path', 'includeSubagents', 'includeZeroTurns', 'log', 'prices', 'timezone', 'repriceHistory'])

/** Optional per-period keys, all expressed per 1,000,000 tokens. */
const PRICE_KEYS = new Set(['from', 'until', 'input', 'cacheRead', 'cacheWrite', 'output', 'currency', 'daily', 'excludeDates'])

/** Whether a value is a safe non-negative integer token count. */
function isCount(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** A safe non-negative integer, or null. */
function asCount(value) {
  return isCount(value) ? value : null
}

/** Whether a provider usage record carries the two required counts and no invalid optional ones. */
function isUsage(usage) {
  if (typeof usage !== 'object' || usage === null) return false
  if (!isCount(usage.inputTokens) || !isCount(usage.outputTokens)) return false
  for (const key of ['cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens', 'totalTokens']) {
    if (usage[key] !== undefined && !isCount(usage[key])) return false
  }
  return true
}

/**
 * The final `usage` chunk inside one durable Assistant stream.
 *
 * Mirrors `lastAssistantStreamChunk(stream, 'usage')` from `@deepseek-ai/dsh-llm`
 * without importing it, so this package stays dependency-free.
 * @param stream - compact stream records of one settlement.
 * @returns the usage record, or undefined.
 */
function lastStreamUsage(stream) {
  if (!Array.isArray(stream)) return undefined
  for (let index = stream.length - 1; index >= 0; index -= 1) {
    const record = stream[index]
    if (record === null || typeof record !== 'object') continue
    if (record.type !== 'chunk') continue
    const chunk = record.chunk
    if (chunk === null || typeof chunk !== 'object' || chunk.type !== 'usage') continue
    return isUsage(chunk.usage) ? chunk.usage : undefined
  }
  return undefined
}

/**
 * The provider usage one durable event settles.
 * @param event - a `session/event` payload.
 * @returns the usage record, or undefined when this event settles none.
 */
function usageOf(event) {
  const data = event.data
  if (typeof data !== 'object' || data === null) return undefined
  if (event.type === 'assistant/message') {
    return isUsage(data.usage) ? data.usage : lastStreamUsage(data.stream)
  }
  if (event.type === 'assistant/attempt') return lastStreamUsage(data.stream)
  return undefined
}

/**
 * The `turn/end` reason: a `TurnEndReasonMap` value keyed by `kind`,
 * with a bare string tolerated for hand-written test events.
 * @param event - the `turn/end` event.
 * @returns the reason kind, or null when unreported.
 */
function reasonOf(event) {
  const reason = event.data?.reason
  if (typeof reason === 'string') return reason
  if (typeof reason === 'object' && reason !== null && typeof reason.kind === 'string') return reason.kind
  return null
}

/** The routed provider/model one assembled Assistant message reports. */
function routeOf(event) {
  const source = event.data?.message?.source
  const provider = typeof source?.provider === 'string' && source.provider.length > 0 ? source.provider : undefined
  const model = typeof source?.model === 'string' && source.model.length > 0 ? source.model : undefined
  return provider !== undefined && model !== undefined ? `${provider}/${model}` : undefined
}

/** One Step's contribution: disjoint buckets plus reasoning when the provider reported it. */
function bucketFrom(usage) {
  return {
    uncachedInput: usage.inputTokens,
    cacheRead: usage.cacheReadTokens ?? 0,
    cacheWrite: usage.cacheWriteTokens ?? 0,
    output: usage.outputTokens,
    reasoning: isCount(usage.reasoningTokens) ? usage.reasoningTokens : null,
  }
}

/** Sum one Turn's Step buckets; reasoning stays null unless every Step reported it. */
function sumStepValues(byStep) {
  const steps = Object.values(byStep).map((entry) => entry?.tokens ?? entry)
  const totals = { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0 }
  let reasoning = 0
  let reasoningKnown = steps.length > 0
  for (const bucket of steps) {
    totals.uncachedInput += bucket.uncachedInput
    totals.cacheRead += bucket.cacheRead
    totals.cacheWrite += bucket.cacheWrite
    totals.output += bucket.output
    if (bucket.reasoning === null) reasoningKnown = false
    else reasoning += bucket.reasoning
  }
  return { ...totals, reasoning: reasoningKnown ? reasoning : null }
}

/**
 * One Step as a pricing tuple: `[at, routeIndex, uncachedInput, cacheRead, cacheWrite, output]`.
 *
 * Only the fields pricing needs survive in the state: the settlement instant, the
 * route (as an index into the Turn's `routes`) and the four buckets. `reasoning`
 * and the Step `total` stay Turn-level facts, so long Turns do not drag duplicate
 * fields through every checkpoint.
 */
function stepOf(entry, routes) {
  const tokens = entry?.tokens ?? entry
  const route = entry?.route ?? null
  return [
    entry?.at ?? null,
    route === null ? -1 : routes.indexOf(route),
    tokens.uncachedInput,
    tokens.cacheRead,
    tokens.cacheWrite,
    tokens.output,
  ]
}

/** The folded Steps of one Turn, in Step order, as pricing tuples. */
function stepsOf(byStep, routes) {
  return Object.keys(byStep)
    .map(Number)
    .sort((left, right) => left - right)
    .map((step) => stepOf(byStep[String(step)], routes))
}

/** The readable file form of one pricing tuple: route by name, buckets by key. */
function stepRecord(tuple, routes) {
  const index = tuple[1]
  return {
    at: tuple[0],
    route: typeof index === 'number' && index >= 0 && index < routes.length ? routes[index] : null,
    tokens: { uncachedInput: tuple[2], cacheRead: tuple[3], cacheWrite: tuple[4], output: tuple[5] },
  }
}

/** Read one Step (tuple or object form) back into priceable inputs. */
function stepPricing(step, routes) {
  if (Array.isArray(step)) {
    const index = step[1]
    return {
      at: typeof step[0] === 'number' ? step[0] : null,
      routes: typeof index === 'number' && index >= 0 && index < routes.length ? [routes[index]] : [],
      tokens: { uncachedInput: step[2], cacheRead: step[3], cacheWrite: step[4], output: step[5] },
    }
  }
  const tokens = step?.tokens ?? step
  const routesOfStep = typeof step?.route === 'string' && step.route.length > 0
    ? [step.route]
    : Array.isArray(step?.routes) ? step.routes : []
  return { at: step?.at ?? null, routes: routesOfStep, tokens }
}

/** The provider-reported money of one Turn: only when every Step reported the same currency. */
function realTotalOf(byStep) {
  const entries = Object.values(byStep)
  if (entries.length === 0) return null
  let amount = 0
  let currency
  for (const entry of entries) {
    const real = entry?.real
    if (real === undefined || real === null) return null
    if (currency !== undefined && real.currency !== currency) return null
    currency = real.currency
    amount += real.amount
  }
  return { amount: round6(amount), currency, provider: true }
}

/** Round a money figure to micro-units so the ledger stays readable. */
function round6(value) {
  return Math.round(value * 1e6) / 1e6
}

/** A bare calendar date (`2026-10-01`), resolved in the operator's timezone. */
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/u

/** Cached wall-clock readers, one formatter per IANA zone. */
const zoneFormatters = new Map()

/** The wall clock of one instant in a zone; local time when no zone is configured. */
function wallClock(at, zone) {
  if (zone === undefined) {
    const date = new Date(at)
    return { year: date.getFullYear(), month: date.getMonth() + 1, day: date.getDate(), hour: date.getHours(), minute: date.getMinutes(), second: date.getSeconds() }
  }
  let formatter = zoneFormatters.get(zone)
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: zone,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
    zoneFormatters.set(zone, formatter)
  }
  const parts = {}
  for (const part of formatter.formatToParts(at)) {
    if (part.type !== 'literal') parts[part.type] = Number(part.value)
  }
  return { year: parts.year, month: parts.month, day: parts.day, hour: parts.hour % 24, minute: parts.minute, second: parts.second }
}

/** How far the zone's wall clock is ahead of UTC at one instant. */
function zoneOffsetMs(at, zone) {
  const wall = wallClock(at, zone)
  return Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second) - Math.floor(at / 1000) * 1000
}

/** Midnight of one calendar day in a zone. */
function instantOfDate(year, month, day, zone) {
  if (zone === undefined) return new Date(year, month, day).getTime()
  const utc = Date.UTC(year, month, day)
  // Two passes settle the offset even when the date sits on a DST switch.
  return utc - zoneOffsetMs(utc - zoneOffsetMs(utc, zone), zone)
}

/**
 * Resolve one instant from a price period boundary.
 *
 * A bare `YYYY-MM-DD` means midnight in the configured `timezone` (local time when
 * unset) — the operator writes a date, not a UTC instant. Anything else goes
 * through `Date.parse`.
 * @param value - epoch milliseconds or any `Date.parse`-able string.
 * @param where - diagnostic prefix.
 * @param zone - IANA timezone name, or undefined for local time.
 * @returns epoch milliseconds.
 */
function parseInstant(value, where, zone) {
  const invalid = () =>
    new TypeError(`usage-ledger: ${where} must be epoch milliseconds or a date string such as "2026-11-01"`)
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.length > 0) {
    const date = DATE_ONLY.exec(value)
    if (date !== null) {
      const year = Number(date[1])
      const month = Number(date[2]) - 1
      const day = Number(date[3])
      const at = instantOfDate(year, month, day, zone)
      const wall = wallClock(at, zone)
      // `Date.parse('2026-02-30')` silently rolls over to March; a typo must not
      // become a price boundary, so the round-trip is checked instead.
      if (wall.year !== year || wall.month !== month + 1 || wall.day !== day) throw invalid()
      return at
    }
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  throw invalid()
}

/** Parse a `HH:MM` clock mark into minutes after local midnight. */
function parseClock(value, where) {
  const match = typeof value === 'string' ? /^(\d{2}):(\d{2})$/u.exec(value) : null
  if (match !== null) {
    const hours = Number(match[1])
    const minutes = Number(match[2])
    if (hours < 24 && minutes < 60) return hours * 60 + minutes
  }
  throw new TypeError(`usage-ledger: ${where} must be a local clock time such as "08:30"`)
}

/** Whether one instant falls inside a period's daily wall-clock window (may cross midnight). */
function inDailyWindow(daily, at, zone, wall) {
  const clock = wall ?? wallClock(at, zone)
  const minutes = clock.hour * 60 + clock.minute
  if (daily.from < daily.until) return minutes >= daily.from && minutes < daily.until
  // `from > until` wraps midnight, e.g. 22:00–06:00.
  return minutes >= daily.from || minutes < daily.until
}

/** ISO weekday of a wall-clock reading: 1 = Monday … 7 = Sunday. */
function isoWeekday(wall) {
  const day = new Date(Date.UTC(wall.year, wall.month - 1, wall.day)).getUTCDay()
  return day === 0 ? 7 : day
}

/** A wall-clock date as `YYYY-MM-DD`, the key used by `excludeDates`. */
function dateKey(wall) {
  const pad = (value) => String(value).padStart(2, '0')
  return `${wall.year}-${pad(wall.month)}-${pad(wall.day)}`
}

/**
 * Validate one price period.
 *
 * A period is active for `from <= endedAt < until`; both boundaries accept
 * epoch milliseconds or a date string. Omitting `from` starts at the epoch and
 * omitting `until` runs to the end of time, so one flat entry keeps working.
 * An optional `daily: { from: "00:30", until: "08:30" }` narrows the period to a
 * repeating local-time window, which is how off-peak discounts are expressed.
 * @param item - the raw period object.
 * @param where - diagnostic prefix.
 * @returns the normalized period.
 */
function normalizePeriod(item, where, zone) {
  if (typeof item !== 'object' || item === null || Array.isArray(item)) {
    throw new TypeError(`usage-ledger: ${where} must be an object`)
  }
  for (const key of Object.keys(item)) {
    if (!PRICE_KEYS.has(key)) throw new TypeError(`usage-ledger: unknown price key "${key}" in ${where}`)
  }
  const numbers = {}
  for (const key of ['input', 'cacheRead', 'cacheWrite', 'output']) {
    const value = item[key]
    if (value === undefined) throw new TypeError(`usage-ledger: ${where}.${key} is required`)
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new TypeError(`usage-ledger: ${where}.${key} must be a non-negative number`)
    }
    numbers[key] = value
  }
  const from = item.from === undefined ? 0 : parseInstant(item.from, `${where}.from`, zone)
  const until = item.until === undefined ? Infinity : parseInstant(item.until, `${where}.until`, zone)
  if (until <= from) throw new TypeError(`usage-ledger: ${where}.until must be later than ${where}.from`)
  const currency = item.currency === undefined ? DEFAULT_CURRENCY : item.currency
  if (typeof currency !== 'string' || currency.length === 0) {
    throw new TypeError(`usage-ledger: ${where}.currency must be a non-empty string`)
  }
  let daily
  if (item.daily !== undefined) {
    if (typeof item.daily !== 'object' || item.daily === null || Array.isArray(item.daily)) {
      throw new TypeError(`usage-ledger: ${where}.daily must be an object such as { from: "00:30", until: "08:30" }`)
    }
    for (const key of Object.keys(item.daily)) {
      if (key !== 'from' && key !== 'until' && key !== 'weekdays') {
        throw new TypeError(`usage-ledger: unknown daily key "${key}" in ${where}`)
      }
    }
    const windowFrom = parseClock(item.daily.from, `${where}.daily.from`)
    const windowUntil = parseClock(item.daily.until, `${where}.daily.until`)
    if (windowUntil === windowFrom) {
      throw new TypeError(`usage-ledger: ${where}.daily window must not be empty`)
    }
    let weekdays
    if (item.daily.weekdays !== undefined) {
      if (!Array.isArray(item.daily.weekdays) || item.daily.weekdays.length === 0) {
        throw new TypeError(`usage-ledger: ${where}.daily.weekdays must be a non-empty array of 1–7`)
      }
      weekdays = new Set()
      for (const day of item.daily.weekdays) {
        if (!Number.isInteger(day) || day < 1 || day > 7) {
          throw new TypeError(`usage-ledger: ${where}.daily.weekdays[] must be integers 1 (Monday) to 7 (Sunday)`)
        }
        weekdays.add(day)
      }
    }
    daily = { from: windowFrom, until: windowUntil, weekdays }
  }
  let excludeDates
  if (item.excludeDates !== undefined) {
    if (!Array.isArray(item.excludeDates)) {
      throw new TypeError(`usage-ledger: ${where}.excludeDates must be an array of "YYYY-MM-DD" dates`)
    }
    excludeDates = new Set()
    for (const entry of item.excludeDates) {
      const date = typeof entry === 'string' ? DATE_ONLY.exec(entry) : null
      if (date === null) throw new TypeError(`usage-ledger: ${where}.excludeDates[] must be "YYYY-MM-DD"`)
      const year = Number(date[1])
      const month = Number(date[2]) - 1
      const day = Number(date[3])
      const wall = wallClock(instantOfDate(year, month, day, zone), zone)
      if (wall.year !== year || wall.month !== month + 1 || wall.day !== day) {
        throw new TypeError(`usage-ledger: ${where}.excludeDates[] "${entry}" is not a real date`)
      }
      excludeDates.add(entry)
    }
  }
  return { from, until, input: numbers.input, cacheRead: numbers.cacheRead, cacheWrite: numbers.cacheWrite, output: numbers.output, currency, daily, excludeDates, zone }
}

/**
 * Normalize the price table: route → one flat entry or a list of effective-dated periods.
 * @param raw - `config.prices`.
 * @returns route → periods sorted by `from`, or undefined when unconfigured.
 */
function normalizePrices(raw, zone) {
  if (raw === undefined) return undefined
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new TypeError('usage-ledger: config.prices must be an object keyed by "provider/model"')
  }
  const table = new Map()
  for (const [route, entry] of Object.entries(raw)) {
    const list = Array.isArray(entry) ? entry : [entry]
    if (list.length === 0) {
      throw new TypeError(`usage-ledger: config.prices["${route}"] must contain at least one price period`)
    }
    const periods = list.map((item, index) =>
      normalizePeriod(
        item,
        list.length === 1 ? `config.prices["${route}"]` : `config.prices["${route}"][${index}]`,
        zone,
      ),
    )
    periods.sort((left, right) => left.from - right.from)
    table.set(route, periods)
  }
  return table
}

/**
 * The period in force at one instant.
 *
 * A period with a `daily` window only wins inside that window; when both a
 * windowed and an all-day period match, the windowed one is the more specific
 * answer (a peak/off-peak pair must not depend on list order).
 * @param periods - sorted periods of one route.
 * @param at - epoch milliseconds to price.
 * @returns the winning period, or undefined when the instant falls outside the table.
 */
function periodFor(periods, at) {
  let winner
  for (const period of periods) {
    if (period.from > at || at >= period.until) continue
    const wall = wallClock(at, period.zone)
    // A statutory holiday behaves like a weekend: every windowed period stays off.
    if (period.excludeDates !== undefined && period.excludeDates.has(dateKey(wall))) continue
    if (period.daily !== undefined) {
      if (period.daily.weekdays !== undefined && !period.daily.weekdays.has(isoWeekday(wall))) continue
      if (!inDailyWindow(period.daily, at, period.zone, wall)) continue
    }
    if (winner === undefined) winner = period
    else if (period.daily !== undefined && winner.daily === undefined) winner = period
    else if (period.daily === undefined && winner.daily !== undefined) continue
    else if (period.from > winner.from) winner = period
  }
  return winner
}

/**
 * Cost of one settlement at one instant, or null when it cannot be proven.
 *
 * A settlement spanning several routes has no single price; such rows keep
 * `cost: null` and rely on `routes` for a later, price-table-aware audit.
 * @param routes - routes the settlement actually used.
 * @param tokens - the summed buckets, `total` included.
 * @param at - epoch milliseconds to price, or null.
 * @param prices - normalized price table.
 * @returns `{ amount, currency, priceFrom? }`, or null.
 */
function costAt(routes, tokens, at, prices) {
  if (prices === undefined || routes.length !== 1 || at === null) return null
  const periods = prices.get(routes[0])
  if (periods === undefined) return null
  const period = periodFor(periods, at)
  if (period === undefined) return null
  const micro = (count, unit) => (count * unit) / 1_000_000
  return {
    amount: micro(tokens.uncachedInput, period.input) +
      micro(tokens.cacheRead, period.cacheRead) +
      micro(tokens.cacheWrite, period.cacheWrite) +
      micro(tokens.output, period.output),
    currency: period.currency,
    ...(period.from > 0 ? { priceFrom: new Date(period.from).toISOString() } : {}),
  }
}

/** The same money rounded to the ledger's micro-unit precision. */
function costOf(routes, tokens, at, prices) {
  const cost = costAt(routes, tokens, at, prices)
  return cost === null ? null : { ...cost, amount: round6(cost.amount) }
}

/**
 * Money the provider itself reported for one settlement, when it reports any.
 *
 * The real bill beats every estimate, so it is preferred wherever present: a
 * `usage.cost` number, a `usage.costAmount` number, or `usage.cost` as
 * `{ amount, currency }`. Everything else keeps falling back to the price table,
 * which is what covers voucher-redeemed and failed-to-report Turns.
 * @param usage - the provider usage record.
 * @returns `{ amount, currency }`, or undefined when the provider reported none.
 */
function realCostOf(usage) {
  if (typeof usage !== 'object' || usage === null) return undefined
  const raw = usage.cost ?? usage.costAmount
  const fallback = typeof usage.currency === 'string' && usage.currency.length > 0 ? usage.currency : DEFAULT_CURRENCY
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return { amount: round6(raw), currency: fallback }
  if (typeof raw === 'object' && raw !== null && typeof raw.amount === 'number' && Number.isFinite(raw.amount) && raw.amount >= 0) {
    const currency = typeof raw.currency === 'string' && raw.currency.length > 0 ? raw.currency : fallback
    return { amount: round6(raw.amount), currency }
  }
  return undefined
}

/**
 * Price one Turn from its Steps.
 *
 * A Turn that crosses a price boundary (a daily off-peak window, an adjustment
 * date) is billed Step by Step, so each Step pays the period in force when it
 * settled. A single-Step Turn keeps the documented Turn-level rule and is priced
 * at its end time. Turns without Steps (older checkpoints) fall back to the
 * whole-Turn rule.
 * @param row - a projection row: `{ routes, tokens, endedAt, steps?, real? }`.
 * @param prices - normalized price table.
 * @returns `{ amount, currency, priceFrom? }`, or null.
 */
function costOfTurn(row, prices) {
  if (typeof row.real === 'object' && row.real !== null && typeof row.real.amount === 'number') {
    return { amount: round6(row.real.amount), currency: row.real.currency, ...(row.real.provider === true ? { provider: true } : {}) }
  }
  const routes = Array.isArray(row.routes) ? row.routes : []
  const steps = Array.isArray(row.steps) ? row.steps : []
  if (steps.length === 0) return costOf(routes, row.tokens, row.endedAt, prices)
  const first = stepPricing(steps[0], routes)
  if (steps.length === 1) return costOf(first.routes, first.tokens, row.endedAt ?? first.at, prices)

  let amount = 0
  let currency
  let priceFrom
  for (const step of steps) {
    const pricing = stepPricing(step, routes)
    // Sum the unrounded Step amounts and round once: a 100-Step Turn must not
    // carry 100 rounding errors into the session total.
    const cost = costAt(pricing.routes, pricing.tokens, pricing.at, prices)
    if (cost === null) return null
    if (currency !== undefined && cost.currency !== currency) return null
    currency = cost.currency
    if (cost.priceFrom !== undefined && (priceFrom === undefined || cost.priceFrom > priceFrom)) priceFrom = cost.priceFrom
    amount += cost.amount
  }
  return { amount: round6(amount), currency, ...(priceFrom === undefined ? {} : { priceFrom }) }
}

/** Validate and normalize the plugin configuration; unknown keys are a composition error. */
function normalizeConfig(raw) {
  const config = raw === undefined || raw === null ? {} : raw
  if (typeof config !== 'object' || Array.isArray(config)) throw new TypeError('usage-ledger: config must be an object')
  for (const key of Object.keys(config)) {
    if (!CONFIG_KEYS.has(key)) throw new TypeError(`usage-ledger: unknown config key "${key}"`)
  }
  const merged = { ...DEFAULTS, ...config }
  if (typeof merged.path !== 'string' || merged.path.length === 0) {
    throw new TypeError('usage-ledger: config.path must be a non-empty string')
  }
  for (const key of ['includeSubagents', 'includeZeroTurns', 'log', 'repriceHistory']) {
    if (typeof merged[key] !== 'boolean') throw new TypeError(`usage-ledger: config.${key} must be a boolean`)
  }
  const zone = merged.timezone
  if (zone !== undefined) {
    if (typeof zone !== 'string' || zone.length === 0) {
      throw new TypeError('usage-ledger: config.timezone must be an IANA name such as "Asia/Shanghai"')
    }
    // `Intl` is the authority: an unknown zone must fail at composition, not at read time.
    try {
      new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(0)
    } catch {
      throw new TypeError(`usage-ledger: config.timezone "${zone}" is not a known IANA timezone`)
    }
  }
  return { ...merged, prices: normalizePrices(merged.prices, zone) }
}

/** Resolve the configured ledger path: `~` is the user home, relative paths live under it. */
function resolveLedgerPath(input) {
  if (input === '~') return homedir()
  if (input.startsWith('~/') || input.startsWith('~\\')) return join(homedir(), input.slice(2))
  return isAbsolute(input) ? input : join(homedir(), input)
}

/** The empty projection state. JSON-serializable: the cache checkpoints it. */
function initState() {
  return {
    totals: { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0, total: 0 },
    turns: [],
    open: null,
  }
}

/** Fold one durable event into the ledger state; unchanged state keeps its reference. */
function reduceLedger(state, event, prices) {
  const data = event.data
  switch (event.type) {
    case 'turn/start': {
      const turn = asCount(data?.turn)
      if (turn === null) return state
      return { ...state, open: { turn, startedAt: asCount(event.time), byStep: {}, routes: [] } }
    }
    case 'llm/retry-started': {
      const open = state.open
      if (open === null) return state
      if (asCount(data?.turn) !== open.turn) return state
      const step = asCount(data?.step)
      if (step === null || open.byStep[String(step)] === undefined) return state
      const byStep = { ...open.byStep }
      delete byStep[String(step)]
      return { ...state, open: { ...open, byStep } }
    }
    case 'assistant/attempt':
    case 'assistant/message': {
      const open = state.open
      if (open === null) return state
      if (asCount(data?.turn) !== open.turn) return state
      const step = asCount(data?.step)
      if (step === null) return state
      const usage = usageOf(event)
      const route = routeOf(event)
      const previous = open.byStep[String(step)]
      const tokens = usage !== undefined ? bucketFrom(usage) : previous?.tokens ?? previous
      if (tokens === undefined) {
        // A message without usage still reports the route the Turn ran on.
        if (route === undefined || open.routes.includes(route)) return state
        return { ...state, open: { ...open, routes: [...open.routes, route] } }
      }
      const entry = {
        at: asCount(event.time) ?? previous?.at ?? null,
        route: route ?? previous?.route ?? null,
        // Real provider money wins over every price-table estimate.
        real: (usage === undefined ? undefined : realCostOf(usage)) ?? previous?.real ?? null,
        tokens,
      }
      let next = { ...state, open: { ...open, byStep: { ...open.byStep, [String(step)]: entry } } }
      if (route !== undefined && !next.open.routes.includes(route)) {
        next = { ...next, open: { ...next.open, routes: [...next.open.routes, route] } }
      }
      return next
    }
    case 'turn/end': {
      const open = state.open
      if (open === null) return state
      if (asCount(data?.turn) !== open.turn) return state
      const tokens = sumStepValues(open.byStep)
      const total = tokens.uncachedInput + tokens.cacheRead + tokens.cacheWrite + tokens.output
      if (total === 0) return { ...state, open: null }
      const endedAt = asCount(event.time)
      const steps = stepsOf(open.byStep, open.routes)
      const row = {
        turn: open.turn,
        reason: reasonOf(event),
        routes: open.routes,
        tokens: { ...tokens, total },
        endedAt,
        durationMs:
          open.startedAt === null || endedAt === null || endedAt < open.startedAt ? null : endedAt - open.startedAt,
        // Steps are the pricing inputs: a Turn crossing an off-peak window or an
        // adjustment date must pay each side with its own period.
        steps,
        real: realTotalOf(open.byStep),
      }
      // Freeze the money now: a later price change must not rewrite what a settled
      // Turn already cost. `repriceHistory` is the explicit escape hatch.
      row.cost = costOfTurn(row, prices)
      return {
        totals: {
          uncachedInput: state.totals.uncachedInput + tokens.uncachedInput,
          cacheRead: state.totals.cacheRead + tokens.cacheRead,
          cacheWrite: state.totals.cacheWrite + tokens.cacheWrite,
          output: state.totals.output + tokens.output,
          // Unknown reasoning is sticky: one Turn that never reported it makes the
          // session figure unknown instead of quietly undercounting.
          reasoning:
            state.totals.reasoning === null || tokens.reasoning === null ? null : state.totals.reasoning + tokens.reasoning,
          total: state.totals.total + total,
        },
        // Every settled Turn stays in the state: pricing a Turn needs its own
        // buckets, routes and end time, so trimming rows would silently undercount
        // the session total. The view trims only the detail rows it ships.
        turns: [...state.turns, row],
        open: null,
      }
    }
    default:
      return state
  }
}

/** Validate one token bucket record: the four disjoint counts plus optional reasoning. */
function assertBuckets(value, where) {
  if (typeof value !== 'object' || value === null) throw new TypeError(`usage-ledger: ${where} must be an object`)
  for (const key of ['uncachedInput', 'cacheRead', 'cacheWrite', 'output']) {
    if (!isCount(value[key])) throw new TypeError(`usage-ledger: ${where}.${key} must be a count`)
  }
  if (value.reasoning !== undefined && value.reasoning !== null && !isCount(value.reasoning)) {
    throw new TypeError(`usage-ledger: ${where}.reasoning must be a count or null`)
  }
}

/** Validate a route list; pricing reads `routes[0]`, so a missing list is fatal. */
function assertRoutes(value, where) {
  if (!Array.isArray(value)) throw new TypeError(`usage-ledger: ${where} must be an array`)
  for (const route of value) {
    if (typeof route !== 'string' || route.length === 0) throw new TypeError(`usage-ledger: ${where}[] must be non-empty strings`)
  }
}

/** Validate a projection state (used for cache rows); unknown shapes must not survive. */
function parseState(value) {
  if (typeof value !== 'object' || value === null) throw new TypeError('usage-ledger: projection state must be an object')
  const { totals, turns, open } = value
  if (typeof totals !== 'object' || totals === null) throw new TypeError('usage-ledger: projection state.totals must be an object')
  for (const key of ['uncachedInput', 'cacheRead', 'cacheWrite', 'output', 'total']) {
    if (!isCount(totals[key])) throw new TypeError(`usage-ledger: projection state.totals.${key} must be a count`)
  }
  if (totals.reasoning !== undefined && totals.reasoning !== null && !isCount(totals.reasoning)) {
    throw new TypeError('usage-ledger: projection state.totals.reasoning must be a count or null')
  }
  if (!Array.isArray(turns)) throw new TypeError('usage-ledger: projection state.turns must be an array')
  for (const row of turns) {
    if (typeof row !== 'object' || row === null || !isCount(row.turn)) {
      throw new TypeError('usage-ledger: projection state.turns[] must carry a turn number')
    }
    assertBuckets(row.tokens, 'projection state.turns[].tokens')
    if (!isCount(row.tokens.total)) throw new TypeError('usage-ledger: projection state.turns[].tokens must carry a total')
    // A row without routes cannot be priced, and `wire.view` would throw on it.
    assertRoutes(row.routes, 'projection state.turns[].routes')
    if (row.endedAt !== null && row.endedAt !== undefined && !isCount(row.endedAt)) {
      throw new TypeError('usage-ledger: projection state.turns[].endedAt must be a timestamp or null')
    }
    if (row.steps !== undefined) {
      if (!Array.isArray(row.steps)) throw new TypeError('usage-ledger: projection state.turns[].steps must be an array')
      for (const step of row.steps) {
        if (Array.isArray(step)) {
          // Pricing tuple: [at, routeIndex, uncachedInput, cacheRead, cacheWrite, output].
          if (step.length !== 6) throw new TypeError('usage-ledger: projection state.turns[].steps[] must carry six pricing fields')
          if (step[0] !== null && !isCount(step[0])) {
            throw new TypeError('usage-ledger: projection state.turns[].steps[][0] must be a timestamp or null')
          }
          if (!Number.isInteger(step[1]) || step[1] < -1) {
            throw new TypeError('usage-ledger: projection state.turns[].steps[][1] must be a route index')
          }
          for (const index of [2, 3, 4, 5]) {
            if (!isCount(step[index])) {
              throw new TypeError(`usage-ledger: projection state.turns[].steps[][${index}] must be a count`)
            }
          }
          continue
        }
        if (typeof step !== 'object' || step === null) {
          throw new TypeError('usage-ledger: projection state.turns[].steps[] must be an object or a pricing tuple')
        }
        assertBuckets(step.tokens, 'projection state.turns[].steps[].tokens')
        if (step.at !== null && step.at !== undefined && !isCount(step.at)) {
          throw new TypeError('usage-ledger: projection state.turns[].steps[].at must be a timestamp or null')
        }
        if (step.route !== null && step.route !== undefined && (typeof step.route !== 'string' || step.route.length === 0)) {
          throw new TypeError('usage-ledger: projection state.turns[].steps[].route must be a route or null')
        }
      }
    }
    if (row.real !== undefined && row.real !== null) {
      if (typeof row.real !== 'object' || typeof row.real.amount !== 'number' || typeof row.real.currency !== 'string') {
        throw new TypeError('usage-ledger: projection state.turns[].real must carry a numeric amount and a currency')
      }
    }
    if (row.cost !== undefined && row.cost !== null) {
      if (typeof row.cost !== 'object' || typeof row.cost.amount !== 'number' || typeof row.cost.currency !== 'string') {
        throw new TypeError('usage-ledger: projection state.turns[].cost must carry a numeric amount and a currency')
      }
    }
  }
  if (open !== null) {
    if (typeof open !== 'object' || !isCount(open.turn)) {
      throw new TypeError('usage-ledger: projection state.open must be null or an open turn')
    }
    assertRoutes(open.routes, 'projection state.open.routes')
    if (typeof open.byStep !== 'object' || open.byStep === null || Array.isArray(open.byStep)) {
      throw new TypeError('usage-ledger: projection state.open.byStep must be an object')
    }
    for (const [step, entry] of Object.entries(open.byStep)) {
      assertBuckets(entry?.tokens ?? entry, `projection state.open.byStep["${step}"]`)
    }
    if (open.startedAt !== null && !isCount(open.startedAt)) {
      throw new TypeError('usage-ledger: projection state.open.startedAt must be a timestamp or null')
    }
  }
  return value
}

/** Validate the client-visible view. */
function parseView(value) {
  if (typeof value !== 'object' || value === null) throw new TypeError('usage-ledger: view must be an object')
  const { totals, costs, unpriced, timezone, turns } = value
  if (typeof totals !== 'object' || totals === null || !isCount(totals.total)) {
    throw new TypeError('usage-ledger: view.totals.total must be a count')
  }
  if (!Array.isArray(costs)) throw new TypeError('usage-ledger: view.costs must be an array')
  for (const cost of costs) {
    if (typeof cost !== 'object' || cost === null || typeof cost.amount !== 'number' || typeof cost.currency !== 'string') {
      throw new TypeError('usage-ledger: view.costs[] must carry a numeric amount and a currency')
    }
  }
  if (!isCount(unpriced)) throw new TypeError('usage-ledger: view.unpriced must be a count')
  if (timezone !== null && timezone !== undefined && typeof timezone !== 'string') {
    throw new TypeError('usage-ledger: view.timezone must be a zone name or null')
  }
  if (!Array.isArray(turns)) throw new TypeError('usage-ledger: view.turns must be an array')
  for (const row of turns) {
    if (typeof row !== 'object' || row === null || !isCount(row.turn)) {
      throw new TypeError('usage-ledger: view.turns[] must carry a turn number')
    }
    if (row.cost !== undefined && row.cost !== null) {
      if (typeof row.cost !== 'object' || typeof row.cost.amount !== 'number' || typeof row.cost.currency !== 'string') {
        throw new TypeError('usage-ledger: view.turns[].cost must carry a numeric amount and a currency')
      }
    }
  }
  return value
}

/** The `usageLedger` projection definition for one plugin fiber. */
function ledgerProjection(config) {
  const views = new WeakMap()
  return {
    key: LEDGER_KEY,
    stateVersion: STATE_VERSION,
    stateSchema: { parse: parseState },
    init: () => initState(),
    apply: (state, event) => reduceLedger(state, event, config.prices),
    wire: {
      viewSchema: { parse: parseView },
      view: (state) => {
        const cached = views.get(state)
        if (cached !== undefined) return cached
        // Money lives in the view, not in the state: editing the price table
        // reprices every kept Turn without replaying a single event. Every Turn is
        // priced for the session total; only the newest rows travel as detail.
        // Costs stay separated per currency — adding CNY to USD would be a lie.
        const costs = new Map()
        let unpriced = 0
        const priced = state.turns.map((row) => {
          // Settled Turns carry the money they cost when they settled; repricing only
          // happens for rows that had no price yet, or when `repriceHistory` is on.
          const frozen = typeof row.cost === 'object' && row.cost !== null
          const cost = config.repriceHistory || !frozen ? costOfTurn(row, config.prices) : row.cost
          if (cost === null) unpriced += 1
          else costs.set(cost.currency, (costs.get(cost.currency) ?? 0) + cost.amount)
          // Steps and the raw provider figure stay in the Host: the client renders
          // the priced row, not the pricing inputs.
          const { steps, real, ...detail } = row
          return { ...detail, cost }
        })
        const timezone = config.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? null
        const value = { totals: state.totals, costs: costArray(costs), unpriced, timezone, turns: priced.slice(-MAX_TURNS) }
        views.set(state, value)
        return value
      },
    },
  }
}

/**
 * Append-only JSONL writer. It folds the same events independently of the
 * projection registry so its rows never depend on projection timing.
 */
function createWriter(config, ledgerPath, onAppend) {
  const states = new WeakMap()
  let writeFailureLogged = false

  const writeLine = (record) => {
    try {
      mkdirSync(dirname(ledgerPath), { recursive: true })
      appendFileSync(ledgerPath, `${JSON.stringify(record)}\n`, 'utf8')
      return true
    } catch (error) {
      if (!writeFailureLogged) {
        writeFailureLogged = true
        console.log(`[usage-ledger] cannot append ${ledgerPath}: ${error instanceof Error ? error.message : String(error)}`)
      }
      return false
    }
  }

  // A writer attached mid-Turn missed that Turn's earlier Steps. Wait for an
  // explicit turn/start instead of logging an undercounted settlement.
  const fresh = () => ({ active: false, turn: null, startedAt: null, byStep: {}, routes: [] })

  const flush = (session, state, event) => {
    const turn = asCount(event.data?.turn)
    const mismatched = state.turn !== null && turn !== state.turn
    const tokens = sumStepValues(state.byStep)
    const total = tokens.uncachedInput + tokens.cacheRead + tokens.cacheWrite + tokens.output
    const endedAt = asCount(event.time)
    const durationMs =
      state.startedAt === null || endedAt === null || endedAt < state.startedAt ? null : endedAt - state.startedAt
    const routes = state.routes
    // The file keeps the readable Step form (`route` by name, buckets by key) so
    // `jq '.steps[].tokens.cacheRead'` works; only the in-memory state is compact.
    const steps = stepsOf(state.byStep, routes).map((tuple) => stepRecord(tuple, routes))
    const real = realTotalOf(state.byStep)
    const header = session?.header
    const origin = typeof header?.origin === 'string' ? header.origin : null
    const isSubagent = origin === 'subagent'

    state.turn = null
    state.active = false
    state.startedAt = null
    state.byStep = {}
    state.routes = []

    if (mismatched) return
    if (total === 0 && !config.includeZeroTurns) return
    if (isSubagent && !config.includeSubagents) return

    const row = {
      at: endedAt === null ? new Date().toISOString() : new Date(endedAt).toISOString(),
      session: typeof session?.id === 'string' ? session.id : null,
      cwd: typeof header?.cwd === 'string' ? header.cwd : null,
      origin,
      turn,
      reason: reasonOf(event),
      routes,
      tokens: { ...tokens, total },
      steps,
      ...(real === null ? {} : { real }),
      cost: costOfTurn({ routes, tokens: { ...tokens, total }, endedAt, steps, real }, config.prices),
      ...(durationMs === null ? {} : { durationMs }),
    }
    if (!writeLine(row)) return
    try {
      onAppend?.(row)
    } catch {
      // A push notification failure must never break the durable ledger write.
    }
    if (config.log) {
      const money = row.cost === null ? 'unpriced' : `${row.cost.amount} ${row.cost.currency}`
      console.log(`[usage-ledger] turn ${turn ?? '?'} ${routes.length === 0 ? 'unknown route' : routes.join(',')} ${total} tok ${money}`)
    }
  }

  return (session, event) => {
    if (session === null || typeof session !== 'object') return
    if (event === null || typeof event !== 'object') return
    let state = states.get(session)
    if (state === undefined) {
      state = fresh()
      states.set(session, state)
    }
    const data = event.data
    switch (event.type) {
      case 'turn/start':
        state.active = true
        state.turn = asCount(data?.turn)
        state.startedAt = asCount(event.time)
        state.byStep = {}
        state.routes = []
        return
      case 'llm/retry-started':
        if (!state.active) return
        if (asCount(data?.turn) === state.turn || state.turn === null) {
          const step = asCount(data?.step)
          if (step !== null) delete state.byStep[String(step)]
        }
        return
      case 'assistant/attempt':
      case 'assistant/message': {
        if (!state.active) return
        if (state.turn !== null && asCount(data?.turn) !== state.turn) return
        const step = asCount(data?.step)
        if (step === null) return
        const usage = usageOf(event)
        const route = routeOf(event)
        const previous = state.byStep[String(step)]
        if (usage !== undefined) {
          state.byStep[String(step)] = {
            at: asCount(event.time) ?? previous?.at ?? null,
            route: route ?? previous?.route ?? null,
            real: realCostOf(usage) ?? previous?.real ?? null,
            tokens: bucketFrom(usage),
          }
        } else if (route !== undefined && previous !== undefined) {
          previous.route = route
        }
        if (route !== undefined && !state.routes.includes(route)) state.routes.push(route)
        return
      }
      case 'turn/end':
        if (!state.active) return
        flush(session, state, event)
        return
      default:
        return
    }
  }
}

/**
 * Incremental reader of the append-only ledger.
 *
 * The file only ever grows, so re-reading it in full on every settings request
 * and on every SSE tick is wasted work. This keeps one parsed snapshot and reads
 * just the bytes appended since the last call; a torn trailing line stays
 * unparsed until its newline arrives. A shrunk file (or a deleted one) resets
 * the snapshot instead of serving stale rows.
 * @param ledgerPath - absolute path of the JSONL ledger.
 */
export function createLedgerCache(ledgerPath) {
  const TAIL_BYTES = 128
  const HEAD_BYTES = 512
  let snapshot = { rows: [], skippedRows: 0 }
  let offset = 0
  let head = Buffer.alloc(0)
  let tail = Buffer.alloc(0)

  const reset = () => {
    snapshot = { rows: [], skippedRows: 0 }
    offset = 0
    head = Buffer.alloc(0)
    tail = Buffer.alloc(0)
    return snapshot
  }

  /** Read `length` bytes at `position`, or null when the file is shorter there. */
  const readBytes = (position, length) => {
    const buffer = Buffer.alloc(length)
    const fd = openSync(ledgerPath, 'r')
    try {
      let filled = 0
      while (filled < length) {
        const bytes = readSync(fd, buffer, filled, length - filled, position + filled)
        if (bytes === 0) break
        filled += bytes
      }
      return filled === length ? buffer : null
    } finally {
      closeSync(fd)
    }
  }

  /**
   * Whether the bytes already consumed are still the same ones.
   *
   * Size alone cannot tell an append from a rotation: a replaced or rewritten file
   * may be longer, equal, or shorter. The head and the tail of the consumed region
   * are cheap (640 B) and catch all three, independent of mtime granularity.
   */
  const consumedBytesIntact = () => {
    const headNow = readBytes(0, head.length)
    if (headNow === null || !headNow.equals(head)) return false
    const tailNow = readBytes(offset - tail.length, tail.length)
    return tailNow !== null && tailNow.equals(tail)
  }

  return {
    /** @returns {{ rows: object[], skippedRows: number }} the snapshot after absorbing new bytes. */
    read() {
      let stat
      try {
        stat = statSync(ledgerPath)
        // A configured path that is not a file is a composition error, not an empty ledger.
        if (!stat.isFile()) throw new TypeError(`usage-ledger: ${ledgerPath} is not a file`)
      } catch (error) {
        if (error instanceof Error && error.code === 'ENOENT') return reset()
        throw error
      }
      const size = stat.size
      // Truncation, an in-place rewrite with the same byte length, and a rotation
      // that replaced the consumed prefix all invalidate the snapshot.
      if (offset > 0 && (size < offset || !consumedBytesIntact())) reset()
      if (size === offset) return snapshot
      const length = size - offset
      const buffer = Buffer.alloc(length)
      const fd = openSync(ledgerPath, 'r')
      let filled = 0
      try {
        while (filled < length) {
          const bytes = readSync(fd, buffer, filled, length - filled, offset + filled)
          if (bytes === 0) break
          filled += bytes
        }
      } finally {
        closeSync(fd)
      }
      if (filled === 0) return snapshot
      const chunk = buffer.subarray(0, filled)
      // Only whole lines are parsed; the tail after the last newline is re-read next time.
      const cut = chunk.lastIndexOf(0x0a) + 1
      if (cut > 0) {
        const parsed = parseLedgerText(chunk.subarray(0, cut).toString('utf8'))
        snapshot = { rows: [...snapshot.rows, ...parsed.rows], skippedRows: snapshot.skippedRows + parsed.skippedRows }
        tail = Buffer.concat([tail, chunk.subarray(0, cut)]).subarray(-TAIL_BYTES)
        if (head.length < HEAD_BYTES) head = Buffer.concat([head, chunk.subarray(0, cut)]).subarray(0, HEAD_BYTES)
      }
      offset += cut
      return snapshot
    },
  }
}

/** Directory scan fallback when sessionQuery is unavailable on this Host. */
function scanPersistedSessionIds() {
  const ids = new Set()
  const root = join(homedir(), '.dsh', 'sessions')
  let workspaces
  try {
    workspaces = readdirSync(root, { withFileTypes: true })
  } catch {
    return ids
  }
  for (const workspace of workspaces) {
    if (!workspace.isDirectory()) continue
    let entries
    try {
      entries = readdirSync(join(root, workspace.name), { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (existsSync(join(root, workspace.name, entry.name, 'session.v4.jsonl.zstd'))) ids.add(entry.name)
    }
  }
  return ids
}

/** The stored header fields that are safe and useful in the general ledger. */
function sessionInfoOf(header) {
  const info = { title: null }
  if (typeof header?.cwd === 'string') info.cwd = header.cwd
  if (typeof header?.origin === 'string') info.origin = header.origin
  if (typeof header?.parentSession === 'string') info.parentSession = header.parentSession
  if (typeof header?.createdAt === 'number' && Number.isFinite(header.createdAt)) info.createdAt = header.createdAt
  return info
}

/** The persistent title index lives beside the JSONL ledger, never in the repo. */
export function titleCachePathOf(ledgerPath) {
  return join(dirname(ledgerPath), 'token-ledger.titles.json')
}

/** Load cached Session titles; an absent or malformed file is simply a cold cache. */
export function loadTitleCache(filePath) {
  const titles = new Map()
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    if (parsed?.version === 1 && typeof parsed.titles === 'object' && parsed.titles !== null && !Array.isArray(parsed.titles)) {
      for (const [id, title] of Object.entries(parsed.titles)) {
        if (typeof title === 'string' && title.trim().length > 0) titles.set(id, title.trim())
      }
    }
  } catch {
    // Cold or unreadable cache: the first fast report falls back to short ids while warming.
  }
  return titles
}

/** Atomically persist the title index; it is derived data, never authoritative usage data. */
export function saveTitleCache(filePath, titles) {
  try {
    mkdirSync(dirname(filePath), { recursive: true })
    const temp = filePath + '.tmp-' + String(process.pid) + '-' + String(Date.now())
    const ordered = Object.fromEntries([...titles.entries()].sort((left, right) => left[0].localeCompare(right[0])))
    writeFileSync(temp, JSON.stringify({ version: 1, titles: ordered }, null, 2) + '\n', 'utf8')
    renameSync(temp, filePath)
  } catch (error) {
    console.log('[usage-ledger] cannot persist title cache: ' + (error instanceof Error ? error.message : String(error)))
  }
}

/** The persisted void-flag sidecar lives beside the JSONL ledger. */
export function voidedStorePathOf(ledgerPath) {
  return join(dirname(ledgerPath), 'token-ledger.voided.json')
}

/** Load previously reconciled void flags; a missing or malformed sidecar is empty. */
export function loadVoidedStore(filePath) {
  const voided = new Map()
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    if (parsed?.version === 1 && typeof parsed.voided === 'object' && parsed.voided !== null && !Array.isArray(parsed.voided)) {
      for (const [key, meta] of Object.entries(parsed.voided)) {
        if (typeof key === 'string' && key.length > 0 && typeof meta === 'object' && meta !== null) voided.set(key, meta)
      }
    }
  } catch {
    // Cold or malformed sidecar: rows start unvoided until reconciliation finds removals.
  }
  return voided
}

/** Atomically persist void flags; the original JSONL rows themselves are never rewritten. */
export function saveVoidedStore(filePath, voided) {
  try {
    mkdirSync(dirname(filePath), { recursive: true })
    const temp = filePath + '.tmp-' + String(process.pid) + '-' + String(Date.now())
    const ordered = Object.fromEntries([...voided.entries()].sort((left, right) => left[0].localeCompare(right[0])))
    writeFileSync(temp, JSON.stringify({ version: 1, voided: ordered }, null, 2) + '\n', 'utf8')
    renameSync(temp, filePath)
    return true
  } catch (error) {
    console.log('[usage-ledger] cannot persist voided sidecar: ' + (error instanceof Error ? error.message : String(error)))
    return false
  }
}

/** Session-tidy writes a backup beside the JSONL sessions root just before a turn rewrite. */
function sessionTidyBackupDir(ctx) {
  const persistence = typeof ctx.get === 'function' ? ctx.get('sessionPersistence') : ctx.sessionPersistence
  const root = typeof persistence?.root === 'string'
    ? persistence.root
    : typeof persistence?.config?.root === 'string' ? persistence.config.root : undefined
  if (typeof root === 'string' && root.length > 0) return join(dirname(root), 'session-tidy-backups')
  const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.length > 0
    ? process.env.DSH_HOME
    : join(homedir(), '.dsh')
  return join(home, 'session-tidy-backups')
}

function listSessionTidyBackupNames(ctx) {
  try {
    return readdirSync(sessionTidyBackupDir(ctx), { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.jsonl.zstd'))
      .map((entry) => entry.name)
  } catch {
    return []
  }
}

function sessionIdFromBackupName(name) {
  const parsed = /^(.*)-turn-\d+-\d{4}-\d{2}-\d{2}T.*\.jsonl\.zstd$/u.exec(name)
  return parsed === null ? null : parsed[1]
}

function snapshotShrank(previous, next) {
  if (typeof previous.eventCount === 'number' && typeof next.eventCount === 'number' && next.eventCount < previous.eventCount) return true
  if (typeof previous.sizeBytes === 'number' && typeof next.sizeBytes === 'number' && next.sizeBytes < previous.sizeBytes) return true
  // A rewrite that replaces Turns without changing the event count (any deleter,
  // not just dsh-session-tidy) still changes the byte size; appends change both.
  if (
    typeof previous.eventCount === 'number' &&
    typeof next.eventCount === 'number' &&
    next.eventCount === previous.eventCount &&
    typeof previous.sizeBytes === 'number' &&
    typeof next.sizeBytes === 'number' &&
    next.sizeBytes !== previous.sizeBytes
  ) return true
  return false
}

/**
 * Reconcile the append-only ledger with rewritten Session logs.
 *
 * Detection is incremental:
 *  - sessionPersistence.list() supplies lightweight revision/eventCount/size;
 *  - a new dsh-session-tidy backup name marks the affected Session for a recheck;
 *  - startup checks every active ledger Session once (also catches deletions made
 *    while the plugin was not mounted).
 * Only changed/flagged Sessions are read, so ordinary appends keep the fast path.
 * A missing timestamp marks the matching ledger row voided; restoring the log
 * removes that flag again.
 */
export function createTurnReconciler(ctx, ledgerCache, voided, voidedPath, onVoided) {
  const known = new Map()
  let seenBackups = new Set(listSessionTidyBackupNames(ctx))
  let running = null
  let rerun = false

  async function run() {
    const persistence = typeof ctx.get === 'function' ? ctx.get('sessionPersistence') : ctx.sessionPersistence
    if (persistence === undefined || persistence === null || typeof persistence.list !== 'function') return
    let snapshots
    try {
      snapshots = await persistence.list()
    } catch {
      return
    }
    if (!Array.isArray(snapshots)) return

    const ledger = ledgerCache.read()
    const rowsBySession = new Map()
    for (const row of ledger.rows) {
      const bucket = rowsBySession.get(row.session)
      if (bucket === undefined) rowsBySession.set(row.session, [row])
      else bucket.push(row)
    }

    const backups = new Set(listSessionTidyBackupNames(ctx))
    const freshBackups = [...backups].filter((name) => !seenBackups.has(name))
    seenBackups = backups
    const freshIds = new Set()
    for (const name of freshBackups) {
      const parsed = sessionIdFromBackupName(name)
      if (parsed !== null && rowsBySession.has(parsed)) freshIds.add(parsed)
      else for (const sessionId of rowsBySession.keys()) if (name.startsWith(sessionId + '-turn-')) freshIds.add(sessionId)
    }

    const targets = []
    for (const snapshot of snapshots) {
      const id = snapshot?.header?.id
      if (typeof id !== 'string' || !rowsBySession.has(id)) continue
      const previous = known.get(id)
      const next = { revision: snapshot.revision, eventCount: snapshot.eventCount, sizeBytes: snapshot.sizeBytes }
      if (previous === undefined || freshIds.has(id) || snapshotShrank(previous, next)) {
        targets.push({ id, next })
      } else {
        known.set(id, next)
      }
    }
    if (targets.length === 0) return

    const query = typeof ctx.get === 'function' ? ctx.get('sessionQuery') : ctx.sessionQuery
    if (query === undefined || query === null || typeof query.readSession !== 'function') return
    // dsh-session-tidy writes its backup just before the atomic rewrite; give the
    // writer a short beat when a brand-new backup is what woke us.
    if (freshIds.size > 0) await new Promise((resolve) => setTimeout(resolve, 180))

    let changed = 0
    for (const target of targets) {
      try {
        const observation = await query.readSession(target.id)
        const events = Array.isArray(observation?.events) ? observation.events : []
        changed += reconcileVoidedRows(rowsBySession.get(target.id) ?? [], events, voided)
        known.set(target.id, target.next)
      } catch {
        // Keep the previous observation so the next persistence check retries.
      }
    }
    if (changed > 0 && saveVoidedStore(voidedPath, voided)) {
      try { onVoided?.() } catch {}
    }
  }

  return {
    refresh() {
      if (running !== null) {
        rerun = true
        return running
      }
      running = (async () => {
        try {
          do {
            rerun = false
            await run()
          } while (rerun)
        } finally {
          running = null
        }
      })()
      return running
    },
    _knownCount() { return known.size },
  }
}

/**
 * Fill title gaps off the request path. The settings report never waits for
 * full session-log replay just to obtain a heading; when titles arrive, the
 * title event invalidates the open page through the existing SSE stream.
 */
export function createTitleWarmer(getQuery, titles, cachePath, onTitlesChanged) {
  const pending = new Set()
  let running = null

  async function drain() {
    try {
      while (pending.size > 0) {
        const query = getQuery()
        if (query === undefined || query === null || typeof query.readTitleSnapshots !== 'function') {
          pending.clear()
          return
        }
        const ids = [...pending]
        pending.clear()
        let results
        try {
          results = await query.readTitleSnapshots(ids)
        } catch {
          return
        }
        let changed = false
        for (const result of results) {
          if (result?.status !== 'fulfilled') continue
          const title = result.value?.title?.title
          const id = result.sessionId ?? result.value?.session?.id
          if (typeof id !== 'string' || typeof title !== 'string' || title.trim().length === 0) continue
          const clean = title.trim()
          if (titles.get(id) === clean) continue
          titles.set(id, clean)
          changed = true
        }
        if (changed) {
          saveTitleCache(cachePath, titles)
          try { onTitlesChanged?.() } catch {}
        }
      }
    } finally {
      running = null
    }
  }

  return {
    schedule(query, ids) {
      let added = false
      for (const id of ids) {
        if (typeof id !== 'string' || titles.has(id) || pending.has(id)) continue
        pending.add(id)
        added = true
      }
      if (running === null && pending.size > 0) running = drain()
      else if (!added && running === null) return Promise.resolve()
      return running ?? Promise.resolve()
    },
  }
}

/** Warm titles for the current Session corpus without blocking plugin startup. */
async function warmTitleCache(query, titles, warmer) {
  if (query === undefined || query === null || typeof query.listSessions !== 'function') return
  try {
    const records = await query.listSessions()
    const ids = records.map((record) => record?.header?.id).filter((id) => typeof id === 'string' && !titles.has(id))
    if (ids.length > 0) warmer.schedule(query, ids)
  } catch {
    // The next report request retries; a title failure never blocks usage totals.
  }
}

/**
 * Ask the Host for the Sessions that still exist and for their titles. Absence
 * from this set is what moves a Session's consumed tokens into the deleted bin.
 */
async function readSessionContext(ctx, titles, titleWarmer) {
  const query = typeof ctx.get === 'function' ? ctx.get('sessionQuery') : ctx.sessionQuery
  if (query !== undefined && query !== null && typeof query.listSessions === 'function') {
    try {
      const records = await query.listSessions()
      const activeSessionIds = new Set()
      const sessionInfo = new Map()
      const missingTitles = []
      for (const record of records) {
        const header = record?.header
        const id = header?.id
        if (typeof id !== 'string' || id.length === 0) continue
        activeSessionIds.add(id)
        const info = sessionInfoOf(header)
        const cached = titles.get(id)
        if (typeof cached === 'string') info.title = cached
        else missingTitles.push(id)
        sessionInfo.set(id, info)
      }
      // Keep cached titles for Sessions that no longer exist so the deleted bin
      // can still show their names after a deletion.
      for (const [id, title] of titles) {
        if (!sessionInfo.has(id)) sessionInfo.set(id, { title })
      }
      // Never await full log replay here: a cold title cache is filled off the
      // request path, then the SSE title invalidation refreshes the open page.
      if (missingTitles.length > 0) titleWarmer?.schedule(query, missingTitles)
      return { activeSessionIds, sessionInfo }
    } catch {
      // Fall through to the lightweight directory scan below.
    }
  }
  const sessionInfo = new Map()
  for (const [id, title] of titles) sessionInfo.set(id, { title })
  return { activeSessionIds: scanPersistedSessionIds(), sessionInfo }
}

function sendJson(response, status, payload) {
  const body = JSON.stringify(payload)
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  })
  response.end(body)
}

/** Fan out read-only invalidation notices to open settings pages (SSE). */
function createLedgerChangeHub() {
  const subscribers = new Set()
  return {
    get subscriberCount() { return subscribers.size },
    subscribe(response) {
      subscribers.add(response)
      return () => subscribers.delete(response)
    },
    publish(reason) {
      if (subscribers.size === 0) return
      const frame = 'event: change\ndata: ' + JSON.stringify({ reason, at: new Date().toISOString() }) + '\n\n'
      for (const subscriber of [...subscribers]) {
        try {
          subscriber.write(frame)
        } catch {
          subscribers.delete(subscriber)
        }
      }
    },
    close() {
      for (const subscriber of [...subscribers]) {
        try { subscriber.end() } catch {}
      }
      subscribers.clear()
    },
  }
}

/** A lightweight identity snapshot for detecting deleted Sessions while a page listens. */
async function activeSessionSignature(ctx) {
  const query = typeof ctx.get === 'function' ? ctx.get('sessionQuery') : ctx.sessionQuery
  if (query !== undefined && query !== null && typeof query.listSessions === 'function') {
    try {
      const ids = (await query.listSessions()).map((record) => record?.header?.id).filter((id) => typeof id === 'string')
      return ids.sort().join('\n')
    } catch {
      // Fall through to the same filesystem fallback the report endpoint uses.
    }
  }
  return [...scanPersistedSessionIds()].sort().join('\n')
}

/**
 * Authenticated Server-Sent Events stream. The browser subscribes only while the
 * settings page is mounted; the event is an invalidation, so the page refetches
 * the full report and keeps one aggregation path.
 */
function createLedgerEventsRoute(hub) {
  return {
    kind: 'exact',
    path: '/api/usage-ledger/events',
    auth: 'required',
    handler: (request, response) => {
      if (request.method !== 'GET') {
        response.writeHead(405, { Allow: 'GET' })
        response.end()
        return
      }
      response.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      })
      if (typeof response.flushHeaders === 'function') response.flushHeaders()
      response.write('retry: 2000\n\n')
      response.write('event: ready\ndata: ' + JSON.stringify({ at: new Date().toISOString() }) + '\n\n')
      const unsubscribe = hub.subscribe(response)
      const ping = setInterval(() => {
        try { response.write(': ping\n\n') } catch {}
      }, 15000)
      ping.unref?.()
      let cleaned = false
      const cleanup = () => {
        if (cleaned) return
        cleaned = true
        clearInterval(ping)
        unsubscribe()
      }
      response.on?.('close', cleanup)
      response.on?.('error', cleanup)
    },
  }
}

/**
 * One authenticated, read-only exact route for the settings ledger.
 * Every answer is recomputed from the durable JSONL and the active Session
 * corpus, so a deletion is visible on the next refresh without rewriting rows.
 */
function createLedgerRoute(ctx, config, ledgerCache, titles, titleWarmer, voided, turnReconciler) {
  return {
    kind: 'exact',
    path: '/api/usage-ledger/ledger',
    auth: 'required',
    handler: async (request, response) => {
      if (request.method !== 'GET') {
        response.writeHead(405, { Allow: 'GET' })
        response.end()
        return
      }
      try {
        // One snapshot per request: the reconciler reads first, so this returns the
        // cached rows instead of parsing the whole JSONL a second time.
        await turnReconciler.refresh()
        const ledger = ledgerCache.read()
        const { activeSessionIds, sessionInfo } = await readSessionContext(ctx, titles, titleWarmer)
        const report = buildLedgerReport(ledger.rows, {
          activeSessionIds,
          sessionInfo,
          skippedRows: ledger.skippedRows,
          priceRow: (row) => costOfTurn(row, config.prices),
          repriceHistory: config.repriceHistory,
          voidedKeys: new Set(voided.keys()),
          now: Date.now(),
        })
        // The settings page shows which zone decided the price windows.
        sendJson(response, 200, {
          ...report,
          timezone: config.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? null,
        })
      } catch (error) {
        console.log(`[usage-ledger] cannot build general ledger: ${error instanceof Error ? error.message : String(error)}`)
        sendJson(response, 500, { error: '读取总账本失败，请稍后重试。' })
      }
    },
  }
}

/**
 * Function plugin: register the per-Session projection, JSONL writer, and the
 * optional Web settings ledger route.
 * @param ctx - cordis context of the plugin fiber.
 * @param rawConfig - the row's `config` from the composed profile.
 */
export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  ctx.sessionProjections.register(ledgerProjection(config))
  const ledgerPath = resolveLedgerPath(config.path)
  const titleCachePath = titleCachePathOf(ledgerPath)
  const titles = loadTitleCache(titleCachePath)
  const changes = createLedgerChangeHub()
  const titleWarmer = createTitleWarmer(
    () => (typeof ctx.get === 'function' ? ctx.get('sessionQuery') : ctx.sessionQuery),
    titles,
    titleCachePath,
    () => changes.publish('title'),
  )
  const voidedPath = voidedStorePathOf(ledgerPath)
  const voided = loadVoidedStore(voidedPath)
  const ledgerCache = createLedgerCache(ledgerPath)
  const turnReconciler = createTurnReconciler(ctx, ledgerCache, voided, voidedPath, () => changes.publish('voided'))
  const write = createWriter(config, ledgerPath, () => changes.publish('turn'))
  ctx.on('session/event', write)
  ctx.on('session/event', (session, event) => {
    if (event?.type !== 'session/title') return
    const id = session?.id
    const title = event?.data?.title
    if (typeof id === 'string' && typeof title === 'string' && title.trim().length > 0 && titles.get(id) !== title.trim()) {
      titles.set(id, title.trim())
      saveTitleCache(titleCachePath, titles)
    }
    changes.publish('title')
  })
  void warmTitleCache(
    typeof ctx.get === 'function' ? ctx.get('sessionQuery') : ctx.sessionQuery,
    titles,
    titleWarmer,
  )
  void turnReconciler.refresh().catch((error) => {
    console.log('[usage-ledger] turn reconciliation failed: ' + (error instanceof Error ? error.message : String(error)))
  })
  ctx.inject?.(['webServer'], (webCtx) => {
    const webServer = webCtx.webServer
    if (webServer === undefined || typeof webServer.register !== 'function') return
    webCtx.effect(() => {
      const disposeLedger = webServer.register(createLedgerRoute(ctx, config, ledgerCache, titles, titleWarmer, voided, turnReconciler))
      const disposeEvents = webServer.register(createLedgerEventsRoute(changes))
      let disposed = false
      let lastSignature = null
      let checking = false
      const watcher = setInterval(async () => {
        if (disposed || checking) return
        if (changes.subscriberCount === 0) {
          lastSignature = null
          return
        }
        checking = true
        try {
          const signature = await activeSessionSignature(ctx)
          if (disposed) return
          if (lastSignature === null) lastSignature = signature
          else if (signature !== lastSignature) {
            lastSignature = signature
            changes.publish('sessions')
          }
          if (!disposed) await turnReconciler.refresh()
        } catch {
          // The next tick retries; connected pages keep their last good report.
        } finally {
          checking = false
        }
      }, 1500)
      watcher.unref?.()
      return () => {
        disposed = true
        clearInterval(watcher)
        disposeEvents()
        disposeLedger()
        changes.close()
      }
    }, 'usage-ledger: general ledger routes')
  })
}
