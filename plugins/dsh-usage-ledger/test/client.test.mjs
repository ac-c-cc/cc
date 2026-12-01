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
    return { type, props: { ...(props ?? {}), children: children.length <= 1 ? children[0] : children } }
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
    ['conversation.composer.dock'],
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