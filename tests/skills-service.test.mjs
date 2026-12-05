import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JsonFileStore } from '../src/storage.mjs';
import { SkillLearningService } from '../src/skills/service.mjs';
import { MockSkillReviewer } from '../src/skills/mock-reviewer.mjs';
import { SafeSkillPublisher } from '../src/skills/publisher.mjs';

// These fixtures assert only the trusted test carrier's labels. They do not
// certify that an arbitrary production task or model actually succeeded.
const tmpRoot = join(dirname(fileURLToPath(import.meta.url)), '.tmp');
const A = Object.freeze({ userId: 'skill-user', profileId: 'skill-profile', agentId: 'skill-agent', projectId: 'canonical:/C:/skills-one' });
const B = Object.freeze({ ...A, projectId: 'canonical:/D:/skills-one' });
let taskSeq = 0;
function task(overrides = {}) {
  const n = ++taskSeq;
  return {
    id: `verified-task-${n}`, scope: { ...A }, source: { kind: 'verified-task', sessionId: `fixture-session-${n}`, seq: n },
    status: 'succeeded', reusable: true, workflowKey: 'dependency-audit', name: 'package-audit',
    description: 'Inspect dependency declarations, compare lockfile consistency, and record verification evidence.',
    steps: [
      { id: 'inspect', instruction: 'Inspect the package manifest and identify the declared package manager.', verification: 'passed' },
      { id: 'compare', instruction: 'Compare the lockfile with the manifest and record any mismatch.', verification: 'passed' },
      { id: 'verify', instruction: 'Run the project-declared verification command and record its exit status.', verification: 'passed' },
    ], ...overrides,
  };
}
function changedTask(overrides = {}) {
  const t = task(overrides);
  t.steps[2].instruction = 'Run the project-declared verification command twice and compare the recorded exit statuses.';
  return t;
}
function copiedReview(t) {
  return { name: t.name, description: t.description, workflowKey: t.workflowKey, steps: t.steps.map(step => ({ sourceStepId: step.id, instruction: step.instruction })) };
}
async function fixture(t, options = {}) {
  await mkdir(tmpRoot, { recursive: true });
  const directory = await mkdtemp(join(tmpRoot, 'skills-service-'));
  const storeDirectory = join(directory, 'state');
  const publishDirectory = join(directory, 'published');
  const store = await JsonFileStore.open(storeDirectory);
  const publisher = await SafeSkillPublisher.open(publishDirectory);
  t.after(async () => { await publisher.close(); await store.close(); });
  const service = new SkillLearningService({ store, publisher, reviewer: new MockSkillReviewer(), ...options });
  return { directory, storeDirectory, publishDirectory, store, publisher, service };
}
async function approve(service, learned, scope = A, requestId = 'human-approval') {
  return service.approve(learned.candidateId, scope, { approvalHash: learned.approvalHash, requestId });
}

test('learning creates an inspectable candidate, never a live skill, until exact-hash local approval', async t => {
  const { store, publisher, service } = await fixture(t);
  const input = task();
  const learned = await service.learn(input);
  assert.equal(learned.status, 'proposed');
  assert.equal(await publisher.current(A, input.name), null);
  const viewed = await service.viewCandidate(learned.candidateId, A);
  assert.equal(viewed.name, input.name);
  assert.ok(viewed.content.startsWith('---\n'));
  assert.equal(viewed.contentHash, createHash('sha256').update(viewed.content).digest('hex'));
  for (const step of input.steps) assert.ok(viewed.content.includes(step.instruction));
  assert.ok(Array.isArray(viewed.sourceRefs) && viewed.sourceRefs.length > 0);
  const wrong = await service.approve(learned.candidateId, A, { approvalHash: '0'.repeat(64), requestId: 'bad-hash' });
  assert.equal(wrong.status, 'rejected');
  assert.equal(await publisher.current(A, input.name), null);
  const approved = await approve(service, learned);
  assert.ok(['published', 'replayed'].includes(approved.status));
  const current = await publisher.current(A, input.name);
  assert.equal(current.content, viewed.content);
  assert.equal((await readFile(current.path, 'utf8')), viewed.content);
  assert.equal(JSON.stringify((await store.read()).skills.jobs).includes(input.steps[0].instruction), false, 'jobs must not duplicate trusted task instructions');
});

test('completed task replay and repeated workflow content do not spend extra calls or create unbounded skills', async t => {
  const { store, publisher, service } = await fixture(t);
  const input = task();
  const first = await service.learn(input);
  const calls = (await store.read()).budget.calls;
  const replay = await service.learn(input);
  assert.equal(replay.status, 'replayed');
  assert.equal((await store.read()).budget.calls, calls);
  const sameWorkflow = await service.learn(task());
  assert.ok(['deduplicated', 'replayed'].includes(sameWorkflow.status));
  assert.equal((await service.listCandidates(A)).length, 1);
  await approve(service, first, A, 'first-publish');
  const before = await publisher.current(A, input.name);
  const again = await service.learn(task());
  assert.ok(['deduplicated', 'replayed'].includes(again.status));
  assert.equal((await publisher.history(A, input.name)).length, 1);
  assert.equal((await publisher.current(A, input.name)).hash, before.hash);
});

test('same workflow with verified improved steps proposes an update under the original managed name', async t => {
  const { publisher, service } = await fixture(t);
  const first = await service.learn(task());
  await approve(service, first, A, 'baseline-publish');
  const baseline = await publisher.current(A, 'package-audit');
  const improved = await service.learn(changedTask());
  assert.equal(improved.status, 'proposed');
  assert.equal(improved.baseHash, baseline.hash);
  const candidate = await service.viewCandidate(improved.candidateId, A);
  assert.equal(candidate.name, 'package-audit');
  assert.equal((await publisher.current(A, 'package-audit')).hash, baseline.hash, 'an update proposal must not publish itself');
  assert.equal(await publisher.current(A, 'dependency-audit-2'), null);
  await approve(service, improved, A, 'improved-publish');
  assert.equal((await publisher.history(A, 'package-audit')).length, 2);
  assert.notEqual((await publisher.current(A, 'package-audit')).hash, baseline.hash);
});

test('a repeated workflow cannot silently rename its already managed skill into another file', async t => {
  const { publisher, service } = await fixture(t);
  const first = await service.learn(task());
  await approve(service, first, A, 'managed-original-name');
  const renamed = changedTask({ name: 'renamed-audit' });
  assert.equal((await service.learn(renamed)).status, 'rejected');
  assert.equal(await publisher.current(A, 'renamed-audit'), null);
  assert.equal((await publisher.history(A, 'package-audit')).length, 1);
});

test('Skills candidates and publication use all four scope dimensions without personal-memory sharing', async t => {
  const { publisher, service } = await fixture(t);
  const learned = await service.learn(task());
  for (const other of [B, ...['userId', 'profileId', 'agentId'].map(key => ({ ...A, [key]: `different-${key}` }))]) {
    assert.deepEqual(await service.listCandidates(other), []);
    const denied = await service.approve(learned.candidateId, other, { approvalHash: learned.approvalHash, requestId: `wrong-scope-${other.projectId}-${other.agentId}` });
    assert.equal(denied.status, 'rejected');
    assert.equal(await publisher.current(other, 'package-audit'), null);
    assert.notEqual(await publisher.catalogRoot(other), await publisher.catalogRoot(A));
  }
  assert.equal(await publisher.current(A, 'package-audit'), null);
  await approve(service, learned, A, 'right-scope');
  assert.ok(await publisher.current(A, 'package-audit'));
  assert.equal(await publisher.current(B, 'package-audit'), null);
});

test('a stale update cannot overwrite a later approved revision and is marked stale', async t => {
  const { publisher, service } = await fixture(t);
  const initial = await service.learn(task());
  await approve(service, initial, A, 'stale-baseline');
  const firstUpdate = await service.learn(changedTask());
  const otherInput = changedTask();
  otherInput.steps[1].instruction = 'Compare the manifest with the lockfile and explicitly record both matches and mismatches.';
  const otherUpdate = await service.learn(otherInput);
  await approve(service, firstUpdate, A, 'first-update');
  const current = await publisher.current(A, 'package-audit');
  const stale = await approve(service, otherUpdate, A, 'stale-second-update');
  assert.equal(stale.status, 'rejected');
  assert.equal((await publisher.current(A, 'package-audit')).hash, current.hash);
  assert.ok((await service.listCandidates(A)).some(item => item.candidateId === otherUpdate.candidateId && item.status === 'stale'));
});

test('unknown live-file drift is never overwritten by a previously approved candidate', async t => {
  const { publisher, service } = await fixture(t);
  const first = await service.learn(task());
  await approve(service, first, A, 'manual-edit-baseline');
  const update = await service.learn(changedTask());
  const current = await publisher.current(A, 'package-audit');
  const edited = current.content + '\nManual operator note.\n';
  await writeFile(current.path, edited, 'utf8');
  const result = await approve(service, update, A, 'after-unexpected-edit');
  assert.ok(['rejected', 'failed'].includes(result.status));
  assert.equal(await readFile(current.path, 'utf8'), edited);
});

test('reviewer failure and retry are charged durably without resetting Memory state or budgets', async t => {
  let attempts = 0;
  const reviewer = { async review(input) { if (++attempts === 1) throw new Error('synthetic reviewer outage'); return copiedReview(input); } };
  const { store, service } = await fixture(t, { reviewer, maxAttempts: 2 });
  await store.transaction(state => { state.facts.sentinel = { preserve: true }; state.budget.calls = 3; });
  const result = await service.learn(task());
  assert.equal(result.status, 'proposed');
  const state = await store.read();
  assert.equal(attempts, 2);
  assert.equal(state.budget.calls, 5);
  assert.deepEqual(state.facts.sentinel, { preserve: true });
  assert.equal(state.budget.history.length, 2);
});

test('persistent call-budget exhaustion stops reviewer retry and publishes nothing', async t => {
  let calls = 0;
  const reviewer = { async review() { calls++; throw new Error('synthetic outage'); } };
  const { store, publisher, service } = await fixture(t, { reviewer, maxCalls: 1, maxAttempts: 2 });
  assert.equal((await service.learn(task())).status, 'budget_exhausted');
  assert.equal(calls, 1);
  assert.equal((await store.read()).budget.calls, 1);
  assert.equal(await publisher.current(A, 'package-audit'), null);
});

test('cold reopening store and publisher retains pending candidates and supports explicit approval', async t => {
  const { storeDirectory, publishDirectory, store, publisher, service } = await fixture(t);
  const learned = await service.learn(task());
  const priorCalls = (await store.read()).budget.calls;
  await publisher.close(); await store.close();
  const reopenedStore = await JsonFileStore.open(storeDirectory);
  const reopenedPublisher = await SafeSkillPublisher.open(publishDirectory);
  t.after(async () => { await reopenedPublisher.close(); await reopenedStore.close(); });
  const reopenedService = new SkillLearningService({ store: reopenedStore, publisher: reopenedPublisher, reviewer: new MockSkillReviewer() });
  assert.equal((await reopenedService.listCandidates(A)).length, 1);
  await approve(reopenedService, learned, A, 'after-reopen');
  assert.ok(await reopenedPublisher.current(A, 'package-audit'));
  assert.equal((await reopenedStore.read()).budget.calls, priorCalls);
});

test('success followed by synthetic publisher response failure is safely replayed without duplicate versions', async t => {
  const { store, publisher } = await fixture(t);
  let interrupt = true;
  const wrappedPublisher = {
    current: (...args) => publisher.current(...args), history: (...args) => publisher.history(...args),
    restore: (...args) => publisher.restore(...args), catalogRoot: (...args) => publisher.catalogRoot(...args),
    async publish(options) {
      const result = await publisher.publish(options);
      if (interrupt) { interrupt = false; throw new Error('synthetic response lost after publication'); }
      return result;
    },
  };
  const service = new SkillLearningService({ store, publisher: wrappedPublisher, reviewer: new MockSkillReviewer() });
  const learned = await service.learn(task());
  const first = await approve(service, learned, A, 'stable-recovery-request');
  assert.equal(first.status, 'failed');
  assert.ok(await publisher.current(A, 'package-audit'), 'the synthetic failure happened after the real file publication');
  const retried = await approve(service, learned, A, 'stable-recovery-request');
  assert.ok(['published', 'replayed'].includes(retried.status));
  assert.equal((await publisher.history(A, 'package-audit')).length, 1);
});

test('restoring a version publishes a new version and can itself be undone by another explicit restore', async t => {
  const { publisher, service } = await fixture(t);
  const first = await service.learn(task());
  await approve(service, first, A, 'restore-v1');
  const v1 = await publisher.current(A, 'package-audit');
  const update = await service.learn(changedTask());
  await approve(service, update, A, 'restore-v2');
  const v2 = await publisher.current(A, 'package-audit');
  const restored = await service.restore(A, 'package-audit', v1.version, { expectedHash: v2.hash, requestId: 'restore-old-version' });
  assert.ok(['published', 'replayed'].includes(restored.status));
  const v3 = await publisher.current(A, 'package-audit');
  assert.equal(v3.content, v1.content);
  assert.notEqual(v3.version, v1.version);
  assert.notEqual(v3.version, v2.version);
  assert.ok(['deduplicated', 'replayed'].includes((await service.learn(task())).status));
  const undone = await service.restore(A, 'package-audit', v2.version, { expectedHash: v3.hash, requestId: 'undo-the-restore' });
  assert.ok(['published', 'replayed'].includes(undone.status));
  assert.equal((await publisher.current(A, 'package-audit')).content, v2.content);
  assert.equal((await publisher.history(A, 'package-audit')).length, 4);
});
