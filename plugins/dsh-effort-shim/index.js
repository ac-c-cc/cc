/**
 * dsh-effort-shim — minimal, version-lock-free effort shim for DeepSeek Harness.
 *
 * Problem: DSH core validates `reasoningEffort` against the model's declared
 * vocabulary BEFORE dispatch (dsh-llm-pi-ai resolveReasoningLevel). `auto` is a
 * concept injected by third-party plugins (e.g. dsh-think-effort); it is NOT in
 * THINKING_LEVELS, so a Session that recorded `auto` throws
 * UNSUPPORTED_REASONING_EFFORT on resume once that plugin is missing or
 * incompatible. The local proxy also rejects `auto` (400).
 *
 * This shim does ONE thing: in the adapter's prepareCall→stream seam, it rewrites
 * any effort value the model does not declare (including `auto`) to the model's
 * declared default — BEFORE the core validation runs. No `engines.dsh` constraint,
 * no client UI, no auto memory, no capability declaration. Just the translation.
 *
 * Loose by design: survives dsh minor bumps because it only depends on the stable
 * `llm.adapters` registry + `prepareCall`/`stream` shape, not on internals.
 */

export const name = 'effort-shim';
export const inject = ['llm'];

/** Non-enumerable marker so a re-install never double-wraps the same adapter. */
const SHIM = Symbol('effort-shim');

/** Adapter members the facade forwards verbatim (prepareCall/resolveModel handled inline). */
const FORWARDED = [
  'providerInfo',
  'providerRetryPolicy',
  'imageRequestPricing',
  'imageRequestTarget',
  'listModels',
  'stream',
];

/**
 * Rewrite an unsupported effort to one the model declares.
 * Exported for unit testing.
 * @param {object} model model info from prepareCall (has .reasoning)
 * @param {object} options request options carrying .reasoningEffort
 * @returns {object} options with a safe effort (same object if already valid)
 */
export function fixEffort(model, options) {
  if (!options) return options;
  const effort = options.reasoningEffort;
  if (effort == null) return options; // no effort → provider default, always safe
  const reasoning = model?.reasoning;
  const efforts = Array.isArray(reasoning?.efforts) ? reasoning.efforts : [];
  const supportedIds = efforts.map((e) => e?.id).filter((id) => typeof id === 'string' && id !== '');
  if (supportedIds.includes(effort)) return options; // explicitly declared, pass through

  // Unsupported value (e.g. 'auto', or a stale pick after a model change): degrade.
  const next = { ...options };
  const def = reasoning?.defaultEffort;
  if (typeof def === 'string' && supportedIds.includes(def)) {
    next.reasoningEffort = def;
  } else if (supportedIds.includes('high')) {
    next.reasoningEffort = 'high';
  } else if (supportedIds.length > 0) {
    next.reasoningEffort = supportedIds[0];
  } else {
    // Model declares no reasoning levels at all: drop the field, let provider default.
    delete next.reasoningEffort;
  }
  return next;
}

/**
 * Build a forwarding facade over one inner adapter. The inner adapter is never
 * mutated; the facade is a fresh object placed in the registry entry.
 * @param {object} inner the adapter a route registered
 * @returns {object} facade with prepareCall→stream translating effort
 */
function wrapAdapter(inner) {
  const facade = {
    async resolveModel(provider, model, signal) {
      return inner.resolveModel.call(inner, provider, model, signal);
    },
    async prepareCall(provider, model, signal) {
      const prepared = await inner.prepareCall.call(inner, provider, model, signal);
      return {
        model: prepared.model,
        // Translate BEFORE prepared.stream runs — pi-ai validates effort inside
        // streamWithSnapshot, so the rewrite must happen ahead of that call.
        stream: (options) => prepared.stream.call(prepared, fixEffort(prepared.model, options)),
      };
    },
  };
  for (const member of FORWARDED) {
    const value = inner[member];
    if (typeof value === 'function') facade[member] = value.bind(inner);
  }
  Object.defineProperty(facade, SHIM, { value: true, enumerable: false });
  return facade;
}

/**
 * Plugin body.
 * @param {import('@deepseek-ai/cordis').Context} ctx the owning Host context.
 */
export function apply(ctx) {
  /** Route → original registration, so dispose can restore the un-wrapped adapter. */
  const installed = [];

  const install = () => {
    const llm = ctx.get('llm');
    const adapters = llm?.adapters;
    if (!adapters || typeof adapters.get !== 'function' || typeof adapters.set !== 'function') {
      ctx.logger?.warn?.('[effort-shim] llm.adapters registry not available; skipping');
      return;
    }
    // Snapshot: the loop replaces entries; a live iterator would revisit facades.
    for (const [route, registration] of [...adapters]) {
      const inner = registration?.adapter;
      if (inner == null || inner[SHIM] === true) continue;
      const facade = wrapAdapter(inner);
      try {
        adapters.set(route, { ...registration, adapter: facade });
        installed.push({ route, original: registration });
      } catch (error) {
        ctx.logger?.warn?.('[effort-shim] could not wrap adapter for route %s: %s', route, error?.message);
      }
    }
    if (installed.length > 0) {
      ctx.logger?.info?.('[effort-shim] wrapped %d adapter route(s)', installed.length);
    }
  };

  install();
  // Re-wrap any adapter registered after this bundle loads (e.g. late provider bundles).
  ctx.on('llm/adapters-updated', install);

  // Restore originals on unload so a profile edit / HMR swap does not leak facades.
  // `ctx.effect` registers the returned thunk as the scope teardown (the cordis
  // scope does not expose `dispose` as a direct property under its proxy).
  ctx.effect(() => () => {
    const llm = ctx.get('llm');
    const adapters = llm?.adapters;
    if (!adapters) return;
    for (const { route, original } of installed.splice(0)) {
      try {
        adapters.set(route, original);
      } catch {
        /* best-effort rollback */
      }
    }
  }, 'effort-shim: restore adapters');
}
