/**
 * Client-half tests for dsh-usage-ledger.
 *
 * The Web client loads client halves through `window.__ModuleLoader__`, so the
 * test installs a stub loader plus a stub `react`, imports `client.js`, and then
 * drives the registration and the component with fixture projections. It proves
 * the manifest, the module shape, the slot registration, and that the rendered
 * tree carries the numbers; it cannot prove the browser painting itself.
 *
 * Run with: node --test test/
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const packageRoot = join(here, '..')

/** Test-side switch: a stub cannot re-render, so this opens the panel deterministically. */
const hookState = { openPanel: false }

/** Minimal React stand-in: elements are plain objects, hooks keep no state. */
const react = {
  createElement(type, props, ...children) {
    const elementProps = { ...(props ?? {}), children: children.length <= 1 ? children[0] : children }
    if (typeof type === 'function') return type(elementProps)
    return { type, props: elementProps }
  },
  Fragment: Symbol('Fragment'),
  memo: (component) => component,
  useState: (initial) => [hookState.openPanel ? true : initial, () => {}],
  useRef: () => ({ current: null }),
  useEffect: () => undefined,
  useCallback: (callback) => callback,
  useMemo: (factory) => factory(),
}

/** Minimal react-dom stand-in: a portal renders its node in place for assertions. */
const reactDom = {
  createPortal: (node) => node,
}

/** Install the client loader and document stubs; returns the captured load options. */
function installLoader() {
  const captured = { loaded: undefined }
  globalThis.window = {
    __ModuleLoader__: {
      load(options) {
        captured.loaded = options
      },
    },
  }
  globalThis.document = { addEventListener() {}, removeEventListener() {} }
  return captured
}

/** Load the client half once: stubs must exist before the module evaluates. */
const captured = installLoader()
const clientHalf = await import('../client.js')
assert.ok(captured.loaded !== undefined, 'client.js must call window.__ModuleLoader__.load')
assert.equal(captured.loaded.id, 'dsh-usage-ledger')

/** Call the captured factory with a fresh `require`, returning the module surface. */
function loadClientHalf() {
  const required = []
  const module = captured.loaded.factory((specifier) => {
    required.push(specifier)
    if (specifier === 'react') return react
    if (specifier === 'react-dom') return reactDom
    throw new Error(`unexpected client require: ${specifier}`)
  })
  return { module, required }
}

/** Capture the dock registration the client half installs. */
function activate(module) {
  const registrations = []
  const injections = []
  const ctx = {
    slots: {
      inject(name, install) {
        injections.push({ name, install })
      },
      register(definition, component) {
        registrations.push({ definition, component })
      },
    },
  }
  module.apply(ctx)
  assert.deepEqual(
    injections.map((entry) => entry.name),
    ['conversation.composer.dock', 'settings.section', 'settings.section.icon'],
  )
  for (const entry of injections) entry.install()
  return registrations
}

const turnRow = (overrides = {}) => ({
  turn: 2,
  reason: 'completed',
  routes: ['local-proxy/deepseek-v4.1-flash'],
  tokens: { uncachedInput: 2516, cacheRead: 28672, cacheWrite: 0, output: 389, reasoning: null, total: 31577 },
  cost: { amount: 0.00347, currency: 'CNY' },
  endedAt: 1761000000000,
  durationMs: 43000,
  ...overrides,
})

test('package manifest declares the client half the loader needs', () => {
  const manifest = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'))
  assert.equal(manifest.exports['./client'], './client.js')
  assert.equal(manifest.dsh.client.platform, 'web')
  assert.equal(manifest.dsh.client.immediately, true)
  assert.deepEqual(manifest.dsh.client.inject, ['@deepseek-ai/dsh-client-ui-conversation'])
  assert.equal(manifest.exports['.'], './lib/index.js')
  assert.ok(manifest.files.includes('lib/report.js'))
})

test('client half loads, requires only react + react-dom, and registers one dock entry', async () => {
  const { module, required } = await loadClientHalf()
  assert.deepEqual(required, ['react', 'react-dom'])
  assert.deepEqual(module.inject, ['slots'])
  assert.equal(typeof module.apply, 'function')
  assert.equal(module.meta.title, '用量账本')

  const [registration] = activate(module)
  assert.deepEqual(registration.definition, { name: 'conversation.composer.dock', id: 'usage-ledger', order: 2 })
  assert.equal(typeof registration.component, 'function')
})

test('the pill leads with money and keeps tokens as the row detail', async () => {
  const { module } = await loadClientHalf()
  const [registration] = activate(module)
  const ledger = {
    totals: { uncachedInput: 4000, cacheRead: 30000, cacheWrite: 0, output: 500, reasoning: null, total: 34500 },
    costs: [{ currency: 'CNY', amount: 0.00347 }],
    unpriced: 1,
    turns: [
      turnRow({ turn: 1, cost: null }),
      turnRow({ turn: 2, cost: { amount: 0.00347, currency: 'CNY', priceFrom: '2026-10-01T00:00:00.000Z' } }),
    ],
  }
  hookState.openPanel = true
  const tree = registration.component({ useProjection: (key) => (key === 'usageLedger' ? ledger : undefined) })
  const rendered = JSON.stringify(tree)
  hookState.openPanel = false

  assert.equal(tree.props['data-composer-stat'], 'usage-ledger')
  assert.match(rendered, /费用 ¥0\.0035/)
  assert.match(rendered, /本会话费用/)
  // The unpriced Turn stays visible as a dash instead of being hidden or guessed.
  assert.match(rendered, /第 1 轮 · —/)
  assert.match(rendered, /第 2 轮 · ¥0\.0035/)
  // Tokens and the price period are the row's supporting detail.
  assert.match(rendered, /31\.6k tok/)
  assert.match(rendered, /缓存 92%/)
  assert.match(rendered, /价目 2026-10-01/)
  assert.match(rendered, /1 轮未计价/)
  // Newest row comes first, so the reader sees the turn they just finished.
  assert.ok(rendered.indexOf('第 2 轮') < rendered.indexOf('第 1 轮'))
})

test('the pill keeps currencies apart instead of adding them together', async () => {
  const { module } = await loadClientHalf()
  const [registration] = activate(module)
  const ledger = {
    totals: { uncachedInput: 1000, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: null, total: 1000 },
    costs: [{ currency: 'CNY', amount: 1 }, { currency: 'USD', amount: 2 }],
    unpriced: 0,
    turns: [turnRow({ turn: 1, cost: { amount: 1, currency: 'CNY' } })],
  }

  hookState.openPanel = true
  const tree = registration.component({ useProjection: (key) => (key === 'usageLedger' ? ledger : undefined) })
  hookState.openPanel = false
  const rendered = JSON.stringify(tree)

  assert.match(rendered, /费用 ¥1 \+ \$2/)
  // 1 CNY + 2 USD must never collapse into one fabricated figure.
  assert.doesNotMatch(rendered, /¥3(?!\.)/)
})

test('a real sub-micro cost is shown rather than rounded into a fake zero', async () => {
  const { module } = await loadClientHalf()
  const [registration] = activate(module)
  const ledger = {
    totals: { uncachedInput: 30, cacheRead: 0, cacheWrite: 0, output: 3, reasoning: null, total: 33 },
    costs: [{ currency: 'CNY', amount: 0.000036 }],
    unpriced: 0,
    turns: [turnRow({ turn: 1, cost: { amount: 0.000036, currency: 'CNY' } })],
  }

  hookState.openPanel = true
  const tree = registration.component({ useProjection: (key) => (key === 'usageLedger' ? ledger : undefined) })
  hookState.openPanel = false
  const rendered = JSON.stringify(tree)

  // The ledger keeps six decimals, so 0.000036 is never printed as 0.0000.
  assert.match(rendered, /费用 ¥0\.000036/)
  assert.match(rendered, /第 1 轮 · ¥0\.000036/)
  assert.doesNotMatch(rendered, /0\.0000(?!\d)/)
})

test('an unpriced session shows a dash and never claims a cost', async () => {
  const { module } = await loadClientHalf()
  const [registration] = activate(module)
  const usage = { uncachedInputTokens: 1200, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 }
  const tree = registration.component({
    useProjection: (key) => (key === 'tokenUsage' ? usage : undefined),
  })
  assert.match(JSON.stringify(tree), /费用 —/)
})

test('a blank session renders nothing and never throws', async () => {
  const { module } = await loadClientHalf()
  const [registration] = activate(module)
  assert.equal(registration.component({ useProjection: () => undefined }), null)
  assert.equal(registration.component({}), null)
  const empty = registration.component({
    useProjection: (key) => (key === 'usageLedger' ? { totals: { total: 0 }, turns: [] } : undefined),
  })
  hookState.openPanel = true
  const opened = registration.component({
    useProjection: (key) => (key === 'usageLedger' ? { totals: { total: 0 }, turns: [] } : undefined),
  })
  hookState.openPanel = false
  const rendered = JSON.stringify(opened)
  assert.match(JSON.stringify(empty), /费用 —/)
  assert.match(rendered, /还没有已结算的轮次/)
})

test('the settings section registers a General ledger entry on the root settings slot', async () => {
  const { module } = await loadClientHalf()
  const registrations = activate(module)
  const settings = registrations.find((entry) => entry.definition.name === 'settings.section')
  assert.ok(settings, 'settings.section registration is present')
  assert.equal(settings.definition.id, 'usage-ledger')
  assert.equal(settings.definition.order, 80)
  assert.equal(settings.definition.label(), '总账本')

  hookState.openPanel = false
  const loading = settings.component({})
  assert.match(JSON.stringify(loading), /总账本/)
  assert.match(JSON.stringify(loading), /正在读取总账本/)
})

const reportFixture = () => ({
  generatedAt: '2026-12-18T12:00:00.000Z',
  skippedRows: 0,
  totals: {
    activeSessionCount: 1,
    deletedSessionCount: 1,
    turnCount: 3,
    tokens: { uncachedInput: 100, cacheRead: 1000, cacheWrite: 50, output: 200, total: 1350 },
    costs: [{ currency: 'CNY', amount: 0.1234 }],
    unpriced: 1,
  },
  sessions: [
    {
      id: 'session-live-0001',
      title: '总账本会话',
      cwd: 'E:\\cc',
      origin: null,
      parentSession: null,
      createdAt: 1766000000000,
      firstAt: '2026-12-18T10:00:00.000Z',
      lastAt: '2026-12-18T11:00:00.000Z',
      turnCount: 2,
      tokens: { uncachedInput: 100, cacheRead: 900, cacheWrite: 0, output: 150, total: 1150 },
      costs: [{ currency: 'CNY', amount: 0.04 }],
      unpriced: 1,
      turns: [
        {
          turn: 2,
          at: '2026-12-18T11:00:00.000Z',
          endedAt: 1766055600000,
          reason: 'completed',
          routes: ['local-proxy/deepseek-v4.1-flash-1017'],
          tokens: { uncachedInput: 60, cacheRead: 500, cacheWrite: 0, output: 100, total: 660 },
          durationMs: 65000,
          cost: { amount: 0.04, currency: 'CNY', priceFrom: '2026-10-01T00:00:00.000Z' },
        },
        {
          turn: 1,
          at: '2026-12-18T10:00:00.000Z',
          endedAt: 1766052000000,
          reason: 'max-tokens',
          routes: ['local-proxy/deepseek-v4.1-flash-1017'],
          tokens: { uncachedInput: 40, cacheRead: 400, cacheWrite: 0, output: 50, total: 490 },
          durationMs: 1400,
          cost: null,
        },
      ],
    },
  ],
  deleted: {
    sessionCount: 1,
    turnCount: 1,
    tokens: { uncachedInput: 0, cacheRead: 100, cacheWrite: 50, output: 50, total: 200 },
    costs: [{ currency: 'CNY', amount: 0.0834 }],
    unpriced: 0,
    sessions: [
      {
        id: 'session-deadbeef-0000-4000-8000-000000000000',
        title: null,
        cwd: 'E:\\cc',
        origin: 'subagent',
        parentSession: null,
        createdAt: null,
        firstAt: '2026-12-17T10:00:00.000Z',
        lastAt: '2026-12-17T10:00:00.000Z',
        turnCount: 1,
        tokens: { uncachedInput: 0, cacheRead: 100, cacheWrite: 50, output: 50, total: 200 },
        costs: [{ currency: 'CNY', amount: 0.0834 }],
        unpriced: 0,
        turns: [
          {
            turn: 4,
            at: '2026-12-17T10:00:00.000Z',
            endedAt: 1765965600000,
            reason: 'completed',
            routes: ['local-proxy/deepseek-v4.1-flash-1017'],
            tokens: { uncachedInput: 0, cacheRead: 100, cacheWrite: 50, output: 50, total: 200 },
            durationMs: 900,
            cost: { amount: 0.0834, currency: 'CNY' },
          },
        ],
      },
    ],
  },
})

test('the General ledger view shows per-session totals and a unified deleted bin', async () => {
  const { module } = await loadClientHalf()
  const view = module.__internals.LedgerSettingsView
  const report = reportFixture()
  const collapsed = view({ state: { phase: 'ready', report, error: null }, expanded: {}, onRefresh: () => {}, onToggle: () => {} })
  const collapsedText = JSON.stringify(collapsed)
  assert.match(collapsedText, /总账本/)
  assert.match(collapsedText, /¥0.1234/)
  assert.match(collapsedText, /总账本会话/)
  assert.match(collapsedText, /1 个现存会话 · 1 个已删除会话/)
  assert.match(collapsedText, /已删除会话/)
  assert.match(collapsedText, /1 个会话/)
  assert.match(collapsedText, /¥0.0834/)
  assert.doesNotMatch(collapsedText, /第 2 轮/)

  const expanded = view({
    state: { phase: 'ready', report, error: null },
    expanded: { 'active:session-live-0001': true, __deleted__: true, 'deleted:session-deadbeef-0000-4000-8000-000000000000': true },
    onRefresh: () => {},
    onToggle: () => {},
  })
  const expandedText = JSON.stringify(expanded)
  assert.match(expandedText, /第 2 轮/)
  assert.match(expandedText, /local-proxy\/deepseek-v4\.1-flash-1017/)
  assert.match(expandedText, /达到输出上限/)
  assert.match(expandedText, /耗时 1 分 5 秒/)
  assert.match(expandedText, /1 轮未计价/)
  assert.match(expandedText, /已删除会话 deadbeef|已删除子代理 deadbeef/)
  assert.match(expandedText, /第 4 轮/)
  assert.match(expandedText, /这 1 个已删除会话的消耗统一计入本栏/)
})

test('General ledger view renders loading and error states without inventing totals', async () => {
  const { module } = await loadClientHalf()
  const view = module.__internals.LedgerSettingsView
  const loading = JSON.stringify(view({ state: { phase: 'loading', report: null, error: null }, expanded: {}, onRefresh: () => {}, onToggle: () => {} }))
  assert.match(loading, /正在读取总账本/)
  assert.match(loading, /正在读取/)
  const error = JSON.stringify(view({ state: { phase: 'error', report: null, error: '读取总账本失败，请稍后重试。' }, expanded: {}, onRefresh: () => {}, onToggle: () => {} }))
  assert.match(error, /读取总账本失败，请稍后重试/)
  assert.match(error, /重试/)
})

test('General ledger formatting keeps large token counts compact and currencies separate', async () => {
  const { module } = await loadClientHalf()
  const helpers = module.__internals
  assert.equal(helpers.tokenText(999), '999')
  assert.equal(helpers.tokenText(12345), '1.2 万')
  assert.equal(helpers.tokenText(123456789), '1.23 亿')
  assert.equal(helpers.costsText([{ currency: 'CNY', amount: 0.1234 }, { currency: 'USD', amount: 2 }]), '¥0.1234 + $2')
  assert.equal(helpers.shortSessionId('session-deadbeef-0000-4000-8000-000000000000'), 'deadbeef')
})

test('the General ledger contributes its own ledger-page icon to settings navigation', async () => {
  const { module } = await loadClientHalf()
  const registrations = activate(module)
  const icon = registrations.find((entry) => entry.definition.name === 'settings.section.icon')
  assert.ok(icon, 'settings.section.icon registration is present')
  assert.deepEqual(icon.definition, { name: 'settings.section.icon', id: 'usage-ledger' })
  const inactive = icon.component({ size: 16, active: false })
  const active = icon.component({ size: 20, active: true })
  assert.equal(inactive.type, 'svg')
  assert.equal(inactive.props.width, 16)
  assert.equal(inactive.props.height, 16)
  assert.equal(inactive.props.viewBox, '0 0 24 24')
  assert.equal(inactive.props.fill, 'none')
  assert.equal(inactive.props.stroke, 'currentColor')
  assert.equal(inactive.props['aria-hidden'], 'true')
  assert.equal(inactive.props.strokeWidth, 1.7)
  assert.equal(active.props.width, 20)
  assert.equal(active.props.strokeWidth, 2)
  assert.deepEqual(inactive.props.children.map((child) => child.type), ['rect', 'path', 'path', 'path', 'path'])
})

test('the General ledger header reflects push connection, reconnecting, and unsupported states', async () => {
  const { module } = await loadClientHalf()
  const view = module.__internals.LedgerSettingsView
  const report = reportFixture()
  const render = (pushState) => JSON.stringify(view({
    state: { phase: 'ready', report, error: null },
    expanded: {},
    pushState,
    onRefresh: () => {},
    onToggle: () => {},
  }))
  const live = render('live')
  assert.match(live, /变更推送：已连接/)
  assert.match(live, /"data-usage-ledger-push":"live"/)
  const offline = render('offline')
  assert.match(offline, /变更推送：重连中/)
  assert.match(offline, /"data-usage-ledger-push":"offline"/)
  const connecting = render('connecting')
  assert.match(connecting, /变更推送：连接中/)
  const unsupported = render('unsupported')
  assert.match(unsupported, /变更推送：不可用，可手动刷新/)
})

function walkRendered(node, visit, seen = new Set()) {
  if (node === null || node === undefined || typeof node !== 'object') return
  if (seen.has(node)) return
  seen.add(node)
  if (Array.isArray(node)) {
    for (const child of node) walkRendered(child, visit, seen)
    return
  }
  if (node.props) visit(node)
  if (node.props && node.props.children !== undefined) walkRendered(node.props.children, visit, seen)
}

test('the General ledger uses token wording and renders the 亿 unit smaller than the total', async () => {
  const { module } = await loadClientHalf()
  const view = module.__internals.LedgerSettingsView
  const report = reportFixture()
  report.totals.tokens.total = 655_000_000
  const tree = view({
    state: { phase: 'ready', report, error: null },
    expanded: {},
    pushState: 'live',
    onRefresh: () => {},
    onToggle: () => {},
  })
  const rendered = JSON.stringify(tree)
  assert.match(rendered, /总 token/)
  assert.doesNotMatch(rendered, /词元/)
  assert.match(rendered, /1150 token/)
  assert.match(rendered, /总账本会话/)
  assert.ok(rendered.includes('token'))
  const total = []
  walkRendered(tree, (node) => {
    if (node.props && node.props.title === '655,000,000 token') total.push(node)
  })
  assert.equal(total.length, 1)
  const tokenValue = total[0]
  assert.equal(tokenValue.props.style.fontSize, '24px')
  assert.ok(Array.isArray(tokenValue.props.children))
  assert.equal(tokenValue.props.children[0], '6.55')
  const unit = tokenValue.props.children[1]
  assert.equal(unit.type, 'span')
  assert.equal(unit.props.children, '亿')
  assert.equal(unit.props.style.fontSize, '13px')
  assert.equal(module.__internals.tokenParts(655_000_000).unit, '亿')
  assert.equal(module.__internals.tokenText(655_000_000), '6.55 亿')
})

test('session disclosure uses a larger 18px stroke chevron instead of a tiny text triangle', async () => {
  const { module } = await loadClientHalf()
  const view = module.__internals.LedgerSettingsView
  const report = reportFixture()
  const collapsed = view({
    state: { phase: 'ready', report, error: null },
    expanded: {},
    pushState: 'live',
    onRefresh: () => {},
    onToggle: () => {},
  })
  const icons = []
  walkRendered(collapsed, (node) => {
    if (node.props && node.props['data-usage-ledger-chevron']) icons.push(node)
  })
  assert.ok(icons.length >= 2)
  assert.equal(JSON.stringify(collapsed).includes('▸'), false)
  assert.equal(JSON.stringify(collapsed).includes('▾'), false)
  for (const icon of icons) {
    assert.equal(icon.props['data-usage-ledger-chevron'], 'closed')
    assert.equal(icon.props.style.height, '20px')
    assert.equal(icon.props.style.width, '18px')
    const svg = icon.props.children
    assert.equal(svg.type, 'svg')
    assert.equal(svg.props.width, 18)
    assert.equal(svg.props.height, 18)
    assert.equal(svg.props.viewBox, '0 0 20 20')
    assert.equal(svg.props.strokeWidth, 1.8)
    assert.equal(svg.props.stroke, 'currentColor')
    assert.equal(svg.props.children.type, 'path')
    assert.equal(svg.props.children.props.d, 'M7.5 5l5 5-5 5')
  }

  const expanded = view({
    state: { phase: 'ready', report, error: null },
    expanded: { 'active:session-live-0001': true },
    pushState: 'live',
    onRefresh: () => {},
    onToggle: () => {},
  })
  const openIcons = []
  walkRendered(expanded, (node) => {
    if (node.props && node.props['data-usage-ledger-chevron'] === 'open') openIcons.push(node)
  })
  assert.equal(openIcons.length, 1)
  assert.equal(openIcons[0].props.children.props.children.props.d, 'M5 7.5l5 5 5-5')
})

test('the refresh button uses the three-character 刷新中 state and explicit animated widths', async () => {
  const { module } = await loadClientHalf()
  const view = module.__internals.LedgerSettingsView
  const report = reportFixture()
  const render = (phase) => {
    const tree = view({
      state: { phase, report, error: null },
      expanded: {},
      pushState: 'live',
      onRefresh: () => {},
      onToggle: () => {},
    })
    let button = null
    let style = null
    walkRendered(tree, (node) => {
      if (node.props && node.props['data-usage-ledger-refresh'] !== undefined) button = node
      if (node.type === 'style') style = node
    })
    return { tree, button, style }
  }

  const ready = render('ready')
  assert.ok(ready.button)
  assert.equal(ready.button.props.style.width, '50px')
  assert.equal(ready.button.props.disabled, false)
  assert.equal(ready.button.props.className, 'dslx-refresh-btn')
  assert.equal(ready.button.props['data-busy'], 'false')
  assert.equal(ready.button.props.children.props.className, 'dslx-refresh-label')
  assert.equal(ready.button.props.children.props.children, '刷新')

  const refreshing = render('refreshing')
  assert.ok(refreshing.button)
  assert.equal(refreshing.button.props.style.width, '62px')
  assert.equal(refreshing.button.props.style.boxSizing, 'border-box')
  assert.equal(refreshing.button.props.disabled, true)
  assert.equal(refreshing.button.props['aria-busy'], true)
  assert.equal(refreshing.button.props['data-busy'], 'true')
  assert.equal(refreshing.button.props.children.props.children, '刷新中')
  assert.notEqual(refreshing.button.props.children.props.children, '刷新中…')
  assert.ok(refreshing.style)
  const css = refreshing.style.props.children
  assert.match(refreshing.button.props.style.transition, /^width 180ms cubic-bezier/)
  assert.match(css, /@keyframes dslx-refresh-breathe/)
  assert.match(css, /animation: dslx-refresh-breathe 900ms/)
  assert.match(css, /dslx-refresh-btn:active:not\(:disabled\) \{ transform: scale\(0\.96\)/)
  assert.match(css, /prefers-reduced-motion/)
  assert.match(JSON.stringify(refreshing.tree), /"aria-busy":true/)
})

test('voided ledger turns stay visible for audit while marked as deducted', async () => {
  const { module } = await loadClientHalf()
  const view = module.__internals.LedgerSettingsView
  const report = reportFixture()
  report.totals.voidedTurnCount = 1
  report.sessions[0].voidedTurnCount = 1
  report.sessions[0].turns[1].voided = true
  const tree = view({
    state: { phase: 'ready', report, error: null },
    expanded: { 'active:session-live-0001': true },
    pushState: 'live',
    onRefresh: () => {},
    onToggle: () => {},
  })
  const rendered = JSON.stringify(tree)
  assert.match(rendered, /已冲减 1 轮/)
  const voidedRows = []
  walkRendered(tree, (node) => {
    if (node.props && node.props['data-usage-ledger-voided'] === 'true') voidedRows.push(node)
  })
  assert.equal(voidedRows.length, 1)
  const text = JSON.stringify(voidedRows[0])
  assert.match(text, /已冲减/)
  assert.match(text, /第 1 轮/)
  assert.match(text, /"opacity":0\.62/)
})
