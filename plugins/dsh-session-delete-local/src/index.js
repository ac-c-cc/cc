// dsh-session-delete-local: HOST half (dependency-free local fork of
// @hualiong/dsh-session-delete 0.4.4).
//
// Deletes one session end-to-end, together with the subagent sessions hanging
// off it:
//   POST /__session-delete/delete     - HTTP endpoint for the client button,
//                                       driven by the person only
// Agent tools (session_list / session_delete), the Config schema and all
// npm dependencies were removed in this fork; the sidebar UI is unchanged.
//
// Deletion steps, kept consistent with the live storage services so in-memory
// state and on-disk units stay in sync (no "resurrected" session after the
// next periodic flush):
//   0. stop whatever the session owns through the official
//      `workspace/session-stop` event (running turn, jobs, schedules,
//      subagents) — a plain detach would let that work keep writing;
//   1. flush a live session so dispose-time teardown has no pending writes;
//   2. detach the live session from the store (its dispose emits
//      session/disposed, which the official controller relays to the client);
//   3. remove the persisted log dir(s) and confirm they are gone before
//      touching accounting, so a half-deleted session cannot fall out of its
//      group into "Ungrouped";
//   4. drop the projection-cache row (storageDomain 'session_projcache');
//   5. detach workspace accounting through the official workspaceRegistry and
//      clear the registry-global archive and pin flags;
//   6. repeat 1-5 for every descendant subagent session, parent last;
//   7. tell connected clients every removed id is gone (`api-session/removed`).
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { registerTurnDeletion } from './turn-delete.js'

const name = 'session-delete'

// Local home-path resolution (replaces @deepseek-ai/dsh-home-paths).
function dshHomePath(...parts) {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(home, ...parts)
}
function sessionsRoot() {
  return dshHomePath('sessions')
}
function trashRoot() {
  return dshHomePath('session-trash')
}
function trashEntryDir(trashId) {
  return path.join(trashRoot(), trashId)
}
function isSafeTrashId(trashId) {
  return typeof trashId === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$/.test(trashId)
}
function readJsonFile(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}
function readProjectionTitle(ctx, sessionId) {
  const sd = ctx.get('storageDomain')
  const proj = sd?.get('session_projcache')
  if (!proj || typeof proj.table !== 'function') return ''
  try {
    const table = proj.table('sessions')
    for (const variant of sessionIdVariants(sessionId)) {
      const rec = table.get(variant)
      const title = rec?.rows?.title?.val ?? rec?.record?.rows?.title?.val
      if (typeof title === 'string' && title) return title
    }
  } catch { /* projection cache absent or unit closed */ }
  return ''
}
// No required services: `webServer`, `workspaceRegistry` and `sessionQuery` are
// optional (terminal-only and query-only profiles have none) and injected or
// read defensively in apply. `storageDomain` is read defensively as well.
const inject = []


// Only used to guess the other spelling of a UUID-shaped id.
const SESSION_ID_RE = /^(session-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

class DeleteError extends Error {
  constructor(message, status) {
    super(message)
    this.status = status
  }
}

// Session ids are opaque strings (`session-<uuid>`, `session-schedule-<hash>`,
// `<plugin>-session-<uuid>`, ...), not one fixed format. The delete path only
// needs an id to be one safe path segment, because every id is joined onto the
// sessions root — including ids read from other sessions' `parentSession`.
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/

function assertDeletableId(id) {
  if (!SAFE_ID_RE.test(id)) throw new DeleteError(`invalid session id: ${id}`, 400)
}

// Session ids appear in two spellings across stores: the raw id (`<uuid>`)
// and the prefixed form (`session-<uuid>`). Return every unique spelling.
function sessionIdVariants(sessionId) {
  const variants = new Set([sessionId])
  if (sessionId.startsWith('session-')) {
    variants.add(sessionId.slice('session-'.length))
  } else if (SESSION_ID_RE.test(sessionId)) {
    variants.add(`session-${sessionId}`)
  }
  return [...variants]
}

// Collapse either spelling to the bare uuid, the only form two independent
// stores can be joined on.
function normId(id) {
  return id.startsWith('session-') ? id.slice(8) : id
}

// Locate ~/.dsh/sessions/<slug>/<sessionId>/ by scanning every project slug
// dir, so the workspace-path encoding never has to be re-derived here.
function findSessionDirs(sessionId) {
  const root = dshHomePath('sessions')
  const variants = sessionIdVariants(sessionId)
  let entries = []
  try {
    entries = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return []
  }
  const found = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    for (const variant of variants) {
      const candidate = path.join(root, entry.name, variant)
      try {
        if (fs.statSync(candidate).isDirectory() && !found.includes(candidate)) found.push(candidate)
      } catch { /* keep scanning */ }
    }
  }
  return found
}

// Drop the projection-cache row for every id spelling. Uses the opened domain
// facility so the periodic flush can never re-publish a stale row.
async function stripProjCache(ctx, sessionId) {
  const sd = ctx.get('storageDomain')
  const proj = sd?.get('session_projcache')
  if (!proj || typeof proj.table !== 'function') return false
  let removed = false
  try {
    const sessions = proj.table('sessions')
    for (const variant of sessionIdVariants(sessionId)) {
      if (await sessions.delete(variant)) removed = true
    }
  } catch { /* unit closed or table absent: nothing to clean */ }
  return removed
}

// Detach the workspace accounting slot and clear the archive and pin flags
// through the official registry. Every call is idempotent; an absent registry
// (headless composition) is simply no accounting to clean.
async function stripWorkspaceAccounting(ctx, sessionId) {
  const registry = ctx.get('workspaceRegistry')
  if (!registry) return false
  let removed = false
  const match = (id) => normId(id) === normId(sessionId)
  try {
    for (const workspace of registry.list()) {
      for (const key of [...workspace.sessionIds].filter(match)) {
        try {
          await workspace.detachSession(key)
          removed = true
        } catch { /* one stale record must not block the other units */ }
      }
    }
    for (const key of [...(registry.archivedSessionIds ?? [])].filter(match)) {
      try {
        await registry.unarchiveSession(key)
        removed = true
      } catch { /* see above */ }
    }
    for (const key of [...(registry.pinnedSessionIds ?? [])].filter(match)) {
      try {
        await registry.unpinSession(key)
        removed = true
      } catch { /* see above */ }
    }
  } catch { /* registry not open yet: nothing durable to clean */ }
  return removed
}

function captureWorkspaceState(ctx, sessionId) {
  const registry = ctx.get('workspaceRegistry')
  const match = (id) => normId(id) === normId(sessionId)
  let workspace = null
  if (registry) {
    try {
      for (const ws of registry.list()) {
        const key = ws.sessionIds.find(match)
        if (key) {
          workspace = { workspaceId: ws.id, sessionId: key }
          break
        }
      }
    } catch { /* registry not open */ }
  }
  const archived = Boolean(registry?.archivedSessionIds?.some(match))
  const pinned = Boolean(registry?.pinnedSessionIds?.some(match))
  return { workspace, archived, pinned }
}

// Take a live session out of play in one pass per id spelling: flush first so
// dispose-time teardown has no pending write to re-create the log after
// deletion, then detach — the store's own teardown path, which deletes the
// entry and emits session/disposed (the official controller relays that to
// every client as `api-session/removed`).
async function retireLiveSession(ctx, sessionId) {
  const sessions = ctx.get('sessions')
  if (!sessions || typeof sessions.get !== 'function' || !sessions.store) return false
  let detached = false
  for (const variant of sessionIdVariants(sessionId)) {
    const session = sessions.get(variant)
    if (session) {
      try {
        await sessions.flush(session)
      } catch { /* deletion proceeds and removes the log anyway */ }
    }
    const entry = sessions.store.get(variant)
    if (entry === undefined) continue
    try {
      sessions.detachEntered(entry)
      detached = true
    } catch { /* ignore */ }
  }
  return detached
}

// Stop everything the session still owns before its record disappears: the
// running turn, owned background jobs, active schedules and running subagents.
// This is the same event the official archive path dispatches; a composition
// without providers, or a refusing provider, must not block the deletion.
async function stopSessionWork(ctx, sessionId) {
  try {
    await ctx.parallel('workspace/session-stop', { sessionId })
  } catch { /* stopping is best effort; deletion still proceeds */ }
}

// Persistent subagent sessions hang off their parent via the log header's
// parentSession link; deleting a parent without them strands them as sidebar
// rows pointing at a dead parent forever. Resolve the transitive relationship
// through sessionQuery's own records (no fs scan, no log decompression).
// Both sides of the join are normalized: header ids and parentSession links
// are stored in either spelling depending on how the session was created, so
// a raw join silently loses every level below the first.
// ponytail: full closure via listSessions (one pass over ~300 records); a
// sqlite parent-index matters only if corpus size ever makes this visible.
async function descendantSessionIds(ctx, sessionId) {
  const sq = ctx.get('sessionQuery')
  if (!sq || typeof sq.listSessions !== 'function') return []
  const records = await sq.listSessions()
  const byParent = new Map()
  for (const r of records) {
    const parent = r.header.parentSession
    // `parentSession` is a lineage field shared with forks; only an origin
    // marked `subagent` is a child whose log this deletion owns.
    if (!parent || r.header.origin !== 'subagent') continue
    const key = normId(parent)
    const kids = byParent.get(key) ?? []
    kids.push(r.header.id)
    byParent.set(key, kids)
  }
  const root = normId(sessionId)
  const out = new Set()
  const queue = [sessionId]
  while (queue.length > 0) {
    const parent = queue.pop()
    for (const child of byParent.get(normId(parent)) ?? []) {
      if (normId(child) === root || out.has(child)) continue // lineage cycles exist; never re-queue the root
      out.add(child)
      queue.push(child)
    }
  }
  return [...out]
}

// Host-initiated deletions tell connected clients the session is gone.
// `api-session/removed` is the controller's own relayed removal frame
// (normally emitted from session/disposed, which never fires for an
// already-ended session): the client handler applies a remove mutation, so the
// sidebar row drops immediately, like the button path.
// The client half cannot be reached directly from here — handleSessionRemoved
// lives in the webview's client sessions manager, and this code runs in the
// host process; gateway-relayed events are the sanctioned host→client channel.
// Every removal frame is idempotent client-side, so relaying it next to the
// session/disposed one is safe.
function announceRemoval(ctx, sessionId) {
  try {
    ctx.emit('api-session/removed', sessionId)
  } catch { /* no relay surface: clients converge on the next full refresh */ }
}

// `victims` is the session plus its descendant subagent tree, parent last. An
// agent delete resolves the tree up front (it has to, for the busy guard) and
// hands the very same list in, so the guard and the deletion cannot disagree.
// Move a session (and its subagent tree) into $DSH_HOME/session-trash instead
// of deleting it permanently. The manifest stores original relative paths and
// workspace/archive/pin accounting so restore can put everything back.
async function deleteSessionCore(ctx, sessionId, victims) {
  assertDeletableId(sessionId)
  if (victims === undefined) victims = [...(await descendantSessionIds(ctx, sessionId)), sessionId]
  victims = [...new Set(victims)]
  for (const id of victims) assertDeletableId(id)

  const trashId = `${Date.now()}-${sessionId.replace(/[^A-Za-z0-9._-]/g, '_')}`
  const entryDir = trashEntryDir(trashId)
  const manifest = {
    id: trashId,
    createdAt: Date.now(),
    rootSessionId: sessionId,
    title: readProjectionTitle(ctx, sessionId),
    sessions: [],
  }
  const movedIds = []
  let detached = 0
  let dirsMoved = 0
  let projRemoved = 0
  let workspaceRemoved = 0
  const announceRemoved = () => {
    for (const id of movedIds) announceRemoval(ctx, id)
  }
  const writeManifest = () => {
    fs.mkdirSync(entryDir, { recursive: true })
    fs.writeFileSync(path.join(entryDir, 'manifest.json'), JSON.stringify(manifest, null, 2))
  }

  try {
    for (const id of victims) {
      await stopSessionWork(ctx, id)
      if (await retireLiveSession(ctx, id)) detached++

      const title = readProjectionTitle(ctx, id)
      const wsState = captureWorkspaceState(ctx, id)
      const dirs = findSessionDirs(id)
      const relDirs = []
      try {
        for (const dir of dirs) {
          const rel = path.relative(sessionsRoot(), dir)
          if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue
          const target = path.join(entryDir, 'files', rel)
          fs.mkdirSync(path.dirname(target), { recursive: true })
          fs.renameSync(dir, target)
          relDirs.push(rel)
        }
      } catch (err) {
        // Roll back whatever moved for this victim before failing.
        for (const rel of relDirs.reverse()) {
          try {
            const from = path.join(entryDir, 'files', rel)
            const to = path.join(sessionsRoot(), rel)
            fs.mkdirSync(path.dirname(to), { recursive: true })
            fs.renameSync(from, to)
          } catch { /* best effort */ }
        }
        throw err
      }

      const projGone = await stripProjCache(ctx, id)
      const workspaceGone = await stripWorkspaceAccounting(ctx, id)
      if (relDirs.length === 0 && !projGone && !workspaceGone) continue

      manifest.sessions.push({
        sessionId: id,
        title,
        dirs: relDirs,
        workspace: wsState.workspace,
        archived: wsState.archived,
        pinned: wsState.pinned,
      })
      if (relDirs.length > 0) dirsMoved += relDirs.length
      if (projGone) projRemoved++
      if (workspaceGone) workspaceRemoved++
      movedIds.push(id)
      writeManifest()
    }
  } catch (e) {
    try { if (manifest.sessions.length > 0) writeManifest() } catch { /* ignore */ }
    announceRemoved()
    if (movedIds.length === 0) throw e
    const wrapped = new DeleteError(`${e.message}; already moved to trash: ${movedIds.join(', ')}`, 500)
    wrapped.removed = movedIds
    throw wrapped
  }
  if (manifest.sessions.length === 0) {
    try { fs.rmSync(entryDir, { recursive: true, force: true }) } catch { /* ignore */ }
    throw new DeleteError(`session not found: ${sessionId}`, 404)
  }
  writeManifest()
  announceRemoved()
  return {
    removed: movedIds,
    trashId,
    detached,
    dirsMoved,
    projRemoved,
    workspaceRemoved,
  }
}

function listTrashEntries() {
  const root = trashRoot()
  const entries = []
  try {
    for (const dirent of fs.readdirSync(root, { withFileTypes: true })) {
      if (!dirent.isDirectory()) continue
      const manifest = readJsonFile(path.join(root, dirent.name, 'manifest.json'))
      if (
        manifest?.kind === 'turn'
        && typeof manifest.sessionId === 'string'
        && Number.isSafeInteger(manifest.turn)
      ) {
        entries.push({
          id: manifest.id || dirent.name,
          kind: 'turn',
          createdAt: manifest.createdAt || 0,
          rootSessionId: manifest.sessionId,
          sessionId: manifest.sessionId,
          title: manifest.title || '',
          turn: manifest.turn,
          removedEvents: Number.isSafeInteger(manifest.removedEvents) ? manifest.removedEvents : 0,
          sessionCount: 1,
          sessions: [{ sessionId: manifest.sessionId, title: manifest.title || '', hasFiles: false }],
        })
        continue
      }
      if (!manifest || !Array.isArray(manifest.sessions)) continue
      entries.push({
        id: manifest.id || dirent.name,
        kind: 'session',
        createdAt: manifest.createdAt || 0,
        rootSessionId: manifest.rootSessionId || '',
        title: manifest.title || manifest.sessions[0]?.title || '',
        sessionCount: manifest.sessions.length,
        sessions: manifest.sessions.map((s) => ({
          sessionId: s.sessionId,
          title: s.title || '',
          hasFiles: Array.isArray(s.dirs) && s.dirs.length > 0,
        })),
      })
    }
  } catch { /* trash root absent */ }
  entries.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
  return entries
}

function announceRestored(ctx, sessionIds) {
  return (async () => {
    if (sessionIds.length === 0) return
    try {
      const controller = ctx.get('sessionController')
      if (!controller || typeof controller.list !== 'function') return
      const listed = await controller.list()
      const items = Array.isArray(listed) ? listed : listed?.items
      if (!Array.isArray(items)) return
      const byId = new Map()
      for (const item of items) {
        if (typeof item?.sessionId === 'string') byId.set(item.sessionId, item)
      }
      for (const id of sessionIds) {
        const summary = byId.get(id)
          ?? byId.get(`session-${id}`)
          ?? byId.get(id.replace(/^session-/, ''))
        if (!summary) continue
        try { ctx.emit('api-session/added', JSON.parse(JSON.stringify(summary))) } catch { /* ignore */ }
      }
    } catch { /* clients refresh on next load */ }
  })()
}

async function restoreTrashEntry(ctx, trashId, turnTrash) {
  if (!isSafeTrashId(trashId)) throw new DeleteError('invalid trash id', 400)
  const entryDir = trashEntryDir(trashId)
  const manifest = readJsonFile(path.join(entryDir, 'manifest.json'))
  const isTurn = manifest?.kind === 'turn'
  if (
    !manifest
    || (isTurn
      ? typeof manifest.sessionId !== 'string' || !Number.isSafeInteger(manifest.turn)
      : !Array.isArray(manifest.sessions) || manifest.sessions.length === 0)
  ) {
    throw new DeleteError('trash entry not found', 404)
  }
  if (isTurn) {
    if (!turnTrash || typeof turnTrash.restoreTurn !== 'function') {
      throw new DeleteError('turn restore unavailable', 500)
    }
    let result
    try {
      result = await turnTrash.restoreTurn(entryDir, manifest)
    } catch (e) {
      throw e instanceof DeleteError ? e : new DeleteError(e?.message ?? String(e), Number.isInteger(e?.status) ? e.status : 500)
    }
    try { fs.rmSync(entryDir, { recursive: true, force: true }) } catch { /* ignore */ }
    return {
      kind: 'turn',
      restored: [result.sessionId],
      sessionId: result.sessionId,
      turn: result.turn,
      warnings: [],
      detail: result,
    }
  }
  const restored = []
  const warnings = []
  const registry = ctx.get('workspaceRegistry')
  try {
    for (const s of manifest.sessions) {
      const relDirs = Array.isArray(s.dirs) ? s.dirs : []
      const restoredDirs = []
      for (const rel of relDirs) {
        const src = path.join(entryDir, 'files', rel)
        const dest = path.join(sessionsRoot(), rel)
        if (!fs.existsSync(src)) { warnings.push(`missing trashed files: ${s.sessionId}`); continue }
        if (fs.existsSync(dest)) throw new DeleteError(`restore target already exists: ${rel}`, 409)
        fs.mkdirSync(path.dirname(dest), { recursive: true })
        fs.renameSync(src, dest)
        restoredDirs.push(rel)
      }
      if (restoredDirs.length === 0) continue
      let targetId = s.sessionId
      if (s.workspace && registry) {
        const ws = registry.get(s.workspace.workspaceId)
        if (ws) {
          try {
            await ws.attachSession(s.sessionId)
            targetId = s.sessionId
          } catch (first) {
            // Older accounting rows may use the other id spelling.
            try {
              await ws.attachSession(s.workspace.sessionId)
              targetId = s.workspace.sessionId
            } catch (e) {
              warnings.push(`workspace attach failed: ${e.message}`)
            }
          }
        } else {
          warnings.push(`original workspace missing for ${s.sessionId}`)
        }
      }
      if (registry) {
        if (s.archived) {
          try { await registry.archiveSession(targetId) } catch (e) { warnings.push(`archive failed: ${e.message}`) }
        }
        if (s.pinned) {
          try { await registry.pinSession(targetId) } catch (e) { warnings.push(`pin failed: ${e.message}`) }
        }
      }
      restored.push(s.sessionId)
    }
  } catch (e) {
    announceRestored(ctx, restored)
    throw e instanceof DeleteError ? e : new DeleteError(`restore failed: ${e.message}`, 500)
  }
  if (restored.length === 0) throw new DeleteError('trash entry has no files to restore', 409)
  try { fs.rmSync(entryDir, { recursive: true, force: true }) } catch { /* ignore */ }
  await announceRestored(ctx, restored)
  return { restored, warnings }
}

function purgeTrashEntry(trashId) {
  if (!isSafeTrashId(trashId)) throw new DeleteError('invalid trash id', 400)
  const entryDir = trashEntryDir(trashId)
  if (!fs.existsSync(path.join(entryDir, 'manifest.json'))) throw new DeleteError('trash entry not found', 404)
  fs.rmSync(entryDir, { recursive: true, force: true })
}

function clearTrash() {
  const root = trashRoot()
  let cleared = 0
  try {
    for (const dirent of fs.readdirSync(root, { withFileTypes: true })) {
      if (!dirent.isDirectory()) continue
      const dir = path.join(root, dirent.name)
      if (!fs.existsSync(path.join(dir, 'manifest.json'))) continue
      fs.rmSync(dir, { recursive: true, force: true })
      cleared++
    }
  } catch { /* trash root absent */ }
  return cleared
}

// --- http helpers -------------------------------------------------------------

const MAX_BODY_BYTES = 1 << 20

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

// This route sits outside the Remote authorization layer, so it gates itself:
// an `application/json` content type makes cross-site callers pay a CORS
// preflight (which this route never answers), and a mismatched Origin is
// refused outright. A request without Origin is a non-browser client.
// shortcut: only cross-site callers are stopped; a non-owner client that loads
// this same page still reaches the route, upgrade by moving it behind a Remote.
function isJsonRequest(req) {
  return String(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')
}

function isSameOrigin(req) {
  const origin = req.headers.origin
  if (origin === undefined) return true
  try {
    const url = new URL(origin)
    // A non-http(s) origin is an app shell (desktop webview), not a web page
    // that a browser could point at this route from another site.
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return true
    return url.host === req.headers.host
  } catch {
    return true // opaque origin (file://, webview): the content-type rule still applies
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = ''
    let settled = false
    const fail = (error) => {
      if (settled) return
      settled = true
      reject(error)
    }
    req.on('data', (chunk) => {
      if (settled) return
      data += chunk
      if (data.length > MAX_BODY_BYTES) {
        // Reject instead of only destroying the request: the handler owes the
        // caller a 413, and a hung promise would never answer at all.
        fail(Object.assign(new Error('body too large'), { code: 'BODY_TOO_LARGE' }))
        req.destroy()
      }
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      resolve(data)
    })
    req.on('error', (error) => fail(error))
    req.on('aborted', () => fail(Object.assign(new Error('aborted'), { code: 'BODY_ABORTED' })))
    req.on('close', () => fail(Object.assign(new Error('request closed before body end'), { code: 'BODY_ABORTED' })))
  })
}

// --- plugin -------------------------------------------------------------------
// Local slim fork: HTTP endpoint for the sidebar delete dialog only.
// webServer is OPTIONAL (a terminal-only profile has no web surface): the route
// registers when the service exists or appears later (ctx.inject child).

function apply(ctx) {
  function registerHttp(host, targetCtx, turnTrash) {
    const addRoute = (routePath, handler) => {
      targetCtx.effect(() => host.register({ kind: 'exact', path: routePath, handler }))
    }
    const guard = (req, res, method) => {
      if (req.method !== method) {
        sendJson(res, 405, { error: 'method not allowed' })
        return false
      }
      if (!isSameOrigin(req)) {
        sendJson(res, 403, { error: 'forbidden' })
        return false
      }
      if (method !== 'GET' && !isJsonRequest(req)) {
        sendJson(res, 403, { error: 'forbidden' })
        return false
      }
      return true
    }
    const readArgs = async (req, res) => {
      let args = {}
      try {
        const body = await readBody(req)
        if (body) args = JSON.parse(body)
      } catch (e) {
        if (e?.code === 'BODY_TOO_LARGE') {
          sendJson(res, 413, { error: 'body too large' })
          return null
        }
        sendJson(res, 400, { error: 'bad json body' })
        return null
      }
      return args
    }
    const sendError = (res, e) => {
      const status = Number.isInteger(e?.status) && e.status >= 400 && e.status <= 599 ? e.status : 500
      sendJson(res, status, {
        error: e.message,
        ...(Array.isArray(e.removed) && e.removed.length > 0 ? { removed: e.removed } : {}),
      })
    }

    addRoute('/__session-delete/delete', async (req, res) => {
      if (!guard(req, res, 'POST')) return
      const args = await readArgs(req, res)
      if (args === null) return
      const sessionId = String(args.sessionId || '').trim()
      if (!sessionId) {
        sendJson(res, 400, { error: 'sessionId required' })
        return
      }
      try {
        sendJson(res, 200, { ok: true, ...(await deleteSessionCore(ctx, sessionId)) })
      } catch (e) {
        sendError(res, e)
      }
    })

    addRoute('/__session-delete/trash/list', async (req, res) => {
      if (!guard(req, res, 'GET')) return
      try {
        sendJson(res, 200, { ok: true, entries: listTrashEntries() })
      } catch (e) {
        sendError(res, e)
      }
    })

    addRoute('/__session-delete/trash/restore', async (req, res) => {
      if (!guard(req, res, 'POST')) return
      const args = await readArgs(req, res)
      if (args === null) return
      try {
        sendJson(res, 200, { ok: true, ...(await restoreTrashEntry(ctx, String(args.trashId || '').trim(), turnTrash)) })
      } catch (e) {
        sendError(res, e)
      }
    })

    addRoute('/__session-delete/trash/purge', async (req, res) => {
      if (!guard(req, res, 'POST')) return
      const args = await readArgs(req, res)
      if (args === null) return
      try {
        purgeTrashEntry(String(args.trashId || '').trim())
        sendJson(res, 200, { ok: true })
      } catch (e) {
        sendError(res, e)
      }
    })

    addRoute('/__session-delete/trash/clear', async (req, res) => {
      if (!guard(req, res, 'POST')) return
      try {
        sendJson(res, 200, { ok: true, cleared: clearTrash() })
      } catch (e) {
        sendError(res, e)
      }
    })
  }

  ctx.inject(['webServer', 'sessionPersistence', 'sessions', 'agents'], (sub) => {
    const turnTrash = registerTurnDeletion(sub)
    registerHttp(sub.webServer, sub, turnTrash)
  })
}

// The deletion engine is exported for the test suite; the plugin entry is `apply`.
export {
  apply, inject, name, DeleteError, deleteSessionCore, descendantSessionIds, sessionIdVariants, normId,
  listTrashEntries, restoreTrashEntry, purgeTrashEntry, clearTrash,
}
