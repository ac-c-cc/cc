/** Integration tests for the single-turn recycle-bin entry and restore path. */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { decodeSessionLog, encodeSessionLog, planTurnDeletion } from './log.js'
import { TidyError } from './delete-session.js'
import { createTurnTrashEntry, restoreTurnTrash } from '../src/turn-delete.js'
import { listTrashEntries, purgeTrashEntry, restoreTrashEntry } from '../src/index.js'

const HEADER = JSON.stringify({
  type: 'session',
  version: 4,
  id: 'session-11111111-1111-4111-8111-111111111111',
  createdAt: 1792572637778,
  isSeeded: false,
  delegationDepth: 0,
})

function row(seq, type, data = {}, extra = {}) {
  return { type, seq, time: 1000 + seq, data, ...extra }
}

function baseEvents() {
  return [
    row(0, 'session/title', {}),
    row(1, 'turn/start', { turn: 1 }),
    row(2, 'user/message', { turn: 1, text: 'first' }),
    row(3, 'turn/end', { turn: 1 }),
    row(4, 'turn/start', { turn: 2 }),
    row(5, 'user/message', { turn: 2, text: 'second' }),
    row(6, 'turn/end', { turn: 2 }),
    row(7, 'turn/start', { turn: 3 }),
    row(8, 'user/message', { turn: 3, text: 'third' }),
    row(9, 'turn/end', { turn: 3 }),
  ]
}

function deletedEvents(events, turn) {
  const plan = planTurnDeletion(events, turn)
  for (const event of plan.events) {
    if (event.data && Number.isSafeInteger(event.data.turn) && event.data.turn > turn) event.data.turn -= 1
  }
  return plan
}

async function withHome(run) {
  const home = mkdtempSync(path.join(tmpdir(), 'dsh-turn-trash-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const sessionId = 'session-11111111-1111-4111-8111-111111111111'
  const sessionsRoot = path.join(home, 'sessions')
  const dir = path.join(sessionsRoot, 'proj', sessionId)
  mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'session.v4.jsonl.zstd')
  const ctx = {
    sessionPersistence: {
      root: sessionsRoot,
      async resolveCurrentLog() { return file },
      async stat() { return existsSync(file) ? {} : undefined },
    },
    sessions: { get() { return undefined }, store: new Map(), prepare() { return {} } },
    agents: { get() { return undefined } },
    get() { return undefined },
  }
  const tracker = { take() { return undefined }, release() {} }
  try {
    return await run({ home, sessionId, file, ctx, tracker })
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
}

test('single-turn trash entry stores the original log and restores it unchanged', () => withHome(async ({ sessionId, file, ctx, tracker }) => {
  const events = baseEvents()
  const original = encodeSessionLog(HEADER, events)
  writeFileSync(file, original)
  const deleted = deletedEvents(events, 2)
  const rewritten = encodeSessionLog(HEADER, deleted.events)
  writeFileSync(file, rewritten)
  const entry = createTurnTrashEntry(ctx, sessionId, 2, original, deleted.removedEvents)
  assert.equal(entry.manifest.kind, 'turn')
  assert.equal(entry.manifest.turn, 2)
  assert.ok(existsSync(path.join(entry.dir, 'original.jsonl.zstd')))
  const result = await restoreTurnTrash(ctx, tracker, entry.dir, entry.manifest)
  assert.equal(result.turn, 2)
  assert.equal(result.restoredEvents, deleted.removedEvents)
  assert.equal(result.appendedEvents, 0)
  assert.deepEqual(readFileSync(file), original)
})
)

test('restoring a turn keeps turns appended after the deletion and renumbers them', () => withHome(async ({ sessionId, file, ctx, tracker }) => {
  const events = baseEvents()
  const original = encodeSessionLog(HEADER, events)
  const deleted = deletedEvents(events, 2)
  const base = deleted.events.length
  const current = [
    ...deleted.events,
    row(base, 'turn/start', { turn: 3 }),
    row(base + 1, 'user/message', { turn: 3, text: 'after deletion' }),
    row(base + 2, 'turn/end', { turn: 3 }),
  ]
  writeFileSync(file, encodeSessionLog(HEADER, current))
  const entry = createTurnTrashEntry(ctx, sessionId, 2, original, deleted.removedEvents)
  const result = await restoreTurnTrash(ctx, tracker, entry.dir, entry.manifest)
  assert.equal(result.appendedEvents, 3)
  const restored = decodeSessionLog(readFileSync(file))
  assert.equal(restored.events.length, events.length + 3)
  assert.deepEqual(restored.events.slice(0, events.length), events)
  assert.ok(restored.events.slice(events.length).every((event) => event.data.turn === 4))
  assert.ok(restored.events.every((event, index) => event.seq === index))
})
)

test('restoring a turn refuses safely when the session changed after deletion', () => withHome(async ({ sessionId, file, ctx, tracker }) => {
  const events = baseEvents()
  const original = encodeSessionLog(HEADER, events)
  const deleted = deletedEvents(events, 2)
  const changed = structuredClone(deleted.events)
  changed[0].data.title = 'renamed'
  const currentBytes = encodeSessionLog(HEADER, changed)
  writeFileSync(file, currentBytes)
  const entry = createTurnTrashEntry(ctx, sessionId, 2, original, deleted.removedEvents)
  await assert.rejects(
    () => restoreTurnTrash(ctx, tracker, entry.dir, entry.manifest),
    (error) => error instanceof TidyError && error.code === 'restore-conflict' && error.status === 409,
  )
  assert.deepEqual(readFileSync(file), currentBytes)
})
)

test('recycle-bin listing and restore route recognize and consume a turn entry', () => withHome(async ({ sessionId, file, ctx, tracker }) => {
  const events = baseEvents()
  const original = encodeSessionLog(HEADER, events)
  const deleted = deletedEvents(events, 2)
  writeFileSync(file, encodeSessionLog(HEADER, deleted.events))
  const entry = createTurnTrashEntry(ctx, sessionId, 2, original, deleted.removedEvents)
  const entries = listTrashEntries()
  const listed = entries.find((item) => item.id === entry.id)
  assert.ok(listed)
  assert.equal(listed.kind, 'turn')
  assert.equal(listed.turn, 2)
  assert.equal(listed.sessionId, sessionId)
  const result = await restoreTrashEntry(ctx, entry.id, {
    restoreTurn: (dir, manifest) => restoreTurnTrash(ctx, tracker, dir, manifest),
  })
  assert.equal(result.kind, 'turn')
  assert.deepEqual(result.restored, [sessionId])
  assert.deepEqual(readFileSync(file), original)
  assert.equal(listTrashEntries().some((item) => item.id === entry.id), false)
})
)

test('purging a turn entry removes its files without touching the session', () => withHome(async ({ sessionId, file, ctx }) => {
  const events = baseEvents()
  const original = encodeSessionLog(HEADER, events)
  const current = deletedEvents(events, 2).events
  writeFileSync(file, encodeSessionLog(HEADER, current))
  const before = readFileSync(file)
  const entry = createTurnTrashEntry(ctx, sessionId, 2, original, 6)
  purgeTrashEntry(entry.id)
  assert.equal(existsSync(entry.dir), false)
  assert.deepEqual(readFileSync(file), before)
})
)
