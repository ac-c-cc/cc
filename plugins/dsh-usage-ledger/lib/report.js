/**
 * Cross-session aggregation for the dsh-usage-ledger general ledger.
 *
 * The JSONL file is the durable source: it keeps every settled Turn, including
 * Turns from Sessions that no longer exist. This module is pure: the Host reads
 * the file, prices each Turn with the active price table, and supplies the
 * session header/title map that separates live Sessions from deleted ones.
 *
 * @module dsh-usage-ledger/report
 */

const TOKEN_KEYS = ['uncachedInput', 'cacheRead', 'cacheWrite', 'output']

/** A safe, non-negative integer. */
function isCount(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** Round a money sum to the ledger's micro-unit precision. */
function round6(value) {
  return Math.round(value * 1e6) / 1e6
}

/** The four disjoint token buckets and their sum. */
function emptyTokens() {
  return { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0 }
}

/** Validate and total one stored token record. */
function normalizeTokens(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const tokens = {}
  let total = 0
  for (const key of TOKEN_KEYS) {
    if (!isCount(value[key])) return null
    tokens[key] = value[key]
    total += value[key]
  }
  tokens.total = total
  return tokens
}

/** Epoch milliseconds for a stored ISO timestamp or number. */
function parseInstant(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.length > 0) {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

/** One stored Step: its buckets, its settlement instant, and the route it ran on. */
function normalizeStep(raw, routes) {
  if (Array.isArray(raw)) {
    if (raw.length !== 6) return null
    const tokens = normalizeTokens({ uncachedInput: raw[2], cacheRead: raw[3], cacheWrite: raw[4], output: raw[5] })
    if (tokens === null) return null
    const index = raw[1]
    return {
      at: typeof raw[0] === 'number' && Number.isFinite(raw[0]) ? raw[0] : null,
      route: Number.isInteger(index) && index >= 0 && index < routes.length ? routes[index] : null,
      tokens,
    }
  }
  if (typeof raw !== 'object' || raw === null) return null
  const tokens = normalizeTokens(raw.tokens)
  if (tokens === null) return null
  return {
    at: parseInstant(raw.at),
    route: typeof raw.route === 'string' && raw.route.length > 0 ? raw.route : null,
    tokens,
  }
}

/** Validate one parsed JSONL row; malformed rows are skipped, never guessed at. */
function normalizeRow(raw) {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  if (typeof raw.session !== 'string' || raw.session.trim().length === 0) return null
  const tokens = normalizeTokens(raw.tokens)
  if (tokens === null) return null
  const endedAt = parseInstant(raw.at)
  if (endedAt === null) return null
  const routes = Array.isArray(raw.routes)
    ? raw.routes.filter((route) => typeof route === 'string' && route.length > 0)
    : []
  const steps = []
  // A row whose Steps do not parse cannot be priced from its remains: dropping the
  // broken Step would quietly undercount the bill, so the whole Turn is flagged.
  let broken = false
  if (raw.steps !== undefined) {
    if (!Array.isArray(raw.steps)) broken = true
    else {
      for (const step of raw.steps) {
        const normalized = normalizeStep(step, routes)
        if (normalized === null) broken = true
        else steps.push(normalized)
      }
    }
  }
  const real =
    typeof raw.real === 'object' && raw.real !== null && typeof raw.real.amount === 'number' && Number.isFinite(raw.real.amount) && raw.real.amount >= 0
      ? { amount: raw.real.amount, currency: typeof raw.real.currency === 'string' && raw.real.currency.length > 0 ? raw.real.currency : 'CNY' }
      : null
  return {
    session: raw.session,
    cwd: typeof raw.cwd === 'string' ? raw.cwd : null,
    origin: typeof raw.origin === 'string' ? raw.origin : null,
    turn: isCount(raw.turn) ? raw.turn : null,
    reason: typeof raw.reason === 'string' ? raw.reason : null,
    routes,
    tokens,
    endedAt,
    at: typeof raw.at === 'string' ? raw.at : new Date(endedAt).toISOString(),
    ...(steps.length === 0 ? {} : { steps }),
    ...(real === null ? {} : { real }),
    ...(broken ? { broken: true } : {}),
    // The money recorded when the row was written; the report prefers it over a
    // fresh calculation so a later price change cannot rewrite settled history.
    ...(raw.cost === undefined ? {} : { cost: normalizeCost(raw.cost) }),
    durationMs:
      typeof raw.durationMs === 'number' && Number.isFinite(raw.durationMs) && raw.durationMs >= 0
        ? raw.durationMs
        : null,
  }
}

/**
 * Parse the append-only JSONL ledger. A torn final line or a hand-edited bad
 * line increments skippedRows instead of breaking the whole total.
 * @param {string} text - UTF-8 contents of the ledger file.
 * @returns {{ rows: object[], skippedRows: number }}
 */
export function parseLedgerText(text) {
  const rows = []
  let skippedRows = 0
  for (const line of String(text).split(/\r?\n/u)) {
    if (line.trim().length === 0) continue
    let raw
    try {
      raw = JSON.parse(line)
    } catch {
      skippedRows += 1
      continue
    }
    const row = normalizeRow(raw)
    if (row === null) skippedRows += 1
    else rows.push(row)
  }
  return { rows, skippedRows }
}

/** Stable identity of one appended ledger row, independent of turn renumbering. */
export function ledgerRowKey(row) {
  return JSON.stringify([row?.session ?? null, row?.at ?? null, row?.turn ?? null, row?.tokens?.total ?? null])
}

/**
 * Reconcile one Session's ledger rows with the `turn/end` events still in its
 * log. A row whose end timestamp no longer exists is marked voided; a row that
 * reappears (e.g. a restored log) is un-voided. Timestamps are matched as a
 * multiset so two turns ending in the same millisecond cannot hide each other.
 * @param {object[]} rows - normalized ledger rows for one Session.
 * @param {object[]} events - raw Session events from a consistent observation.
 * @param {Map<string, object>} voided - key → audit metadata, mutated in place.
 * @param {string} [now] - ISO time written on newly voided rows.
 * @returns {number} number of void flags added or removed.
 */
export function reconcileVoidedRows(rows, events, voided, now = new Date().toISOString()) {
  const available = new Map()
  for (const event of events) {
    if (event?.type !== 'turn/end' || typeof event.time !== 'number' || !Number.isFinite(event.time)) continue
    available.set(event.time, (available.get(event.time) ?? 0) + 1)
  }
  let changed = 0
  for (const row of rows) {
    const stamp = Date.parse(row.at)
    const left = available.get(stamp) ?? 0
    const key = ledgerRowKey(row)
    if (left > 0) {
      available.set(stamp, left - 1)
      if (voided.delete(key)) changed += 1
    } else if (!voided.has(key)) {
      voided.set(key, { session: row.session, turn: row.turn, at: row.at, voidedAt: now, reason: 'turn-deleted' })
      changed += 1
    }
  }
  return changed
}

/** A valid price result, or null so the Turn stays explicitly unpriced. */
function normalizeCost(value) {
  if (typeof value !== 'object' || value === null) return null
  if (typeof value.amount !== 'number' || !Number.isFinite(value.amount) || value.amount < 0) return null
  if (typeof value.currency !== 'string' || value.currency.length === 0) return null
  return {
    amount: round6(value.amount),
    currency: value.currency,
    ...(typeof value.priceFrom === 'string' ? { priceFrom: value.priceFrom } : {}),
  }
}

/** Accumulate token buckets, per-currency cost, and unpriced turns for one group. */
function newAccumulator() {
  return { tokens: emptyTokens(), costs: new Map(), unpriced: 0, turnCount: 0, voidedCount: 0 }
}

function addToAccumulator(accumulator, tokens, cost) {
  for (const key of TOKEN_KEYS) accumulator.tokens[key] += tokens[key]
  accumulator.tokens.total += tokens.total
  accumulator.turnCount += 1
  if (cost === null) {
    accumulator.unpriced += 1
    return
  }
  accumulator.costs.set(cost.currency, (accumulator.costs.get(cost.currency) ?? 0) + cost.amount)
}

/** Stable currency order in the wire view: common currencies first, then code. */
export function costArray(costs) {
  const order = (currency) => (currency === 'CNY' ? 0 : currency === 'USD' ? 1 : 2)
  return [...costs.entries()]
    .sort((left, right) => order(left[0]) - order(right[0]) || left[0].localeCompare(right[0]))
    .map(([currency, amount]) => ({ currency, amount: round6(amount) }))
}

/** The text form of an optional header title. */
function cleanTitle(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function newGroup(id) {
  return {
    id,
    title: null,
    cwd: null,
    origin: null,
    parentSession: null,
    createdAt: null,
    firstAt: null,
    lastAt: null,
    firstMs: Infinity,
    lastMs: -Infinity,
    accumulator: newAccumulator(),
    details: [],
  }
}

function addGroupTurn(group, row, cost, voided = false) {
  const detail = {
    turn: row.turn,
    at: row.at,
    endedAt: row.endedAt,
    reason: row.reason,
    routes: row.routes,
    tokens: row.tokens,
    durationMs: row.durationMs,
    cost,
    voided,
  }
  group.details.push(detail)
  if (voided) {
    group.accumulator.voidedCount += 1
    if (group.cwd === null && row.cwd !== null) group.cwd = row.cwd
    if (group.origin === null && row.origin !== null) group.origin = row.origin
    return
  }
  addToAccumulator(group.accumulator, row.tokens, cost)
  if (row.endedAt < group.firstMs) {
    group.firstMs = row.endedAt
    group.firstAt = row.at
  }
  if (row.endedAt > group.lastMs) {
    group.lastMs = row.endedAt
    group.lastAt = row.at
  }
  if (group.cwd === null && row.cwd !== null) group.cwd = row.cwd
  if (group.origin === null && row.origin !== null) group.origin = row.origin
}

function finishGroup(group) {
  const accumulator = group.accumulator
  return {
    id: group.id,
    title: cleanTitle(group.title),
    cwd: group.cwd,
    origin: group.origin,
    parentSession: group.parentSession,
    createdAt: group.createdAt,
    firstAt: group.firstAt,
    lastAt: group.lastAt,
    turnCount: accumulator.turnCount,
    tokens: accumulator.tokens,
    costs: costArray(accumulator.costs),
    unpriced: accumulator.unpriced,
    voidedTurnCount: accumulator.voidedCount,
    turns: group.details.sort(
      (left, right) => right.endedAt - left.endedAt || (right.turn ?? -1) - (left.turn ?? -1),
    ),
  }
}

function applySessionInfo(group, info) {
  if (info === undefined || info === null) return
  group.title = cleanTitle(info.title) ?? group.title
  if (typeof info.cwd === 'string') group.cwd = info.cwd
  if (typeof info.origin === 'string') group.origin = info.origin
  if (typeof info.parentSession === 'string') group.parentSession = info.parentSession
  if (typeof info.createdAt === 'number' && Number.isFinite(info.createdAt)) group.createdAt = info.createdAt
}

/**
 * Build the client-facing general ledger.
 *
 * @param {object[]} rows - normalized rows returned by parseLedgerText.
 * @param {object} options
 * @param {Set<string>} options.activeSessionIds - ids still present in the Session corpus.
 * @param {Map<string, object>} [options.sessionInfo] - id → { title, cwd, origin, parentSession, createdAt }.
 * @param {(row: object) => ({amount:number,currency:string,priceFrom?:string}|null)} options.priceRow
 * @param {number} [options.skippedRows] - malformed lines ignored while parsing.
 * @param {number} [options.now] - epoch ms for generatedAt.
 * @param {Set<string>} [options.voidedKeys] - ledgerRowKey() values reconciled away as deleted turns.
 * @returns the report consumed by the settings section; contains no Session message text.
 */
export function buildLedgerReport(rows, options) {
  const activeSessionIds = options.activeSessionIds instanceof Set ? options.activeSessionIds : new Set()
  const sessionInfo = options.sessionInfo instanceof Map ? options.sessionInfo : new Map()
  const priceRow = options.priceRow
  const voidedKeys = options.voidedKeys instanceof Set ? options.voidedKeys : new Set()
  if (typeof priceRow !== 'function') throw new TypeError('usage-ledger: priceRow is required')

  const groups = new Map()
  for (const row of rows) {
    let group = groups.get(row.session)
    if (group === undefined) {
      group = newGroup(row.session)
      groups.set(row.session, group)
    }
    // A row that already carries money keeps it: a later price change must not
    // rewrite settled history. Rows written before the route had a price stay
    // `cost: null`, so they can still be filled in by the current table.
    const cost =
      row.broken === true
        ? null
        : options.repriceHistory === true || typeof row.cost !== 'object' || row.cost === null
          ? normalizeCost(priceRow(row))
          : normalizeCost(row.cost)
    addGroupTurn(group, row, cost, voidedKeys.has(ledgerRowKey(row)))
  }

  const sessions = []
  const deletedSessions = []
  const allCosts = new Map()
  const allTokens = emptyTokens()
  let allTurns = 0
  let allUnpriced = 0
  let allVoided = 0

  for (const group of groups.values()) {
    const info = sessionInfo.get(group.id)
    applySessionInfo(group, info)
    const isActive = activeSessionIds.has(group.id)
    const summary = finishGroup(group)
    if (isActive) sessions.push(summary)
    else deletedSessions.push(summary)

    for (const key of TOKEN_KEYS) allTokens[key] += summary.tokens[key]
    allTokens.total += summary.tokens.total
    allTurns += summary.turnCount
    allUnpriced += summary.unpriced
    allVoided += summary.voidedTurnCount
    for (const cost of summary.costs) allCosts.set(cost.currency, (allCosts.get(cost.currency) ?? 0) + cost.amount)
  }

  sessions.sort((left, right) => Date.parse(right.lastAt ?? 0) - Date.parse(left.lastAt ?? 0))
  deletedSessions.sort((left, right) => Date.parse(right.lastAt ?? 0) - Date.parse(left.lastAt ?? 0))

  const deletedTokens = emptyTokens()
  const deletedCosts = new Map()
  let deletedTurns = 0
  let deletedUnpriced = 0
  let deletedVoided = 0
  for (const session of deletedSessions) {
    for (const key of TOKEN_KEYS) deletedTokens[key] += session.tokens[key]
    deletedTokens.total += session.tokens.total
    deletedTurns += session.turnCount
    deletedUnpriced += session.unpriced
    deletedVoided += session.voidedTurnCount
    for (const cost of session.costs) {
      deletedCosts.set(cost.currency, (deletedCosts.get(cost.currency) ?? 0) + cost.amount)
    }
  }

  return {
    generatedAt: new Date(options.now ?? Date.now()).toISOString(),
    skippedRows: isCount(options.skippedRows) ? options.skippedRows : 0,
    totals: {
      activeSessionCount: sessions.length,
      deletedSessionCount: deletedSessions.length,
      turnCount: allTurns,
      tokens: allTokens,
      costs: costArray(allCosts),
      unpriced: allUnpriced,
      voidedTurnCount: allVoided,
    },
    sessions,
    deleted: {
      sessionCount: deletedSessions.length,
      turnCount: deletedTurns,
      tokens: deletedTokens,
      costs: costArray(deletedCosts),
      unpriced: deletedUnpriced,
      voidedTurnCount: deletedVoided,
      sessions: deletedSessions,
    },
  }
}
