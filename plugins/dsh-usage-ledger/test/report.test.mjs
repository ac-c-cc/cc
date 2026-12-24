/**
 * General-ledger tests: JSONL parsing, price-normalized aggregation, the deleted
 * Session bin, and the authenticated Host route's wire shape.
 *
 * Run with: node --test test/
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { apply, loadTitleCache, loadVoidedStore, saveTitleCache, saveVoidedStore, titleCachePathOf, voidedStorePathOf } from '../lib/index.js'
import { buildLedgerReport, ledgerRowKey, parseLedgerText, reconcileVoidedRows } from '../lib/report.js'

/** One raw JSONL ledger record. */
function record(session, turn, at, tokens, overrides = {}) {
  return {
    at,
    session,
    cwd: 'E:\\cc',
    origin: null,
    turn,
    reason: 'completed',
    routes: ['m/one'],
    tokens,
    cost: null,
    ...overrides,
  }
}

const bucket = (total, uncachedInput = total, extra = {}) => ({
  uncachedInput,
  cacheRead: 0,
  cacheWrite: 0,
  output: total - uncachedInput,
  reasoning: null,
  total,
  ...extra,
})

const priceByTotal = (row) => (row.routes.includes('unpriced') ? null : { amount: row.tokens.total * 0.0001, currency: 'CNY' })

test('JSONL parsing skips torn and malformed lines and recomputes the token total', () => {
  const valid = record('session-a', 1, '2026-12-18T01:00:00.000Z', {
    uncachedInput: 2, cacheRead: 3, cacheWrite: 0, output: 1, reasoning: null, total: 999,
  })
  const text = [JSON.stringify(valid), '{torn', JSON.stringify({ ...valid, at: 'not-a-date' }), '', JSON.stringify({ ...valid, session: '' })].join('\n')
  const parsed = parseLedgerText(text)
  assert.equal(parsed.rows.length, 1)
  assert.equal(parsed.skippedRows, 3)
  assert.equal(parsed.rows[0].tokens.total, 6)
  assert.deepEqual(parsed.rows[0].tokens, { uncachedInput: 2, cacheRead: 3, cacheWrite: 0, output: 1, total: 6 })
})

test('the general ledger groups by Session and moves missing Sessions into one deleted bin', () => {
  const raw = [
    record('session-a', 1, '2026-12-18T01:00:00.000Z', bucket(100)),
    record('session-a', 2, '2026-12-18T02:00:00.000Z', bucket(200)),
    record('session-b', 1, '2026-12-18T03:00:00.000Z', bucket(50), { routes: ['m/two'], origin: 'subagent' }),
    record('session-old', 1, '2026-12-17T01:00:00.000Z', bucket(300)),
    record('session-old', 2, '2026-12-17T02:00:00.000Z', bucket(400)),
    record('session-old-2', 1, '2026-12-16T01:00:00.000Z', bucket(25), { routes: ['unpriced'] }),
  ]
  const { rows, skippedRows } = parseLedgerText(raw.map((row) => JSON.stringify(row)).join('\n'))
  const report = buildLedgerReport(rows, {
    activeSessionIds: new Set(['session-a', 'session-b']),
    sessionInfo: new Map([
      ['session-a', { title: '甲会话', cwd: 'E:\\cc', origin: null, parentSession: null, createdAt: 111 }],
      ['session-b', { title: null, cwd: 'E:\\cc', origin: 'subagent', parentSession: 'session-a', createdAt: 222 }],
    ]),
    priceRow: priceByTotal,
    skippedRows,
    now: Date.parse('2026-12-18T04:00:00.000Z'),
  })

  assert.equal(report.generatedAt, '2026-12-18T04:00:00.000Z')
  assert.equal(report.skippedRows, 0)
  assert.equal(report.totals.activeSessionCount, 2)
  assert.equal(report.totals.deletedSessionCount, 2)
  assert.equal(report.totals.turnCount, 6)
  assert.equal(report.totals.unpriced, 1)
  assert.deepEqual(report.totals.tokens, { uncachedInput: 1075, cacheRead: 0, cacheWrite: 0, output: 0, total: 1075 })
  assert.deepEqual(report.totals.costs, [{ currency: 'CNY', amount: 0.105 }])

  assert.deepEqual(report.sessions.map((session) => session.id), ['session-b', 'session-a'])
  const first = report.sessions.find((session) => session.id === 'session-a')
  assert.equal(first.title, '甲会话')
  assert.equal(first.createdAt, 111)
  assert.equal(first.turnCount, 2)
  assert.equal(first.tokens.total, 300)
  assert.equal(first.unpriced, 0)
  assert.deepEqual(first.costs, [{ currency: 'CNY', amount: 0.03 }])
  assert.deepEqual(first.turns.map((turn) => turn.turn), [2, 1])
  assert.deepEqual(first.turns[0].cost, { amount: 0.02, currency: 'CNY' })

  const second = report.sessions.find((session) => session.id === 'session-b')
  assert.equal(second.title, null)
  assert.equal(second.origin, 'subagent')
  assert.equal(second.parentSession, 'session-a')
  assert.equal(second.turnCount, 1)
  assert.deepEqual(second.costs, [{ currency: 'CNY', amount: 0.005 }])

  assert.equal(report.deleted.sessionCount, 2)
  assert.equal(report.deleted.turnCount, 3)
  assert.equal(report.deleted.unpriced, 1)
  assert.deepEqual(report.deleted.tokens, { uncachedInput: 725, cacheRead: 0, cacheWrite: 0, output: 0, total: 725 })
  assert.deepEqual(report.deleted.costs, [{ currency: 'CNY', amount: 0.07 }])
  assert.deepEqual(report.deleted.sessions.map((session) => session.id), ['session-old', 'session-old-2'])
  assert.equal(report.deleted.sessions[1].turns[0].cost, null)
})

test('the general ledger keeps multiple currencies separate and rounds once at the total', () => {
  const raw = [
    record('session-a', 1, '2026-12-18T01:00:00.000Z', bucket(1000)),
    record('session-a', 2, '2026-12-18T02:00:00.000Z', bucket(2000)),
    record('session-a', 3, '2026-12-18T03:00:00.000Z', bucket(3000)),
  ].map((row) => JSON.stringify(row)).join('\n')
  const parsed = parseLedgerText(raw)
  const report = buildLedgerReport(parsed.rows, {
    activeSessionIds: new Set(['session-a']),
    priceRow: (row) =>
      row.turn === 1
        ? { amount: 0.1234567, currency: 'USD' }
        : row.turn === 2
          ? { amount: 0.0000004, currency: 'USD' }
          : { amount: 0.2, currency: 'CNY' },
  })
  assert.deepEqual(report.totals.costs, [{ currency: 'CNY', amount: 0.2 }, { currency: 'USD', amount: 0.123457 }])
  assert.deepEqual(report.sessions[0].costs, [{ currency: 'CNY', amount: 0.2 }, { currency: 'USD', amount: 0.123457 }])
  assert.equal(report.deleted.sessionCount, 0)
  assert.equal(report.deleted.turnCount, 0)
})

/** Capture the exact route the plugin registers through the optional webServer injection. */
function routeContext(sessionQuery, sessionPersistence) {
  const routes = []
  const cleanups = []
  const ctx = {
    handlers: [],
    on(type, handler) { this.handlers.push({ type, handler }) },
    sessionProjections: { register() { return () => {} } },
    get(name) {
      if (name === 'sessionQuery') return sessionQuery
      if (name === 'sessionPersistence') return sessionPersistence
      return undefined
    },
    inject(names, callback) {
      assert.deepEqual(names, ['webServer'])
      const webCtx = {
        webServer: {
          register(route) {
            routes.push(route)
            return () => {
              const index = routes.indexOf(route)
              if (index >= 0) routes.splice(index, 1)
            }
          },
        },
        effect(callback) {
          const dispose = callback()
          if (typeof dispose === 'function') cleanups.push(dispose)
          return dispose
        },
      }
      callback(webCtx)
    },
    routes,
    cleanup() {
      while (cleanups.length > 0) cleanups.pop()()
    },
  }
  return ctx
}

function responseRecorder() {
  return {
    status: null,
    headers: null,
    body: '',
    chunks: [],
    listeners: {},
    writeHead(status, headers) { this.status = status; this.headers = headers },
    flushHeaders() {},
    write(chunk) { this.chunks.push(String(chunk)); return true },
    end(body = '') { this.body = body },
    on(event, listener) { (this.listeners[event] ??= []).push(listener) },
    close() { for (const listener of this.listeners.close ?? []) listener() },
  }
}

function emitToContext(ctx, session, event) {
  for (const entry of ctx.handlers) {
    if (entry.type === 'session/event') entry.handler(session, event)
  }
}

test('the settings report returns before title warmup and the SSE title invalidation brings cached names in', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-ledger-report-'))
  try {
    const ledger = join(dir, 'ledger.jsonl')
    writeFileSync(ledger, [
      record('session-live', 1, '2026-12-18T01:00:00.000Z', bucket(1_000_000)),
      record('session-gone', 1, '2026-12-17T01:00:00.000Z', bucket(2_000_000)),
    ].map((row) => JSON.stringify(row)).join('\n') + '\n')
    saveTitleCache(titleCachePathOf(ledger), new Map([['session-gone', '旧会话']]))

    let releaseTitles
    const titleResult = new Promise((resolve) => { releaseTitles = resolve })
    const titleCalls = []
    const query = {
      async listSessions() {
        return [{ header: { id: 'session-live', cwd: 'E:\\cc', createdAt: 555, origin: null, parentSession: null }, live: true, persisted: true }]
      },
      readTitleSnapshots(ids) {
        titleCalls.push(ids)
        assert.deepEqual(ids, ['session-live'])
        return titleResult
      },
    }
    const ctx = routeContext(query)
    apply(ctx, {
      path: ledger,
      log: false,
      prices: { 'm/one': { input: 1, cacheRead: 1, cacheWrite: 1, output: 1, currency: 'CNY' } },
    })
    assert.deepEqual(ctx.routes.map((item) => item.path).sort(), ['/api/usage-ledger/events', '/api/usage-ledger/ledger'])
    const route = ctx.routes.find((item) => item.path === '/api/usage-ledger/ledger')
    assert.equal(route.kind, 'exact')
    assert.equal(route.auth, 'required')

    // A cold title lookup is intentionally pending: the report must not wait for it.
    const response = responseRecorder()
    const started = Date.now()
    await route.handler({ method: 'GET' }, response)
    assert.ok(Date.now() - started < 500, 'the report must not await title replay')
    assert.equal(response.status, 200)
    assert.match(response.headers['Content-Type'], /^application\/json; charset=utf-8/u)
    assert.equal(response.headers['Cache-Control'], 'no-store')
    const report = JSON.parse(response.body)
    assert.equal(report.totals.activeSessionCount, 1)
    assert.equal(report.totals.deletedSessionCount, 1)
    assert.equal(report.totals.turnCount, 2)
    assert.equal(report.totals.tokens.total, 3_000_000)
    assert.deepEqual(report.totals.costs, [{ currency: 'CNY', amount: 3 }])
    assert.equal(report.sessions[0].id, 'session-live')
    assert.equal(report.sessions[0].title, null)
    assert.equal(report.deleted.sessions[0].id, 'session-gone')
    assert.equal(report.deleted.sessions[0].title, '旧会话')
    assert.equal(report.deleted.sessions[0].turns.length, 1)
    assert.deepEqual(titleCalls, [['session-live']])

    // The settings EventSource receives a title invalidation once warmup saves.
    const events = ctx.routes.find((item) => item.path === '/api/usage-ledger/events')
    const stream = responseRecorder()
    events.handler({ method: 'GET', on() {} }, stream)
    releaseTitles([{ sessionId: 'session-live', status: 'fulfilled', value: { session: { id: 'session-live' }, title: { title: '带标题的会话' } } }])
    for (let i = 0; i < 40 && !stream.chunks.join('').includes('"reason":"title"'); i += 1) await new Promise((resolve) => setImmediate(resolve))
    assert.match(stream.chunks.join(''), /"reason":"title"/u)
    assert.equal(existsSync(titleCachePathOf(ledger)), true)
    assert.equal(loadTitleCache(titleCachePathOf(ledger)).get('session-live'), '带标题的会话')

    // The next report is fast and uses the persisted title without replaying logs.
    const second = responseRecorder()
    await route.handler({ method: 'GET' }, second)
    const after = JSON.parse(second.body)
    assert.equal(after.sessions[0].title, '带标题的会话')
    assert.equal(after.deleted.sessions[0].title, '旧会话')

    const denied = responseRecorder()
    await route.handler({ method: 'POST' }, denied)
    assert.equal(denied.status, 405)
    assert.equal(denied.headers.Allow, 'GET')
    stream.close()
    ctx.cleanup()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the title cache round-trips and tolerates a corrupt cache file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-ledger-title-cache-'))
  try {
    const file = join(dir, 'nested', 'token-ledger.titles.json')
    const titles = new Map([['session-a', '会话甲'], ['session-b', '会话乙']])
    saveTitleCache(file, titles)
    assert.deepEqual([...loadTitleCache(file)], [['session-a', '会话甲'], ['session-b', '会话乙']])
    writeFileSync(file, '{not json')
    assert.equal(loadTitleCache(file).size, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a title lookup failure still returns totals and the route reports a missing ledger gracefully', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-ledger-report-'))
  try {
    const ledger = join(dir, 'ledger.jsonl')
    writeFileSync(ledger, JSON.stringify(record('session-live', 1, '2026-12-18T01:00:00.000Z', bucket(100))) + '\n')
    const query = {
      async listSessions() { return [{ header: { id: 'session-live' } }] },
      async readTitleSnapshots() { throw new Error('title provider down') },
    }
    const ctx = routeContext(query)
    apply(ctx, { path: ledger, log: false })
    const ok = responseRecorder()
    await ctx.routes.find((item) => item.path === '/api/usage-ledger/ledger').handler({ method: 'GET' }, ok)
    assert.equal(ok.status, 200)
    assert.equal(JSON.parse(ok.body).sessions[0].title, null)

    const badCtx = routeContext(query)
    apply(badCtx, { path: dir, log: false })
    const bad = responseRecorder()
    const originalLog = console.log
    console.log = () => {}
    try { await badCtx.routes.find((item) => item.path === '/api/usage-ledger/ledger').handler({ method: 'GET' }, bad) } finally { console.log = originalLog }
    assert.equal(bad.status, 500)
    assert.match(JSON.parse(bad.body).error, /读取总账本失败/)
    ctx.cleanup()
    badCtx.cleanup()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the change stream is authenticated SSE and pushes an invalidation after a Turn appends', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-ledger-push-'))
  try {
    const ledger = join(dir, 'ledger.jsonl')
    const ctx = routeContext({ async listSessions() { return [{ header: { id: 'session-live' } }] } })
    apply(ctx, { path: ledger, log: false })
    const events = ctx.routes.find((item) => item.path === '/api/usage-ledger/events')
    assert.ok(events)
    assert.equal(events.kind, 'exact')
    assert.equal(events.auth, 'required')

    const rejected = responseRecorder()
    await events.handler({ method: 'POST', on() {} }, rejected)
    assert.equal(rejected.status, 405)
    assert.equal(rejected.headers.Allow, 'GET')

    const response = responseRecorder()
    const request = { method: 'GET', on() {} }
    events.handler(request, response)
    assert.equal(response.status, 200)
    assert.match(response.headers['Content-Type'], /^text\/event-stream; charset=utf-8/u)
    assert.equal(response.headers['Cache-Control'], 'no-cache, no-transform')
    const initial = response.chunks.join('')
    assert.match(initial, /retry: 2000/)
    assert.match(initial, /event: ready/)

    const session = { id: 'session-live', header: { cwd: 'E:\\cc' } }
    emitToContext(ctx, session, { type: 'turn/start', time: 1000, data: { turn: 1 } })
    emitToContext(ctx, session, {
      type: 'assistant/message',
      time: 2000,
      data: {
        turn: 1, step: 1, usage: { inputTokens: 1_000_000, outputTokens: 0 },
        message: { source: { provider: 'm', model: 'one' } },
      },
    })
    emitToContext(ctx, session, { type: 'turn/end', time: 3000, data: { turn: 1, reason: { kind: 'completed' } } })
    const pushed = response.chunks.join('')
    assert.match(pushed, /event: change\ndata: \{[^\n]*"reason":"turn"[^\n]*\}\n\n/u)

    // Session title events also invalidate the report (titles live outside the JSONL rows).
    emitToContext(ctx, session, { type: 'session/title', time: 3100, data: { title: '新标题' } })
    assert.match(response.chunks.join(''), /"reason":"title"/u)

    // Closing the response unsubscribes: later changes do not touch the dead stream.
    const chunksBeforeClose = response.chunks.length
    response.close()
    emitToContext(ctx, session, { type: 'session/title', time: 3200, data: { title: '再次改名' } })
    assert.equal(response.chunks.length, chunksBeforeClose)
    ctx.cleanup()
    assert.equal(ctx.routes.length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a missing turn/end timestamp voids its ledger row and restoring the timestamp unvoids it', () => {
  const t1 = '2026-12-18T01:00:00.000Z'
  const t2 = '2026-12-18T02:00:00.000Z'
  const parsed = parseLedgerText([
    record('session-a', 1, t1, bucket(100)),
    record('session-a', 2, t2, bucket(200)),
  ].map((row) => JSON.stringify(row)).join('\n'))
  const rows = parsed.rows.filter((row) => row.session === 'session-a')
  const voided = new Map()
  const evenTurns = [{ type: 'turn/end', time: Date.parse(t1) }, { type: 'turn/end', time: Date.parse(t2) }]
  const onlySecond = [{ type: 'turn/end', time: Date.parse(t2) }]
  assert.equal(ledgerRowKey(rows[0]), ledgerRowKey(parseLedgerText(JSON.stringify(record('session-a', 1, t1, bucket(100)))).rows[0]))

  assert.equal(reconcileVoidedRows(rows, onlySecond, voided, '2026-12-18T03:00:00.000Z'), 1)
  assert.equal(voided.size, 1)
  assert.equal(voided.has(ledgerRowKey(rows[0])), true)
  assert.equal(voided.get(ledgerRowKey(rows[0])).turn, 1)

  const report = buildLedgerReport(rows, {
    activeSessionIds: new Set(['session-a']),
    priceRow: priceByTotal,
    voidedKeys: new Set(voided.keys()),
    now: Date.parse('2026-12-18T04:00:00.000Z'),
  })
  assert.equal(report.totals.turnCount, 1)
  assert.equal(report.totals.voidedTurnCount, 1)
  assert.equal(report.totals.tokens.total, 200)
  assert.deepEqual(report.totals.costs, [{ currency: 'CNY', amount: 0.02 }])
  assert.equal(report.sessions[0].turnCount, 1)
  assert.equal(report.sessions[0].voidedTurnCount, 1)
  assert.equal(report.sessions[0].turns.length, 2)
  assert.equal(report.sessions[0].turns.filter((turn) => turn.voided === true).length, 1)
  assert.equal(report.sessions[0].turns.find((turn) => turn.voided === true).turn, 1)
  assert.equal(report.sessions[0].turns.find((turn) => turn.voided !== true).turn, 2)

  assert.equal(reconcileVoidedRows(rows, evenTurns, voided), 1)
  assert.equal(voided.size, 0)
  const restored = buildLedgerReport(rows, {
    activeSessionIds: new Set(['session-a']),
    priceRow: priceByTotal,
    voidedKeys: new Set(voided.keys()),
  })
  assert.equal(restored.totals.turnCount, 2)
  assert.equal(restored.totals.voidedTurnCount, 0)
  assert.equal(restored.totals.tokens.total, 300)
})

test('voided sidecar round-trips atomically and ignores malformed content', () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-ledger-voids-'))
  try {
    const file = voidedStorePathOf(join(dir, 'ledger.jsonl'))
    const map = new Map([['key-1', { session: 's', turn: 2, at: '2026-12-18T01:00:00.000Z', voidedAt: '2026-12-18T02:00:00.000Z', reason: 'turn-deleted' }]])
    assert.equal(saveVoidedStore(file, map), true)
    assert.equal(loadVoidedStore(file).get('key-1').turn, 2)
    writeFileSync(file, '{not json')
    assert.equal(loadVoidedStore(file).size, 0)
    writeFileSync(file, JSON.stringify({ version: 1, voided: [] }))
    assert.equal(loadVoidedStore(file).size, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the report route deducts a tidied turn after observing a rewritten session and pushes voided over SSE', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-ledger-reconcile-'))
  try {
    const t1 = '2026-12-18T01:00:00.000Z'
    const t2 = '2026-12-18T02:00:00.000Z'
    const ledger = join(dir, 'ledger.jsonl')
    writeFileSync(ledger, [
      record('session-live', 1, t1, bucket(100)),
      record('session-live', 2, t2, bucket(200)),
    ].map((row) => JSON.stringify(row)).join('\n') + '\n')

    let snapshots = [{ header: { id: 'session-live', cwd: 'E:\\cc', createdAt: 111 }, revision: 'r1', eventCount: 20, sizeBytes: 1000 }]
    let currentEvents = [{ type: 'turn/end', time: Date.parse(t1) }, { type: 'turn/end', time: Date.parse(t2) }]
    const query = {
      async listSessions() { return [{ header: { id: 'session-live', cwd: 'E:\\cc', createdAt: 111 }, live: true, persisted: true }] },
      async readSession(id) {
        if (id !== 'session-live') throw new Error('unknown session')
        return { session: { id }, events: structuredClone(currentEvents) }
      },
    }
    const persistence = {
      root: join(dir, 'sessions'),
      async list() { return snapshots },
    }
    const ctx = routeContext(query, persistence)
    apply(ctx, { path: ledger, log: false })
    const route = ctx.routes.find((item) => item.path === '/api/usage-ledger/ledger')
    const eventsRoute = ctx.routes.find((item) => item.path === '/api/usage-ledger/events')

    const first = responseRecorder()
    await route.handler({ method: 'GET' }, first)
    const before = JSON.parse(first.body)
    assert.equal(before.totals.turnCount, 2)
    assert.equal(before.totals.voidedTurnCount, 0)
    assert.equal(before.totals.tokens.total, 300)

    const stream = responseRecorder()
    eventsRoute.handler({ method: 'GET', on() {} }, stream)

    // dsh-session-tidy's rewrite: turn 1 is gone, turn 2 was renumbered to 1,
    // and the session log stat shrinks. The old turn-2 timestamp is unchanged.
    snapshots = [{ ...snapshots[0], revision: 'r2', eventCount: 10, sizeBytes: 500 }]
    currentEvents = [{ type: 'turn/end', time: Date.parse(t2) }]

    const second = responseRecorder()
    await route.handler({ method: 'GET' }, second)
    assert.equal(second.status, 200)
    const after = JSON.parse(second.body)
    assert.equal(after.totals.turnCount, 1)
    assert.equal(after.totals.voidedTurnCount, 1)
    assert.equal(after.totals.tokens.total, 200)
    assert.equal(after.sessions[0].turnCount, 1)
    assert.equal(after.sessions[0].voidedTurnCount, 1)
    assert.equal(after.sessions[0].turns.length, 2)
    const voidedRows = after.sessions[0].turns.filter((turn) => turn.voided === true)
    assert.equal(voidedRows.length, 1)
    assert.equal(voidedRows[0].turn, 1)
    assert.equal(voidedRows[0].tokens.total, 100)
    assert.match(stream.chunks.join(''), /"reason":"voided"/u)
    const sidecar = voidedStorePathOf(ledger)
    assert.equal(existsSync(sidecar), true)
    const saved = loadVoidedStore(sidecar)
    assert.equal(saved.size, 1)
    assert.equal([...saved.values()][0].session, 'session-live')

    // A repeat request at the same revision stays deducted and does not change the sidecar again.
    const repeated = responseRecorder()
    await route.handler({ method: 'GET' }, repeated)
    assert.equal(JSON.parse(repeated.body).totals.voidedTurnCount, 1)
    assert.equal(loadVoidedStore(sidecar).size, 1)

    // A new session-tidy backup triggers a recheck even when the rewritten log
    // has a larger event count (e.g. later appends offset the removed events).
    mkdirSync(join(dir, 'session-tidy-backups'), { recursive: true })
    writeFileSync(join(dir, 'session-tidy-backups', 'session-live-turn-2-2026-12-24T10-00-00-000Z.jsonl.zstd'), 'backup')
    snapshots = [{ ...snapshots[0], revision: 'r3', eventCount: 50, sizeBytes: 2000 }]
    currentEvents = []
    const third = responseRecorder()
    await route.handler({ method: 'GET' }, third)
    const finalReport = JSON.parse(third.body)
    assert.equal(finalReport.totals.turnCount, 0)
    assert.equal(finalReport.totals.voidedTurnCount, 2)
    assert.equal(finalReport.totals.tokens.total, 0)
    assert.equal(loadVoidedStore(sidecar).size, 2)
    assert.ok((stream.chunks.join('').match(/"reason":"voided"/gu) ?? []).length >= 2)

    stream.close()
    ctx.cleanup()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
