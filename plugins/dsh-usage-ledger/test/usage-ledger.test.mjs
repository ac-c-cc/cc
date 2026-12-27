/**
 * Unit tests for dsh-usage-ledger: drive `apply()` with a fake cordis context and
 * synthetic durable Session events, then read the ledger file back.
 *
 * Run with: node --test test/
 */
import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { apply, createLedgerCache, createTurnReconciler, name } from '../lib/index.js'
import { buildLedgerReport, parseLedgerText } from '../lib/report.js'

/** Build a fake cordis context that records the session/event handler and the projection. */
function fakeContext() {
  const projections = []
  const ctx = {
    handlers: [],
    on(type, handler) {
      this.handlers.push({ type, handler })
    },
    sessionProjections: {
      register(definition) {
        projections.push(definition)
        return () => {}
      },
    },
    projections,
  }
  return ctx
}

/** The single projection the plugin registered. */
function projectionOf(ctx) {
  assert.equal(ctx.projections.length, 1)
  return ctx.projections[0]
}

/** Fold events through a projection definition, the way the registry does. */
function fold(definition, events, state = definition.init({}, 0)) {
  let next = state
  for (const event of events) next = definition.apply(next, event)
  return next
}

/** One session-like object; must be stable per session so the WeakMap reuses state. */
function fakeSession(id = 'session-1', extra = {}) {
  return { id, header: { cwd: 'E:\\cc', ...extra } }
}

/** Dispatch one event through the plugin's handler. */
function emit(ctx, session, event) {
  for (const entry of ctx.handlers) {
    if (entry.type === 'session/event') entry.handler(session, event)
  }
}

/** Read every ledger line of one file. */
function readLedger(path) {
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line))
}

const usage = (inputTokens, outputTokens, extra = {}) => ({ inputTokens, outputTokens, ...extra })
const turnStart = (turn) => ({ type: 'turn/start', time: 1000, data: { turn } })
// `turn/end` carries a TurnEndReasonMap value: an object keyed by `kind`.
const turnEnd = (turn, reason = 'completed') => ({ type: 'turn/end', time: 2500, data: { turn, reason: { kind: reason } } })
// Same event with an explicit wall-clock time, for effective-dated price tests.
const turnEndAt = (turn, time, reason = 'completed') => ({ type: 'turn/end', time, data: { turn, reason: { kind: reason } } })
const stepStart = (turn, step) => ({ type: 'step/start', time: 1100, data: { turn, step } })
const stepEnd = (turn, step) => ({ type: 'step/end', time: 2400, data: { turn, step } })
const assistantMessage = (turn, step, values, source = { provider: 'local-proxy', model: 'deepseek-v4.1-flash' }) => ({
  type: 'assistant/message',
  time: 2400,
  data: { turn, step, usage: values, message: { source } },
})
const usageStream = (values) => [{ type: 'chunk', chunk: { type: 'usage', usage: values } }]

test('plugin keeps its public cordis shape', () => {
  assert.equal(name, 'usage-ledger')
  assert.equal(typeof apply, 'function')
})

test('one turn with two steps becomes one JSONL line with summed buckets', () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-ledger-'))
  const ledger = join(dir, 'nested', 'ledger.jsonl')
  try {
    const ctx = fakeContext()
    apply(ctx, { path: ledger, log: false })
    const session = fakeSession()
    emit(ctx, session, turnStart(1))
    emit(ctx, session, stepStart(1, 1))
    emit(ctx, session, assistantMessage(1, 1, usage(100, 10, { cacheReadTokens: 900, cacheWriteTokens: 5, reasoningTokens: 4 })))
    emit(ctx, session, stepEnd(1, 1))
    emit(ctx, session, stepStart(1, 2))
    emit(ctx, session, assistantMessage(1, 2, usage(40, 7)))
    emit(ctx, session, stepEnd(1, 2))
    emit(ctx, session, turnEnd(1))

    const lines = readLedger(ledger)
    assert.equal(lines.length, 1)
    const [record] = lines
    assert.equal(record.session, 'session-1')
    assert.equal(record.cwd, 'E:\\cc')
    assert.equal(record.turn, 1)
    assert.equal(record.reason, 'completed')
    assert.deepEqual(record.routes, ['local-proxy/deepseek-v4.1-flash'])
    assert.deepEqual(record.tokens, {
      uncachedInput: 140,
      cacheRead: 900,
      cacheWrite: 5,
      output: 17,
      reasoning: null,
      total: 1062,
    })
    assert.equal(record.cost, null)
    assert.equal(record.durationMs, 1500)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a retried attempt replaces the earlier sample instead of adding to it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-ledger-'))
  const ledger = join(dir, 'ledger.jsonl')
  try {
    const ctx = fakeContext()
    apply(ctx, { path: ledger, log: false })
    const session = fakeSession()
    emit(ctx, session, turnStart(2))
    emit(ctx, session, stepStart(2, 1))
    emit(ctx, session, { type: 'assistant/attempt', time: 1200, data: { turn: 2, step: 1, stream: usageStream(usage(500, 0)) } })
    emit(ctx, session, { type: 'llm/retry-started', time: 1300, data: { turn: 2, step: 1 } })
    emit(ctx, session, assistantMessage(2, 1, usage(60, 8)))
    emit(ctx, session, stepEnd(2, 1))
    emit(ctx, session, turnEnd(2))

    const [record] = readLedger(ledger)
    assert.deepEqual(record.tokens, { uncachedInput: 60, cacheRead: 0, cacheWrite: 0, output: 8, reasoning: null, total: 68 })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an attempt sample is replaced by the assembled message of the same step', () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-ledger-'))
  const ledger = join(dir, 'ledger.jsonl')
  try {
    const ctx = fakeContext()
    apply(ctx, { path: ledger, log: false })
    const session = fakeSession()
    emit(ctx, session, turnStart(3))
    emit(ctx, session, stepStart(3, 1))
    emit(ctx, session, { type: 'assistant/attempt', time: 1200, data: { turn: 3, step: 1, stream: usageStream(usage(800, 300)) } })
    emit(ctx, session, assistantMessage(3, 1, usage(820, 310)))
    emit(ctx, session, turnEnd(3))

    const [record] = readLedger(ledger)
    assert.deepEqual(record.tokens, { uncachedInput: 820, cacheRead: 0, cacheWrite: 0, output: 310, reasoning: null, total: 1130 })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('usage carried only by the final stream chunk is still counted', () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-ledger-'))
  const ledger = join(dir, 'ledger.jsonl')
  try {
    const ctx = fakeContext()
    apply(ctx, { path: ledger, log: false })
    const session = fakeSession()
    emit(ctx, session, turnStart(4))
    emit(ctx, session, {
      type: 'assistant/message',
      time: 2000,
      data: { turn: 4, step: 1, message: { source: { provider: 'deepseek-account', model: 'deepseek-flash' } }, stream: usageStream(usage(12, 3)) },
    })
    emit(ctx, session, turnEnd(4))

    const [record] = readLedger(ledger)
    assert.deepEqual(record.routes, ['deepseek-account/deepseek-flash'])
    assert.equal(record.tokens.total, 15)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('malformed usage is ignored rather than guessed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-ledger-'))
  const ledger = join(dir, 'ledger.jsonl')
  try {
    const ctx = fakeContext()
    apply(ctx, { path: ledger, log: false })
    const session = fakeSession()
    emit(ctx, session, turnStart(5))
    emit(ctx, session, assistantMessage(5, 1, { inputTokens: -1, outputTokens: 5 }))
    emit(ctx, session, assistantMessage(5, 2, { inputTokens: '7', outputTokens: 5 }))
    emit(ctx, session, assistantMessage(5, 3, { inputTokens: 5, outputTokens: 5, cacheReadTokens: null }))
    emit(ctx, session, turnEnd(5))
    assert.deepEqual(readLedger(ledger), [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('cost is computed from per-million prices for a single-route turn', () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-ledger-'))
  const ledger = join(dir, 'ledger.jsonl')
  try {
    const ctx = fakeContext()
    apply(ctx, {
      path: ledger,
      log: false,
      prices: {
        'local-proxy/deepseek-v4.1-flash': { input: 1, cacheRead: 0.1, cacheWrite: 1.25, output: 2, currency: 'CNY' },
      },
    })
    const session = fakeSession()
    emit(ctx, session, turnStart(6))
    emit(ctx, session, assistantMessage(6, 1, usage(1_000_000, 500_000, { cacheReadTokens: 2_000_000, cacheWriteTokens: 0 })))
    emit(ctx, session, turnEnd(6))

    const [record] = readLedger(ledger)
    // 1M input * 1 + 2M cacheRead * 0.1 + 0 * 1.25 + 0.5M output * 2 = 1 + 0.2 + 0 + 1 = 2.2
    assert.deepEqual(record.cost, { amount: 2.2, currency: 'CNY' })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('cost stays null for an unknown route and for a multi-route turn', () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-ledger-'))
  const ledger = join(dir, 'ledger.jsonl')
  try {
    const ctx = fakeContext()
    apply(ctx, { path: ledger, log: false, prices: { 'local-proxy/deepseek-v4.1-flash': { input: 1, cacheRead: 1, cacheWrite: 1, output: 1 } } })
    const session = fakeSession()
    emit(ctx, session, turnStart(7))
    emit(ctx, session, assistantMessage(7, 1, usage(10, 1)))
    emit(ctx, session, assistantMessage(7, 2, usage(10, 1), { provider: 'deepseek-account', model: 'deepseek-flash' }))
    emit(ctx, session, turnEnd(7))
    const [record] = readLedger(ledger)
    assert.equal(record.cost, null)
    assert.deepEqual(record.routes.sort(), ['deepseek-account/deepseek-flash', 'local-proxy/deepseek-v4.1-flash'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('subagent sessions are skipped when includeSubagents is false', () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-ledger-'))
  const ledger = join(dir, 'ledger.jsonl')
  try {
    const ctx = fakeContext()
    apply(ctx, { path: ledger, log: false, includeSubagents: false })
    const main = fakeSession('main')
    const sub = fakeSession('sub', { origin: 'subagent' })
    for (const session of [main, sub]) {
      emit(ctx, session, turnStart(1))
      emit(ctx, session, assistantMessage(1, 1, usage(10, 1)))
      emit(ctx, session, turnEnd(1))
    }
    const records = readLedger(ledger)
    assert.equal(records.length, 1)
    assert.equal(records[0].session, 'main')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a turn whose end does not match its start is not attributed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-ledger-'))
  const ledger = join(dir, 'ledger.jsonl')
  try {
    const ctx = fakeContext()
    apply(ctx, { path: ledger, log: false })
    const session = fakeSession()
    emit(ctx, session, turnStart(8))
    emit(ctx, session, assistantMessage(8, 1, usage(10, 1)))
    emit(ctx, session, turnEnd(9))
    assert.deepEqual(readLedger(ledger), [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a writer attached mid-turn waits for the next turn start instead of logging partial usage', () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-ledger-'))
  const ledger = join(dir, 'ledger.jsonl')
  try {
    const ctx = fakeContext()
    apply(ctx, { path: ledger, log: false })
    const session = fakeSession()
    // The hot reload happened after turn 4 started, so its earlier Steps are lost.
    emit(ctx, session, assistantMessage(4, 1, usage(10, 1)))
    emit(ctx, session, turnEnd(4))
    assert.deepEqual(readLedger(ledger), [])

    // A complete Turn seen after attachment is recorded in full.
    emit(ctx, session, turnStart(5))
    emit(ctx, session, assistantMessage(5, 1, usage(10, 1)))
    emit(ctx, session, turnEnd(5))
    const [record] = readLedger(ledger)
    assert.equal(record.turn, 5)
    assert.equal(record.tokens.total, 11)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('turn end reasons are recorded from their kind, and abort causes stay out', () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-ledger-'))
  const ledger = join(dir, 'ledger.jsonl')
  try {
    const ctx = fakeContext()
    apply(ctx, { path: ledger, log: false })
    const session = fakeSession()
    emit(ctx, session, turnStart(1))
    emit(ctx, session, assistantMessage(1, 1, usage(10, 1)))
    emit(ctx, session, { type: 'turn/end', time: 2000, data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } } })
    emit(ctx, session, turnStart(2))
    emit(ctx, session, assistantMessage(2, 1, usage(10, 1)))
    emit(ctx, session, { type: 'turn/end', time: 2600, data: { turn: 2, reason: 'interrupted' } })
    const [first, second] = readLedger(ledger)
    assert.equal(first.reason, 'aborted')
    assert.equal(second.reason, 'interrupted')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('zero-token turns are dropped by default and kept on request', () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-ledger-'))
  try {
    const silent = join(dir, 'silent.jsonl')
    const ctxA = fakeContext()
    apply(ctxA, { path: silent, log: false })
    const session = fakeSession()
    emit(ctxA, session, turnStart(1))
    emit(ctxA, session, turnEnd(1))
    assert.deepEqual(readLedger(silent), [])

    const loud = join(dir, 'loud.jsonl')
    const ctxB = fakeContext()
    apply(ctxB, { path: loud, log: false, includeZeroTurns: true })
    const other = fakeSession()
    emit(ctxB, other, turnStart(1))
    emit(ctxB, other, turnEnd(1))
    assert.equal(readLedger(loud).length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('configuration typos fail loudly instead of composing silently', () => {
  assert.throws(() => apply(fakeContext(), { pth: 'x' }), /unknown config key "pth"/)
  assert.throws(() => apply(fakeContext(), { path: 42 }), /config\.path/)
  assert.throws(() => apply(fakeContext(), { log: 'yes' }), /config\.log/)
  assert.throws(() => apply(fakeContext(), { prices: { 'a/b': { input: -1 } } }), /non-negative/)
  assert.throws(() => apply(fakeContext(), { prices: { 'a/b': { cost: 1 } } }), /unknown price key/)
})

test('an unwritable ledger path does not break the turn', () => {
  const ctx = fakeContext()
  // A directory cannot be appended to as a file: the plugin logs once and stays quiet afterwards.
  apply(ctx, { path: tmpdir(), log: false })
  const session = fakeSession()
  assert.doesNotThrow(() => {
    emit(ctx, session, turnStart(1))
    emit(ctx, session, assistantMessage(1, 1, usage(10, 1)))
    emit(ctx, session, turnEnd(1))
    emit(ctx, session, turnStart(2))
    emit(ctx, session, assistantMessage(2, 1, usage(10, 1)))
    emit(ctx, session, turnEnd(2))
  })
})

test('the client-visible projection carries per-turn rows and running totals', () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-ledger-'))
  try {
    const ctx = fakeContext()
    apply(ctx, {
      path: join(dir, 'ledger.jsonl'),
      log: false,
      prices: { 'local-proxy/deepseek-v4.1-flash': { input: 1, cacheRead: 0.1, cacheWrite: 1.25, output: 2, currency: 'CNY' } },
    })
    const definition = projectionOf(ctx)
    assert.equal(definition.key, 'usageLedger')
    // v4 keeps every row's Steps so a Turn can be priced across a price boundary.
    assert.equal(definition.stateVersion, 5)

    const state = fold(definition, [
      turnStart(1),
      assistantMessage(1, 1, usage(1_000_000, 500_000, { cacheReadTokens: 2_000_000 })),
      assistantMessage(1, 2, usage(0, 0)),
      turnEnd(1, 'aborted'),
      turnStart(2),
      assistantMessage(2, 1, usage(30, 3)),
      turnEnd(2),
    ])

    const view = definition.wire.view(state)
    assert.equal(view.turns.length, 2)
    const [first, second] = view.turns
    assert.equal(first.turn, 1)
    assert.equal(first.reason, 'aborted')
    assert.deepEqual(first.routes, ['local-proxy/deepseek-v4.1-flash'])
    // 1M input + 2M cacheRead + 0.5M output at 1 / 0.1 / 2 per million = 2.2
    assert.deepEqual(first.cost, { amount: 2.2, currency: 'CNY' })
    assert.equal(first.tokens.total, 3_500_000)
    assert.equal(second.turn, 2)
    // 30 input * 1 + 3 output * 2 per million = 0.000036
    assert.deepEqual(second.cost, { amount: 0.000036, currency: 'CNY' })
    assert.equal(view.totals.total, 3_500_033)
    // The session total is the sum of the per-currency rows, rounded once.
    assert.deepEqual(view.costs, [{ currency: 'CNY', amount: 2.200036 }])
    assert.equal(view.unpriced, 0)

    // A view is cached per state, so an unchanged fold never republishes.
    assert.equal(definition.wire.view(state), view)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the projection state survives the JSON round-trip the cache checkpoints', () => {
  const ctx = fakeContext()
  apply(ctx, { path: join(tmpdir(), 'unused.jsonl'), log: false })
  const definition = projectionOf(ctx)
  const prefix = [turnStart(1), assistantMessage(1, 1, usage(100, 10)), turnEnd(1)]
  const tail = [turnStart(2), assistantMessage(2, 1, usage(20, 2)), turnEnd(2)]

  const direct = fold(definition, [...prefix, ...tail])
  const checkpointed = JSON.parse(JSON.stringify(fold(definition, prefix)))
  assert.deepEqual(definition.stateSchema.parse(checkpointed), fold(definition, prefix))
  assert.deepEqual(definition.wire.view(fold(definition, tail, checkpointed)), definition.wire.view(direct))
})

test('the projection ignores unrelated events and other turns without republishing', () => {
  const ctx = fakeContext()
  apply(ctx, { path: join(tmpdir(), 'unused.jsonl'), log: false })
  const definition = projectionOf(ctx)
  const state = fold(definition, [turnStart(1), assistantMessage(1, 1, usage(10, 1))])

  assert.equal(definition.apply(state, { type: 'step/start', time: 1, data: { turn: 1, step: 2 } }), state)
  assert.equal(definition.apply(state, assistantMessage(99, 1, usage(5, 5))), state)
  assert.equal(definition.apply(state, { type: 'tool/result', time: 2, data: { turn: 1 } }), state)

  const closed = definition.apply(state, turnEnd(1))
  assert.equal(closed.open, null)
  assert.equal(definition.apply(closed, turnEnd(1)), closed)
})

test('the projection rejects corrupt cached state and a corrupt view', () => {
  const ctx = fakeContext()
  apply(ctx, { path: join(tmpdir(), 'unused.jsonl'), log: false })
  const definition = projectionOf(ctx)
  assert.throws(() => definition.stateSchema.parse({}), /state must be an object|totals must be an object/)
  assert.throws(() => definition.stateSchema.parse({ totals: {}, turns: [], open: null }), /projection state\.totals\./)
  assert.throws(
    () =>
      definition.stateSchema.parse({
        totals: { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0 },
        turns: [{ turn: 'x' }],
        open: null,
      }),
    /turns\[\]/,
  )
  assert.throws(() => definition.wire.viewSchema.parse({ totals: {}, turns: [] }), /view\.totals\.total/)
})

test('a cached state that cannot be priced is discarded instead of throwing later', () => {
  const ctx = fakeContext()
  apply(ctx, { path: join(tmpdir(), 'unused.jsonl'), log: false })
  const definition = projectionOf(ctx)
  const totals = { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0 }
  const tokens = { uncachedInput: 1, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: null, total: 1 }
  const row = (overrides = {}) => ({
    turn: 1,
    reason: 'completed',
    routes: ['local-proxy/deepseek-v4.1-flash'],
    tokens,
    endedAt: 1,
    durationMs: 1,
    ...overrides,
  })

  // A row without routes used to survive the parse and then throw inside wire.view.
  assert.throws(
    () => definition.stateSchema.parse({ totals, turns: [{ turn: 1, tokens, endedAt: 1 }], open: null }),
    /turns\[\]\.routes/,
  )
  assert.throws(
    () => definition.stateSchema.parse({ totals, turns: [row({ tokens: { uncachedInput: 1, total: 1 } })], open: null }),
    /turns\[\]\.tokens\.cacheRead/,
  )
  assert.throws(
    () => definition.stateSchema.parse({ totals, turns: [row({ routes: 'local-proxy/x' })], open: null }),
    /routes must be an array/,
  )
  assert.throws(
    () =>
      definition.stateSchema.parse({
        totals,
        turns: [],
        open: { turn: 1, startedAt: 1, routes: [], byStep: { 1: { uncachedInput: 1 } } },
      }),
    /open\.byStep/,
  )
  // A well-formed checkpoint still parses.
  assert.equal(definition.stateSchema.parse({ totals, turns: [row()], open: null }).turns.length, 1)
})

test('the ledger cache parses only appended bytes and resets on a shorter file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-ledger-'))
  const ledger = join(dir, 'ledger.jsonl')
  const line = (turn, at = '2026-12-18T01:00:00.000Z') =>
    JSON.stringify({
      at,
      session: 'session-1',
      turn,
      routes: ['local-proxy/deepseek-v4.1-flash'],
      tokens: { uncachedInput: 1, cacheRead: 0, cacheWrite: 0, output: 0, total: 1 },
    }) + '\n'
  try {
    writeFileSync(ledger, line(1))
    const cache = createLedgerCache(ledger)
    const first = cache.read()
    assert.equal(first.rows.length, 1)
    assert.equal(first.rows[0].turn, 1)
    // An unchanged file returns the very same snapshot: no re-read, no re-parse.
    assert.equal(cache.read(), first)

    appendFileSync(ledger, line(2, '2026-12-18T02:00:00.000Z'))
    const second = cache.read()
    assert.equal(second.rows.length, 2)
    assert.equal(second.rows[1].turn, 2)

    // A torn trailing line waits for its newline instead of being parsed or dropped.
    appendFileSync(ledger, '{"at":"2026-12-18T03:00:00.000Z","session":"session-1","tur')
    assert.equal(cache.read().rows.length, 2)
    appendFileSync(ledger, 'n":3,"routes":[],"tokens":{"uncachedInput":1,"cacheRead":0,"cacheWrite":0,"output":0,"total":1}}\n')
    const third = cache.read()
    assert.equal(third.rows.length, 3)
    assert.equal(third.rows[2].turn, 3)

    // A rewritten, shorter file restarts the snapshot rather than serving stale rows.
    writeFileSync(ledger, line(9, '2026-12-19T01:00:00.000Z'))
    const restarted = cache.read()
    assert.equal(restarted.rows.length, 1)
    assert.equal(restarted.rows[0].turn, 9)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the projection keeps only the newest rows while totals accumulate', () => {
  const ctx = fakeContext()
  apply(ctx, { path: join(tmpdir(), 'unused.jsonl'), log: false })
  const definition = projectionOf(ctx)
  const events = []
  for (let turn = 1; turn <= 25; turn += 1) {
    events.push(turnStart(turn), assistantMessage(turn, 1, usage(10, 1)), turnEnd(turn))
  }
  const view = definition.wire.view(fold(definition, events))
  assert.equal(view.turns.length, 20)
  assert.equal(view.turns[0].turn, 6)
  assert.equal(view.turns.at(-1).turn, 25)
  assert.equal(view.totals.total, 25 * 11)
  // No price table: the trimmed-away Turns are counted as unpriced, not dropped.
  assert.deepEqual(view.costs, [])
  assert.equal(view.unpriced, 25)
})

const route = 'local-proxy/deepseek-v4.1-flash'
const period = (overrides = {}) => ({ input: 1, cacheRead: 1, cacheWrite: 1, output: 1, currency: 'CNY', ...overrides })
/** The ISO stamp of a local calendar date: what a bare `YYYY-MM-DD` boundary resolves to. */
const localDate = (year, month, day) => new Date(year, month - 1, day).toISOString()

test('each turn is priced by the period in force when that turn ended', () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-ledger-'))
  try {
    const ctx = fakeContext()
    apply(ctx, {
      path: join(dir, 'ledger.jsonl'),
      log: false,
      prices: {
        [route]: [
          period({ from: '2026-01-01', input: 1, output: 1 }),
          period({ from: '2026-10-01', input: 10, output: 10 }),
        ],
      },
    })
    const definition = projectionOf(ctx)
    const june = Date.parse('2026-06-01T00:00:00.000Z')
    const october = Date.parse('2026-10-15T00:00:00.000Z')
    const state = fold(definition, [
      turnStart(1),
      assistantMessage(1, 1, usage(1_000_000, 1_000_000)),
      turnEndAt(1, june),
      turnStart(2),
      assistantMessage(2, 1, usage(1_000_000, 1_000_000)),
      turnEndAt(2, october),
    ])

    const [first, second] = definition.wire.view(state).turns
    // A bare calendar date in the price table means local midnight, so the audit
    // stamp is that local instant expressed in UTC.
    assert.deepEqual(first.cost, { amount: 2, currency: 'CNY', priceFrom: localDate(2026, 1, 1) })
    assert.deepEqual(second.cost, { amount: 20, currency: 'CNY', priceFrom: localDate(2026, 10, 1) })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a price change reprices the same history because money lives in the view', () => {
  const events = [turnStart(1), assistantMessage(1, 1, usage(1_000_000, 1_000_000)), turnEndAt(1, Date.parse('2026-06-01T00:00:00.000Z'))]
  const viewWith = (input, output) => {
    const ctx = fakeContext()
    apply(ctx, { path: join(tmpdir(), 'unused.jsonl'), log: false, prices: { [route]: period({ input, output }) } })
    const definition = projectionOf(ctx)
    return definition.wire.view(fold(definition, events))
  }

  assert.equal(viewWith(1, 1).turns[0].cost.amount, 2)
  // The same event log, a different price table: the row is repriced, not frozen.
  assert.equal(viewWith(4, 4).turns[0].cost.amount, 8)
})

/** 25 priced Turns whose detail rows are trimmed to the newest 20. */
function manyTurns(definition, turns = 25) {
  const events = []
  for (let turn = 1; turn <= turns; turn += 1) {
    events.push(turnStart(turn), assistantMessage(turn, 1, usage(1_000_000, 0)), turnEnd(turn))
  }
  return fold(definition, events)
}

test('the session total prices every turn, not only the rows shipped to the client', () => {
  const ctx = fakeContext()
  apply(ctx, { path: join(tmpdir(), 'unused.jsonl'), log: false, prices: { [route]: period({ input: 1, output: 1 }) } })
  const definition = projectionOf(ctx)

  const view = definition.wire.view(manyTurns(definition))
  assert.equal(view.turns.length, 20)
  assert.equal(view.turns[0].turn, 6)
  // 1 CNY per Turn × 25 Turns: the five trimmed Turns still cost money.
  assert.deepEqual(view.costs, [{ currency: 'CNY', amount: 25 }])
  assert.equal(view.unpriced, 0)
})

test('a price change only affects turns settled afterwards', () => {
  const ctx = fakeContext()
  apply(ctx, { path: join(tmpdir(), 'unused.jsonl'), log: false, prices: { [route]: period({ input: 1, output: 1 }) } })
  const definition = projectionOf(ctx)
  const settled = manyTurns(definition)
  assert.deepEqual(definition.wire.view(settled).costs, [{ currency: 'CNY', amount: 25 }])

  // Doubling the price must not rewrite what the 25 settled turns already cost.
  const repriced = fakeContext()
  apply(repriced, { path: join(tmpdir(), 'unused.jsonl'), log: false, prices: { [route]: period({ input: 2, output: 2 }) } })
  assert.deepEqual(projectionOf(repriced).wire.view(settled).costs, [{ currency: 'CNY', amount: 25 }])

  // Explicit opt-in still allows a full reprice, e.g. after fixing a wrong table.
  const optIn = fakeContext()
  apply(optIn, {
    path: join(tmpdir(), 'unused.jsonl'),
    log: false,
    repriceHistory: true,
    prices: { [route]: period({ input: 2, output: 2 }) },
  })
  assert.deepEqual(projectionOf(optIn).wire.view(settled).costs, [{ currency: 'CNY', amount: 50 }])
})

test('the session total keeps currencies apart instead of adding them together', () => {
  const ctx = fakeContext()
  apply(ctx, {
    path: join(tmpdir(), 'unused.jsonl'),
    log: false,
    prices: {
      'local-proxy/cny-model': period({ input: 1, output: 1, currency: 'CNY' }),
      'local-proxy/usd-model': period({ input: 1, output: 1, currency: 'USD' }),
    },
  })
  const definition = projectionOf(ctx)
  const state = fold(definition, [
    turnStart(1),
    assistantMessage(1, 1, usage(1_000_000, 0), { provider: 'local-proxy', model: 'cny-model' }),
    turnEnd(1),
    turnStart(2),
    assistantMessage(2, 1, usage(1_000_000, 0), { provider: 'local-proxy', model: 'usd-model' }),
    turnEnd(2),
  ])

  // Adding them would read "¥2"; the ledger keeps one entry per currency.
  assert.deepEqual(definition.wire.view(state).costs, [
    { currency: 'CNY', amount: 1 },
    { currency: 'USD', amount: 1 },
  ])
})

test('a turn that ended before the first period stays unpriced', () => {
  const ctx = fakeContext()
  apply(ctx, {
    path: join(tmpdir(), 'unused.jsonl'),
    log: false,
    prices: { [route]: [period({ from: '2026-01-01' })] },
  })
  const definition = projectionOf(ctx)
  const state = fold(definition, [
    turnStart(1),
    assistantMessage(1, 1, usage(1_000_000, 0)),
    turnEndAt(1, Date.parse('2025-06-01T00:00:00.000Z')),
  ])
  assert.equal(definition.wire.view(state).turns[0].cost, null)
})

test('an until boundary closes a period', () => {
  const ctx = fakeContext()
  apply(ctx, {
    path: join(tmpdir(), 'unused.jsonl'),
    log: false,
    prices: { [route]: [period({ from: '2026-01-01', until: '2026-07-01', input: 5, output: 5 })] },
  })
  const definition = projectionOf(ctx)
  const at = (instant) =>
    fold(definition, [turnStart(1), assistantMessage(1, 1, usage(1_000_000, 0)), turnEndAt(1, instant)])
  // Local instants keep this independent of the machine's timezone.
  assert.equal(definition.wire.view(at(new Date(2026, 5, 30, 12).getTime())).turns[0].cost.amount, 5)
  assert.equal(definition.wire.view(at(new Date(2026, 6, 1, 0, 0, 0).getTime())).turns[0].cost, null)
})

test('a bare calendar date boundary means local midnight, not UTC midnight', () => {
  const ctx = fakeContext()
  apply(ctx, {
    path: join(tmpdir(), 'unused.jsonl'),
    log: false,
    prices: { [route]: [period({ from: '2026-01-01' })] },
  })
  const definition = projectionOf(ctx)
  const at = (instant) =>
    fold(definition, [turnStart(1), assistantMessage(1, 1, usage(1_000_000, 0)), turnEndAt(1, instant)])

  const oneSecondBefore = new Date(2025, 11, 31, 23, 59, 59).getTime()
  const exact = new Date(2026, 0, 1, 0, 0, 0).getTime()
  assert.equal(definition.wire.view(at(oneSecondBefore)).turns[0].cost, null)
  assert.equal(definition.wire.view(at(exact)).turns[0].cost.amount, 1)
})

test('an impossible calendar date is rejected instead of rolling over', () => {
  assert.throws(() => apply(fakeContext(), { prices: { [route]: [{ from: '2026-02-30', ...period() }] } }), /date string/)
})

test('the ledger line records the price period that priced it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-ledger-'))
  const ledger = join(dir, 'ledger.jsonl')
  try {
    const ctx = fakeContext()
    apply(ctx, {
      path: ledger,
      log: false,
      prices: { [route]: [period({ from: '2026-01-01', input: 2, output: 2, currency: 'USD' })] },
    })
    const session = fakeSession()
    emit(ctx, session, turnStart(1))
    emit(ctx, session, assistantMessage(1, 1, usage(1_000_000, 500_000)))
    emit(ctx, session, turnEndAt(1, Date.parse('2026-06-01T00:00:00.000Z')))

    const [record] = readLedger(ledger)
    // 1M input * 2 + 0.5M output * 2 per million = 2 + 1
    assert.deepEqual(record.cost, { amount: 3, currency: 'USD', priceFrom: localDate(2026, 1, 1) })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a turn that crosses the off-peak boundary pays each step with its own period', () => {
  const ctx = fakeContext()
  apply(ctx, {
    path: join(tmpdir(), 'unused.jsonl'),
    log: false,
    prices: {
      [route]: [
        period({ input: 2, output: 8 }),
        // Off-peak window: 00:30–08:30 local, half price.
        period({ input: 1, output: 4, daily: { from: '00:30', until: '08:30' } }),
      ],
    },
  })
  const definition = projectionOf(ctx)
  // One Turn, two Steps: the first settles at 08:00 (off-peak), the second at 09:00.
  const stepAt = (turn, step, values, time) => ({
    type: 'assistant/message',
    time,
    data: { turn, step, usage: values, message: { source: { provider: 'local-proxy', model: 'deepseek-v4.1-flash' } } },
  })
  const peak = new Date(2026, 11, 20, 9, 0, 0).getTime()
  const valley = new Date(2026, 11, 20, 8, 0, 0).getTime()
  const state = fold(definition, [
    turnStart(1),
    stepAt(1, 1, usage(1_000_000, 0), valley),
    stepAt(1, 2, usage(1_000_000, 0), peak),
    turnEndAt(1, peak),
  ])

  // 1M off-peak at 1 + 1M peak at 2 = 3, not 4 (whole-turn peak) nor 2 (whole-turn valley).
  assert.deepEqual(definition.wire.view(state).turns[0].cost, { amount: 3, currency: 'CNY' })
})

test('each stored step keeps only the fields pricing needs', () => {
  const ctx = fakeContext()
  apply(ctx, { path: join(tmpdir(), 'unused.jsonl'), log: false, prices: { [route]: period() } })
  const definition = projectionOf(ctx)
  const state = fold(definition, [
    turnStart(1),
    assistantMessage(1, 1, usage(1_000_000, 500, { cacheReadTokens: 2_000, reasoningTokens: 7 })),
    turnEnd(1),
  ])

  const [step] = state.turns[0].steps
  assert.equal(step.length, 6)
  assert.deepEqual(step.slice(1), [0, 1_000_000, 2_000, 0, 500])
  // reasoning stays a Turn-level fact instead of riding along in every Step.
  assert.equal(state.turns[0].tokens.reasoning, 7)
  // The projection still prices it (the tuple resolves through the Turn's routes).
  assert.equal(definition.wire.view(state).turns[0].cost.amount, 1.0025)
})

test('a multi-route turn is priced once every step has its own known route', () => {
  const ctx = fakeContext()
  apply(ctx, {
    path: join(tmpdir(), 'unused.jsonl'),
    log: false,
    prices: {
      'local-proxy/model-a': period({ input: 1, output: 1 }),
      'local-proxy/model-b': period({ input: 10, output: 10 }),
    },
  })
  const definition = projectionOf(ctx)
  const message = (step, model, time) => ({
    type: 'assistant/message',
    time,
    data: {
      turn: 1,
      step,
      usage: usage(1_000_000, 0),
      message: { source: { provider: 'local-proxy', model } },
    },
  })
  const state = fold(definition, [
    turnStart(1),
    message(1, 'model-a', 1000),
    message(2, 'model-b', 2000),
    turnEndAt(1, 2500),
  ])

  const row = definition.wire.view(state).turns[0]
  assert.equal(row.cost.amount, 11)
  assert.deepEqual(row.routes, ['local-proxy/model-a', 'local-proxy/model-b'])
})

test('provider-reported money wins over the price-table estimate', () => {
  const ctx = fakeContext()
  apply(ctx, {
    path: join(tmpdir(), 'unused.jsonl'),
    log: false,
    prices: { [route]: period({ input: 1_000_000, output: 1 }) },
  })
  const definition = projectionOf(ctx)
  // usage carries the real charge; the estimate would be 1 CNY for 1M input.
  const state = fold(definition, [
    turnStart(1),
    assistantMessage(1, 1, { ...usage(1_000_000, 0), cost: 0.25, currency: 'CNY' }),
    turnEnd(1),
  ])

  assert.deepEqual(definition.wire.view(state).turns[0].cost, { amount: 0.25, currency: 'CNY', provider: true })
  assert.deepEqual(definition.wire.view(state).costs, [{ currency: 'CNY', amount: 0.25 }])
})

test('the session reasoning total stays null once any turn omits it', () => {
  const ctx = fakeContext()
  apply(ctx, { path: join(tmpdir(), 'unused.jsonl'), log: false })
  const definition = projectionOf(ctx)
  const known = fold(definition, [
    turnStart(1),
    assistantMessage(1, 1, usage(10, 1, { reasoningTokens: 3 })),
    turnEnd(1),
  ])
  assert.equal(known.totals.reasoning, 3)

  const unknown = fold(definition, [
    turnStart(2),
    assistantMessage(2, 1, usage(10, 1)),
    turnEnd(2),
  ], known)
  assert.equal(unknown.totals.reasoning, null)
})

test('the ledger file keeps steps readable while the state keeps them compact', () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-ledger-'))
  const ledger = join(dir, 'ledger.jsonl')
  try {
    const ctx = fakeContext()
    apply(ctx, { path: ledger, log: false })
    const session = fakeSession()
    emit(ctx, session, turnStart(1))
    emit(ctx, session, assistantMessage(1, 1, usage(100, 10, { cacheReadTokens: 900 })))
    emit(ctx, session, turnEnd(1))

    const [record] = readLedger(ledger)
    assert.equal(record.steps.length, 1)
    // jq-friendly: route by name, buckets by key.
    assert.equal(record.steps[0].route, 'local-proxy/deepseek-v4.1-flash')
    assert.deepEqual(record.steps[0].tokens, { uncachedInput: 100, cacheRead: 900, cacheWrite: 0, output: 10 })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an off-peak window that crosses midnight covers both sides of it', () => {
  const ctx = fakeContext()
  apply(ctx, {
    path: join(tmpdir(), 'unused.jsonl'),
    log: false,
    prices: {
      [route]: [
        period({ input: 2, output: 8 }),
        period({ input: 1, output: 4, daily: { from: '22:00', until: '06:00' } }),
      ],
    },
  })
  const definition = projectionOf(ctx)
  const priceAt = (hour) => {
    const at = new Date(2026, 11, 20, hour, 0, 0).getTime()
    const state = fold(definition, [
      turnStart(1),
      { type: 'assistant/message', time: at, data: { turn: 1, step: 1, usage: usage(1_000_000, 0), message: { source: { provider: 'local-proxy', model: 'deepseek-v4.1-flash' } } } },
      turnEndAt(1, at),
    ])
    return definition.wire.view(state).turns[0].cost.amount
  }
  assert.equal(priceAt(23), 1)
  assert.equal(priceAt(3), 1)
  // The window is half-open: 06:00 already belongs to the peak entry.
  assert.equal(priceAt(6), 2)
  assert.equal(priceAt(12), 2)
})

test('the configured timezone, not the machine zone, decides peak and off-peak', () => {
  const ctx = fakeContext()
  apply(ctx, {
    path: join(tmpdir(), 'unused.jsonl'),
    log: false,
    timezone: 'Asia/Shanghai',
    prices: {
      [route]: [
        period({ input: 2, output: 8 }),
        period({ input: 1, output: 4, daily: { from: '00:30', until: '08:30' } }),
      ],
    },
  })
  const definition = projectionOf(ctx)
  const message = (step, time) => ({
    type: 'assistant/message',
    time,
    data: { turn: 1, step, usage: usage(1_000_000, 0), message: { source: { provider: 'local-proxy', model: 'deepseek-v4.1-flash' } } },
  })
  // 00:00Z is 08:00 in Shanghai (off-peak); 01:00Z is 09:00 there (peak).
  const valley = Date.UTC(2026, 11, 20, 0, 0, 0)
  const peak = Date.UTC(2026, 11, 20, 1, 0, 0)
  const state = fold(definition, [turnStart(1), message(1, valley), message(2, peak), turnEndAt(1, peak)])

  assert.equal(definition.wire.view(state).turns[0].cost.amount, 3)
  assert.equal(definition.wire.view(state).timezone, 'Asia/Shanghai')
})

test('a bare date boundary is midnight in the configured timezone', () => {
  const ctx = fakeContext()
  apply(ctx, {
    path: join(tmpdir(), 'unused.jsonl'),
    log: false,
    timezone: 'Asia/Shanghai',
    prices: { [route]: period({ from: '2026-12-01', input: 1, output: 4 }) },
  })
  const definition = projectionOf(ctx)
  const at = Date.UTC(2026, 11, 2, 0, 0, 0)
  const state = fold(definition, [
    turnStart(1),
    {
      type: 'assistant/message',
      time: at,
      data: { turn: 1, step: 1, usage: usage(1_000_000, 0), message: { source: { provider: 'local-proxy', model: 'deepseek-v4.1-flash' } } },
    },
    turnEndAt(1, at),
  ])

  // Midnight on 2026-12-01 in Shanghai is 2026-11-30T16:00Z.
  assert.equal(definition.wire.view(state).turns[0].cost.priceFrom, '2026-11-30T16:00:00.000Z')
})

test('a peak window can be limited to weekdays and skip statutory holidays', () => {
  const ctx = fakeContext()
  apply(ctx, {
    path: join(tmpdir(), 'unused.jsonl'),
    log: false,
    timezone: 'Asia/Shanghai',
    prices: {
      [route]: [
        period({ input: 1, output: 4 }),
        period({ input: 2, output: 8, daily: { from: '09:00', until: '12:00', weekdays: [1, 2, 3, 4, 5] }, excludeDates: ['2026-12-28'] }),
      ],
    },
  })
  const definition = projectionOf(ctx)
  const priceAt = (iso) => {
    const at = Date.parse(iso)
    const state = fold(definition, [
      turnStart(1),
      { type: 'assistant/message', time: at, data: { turn: 1, step: 1, usage: usage(1_000_000, 0), message: { source: { provider: 'local-proxy', model: 'deepseek-v4.1-flash' } } } },
      turnEndAt(1, at),
    ])
    return definition.wire.view(state).turns[0].cost.amount
  }
  // 2026-12-25 is a Friday, 2026-12-26 a Saturday, 2026-12-28 a Monday (excluded).
  assert.equal(priceAt('2026-12-25T02:00:00.000Z'), 2)
  assert.equal(priceAt('2026-12-26T02:00:00.000Z'), 1)
  assert.equal(priceAt('2026-12-28T02:00:00.000Z'), 1)
  // Outside the window the plain entry applies even on a weekday.
  assert.equal(priceAt('2026-12-25T04:00:00.000Z'), 1)
})

test('the ledger cache resets on truncation, rotation and same-size rewrites', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-ledger-'))
  const ledger = join(dir, 'ledger.jsonl')
  const line = (turn) =>
    `${JSON.stringify({
      session: 'session-1',
      turn,
      routes: ['local-proxy/deepseek-v4.1-flash'],
      tokens: { uncachedInput: 10, cacheRead: 0, cacheWrite: 0, output: 1, total: 11 },
      at: '2026-12-18T01:00:00.000Z',
    })}\n`
  try {
    writeFileSync(ledger, line(1))
    const cache = createLedgerCache(ledger)
    assert.deepEqual(cache.read().rows.map((row) => row.turn), [1])

    appendFileSync(ledger, line(2))
    assert.deepEqual(cache.read().rows.map((row) => row.turn), [1, 2])

    writeFileSync(ledger, line(3))
    assert.deepEqual(cache.read().rows.map((row) => row.turn), [3])

    // Same byte length, different content: only the mtime betrays the rewrite.
    await new Promise((resolve) => setTimeout(resolve, 20))
    writeFileSync(ledger, line(4))
    assert.deepEqual(cache.read().rows.map((row) => row.turn), [4])

    // Rotation: a longer file whose consumed prefix no longer matches.
    writeFileSync(ledger, line(5) + line(6) + line(7))
    assert.deepEqual(cache.read().rows.map((row) => row.turn), [5, 6, 7])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a turn with an unparseable step stays unpriced instead of undercounting', () => {
  const line = JSON.stringify({
    session: 'session-1',
    turn: 1,
    routes: ['local-proxy/deepseek-v4.1-flash'],
    tokens: { uncachedInput: 20, cacheRead: 0, cacheWrite: 0, output: 2, total: 22 },
    at: '2026-12-18T01:00:00.000Z',
    steps: [
      { at: '2026-12-18T00:59:00.000Z', route: 'local-proxy/deepseek-v4.1-flash', tokens: { uncachedInput: 10, cacheRead: 0, cacheWrite: 0, output: 1 } },
      { at: '2026-12-18T01:00:00.000Z', route: 'local-proxy/deepseek-v4.1-flash', tokens: { uncachedInput: 'ten' } },
    ],
  })
  const { rows } = parseLedgerText(`${line}\n`)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].broken, true)

  const report = buildLedgerReport(rows, {
    priceRow: () => ({ amount: 1, currency: 'CNY' }),
    activeSessionIds: new Set(['session-1']),
    sessionInfo: new Map(),
  })
  assert.equal(report.sessions[0].unpriced, 1)
  assert.deepEqual(report.sessions[0].costs, [])
})

test('the report keeps the money each row was written with', () => {
  const line = JSON.stringify({
    session: 'session-1',
    turn: 1,
    routes: ['local-proxy/deepseek-v4.1-flash'],
    tokens: { uncachedInput: 20, cacheRead: 0, cacheWrite: 0, output: 2, total: 22 },
    at: '2026-12-18T01:00:00.000Z',
    cost: { amount: 5, currency: 'CNY' },
  })
  const { rows } = parseLedgerText(`${line}\n`)
  const report = buildLedgerReport(rows, {
    // A price table that would now charge far more must not touch the stored row.
    priceRow: () => ({ amount: 99, currency: 'CNY' }),
    activeSessionIds: new Set(['session-1']),
    sessionInfo: new Map(),
  })
  assert.deepEqual(report.sessions[0].costs, [{ currency: 'CNY', amount: 5 }])
})

test('a rewrite that keeps the event count still triggers reconciliation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-ledger-'))
  const endedAt = Date.parse('2026-12-18T01:00:00.000Z')
  const row = {
    session: 'session-1',
    at: '2026-12-18T01:00:00.000Z',
    turn: 1,
    routes: ['local-proxy/deepseek-v4.1-flash'],
    tokens: { uncachedInput: 10, cacheRead: 0, cacheWrite: 0, output: 1, total: 11 },
    endedAt,
  }
  let sizeBytes = 200
  let events = [{ type: 'turn/end', time: endedAt }]
  const ctx = {
    get(key) {
      if (key === 'sessionPersistence') {
        return { async list() { return [{ header: { id: 'session-1' }, revision: 'r1', eventCount: 5, sizeBytes }] } }
      }
      if (key === 'sessionQuery') return { async readSession() { return { events } } }
      return undefined
    },
  }
  try {
    const voided = new Map()
    const reconciler = createTurnReconciler(ctx, { read: () => ({ rows: [row], skippedRows: 0 }) }, voided, join(dir, 'voided.json'), () => {})
    // First pass only records the baseline observation.
    await reconciler.refresh()
    assert.equal(voided.size, 0)

    // Another plugin rewrites the Session: same event count, different bytes,
    // and the deleted Turn's `turn/end` is gone.
    sizeBytes = 180
    events = []
    await reconciler.refresh()
    assert.equal(voided.size, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the official price page parses into the flash peak and off-peak numbers', async () => {
  const { parseOfficialPrices } = await import('../lib/official-prices.js')
  const markdown = [
    '| 模型 | 模型 | 模型 | deepseek-flash(1) | deepseek-v4-pro |',
    '| 价格(2) | 百万tokens输入 / （缓存命中） | 空闲时段 | 0.02元 | 0.15元 |',
    '| 价格(2) | 百万tokens输入 / （缓存命中） | 高峰时段 | 0.04元 | 0.30元 |',
    '| 价格(2) | 百万tokens输入 / （缓存未命中） | 空闲时段 | 1元 | 4.5元 |',
    '| 价格(2) | 百万tokens输入 / （缓存未命中） | 高峰时段 | 2元 | 9.0元 |',
    '| 价格(2) | 百万tokens输出 | 空闲时段 | 4元 | 13.5元 |',
    '| 价格(2) | 百万tokens输出 | 高峰时段 | 8元 | 27.0元 |',
    '',
    '(2) 空闲时段价格为高峰时段价格的一半。北京时间周一至周五 9:00 - 12:00 为高峰时段。',
  ].join('\n')

  const parsed = parseOfficialPrices(markdown)
  assert.equal(parsed.complete, true)
  assert.deepEqual(parsed.prices.offPeak, { cacheRead: 0.02, input: 1, output: 4 })
  assert.deepEqual(parsed.prices.peak, { cacheRead: 0.04, input: 2, output: 8 })
  assert.match(parsed.window, /周一至周五/u)
  assert.deepEqual(parsed.windows, [{ from: 540, until: 720 }])
  assert.deepEqual(parsed.weekdays, [1, 2, 3, 4, 5])
})

const OFFICIAL_FIXTURE = [
  '| 模型 | 模型 | 模型 | deepseek-flash(1) | deepseek-v4-pro |',
  '| 价格(2) | 百万tokens输入 / （缓存命中） | 空闲时段 | 0.02元 | 0.15元 |',
  '| 价格(2) | 百万tokens输入 / （缓存命中） | 高峰时段 | 0.04元 | 0.30元 |',
  '| 价格(2) | 百万tokens输入 / （缓存未命中） | 空闲时段 | 1元 | 4.5元 |',
  '| 价格(2) | 百万tokens输入 / （缓存未命中） | 高峰时段 | 2元 | 9.0元 |',
  '| 价格(2) | 百万tokens输出 | 空闲时段 | 4元 | 13.5元 |',
  '| 价格(2) | 百万tokens输出 | 高峰时段 | 8元 | 27.0元 |',
  '',
  '(2) 空闲时段价格为高峰时段价格的一半。北京时间周一至周五（不含中国法定节假日）9:00 - 12:00、14:00 - 18:00 为高峰时段；其余时段，包括周末及中国法定节假日全天均为空闲时段。',
].join('\n')

/** The period shape the plugin itself accepts, defaulted to the official prices. */
function officialPeriod(overrides = {}) {
  return { input: 1, cacheRead: 0.02, cacheWrite: 0, output: 4, ...overrides }
}

function peakPeriod(from, until, overrides = {}) {
  return officialPeriod({ input: 2, cacheRead: 0.04, output: 8, daily: { from, until, weekdays: [1, 2, 3, 4, 5] }, ...overrides })
}

test('a config that mirrors the published peak windows audits clean', async () => {
  const { auditRoutePeriods, parseOfficialPrices } = await import('../lib/official-prices.js')
  const official = parseOfficialPrices(OFFICIAL_FIXTURE)
  assert.deepEqual(official.windows, [
    { from: 540, until: 720 },
    { from: 840, until: 1080 },
  ])
  const periods = [officialPeriod(), peakPeriod('09:00', '12:00'), peakPeriod('14:00', '18:00')]
  assert.deepEqual(auditRoutePeriods(periods, official), [])
})

test('a config that treats the off-peak window as peak is reported, not accepted', async () => {
  const { auditRoutePeriods, parseOfficialPrices } = await import('../lib/official-prices.js')
  const official = parseOfficialPrices(OFFICIAL_FIXTURE)
  // The inverted shape: peak price as the all-day fallback, a cheap `daily` window.
  const periods = [
    officialPeriod({ input: 2, cacheRead: 0.04, output: 8 }),
    officialPeriod({ daily: { from: '00:30', until: '08:30' } }),
  ]
  const problems = auditRoutePeriods(periods, official)
  assert.ok(problems.some((problem) => problem.includes('兜底档应为官方空闲价')), problems.join('\n'))
  assert.ok(problems.some((problem) => problem.includes('高峰窗口应覆盖 09:00–12:00、14:00–18:00')), problems.join('\n'))
})

test('a peak window that covers only half the published hours is flagged', async () => {
  const { auditRoutePeriods, parseOfficialPrices } = await import('../lib/official-prices.js')
  const official = parseOfficialPrices(OFFICIAL_FIXTURE)
  const problems = auditRoutePeriods([officialPeriod(), peakPeriod('09:00', '12:00')], official)
  assert.ok(problems.some((problem) => problem.includes('14:00–18:00')), problems.join('\n'))
})

test('a peak period without weekdays or with a foreign currency is flagged', async () => {
  const { auditRoutePeriods, parseOfficialPrices } = await import('../lib/official-prices.js')
  const official = parseOfficialPrices(OFFICIAL_FIXTURE)
  const periods = [
    officialPeriod(),
    peakPeriod('09:00', '12:00', { daily: { from: '09:00', until: '12:00' }, currency: 'USD' }),
    peakPeriod('14:00', '18:00'),
  ]
  const problems = auditRoutePeriods(periods, official)
  assert.ok(problems.some((problem) => problem.includes('weekdays 应为 1,2,3,4,5')), problems.join('\n'))
  assert.ok(problems.some((problem) => problem.includes('币种应为 CNY')), problems.join('\n'))
})

test('a config without a fallback period cannot cover the non-peak hours and is flagged', async () => {
  const { auditRoutePeriods, parseOfficialPrices } = await import('../lib/official-prices.js')
  const official = parseOfficialPrices(OFFICIAL_FIXTURE)
  const problems = auditRoutePeriods([peakPeriod('09:00', '12:00'), peakPeriod('14:00', '18:00')], official)
  assert.ok(problems.some((problem) => problem.includes('兜底档（不带 daily）应恰好 1 条')), problems.join('\n'))
})

test('a page without the model header is rejected instead of parsed by column position', async () => {
  const { parseOfficialPrices } = await import('../lib/official-prices.js')
  const markdown = OFFICIAL_FIXTURE.split('\n')
    .filter((line) => !line.includes('deepseek-flash'))
    .join('\n')
  const parsed = parseOfficialPrices(markdown)
  assert.equal(parsed.complete, false)
  assert.equal(parsed.reason, 'missing-model-column')
  assert.deepEqual(parsed.prices.peak, {})
})

test('an inserted table column does not shift the numbers', async () => {
  const { parseOfficialPrices } = await import('../lib/official-prices.js')
  const shifted = OFFICIAL_FIXTURE.split('\n').map((line) => {
    if (!line.startsWith('|')) return line
    const cells = line.split('|')
    cells.splice(2, 0, ' 新增列 ')
    return cells.join('|')
  }).join('\n')
  const parsed = parseOfficialPrices(shifted)
  assert.equal(parsed.complete, true)
  assert.deepEqual(parsed.prices.peak, { cacheRead: 0.04, input: 2, output: 8 })
})

test('malformed price tables fail loudly instead of guessing', () => {
  assert.throws(() => apply(fakeContext(), { prices: ['x'] }), /must be an object keyed/)
  assert.throws(() => apply(fakeContext(), { prices: { [route]: [] } }), /at least one price period/)
  assert.throws(
    () => apply(fakeContext(), { prices: { [route]: [{ from: '2026-01-01', until: '2026-01-01', ...period() }] } }),
    /until must be later than/,
  )
  assert.throws(() => apply(fakeContext(), { prices: { [route]: [{ from: 'not-a-date', ...period() }] } }), /date string/)
  assert.throws(() => apply(fakeContext(), { prices: { [route]: [{ input: 1, cacheRead: 0, cacheWrite: 0 }] } }), /output is required/)
  assert.throws(() => apply(fakeContext(), { prices: { [route]: [{ ...period(), currency: '' }] } }), /currency/)
})
