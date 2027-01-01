/**
 * Single-turn deletion engine, derived from dsh-session-tidy (MIT).
 *
 * Mounted by dsh-session-delete-local on its authenticated host surface:
 *   POST /__session-delete/delete-turn — permanently remove one closed turn
 *
 * The Client half (./client.js) only renders the entries and the confirmation
 * dialog; every destructive decision is validated here again.
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  TidyLogError,
  decodeSessionLog,
  encodeSessionLog,
  planTurnDeletion,
  planTurnRestore,
  scanZstdFrames,
} from '../host/log.js'
import {
  TidyError,
  backupSessionLog,
  collectWorkspaceOwners,
  detachColdSession,
  detachWorkspaceAccounting,
  dropProjectionCache,
  installAgentTracker,
  removeSessionDirectory,
  resolveLogLocation,
  sessionIdVariants,
  sessionsRoot,
  stopLiveAgent,
  writeFileAtomic,
} from '../host/delete-session.js'

const ROUTE_PREFIX = '/__session-delete'
const MAX_BODY_BYTES = 32 * 1024
const SESSION_ID_LIMIT = 512

/** Read one optional service without asserting a late dependency. */
function service(ctx, name) {
  try {
    return typeof ctx.get === 'function' ? ctx.get(name) : undefined
  } catch {
    return undefined
  }
}

function trashRoot() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(home, 'session-trash')
}

function readProjectionTitle(ctx, sessionId) {
  const storage = service(ctx, 'storageDomain')
  const projection = storage?.get?.('session_projcache')
  if (!projection || typeof projection.table !== 'function') return ''
  try {
    const table = projection.table('sessions')
    for (const variant of sessionIdVariants(sessionId)) {
      const record = table.get(variant)
      const title = record?.rows?.title?.val ?? record?.record?.rows?.title?.val
      if (typeof title === 'string' && title) return title
    }
  } catch { /* projection cache absent or closed */ }
  return ''
}

function sameSessionId(left, right) {
  return left === right || `session-${left}` === right || `session-${right}` === left
}

/** Persist the pre-delete log in the recycle bin before the rewrite starts. */
function createTurnTrashEntry(ctx, sessionId, turn, original, removedEvents) {
  const safeId = sessionId.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120)
  const base = `${Date.now()}-turn-${turn}-${safeId}`
  let trashId = base
  let entryDir = path.join(trashRoot(), trashId)
  for (let suffix = 2; fs.existsSync(entryDir); suffix += 1) {
    trashId = `${base}-${suffix}`
    entryDir = path.join(trashRoot(), trashId)
  }
  const manifest = {
    id: trashId,
    kind: 'turn',
    createdAt: Date.now(),
    sessionId,
    turn,
    title: readProjectionTitle(ctx, sessionId),
    removedEvents,
  }
  try {
    fs.mkdirSync(entryDir, { recursive: true })
    fs.writeFileSync(path.join(entryDir, 'original.jsonl.zstd'), original)
    fs.writeFileSync(path.join(entryDir, 'manifest.json'), JSON.stringify(manifest, null, 2))
  } catch (error) {
    try { fs.rmSync(entryDir, { recursive: true, force: true }) } catch { /* best effort */ }
    throw new TidyError('trash-failed', `无法写入回收站，未删除任何内容：${error?.message ?? String(error)}`, 500)
  }
  return { id: trashId, dir: entryDir, manifest }
}

function sendJson(response, status, value) {
  const body = JSON.stringify(value)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-length': Buffer.byteLength(body),
  })
  response.end(body)
}

function failure(response, error) {
  const tidy = error instanceof TidyError ? error : undefined
  sendJson(response, tidy?.status ?? 500, {
    ok: false,
    error: {
      code: tidy?.code ?? 'internal',
      message: tidy?.message ?? `未预期的错误：${error?.message ?? String(error)}`,
      ...(tidy?.stopped === true ? { stopped: true } : {}),
    },
  })
}

function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    request.on('data', (chunk) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += buffer.length
      if (size > MAX_BODY_BYTES) {
        reject(new TidyError('invalid-request', '请求体过大。', 400))
        request.destroy()
        return
      }
      chunks.push(buffer)
    })
    request.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8')
        const value = text.length === 0 ? {} : JSON.parse(text)
        if (typeof value !== 'object' || value === null || Array.isArray(value)) {
          throw new TidyError('invalid-request', '请求体必须是 JSON 对象。', 400)
        }
        resolve(value)
      } catch (error) {
        reject(error instanceof TidyError ? error : new TidyError('invalid-request', '请求体不是有效 JSON。', 400))
      }
    })
    request.on('error', (error) => reject(new TidyError('invalid-request', `读取请求失败：${error.message}`, 400)))
  })
}

/**
 * A destructive route needs the custom header (which a cross-site form cannot
 * add), a same-origin / loopback caller, and the Host's own connection fence
 * when it is available (the desktop app forwards requests without an Origin).
 */
function requestRejection(ctx, request, headerValue) {
  if (request.method !== 'POST') return new TidyError('invalid-request', '只允许使用 POST。', 405)
  if (request.headers['x-dsh-session-delete'] !== headerValue) {
    return new TidyError('forbidden', '请求缺少本插件的确认头。', 403)
  }
  const contentType = request.headers['content-type']
  if (typeof contentType !== 'string' || !contentType.toLowerCase().startsWith('application/json')) {
    return new TidyError('invalid-request', '请求必须使用 JSON。', 415)
  }
  const connection = service(ctx, 'connection')
  if (connection !== undefined && typeof connection.requestRejection === 'function') {
    try {
      if (connection.requestRejection(request) === undefined) return undefined
    } catch {
      /* fall through to the origin check */
    }
    return new TidyError('forbidden', '请求未通过宿主的同源校验。', 403)
  }
  const host = request.headers.host
  if (typeof host !== 'string' || host.length === 0) return new TidyError('forbidden', '请求缺少 Host。', 403)
  const origin = request.headers.origin
  if (typeof origin === 'string' && origin.length > 0) {
    if (origin === `http://${host}` || origin === `https://${host}`) return undefined
    return new TidyError('forbidden', '请求来源不是本页面。', 403)
  }
  const hostname = host.replace(/:\d+$/, '').replace(/^\[|\]$/g, '')
  if (hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1') return undefined
  return new TidyError('forbidden', '请求未通过同源校验。', 403)
}

function requireSessionId(value) {
  if (typeof value !== 'string') throw new TidyError('invalid-request', '缺少 sessionId。', 400)
  const sessionId = value.trim()
  if (sessionId.length === 0 || sessionId.length > SESSION_ID_LIMIT || sessionId.includes('\0') || /[\\/]/.test(sessionId)) {
    throw new TidyError('invalid-request', 'sessionId 无效。', 400)
  }
  return sessionId
}

function requireTurn(value) {
  if (!Number.isSafeInteger(value) || value < 1) throw new TidyError('invalid-request', 'turn 必须是正整数。', 400)
  return value
}

function mapLogError(error) {
  if (error instanceof TidyError) return error
  if (error instanceof TidyLogError) {
    const status = error.code === 'turn-not-found' ? 404 : error.code === 'turn-open' ? 409 : 409
    return new TidyError(error.code, error.message, status)
  }
  return new TidyError('unsupported-session', `会话日志无法解析，未删除任何内容：${error?.message ?? String(error)}`, 409)
}

/** Validate the rewritten event log through the official Session replay. */
function verifyReplay(ctx, sessionId, events, header) {
  // A synthetic id keeps validation possible while a viewer still holds this
  // session id in the in-memory store; the events, not the id, are validated.
  const verifyId = `${sessionId}#verify-${Date.now().toString(36)}`
  const meta = {
    version: 4,
    id: verifyId,
    createdAt: header.createdAt,
    ...(header.cwd === undefined ? {} : { cwd: header.cwd }),
    ...(header.parentSession === undefined ? {} : { parentSession: header.parentSession }),
    isSeeded: false,
    ...(header.origin === undefined ? {} : { origin: header.origin }),
    ...(header.delegationDepth === undefined ? {} : { delegationDepth: header.delegationDepth }),
    ...(header.agentPreset === undefined ? {} : { agentPreset: header.agentPreset }),
  }
  // DSH 0.3 changed SessionStore.prepare() to `prepare(SessionData, { mode })`.
  // Hand it a minimal in-memory SessionData and let Session's own surface replay
  // validate the rewritten events; nothing is persisted or entered in the store.
  const sessionDataService = service(ctx, 'sessionData')
  const replayEvents = [...events]
  const replayData = {
    header: meta,
    inheritedEventCount: 0,
    get seq() { return replayEvents.length },
    get isEmpty() { return replayEvents.length === 0 },
    eventAt(seq) { return replayEvents[seq] },
    snapshotEvents(fromSeq = 0, toSeqExclusive = replayEvents.length) {
      return replayEvents.slice(fromSeq, toSeqExclusive)
    },
    readEvents(fromSeq = 0, toSeqExclusive = replayEvents.length) {
      return Promise.resolve(replayEvents.slice(fromSeq, toSeqExclusive))
    },
    getState(key) {
      return sessionDataService?.getState ? sessionDataService.getState(replayData, key) : undefined
    },
    getStates(keys) {
      return sessionDataService?.getStates
        ? sessionDataService.getStates(replayData, keys)
        : { states: {}, meta: {} }
    },
    fork() {
      return Promise.reject(new Error('fork is not supported during replay verification'))
    },
    append(next) {
      replayEvents.push(...next)
    },
    flush() {
      return Promise.resolve()
    },
    close() {
      return Promise.resolve()
    },
    readonlyView() {
      return replayData
    },
  }
  ;(service(ctx, 'sessions') ?? ctx.sessions).prepare(replayData, { mode: 'restore' })
}

/**
 * Build the rewritten artifact for one turn from the bytes currently on disk.
 * Every failure here happens before the session is stopped, so a refusal never
 * disturbs a running conversation.
 */
async function buildTurnRewrite(ctx, sessionId, file, turn) {
  let original
  let decoded
  try {
    original = await fsp.readFile(file)
    decoded = decodeSessionLog(original)
    if (scanZstdFrames(original).tornStart !== undefined) {
      throw new TidyError('unsupported-session', '会话日志尾部存在未提交的残帧，未删除任何内容。请先重启 DSH 让会话完成恢复。', 409)
    }
  } catch (error) {
    throw mapLogError(error)
  }
  if (decoded.header?.isSeeded === true) {
    throw new TidyError('unsupported-session', '分叉会话暂不支持删除单轮，未删除任何内容。', 409)
  }

  let plan
  try {
    plan = planTurnDeletion(decoded.events, turn)
  } catch (error) {
    throw mapLogError(error)
  }
  if (plan.events.length !== decoded.events.length - plan.removedEvents) {
    throw new TidyError('rewrite-failed', '删除计划的事件数量不一致，未删除任何内容。', 500)
  }
  // Later turns keep their content but slide down one turn number, so the
  // conversation reads as if the removed turn had never existed.
  for (const event of plan.events) {
    const data = event?.data
    if (data === null || typeof data !== 'object' || Array.isArray(data)) continue
    if (Number.isSafeInteger(data.turn) && data.turn > turn) data.turn -= 1
  }

  try {
    verifyReplay(ctx, sessionId, plan.events, decoded.header)
  } catch (error) {
    throw new TidyError('verify-failed', `删除后重放校验失败，未删除任何内容：${error?.message ?? String(error)}`, 409)
  }

  let next
  try {
    next = encodeSessionLog(decoded.headerLine, plan.events)
  } catch (error) {
    throw mapLogError(error)
  }
  return { original, decoded, plan, next }
}

async function deleteTurn(ctx, tracker, sessionId, turn) {
  const persistence = service(ctx, 'sessionPersistence') ?? ctx.sessionPersistence
  const sessions = service(ctx, 'sessions') ?? ctx.sessions
  const snapshot = await persistence.stat(sessionId).catch(() => undefined)
  if (snapshot === undefined) throw new TidyError('session-not-found', '会话不存在或已经被删除。', 404)
  const location = await resolveLogLocation(ctx, sessionId)

  // Plan and replay-validate while the conversation is still untouched.
  let attempt = await buildTurnRewrite(ctx, sessionId, location.file, turn)

  const stopped = await stopLiveAgent(ctx, tracker, sessionId)
  const coldDetached = await detachColdSession(ctx, sessionId)
  if (!coldDetached && sessions.get(sessionId) !== undefined) {
    const failure = new TidyError(
      'live-untracked',
      '该会话在宿主内存中仍被占用且无法安全摘载，未删除任何内容。请重启 DeepSeek Harness 后重试。',
      409,
    )
    failure.stopped = stopped
    throw failure
  }
  let written = false
  let trashEntry
  try {
    // Stopping a live agent may append its closing events; replan from the
    // exact bytes that will be replaced.
    let current = await fsp.readFile(location.file)
    for (let round = 0; round < 2 && !current.equals(attempt.original); round += 1) {
      attempt = await buildTurnRewrite(ctx, sessionId, location.file, turn)
      current = await fsp.readFile(location.file)
    }
    if (!current.equals(attempt.original)) {
      throw new TidyError('rewrite-failed', '会话在停止过程中持续变化，未删除任何内容。', 409)
    }
    trashEntry = createTurnTrashEntry(ctx, sessionId, turn, attempt.original, attempt.plan.removedEvents)
    await backupSessionLog(location.root, sessionId, `turn-${turn}`, attempt.original)
    await writeFileAtomic(location.file, attempt.next)
    written = true
    // The artifact was already decoded/planned and replay-validated. Verify
    // that the atomic write landed byte-for-byte instead of decoding and
    // replaying the entire multi-megabyte log a second time; rollback path
    // below still restores the original if the write differs.
    const landed = await fsp.readFile(location.file)
    if (!landed.equals(attempt.next)) {
      throw new Error('rewritten log bytes do not match the validated artifact')
    }
  } catch (error) {
    let rollbackFailed = false
    if (written) {
      try {
        await writeFileAtomic(location.file, attempt.original)
      } catch {
        rollbackFailed = true
        /* the backup and recycle-bin entry remain restorable */
      }
    }
    if (trashEntry && !rollbackFailed) {
      try { fs.rmSync(trashEntry.dir, { recursive: true, force: true }) } catch { /* leave for manual recovery */ }
    }
    const failure = error instanceof TidyError
      ? error
      : new TidyError('rewrite-failed', `改写会话日志失败，已回滚：${error?.message ?? String(error)}`, 500)
    failure.stopped = stopped
    throw failure
  }

  await dropProjectionCache(ctx, sessionId, location.root)
  return {
    sessionId,
    turn,
    stopped,
    trashId: trashEntry.id,
    removedEvents: attempt.plan.removedEvents,
    remainingEvents: attempt.plan.events.length,
  }
}

/** Restore a trashed turn into its still-existing session log. */
async function restoreTurnTrash(ctx, tracker, entryDir, manifest) {
  const sessionId = requireSessionId(manifest.sessionId)
  const turn = requireTurn(manifest.turn)
  const persistence = service(ctx, 'sessionPersistence') ?? ctx.sessionPersistence
  const sessions = service(ctx, 'sessions') ?? ctx.sessions
  const snapshot = await persistence.stat(sessionId).catch(() => undefined)
  if (snapshot === undefined) {
    throw new TidyError('session-not-found', '原会话已不存在，无法恢复这一轮。', 404)
  }
  const location = await resolveLogLocation(ctx, sessionId)
  let archived
  try {
    archived = decodeSessionLog(await fsp.readFile(path.join(entryDir, 'original.jsonl.zstd')))
    planTurnDeletion(archived.events, turn)
  } catch (error) {
    throw mapLogError(error)
  }
  if (!sameSessionId(archived.header.id, sessionId)) {
    throw new TidyError('restore-conflict', '回收站条目的会话标识与原始日志不一致，未恢复任何内容。', 409)
  }

  const buildRestore = async () => {
    const currentBytes = await fsp.readFile(location.file)
    let current
    try {
      current = decodeSessionLog(currentBytes)
    } catch (error) {
      throw mapLogError(error)
    }
    if (!sameSessionId(current.header.id, sessionId)) {
      throw new TidyError('restore-conflict', '当前会话标识与回收站条目不一致，未恢复任何内容。', 409)
    }
    let plan
    try {
      plan = planTurnRestore(archived.events, current.events, turn)
    } catch (error) {
      throw mapLogError(error)
    }
    try {
      verifyReplay(ctx, sessionId, plan.events, current.header)
    } catch (error) {
      throw new TidyError('verify-failed', `恢复后重放校验失败，未恢复任何内容：${error?.message ?? String(error)}`, 409)
    }
    const next = encodeSessionLog(current.headerLine, plan.events)
    return { currentBytes, plan, next }
  }

  let attempt = await buildRestore()
  const stopped = await stopLiveAgent(ctx, tracker, sessionId)
  const coldDetached = await detachColdSession(ctx, sessionId)
  if (!coldDetached && sessions.get(sessionId) !== undefined) {
    const failure = new TidyError(
      'live-untracked',
      '该会话在宿主内存中仍被占用且无法安全摘载，未恢复任何内容。请重启 DeepSeek Harness 后重试。',
      409,
    )
    failure.stopped = stopped
    throw failure
  }
  let written = false
  try {
    let current = await fsp.readFile(location.file)
    for (let round = 0; round < 2 && !current.equals(attempt.currentBytes); round += 1) {
      attempt = await buildRestore()
      current = await fsp.readFile(location.file)
    }
    if (!current.equals(attempt.currentBytes)) {
      throw new TidyError('restore-conflict', '会话在恢复过程中持续变化，未恢复任何内容。', 409)
    }
    await backupSessionLog(location.root, sessionId, `before-restore-turn-${turn}`, attempt.currentBytes)
    await writeFileAtomic(location.file, attempt.next)
    written = true
    const landed = await fsp.readFile(location.file)
    if (!landed.equals(attempt.next)) {
      throw new Error('restored log bytes do not match the validated artifact')
    }
  } catch (error) {
    if (written) {
      try {
        await writeFileAtomic(location.file, attempt.currentBytes)
      } catch { /* the safety backup remains restorable */ }
    }
    const failure = error instanceof TidyError
      ? error
      : new TidyError('restore-failed', `恢复会话日志失败，已回滚：${error?.message ?? String(error)}`, 500)
    failure.stopped = stopped
    throw failure
  }

  await dropProjectionCache(ctx, sessionId, location.root)
  return {
    sessionId,
    turn,
    stopped,
    restoredEvents: attempt.plan.restoredEvents,
    appendedEvents: attempt.plan.appendedEvents,
    remainingEvents: attempt.plan.events.length,
  }
}

export function registerTurnDeletion(ctx) {
  const agents = service(ctx, 'agents') ?? ctx.agents
  const webServer = service(ctx, 'webServer') ?? ctx.webServer
  const tracker = installAgentTracker(agents)
  ctx.effect(() => () => tracker.release(), 'session-delete: turn-delete agent tracker')

  const busy = new Set()
  const withLock = async (sessionId, operation) => {
    if (busy.has(sessionId)) {
      throw new TidyError('busy', '该会话正在执行另一个删除操作，请稍后重试。', 409)
    }
    busy.add(sessionId)
    try {
      return await operation()
    } finally {
      busy.delete(sessionId)
    }
  }

  ctx.effect(
    () =>
      webServer.register({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/delete-turn`,
        handler: async (request, response) => {
          try {
            const rejected = requestRejection(ctx, request, 'delete-turn')
            if (rejected !== undefined) throw rejected
            const body = await readJsonBody(request)
            const sessionId = requireSessionId(body.sessionId)
            const turn = requireTurn(body.turn)
            const value = await withLock(sessionId, () => deleteTurn(ctx, tracker, sessionId, turn))
            sendJson(response, 200, { ok: true, value })
          } catch (error) {
            failure(response, error)
          }
        },
      }),
    'session-delete: delete turn route',
  )
  return {
    restoreTurn: (entryDir, manifest) =>
      withLock(requireSessionId(manifest.sessionId), () => restoreTurnTrash(ctx, tracker, entryDir, manifest)),
  }
}

export { createTurnTrashEntry, restoreTurnTrash }
