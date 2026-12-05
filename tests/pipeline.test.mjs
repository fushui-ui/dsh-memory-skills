import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JsonFileStore } from '../src/storage.mjs';
import { MemoryDomain } from '../src/memory.mjs';
import { MemoryPipeline } from '../src/pipeline.mjs';
import { MockExtractor } from '../src/mock-extractor.mjs';

const tempRoot = join(dirname(fileURLToPath(import.meta.url)), '.tmp');
const scope = { userId: 'u-pipeline', profileId: 'p-pipeline', agentId: 'a-pipeline', projectId: 'canonical:/project/alpha' };
let seq = 0;
function ev(text = '记住：这个项目使用 pnpm。', kind = 'user') {
  const n = ++seq;
  return { id: `pipeline-e-${n}`, taskId: `pipeline-task-${n}`, scope: { ...scope }, source: { kind, sessionId: `pipeline-s-${n}`, seq: n }, text };
}
async function fixture(t, options = {}) {
  await mkdir(tempRoot, { recursive: true });
  const directory = await mkdtemp(join(tempRoot, 'pipeline-'));
  const store = await JsonFileStore.open(directory);
  t.after(async () => { await store.close(); });
  const domain = new MemoryDomain({ store });
  const pipeline = new MemoryPipeline({ store, domain, extractor: new MockExtractor(), ...options });
  return { directory, store, domain, pipeline };
}

test('completed task replay spends no extra calls, and changed payload with the same task ID is rejected', async (t) => {
  const { store, domain, pipeline } = await fixture(t);
  const evidence = ev();
  assert.equal((await pipeline.ingest(evidence)).status, 'completed');
  const firstBudget = (await store.read()).budget.calls;
  assert.equal((await pipeline.ingest(evidence)).status, 'replayed');
  assert.equal((await store.read()).budget.calls, firstBudget);
  const altered = { ...evidence, text: '记住：这个项目使用 npm。' };
  assert.equal((await pipeline.ingest(altered)).status, 'rejected');
  assert.equal((await store.read()).budget.calls, firstBudget);
  assert.equal((await domain.recall(scope))[0].value, 'pnpm');
});

test('a new file-store/domain/pipeline instance recalls existing facts and persisted jobs', async (t) => {
  const { directory, store, pipeline } = await fixture(t);
  const evidence = ev();
  await pipeline.ingest(evidence);
  const priorBudget = (await store.read()).budget.calls;
  await store.close();
  const reopened = await JsonFileStore.open(directory);
  t.after(() => reopened.close());
  const nextDomain = new MemoryDomain({ store: reopened });
  const nextPipeline = new MemoryPipeline({ store: reopened, domain: nextDomain, extractor: new MockExtractor() });
  assert.equal((await nextDomain.recall(scope))[0].value, 'pnpm');
  assert.equal((await nextPipeline.ingest(evidence)).status, 'replayed');
  assert.equal((await reopened.read()).budget.calls, priorBudget);
});

test('failed extractor attempts and retries consume a durable budget before eventual success', async (t) => {
  let calls = 0;
  const delegate = new MockExtractor();
  const extractor = { async extract(evidence, context) { if (++calls === 1) throw new Error('synthetic transient failure'); return delegate.extract(evidence, context); } };
  const { directory, store, domain, pipeline } = await fixture(t, { extractor, maxAttempts: 2 });
  const result = await pipeline.ingest(ev());
  assert.equal(result.status, 'completed');
  assert.equal(calls, 2);
  assert.equal((await store.read()).budget.calls, 2);
  assert.equal((await store.read()).budget.history.length, 2);
  assert.equal((await domain.recall(scope))[0].value, 'pnpm');
  await store.close();
  const reopened = await JsonFileStore.open(directory);
  t.after(() => reopened.close());
  assert.equal((await reopened.read()).budget.calls, 2);
});

test('call budget exhaustion stops retry without refunding a failed attempt', async (t) => {
  let calls = 0;
  const extractor = { async extract() { calls++; throw new Error('synthetic outage'); } };
  const { store, domain, pipeline } = await fixture(t, { extractor, maxCalls: 1, maxAttempts: 2 });
  const result = await pipeline.ingest(ev());
  assert.equal(result.status, 'budget_exhausted');
  assert.equal(calls, 1);
  assert.equal((await store.read()).budget.calls, 1);
  assert.deepEqual(await domain.recall(scope), []);
});

test('UTF8 input-byte budget is enforced using bytes rather than JavaScript character count', async (t) => {
  const first = ev();
  const bytes = Buffer.byteLength(first.text, 'utf8');
  const { store, pipeline } = await fixture(t, { maxInputBytes: bytes });
  assert.equal((await pipeline.ingest(first)).status, 'completed');
  assert.equal((await store.read()).budget.inputBytes, bytes);
  assert.equal((await pipeline.ingest(ev())).status, 'budget_exhausted');
  assert.equal((await store.read()).budget.inputBytes, bytes);
});

test('rejected non-owner or sensitive evidence never reaches the extractor or creates a job', async (t) => {
  let calls = 0;
  const extractor = { async extract() { calls++; return []; } };
  const { store, pipeline } = await fixture(t, { extractor });
  for (const kind of ['external', 'recall', 'assistant']) {
    assert.equal((await pipeline.ingest(ev('记住：这个项目使用 pnpm。', kind))).status, 'rejected');
  }
  const secret = `sk-${'C'.repeat(40)}`;
  assert.equal((await pipeline.ingest(ev(`记住：API_KEY=${secret}`))).status, 'rejected');
  const state = await store.read();
  assert.equal(calls, 0);
  assert.equal(state.budget.calls, 0);
  assert.equal(Object.keys(state.jobs).length, 0);
  assert.equal(JSON.stringify(state).includes(secret), false);
});

test('an arbitrary injected extractor cannot bypass source grounding or force auto eligibility', async (t) => {
  const extractor = { async extract() { return [{ kind: 'project', key: 'project.packageManager', value: 'yarn', action: 'remember' }]; } };
  const { store, domain, pipeline } = await fixture(t, { extractor });
  const result = await pipeline.ingest(ev());
  assert.ok(['completed', 'rejected'].includes(result.status));
  assert.deepEqual(await domain.recall(scope), []);
  assert.equal(Object.keys((await store.read()).proposals).length, 0);
});

test('concurrent ingest cannot overspend the persistent call budget or duplicate a fact', async (t) => {
  const { store, domain, pipeline } = await fixture(t, { maxCalls: 5 });
  const results = await Promise.all(Array.from({ length: 10 }, () => pipeline.ingest(ev())));
  assert.equal(results.filter(result => result.status === 'completed').length, 5);
  assert.equal(results.filter(result => result.status === 'budget_exhausted').length, 5);
  assert.equal((await store.read()).budget.calls, 5);
  assert.equal((await domain.recall(scope)).length, 1);
});

test('full evidence and injected exception secrets are absent from durable jobs, budgets and result codes', async (t) => {
  const secret = `sk-${'D'.repeat(40)}`;
  const extractor = { async extract() { throw new Error(`provider failure ${secret}`); } };
  const { directory, store, pipeline } = await fixture(t, { extractor, maxAttempts: 2 });
  const evidence = ev();
  const result = await pipeline.ingest(evidence);
  assert.equal(result.status, 'failed');
  assert.equal((await store.read()).budget.calls, 2);
  const state = JSON.stringify(await store.read());
  assert.equal(state.includes(evidence.text), false);
  assert.equal(state.includes(secret), false);
  assert.equal(JSON.stringify(result).includes(secret), false);
  // Inspect the real persisted JSON, not only a returned in-memory snapshot.
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const bytes = await readFile(join(directory, entry.name), 'utf8');
    assert.equal(bytes.includes(evidence.text), false);
    assert.equal(bytes.includes(secret), false);
  }
});

test('partial domain submission failure is content-free and matching resubmission safely replays committed effects', async (t) => {
  const { store, domain } = await fixture(t);
  let applyCalls = 0;
  const wrappedDomain = {
    async apply(...args) {
      if (++applyCalls === 2) throw new Error('synthetic domain submission interruption');
      return domain.apply(...args);
    },
  };
  const extractor = { async extract() {
    return [
      { kind: 'project', key: 'project.packageManager', value: 'pnpm', action: 'remember' },
      { kind: 'project', key: 'project.packageManager', value: 'pnpm', action: 'remember' },
    ];
  } };
  const pipeline = new MemoryPipeline({ store, domain: wrappedDomain, extractor, maxAttempts: 2 });
  const evidence = ev();
  const interrupted = await pipeline.ingest(evidence);
  assert.equal(interrupted.status, 'failed');
  assert.equal((await store.read()).budget.calls, 1);
  assert.equal((await domain.recall(scope)).length, 1, 'the first operation was durably committed');
  const resumed = await pipeline.ingest(evidence);
  assert.equal(resumed.status, 'completed');
  assert.equal((await store.read()).budget.calls, 2);
  assert.equal((await domain.recall(scope)).length, 1);
  assert.equal(Object.keys((await store.read()).facts).length, 1);
});

test('forget after pipeline learning prevents completed-job replay and a new task from restoring plaintext', async (t) => {
  const { directory, store, domain, pipeline } = await fixture(t);
  const original = ev();
  await pipeline.ingest(original);
  assert.equal((await pipeline.ingest(ev('忘记这个项目的包管理器偏好。'))).status, 'completed');
  assert.deepEqual(await domain.recall(scope), []);
  assert.equal((await pipeline.ingest(original)).status, 'replayed');
  await pipeline.ingest(ev());
  assert.deepEqual(await domain.recall(scope), []);
  assert.equal(JSON.stringify(await store.read()).includes('pnpm'), false);
  assert.equal((await readFile(join(directory, 'memory-state.json'), 'utf8')).includes('pnpm'), false);
});

test('a late in-flight extraction cannot publish a fact after a direct owner forget has committed', async (t) => {
  let markStarted;
  let release;
  const started = new Promise(resolve => { markStarted = resolve; });
  const delayed = new Promise(resolve => { release = resolve; });
  const extractor = { async extract() { markStarted(); return delayed; } };
  const { store, domain, pipeline } = await fixture(t, { extractor });
  const pending = pipeline.ingest(ev());
  await started;
  const forgot = await domain.apply(
    { kind: 'project', key: 'project.packageManager', action: 'forget' },
    ev('忘记这个项目的包管理器偏好。'), 'op-forget-before-late-extraction',
  );
  assert.equal(forgot.status, 'forgotten');
  release([{ kind: 'project', key: 'project.packageManager', value: 'pnpm', action: 'remember' }]);
  const result = await pending;
  assert.equal(result.status, 'completed');
  assert.ok(result.results.every(item => ['suppressed', 'rejected'].includes(item.status)));
  assert.deepEqual(await domain.recall(scope), []);
  assert.equal(JSON.stringify(await store.read()).includes('pnpm'), false);
});
