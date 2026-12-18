// Integration test: verify apply() wraps the llm.adapters registry and that
// prepareCall→stream translates `auto` before it reaches the inner adapter.
import { apply } from './index.js';

let pass = 0, fail = 0;
function check(name, cond) {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}`); }
}

const modelInfo = { reasoning: { efforts: [{ id: 'low' }, { id: 'high' }, { id: 'max' }], defaultEffort: 'high' } };

let innerReceivedOptions = null;
const mockAdapter = {
  resolveModel: async () => modelInfo,
  prepareCall: async () => ({
    model: modelInfo,
    stream: (opts) => { innerReceivedOptions = opts; return { ok: true }; },
  }),
  providerInfo: { id: 'test' },
  listModels: async () => [],
};

const adapters = new Map([['local-proxy', { adapter: mockAdapter, route: 'local-proxy' }]]);
const events = {};
const ctx = {
  get: (svc) => (svc === 'llm' ? { adapters } : undefined),
  on: (ev, fn) => { events[ev] = fn; },
  effect: (fn) => { ctx._cleanup = fn?.(); },
  logger: { info: () => {}, warn: () => {} },
};

console.log('apply() integration test:');
apply(ctx);

// 1. adapter in registry was replaced by a facade (not the original)
const wrapped = adapters.get('local-proxy').adapter;
check('registry adapter replaced by facade', wrapped !== mockAdapter);

// 2. facade has prepareCall
check('facade exposes prepareCall', typeof wrapped.prepareCall === 'function');

// 3. stream with effort=auto → inner receives high
const prepared = await wrapped.prepareCall('local-proxy', 'm', undefined);
prepared.stream({ reasoningEffort: 'auto', purpose: 'agent', maxTokens: 50 });
check('auto translated to high', innerReceivedOptions.reasoningEffort === 'high');
check('sibling options preserved', innerReceivedOptions.maxTokens === 50 && innerReceivedOptions.purpose === 'agent');

// 4. stream with supported effort=high → inner receives high unchanged
innerReceivedOptions = null;
prepared.stream({ reasoningEffort: 'high' });
check('supported high passes through', innerReceivedOptions.reasoningEffort === 'high');

// 5. late registration via llm/adapters-updated event gets wrapped
innerReceivedOptions = null;
const lateAdapter = {
  resolveModel: async () => modelInfo,
  prepareCall: async () => ({ model: modelInfo, stream: (opts) => { innerReceivedOptions = opts; return {}; } }),
};
adapters.set('late-route', { adapter: lateAdapter });
events['llm/adapters-updated']?.();
const lateWrapped = adapters.get('late-route').adapter;
check('late adapter wrapped via event', lateWrapped !== lateAdapter);

// 6. effect teardown restores originals
ctx._cleanup?.();
check('effect teardown restores original adapter', adapters.get('local-proxy').adapter === mockAdapter);
check('effect teardown restores late adapter', adapters.get('late-route').adapter === lateAdapter);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
