import test from 'node:test';
import assert from 'node:assert/strict';
import { initialHostState, validateHostState, DshDomainStore } from '../src/host/domain-store.mjs';

test('optional Skills root preserves legacy host state and rejects malformed extension', () => {
  const legacy = initialHostState();
  assert.equal(Object.hasOwn(legacy, 'skills'), false);
  assert.equal(validateHostState(legacy), legacy);
  for (const skills of [null, [], 'candidate', 1]) {
    assert.throws(() => validateHostState({ ...legacy, skills }), /HOST_INVALID_STATE/);
  }
  assert.throws(() => validateHostState({ ...legacy, skills: JSON.parse('{"__proto__":{}}') }), /HOST_UNSAFE_STATE_KEY/);
});

test('fake host Domain persists optional Skills extension without resetting Memory or shared budget', async () => {
  const records = new Map();
  const table = {
    get: key => records.get(key),
    async put(key, value) { records.set(key, structuredClone(value)); },
    async update(key, transform) { const next = transform(structuredClone(records.get(key))); records.set(key, structuredClone(next)); return next; },
  };
  const domain = { table: () => table, async close() {} };
  let store = await DshDomainStore.open({ domain });
  await store.transaction(state => { state.facts.fixture = { value: 'pnpm' }; state.budget.calls = 7; });
  await store.transaction(state => { state.skills = { candidates: {}, jobs: {}, operations: {}, workflows: {} }; });
  await store.close();
  store = await DshDomainStore.open({ domain });
  const reopened = await store.read();
  assert.equal(reopened.facts.fixture.value, 'pnpm');
  assert.equal(reopened.budget.calls, 7);
  assert.deepEqual(reopened.skills, { candidates: {}, jobs: {}, operations: {}, workflows: {} });
  await store.close();
});
