import { fixEffort } from './index.js';

let pass = 0, fail = 0;
function check(name, actual, expected) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}\n        expected ${e}\n        actual   ${a}`); }
}

const modelHighOnly = { reasoning: { efforts: [{ id: 'low' }, { id: 'high' }, { id: 'max' }], defaultEffort: 'high' } };
const modelLowDefault = { reasoning: { efforts: [{ id: 'low' }, { id: 'high' }], defaultEffort: 'low' } };
const modelNoEfforts = { reasoning: { efforts: [] } };
const modelOffOnly = { reasoning: { efforts: [{ id: 'off' }] } };

console.log('fixEffort unit tests:');

// 1. no effort field → unchanged (provider default)
check('null effort passes through', fixEffort(modelHighOnly, { reasoningEffort: null }), { reasoningEffort: null });
check('undefined effort passes through', fixEffort(modelHighOnly, {}), {});

// 2. explicitly supported → unchanged
check('supported high passes through', fixEffort(modelHighOnly, { reasoningEffort: 'high' }), { reasoningEffort: 'high' });
check('supported low passes through', fixEffort(modelHighOnly, { reasoningEffort: 'low' }), { reasoningEffort: 'low' });

// 3. auto → default (high)
check('auto → defaultEffort high', fixEffort(modelHighOnly, { reasoningEffort: 'auto' }), { reasoningEffort: 'high' });

// 4. auto → default (low) when default is low
check('auto → defaultEffort low', fixEffort(modelLowDefault, { reasoningEffort: 'auto' }), { reasoningEffort: 'low' });

// 5. auto + no declared efforts → field dropped
check('auto + no efforts → drop field', fixEffort(modelNoEfforts, { reasoningEffort: 'auto' }), {});

// 6. auto + only off → off
check('auto + only off → off', fixEffort(modelOffOnly, { reasoningEffort: 'auto' }), { reasoningEffort: 'off' });

// 7. preserves other options
check('preserves sibling options', fixEffort(modelHighOnly, { reasoningEffort: 'auto', maxTokens: 100, purpose: 'agent' }), { reasoningEffort: 'high', maxTokens: 100, purpose: 'agent' });

// 8. garbage value → degrade to default
check('garbage → default high', fixEffort(modelHighOnly, { reasoningEffort: 'banana' }), { reasoningEffort: 'high' });

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
