import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryDomain } from '../src/memory.mjs';

// A separate test double implements only the frozen transaction boundary.
// Passing these tests does not establish a real DSH Loader composition.
class MemoryStore {
  #state = { schemaVersion: 1, facts: {}, proposals: {}, operations: {}, jobs: {}, budget: { calls: 0, inputBytes: 0, history: [] } };
  #tail = Promise.resolve();
  async read() { await this.#tail; return structuredClone(this.#state); }
  transaction(fn) {
    const operation = this.#tail.then(async () => {
      const next = structuredClone(this.#state);
      const result = await fn(next);
      this.#state = structuredClone(next);
      return structuredClone(result);
    });
    this.#tail = operation.then(() => undefined, () => undefined);
    return operation;
  }
}

const A = Object.freeze({ userId: 'user-1', profileId: 'profile-1', agentId: 'agent-1', projectId: 'project:/C:/alpha' });
const B = Object.freeze({ ...A, projectId: 'project:/D:/alpha' });
let sequence = 0;
function evidence(text, scope = A) {
  const n = ++sequence;
  return { id: `evidence-${n}`, taskId: `task-${n}`, scope: { ...scope }, source: { kind: 'user', sessionId: `session-${n}`, seq: n }, text };
}
function packageCandidate(value = 'pnpm', action = 'remember') {
  return { kind: 'project', key: 'project.packageManager', value, action };
}
function fixture(mode = 'auto') {
  const store = new MemoryStore();
  return { store, domain: new MemoryDomain({ store, mode, clock: () => 1_800_000_000_000 }) };
}

test('a directly expressed project preference becomes a recalled fact with source references', async () => {
  const { store, domain } = fixture();
  const ev = evidence('记住：这个项目使用 pnpm。');
  const result = await domain.apply(packageCandidate(), ev, 'op-create');
  assert.equal(result.status, 'created');
  const recalled = await domain.recall(A);
  assert.equal(recalled.length, 1);
  assert.equal(recalled[0].value, 'pnpm');
  assert.equal(recalled[0].key, 'project.packageManager');
  assert.equal(recalled[0].kind, 'project');
  assert.ok(Array.isArray(recalled[0].sourceRefs) && recalled[0].sourceRefs.length > 0);
  assert.equal(JSON.stringify(await store.read()).includes(ev.text), false, 'the full evidence transcript must not be stored');
});

test('duplicate statements and simultaneous first creation do not create additional active facts', async () => {
  const { store, domain } = fixture();
  const results = await Promise.all(Array.from({ length: 20 }, (_, n) => domain.apply(
    packageCandidate(), evidence('记住：这个项目使用 pnpm。'), `op-concurrent-${n}`,
  )));
  assert.equal(results.filter(result => result.status === 'created').length, 1);
  assert.equal(results.filter(result => result.status === 'deduplicated').length, 19);
  assert.equal((await domain.recall(A)).length, 1);
  assert.equal(Object.keys((await store.read()).facts).length, 1);
});

test('an explicit correction supersedes the old revision and publishes only the new value', async () => {
  const { store, domain } = fixture();
  await domain.apply(packageCandidate(), evidence('记住：这个项目使用 pnpm。'), 'op-old');
  const before = (await domain.recall(A))[0];
  const result = await domain.apply(packageCandidate('npm', 'correct'), evidence('更正：这个项目改用 npm。'), 'op-correction');
  assert.equal(result.status, 'corrected');
  const after = await domain.recall(A);
  assert.equal(after.length, 1);
  assert.equal(after[0].value, 'npm');
  assert.notEqual(after[0].revision, before.revision);
  const facts = Object.values((await store.read()).facts);
  assert.equal(facts.length, 1, 'the correction must use one fact aggregate');
  assert.equal(facts[0].revisions.filter(item => item.status === 'active').length, 1);
  assert.equal(facts[0].revisions.filter(item => item.status === 'superseded').length, 1);
});

test('forget removes revision plaintext, prevents new-task re-extraction, and leaves no recalled value', async () => {
  const { store, domain } = fixture();
  await domain.apply(packageCandidate(), evidence('记住：这个项目使用 pnpm。'), 'op-learn');
  await domain.apply(packageCandidate('npm', 'correct'), evidence('更正：这个项目改用 npm。'), 'op-revise');
  const forgotten = await domain.apply(
    { kind: 'project', key: 'project.packageManager', action: 'forget' },
    evidence('忘记这个项目的包管理器偏好。'), 'op-forget',
  );
  assert.equal(forgotten.status, 'forgotten');
  assert.deepEqual(await domain.recall(A), []);
  const disk = JSON.stringify(await store.read());
  assert.equal(disk.includes('pnpm'), false);
  assert.equal(disk.includes('npm'), false);
  const replay = await domain.apply(packageCandidate(), evidence('记住：这个项目使用 pnpm。'), 'op-new-task-old-data');
  assert.ok(['suppressed', 'rejected'].includes(replay.status));
  assert.deepEqual(await domain.recall(A), []);
});

test('personal sharing crosses only project identity; project facts and other principals stay isolated', async () => {
  const { domain } = fixture();
  await domain.apply(packageCandidate(), evidence('记住：这个项目使用 pnpm。'), 'op-project');
  await domain.apply(
    { kind: 'personal', key: 'response.language', value: '中文', action: 'remember' },
    evidence('记住：我偏好使用中文回复。'), 'op-personal',
  );
  const sameProject = await domain.recall(A);
  assert.equal(sameProject.length, 2);
  const otherProject = await domain.recall(B);
  assert.equal(otherProject.length, 1);
  assert.equal(otherProject[0].key, 'response.language');
  assert.equal(otherProject[0].value, '中文');
  for (const field of ['userId', 'profileId', 'agentId']) {
    assert.deepEqual(await domain.recall({ ...A, [field]: `different-${field}` }), [], `${field} must not be shared`);
  }
});

test('a conflicting remember is not treated as an explicit correction or asserted automatically', async () => {
  const { domain } = fixture();
  await domain.apply(packageCandidate(), evidence('记住：这个项目使用 pnpm。'), 'op-initial');
  const result = await domain.apply(packageCandidate('npm'), evidence('记住：这个项目使用 npm。'), 'op-conflict');
  assert.equal(result.status, 'conflict');
  assert.deepEqual(await domain.recall(A), [], 'an unresolved conflict must suppress automatic assertion');
});

test('repeating the old value cannot clear a conflict, but an explicit correction resolves it', async () => {
  const { store, domain } = fixture();
  await domain.apply(packageCandidate(), evidence('记住：这个项目使用 pnpm。'), 'op-conflict-old');
  await domain.apply(packageCandidate('npm'), evidence('记住：这个项目使用 npm。'), 'op-conflict-new');
  await domain.apply(packageCandidate(), evidence('记住：这个项目使用 pnpm。'), 'op-repeat-old');
  assert.deepEqual(await domain.recall(A), []);
  const resolution = await domain.apply(packageCandidate('yarn', 'correct'), evidence('更正：这个项目改用 yarn。'), 'op-resolve-conflict');
  assert.equal(resolution.status, 'corrected');
  assert.equal((await domain.recall(A))[0].value, 'yarn');
  const aggregate = Object.values((await store.read()).facts)[0];
  assert.equal(aggregate.revisions.filter(item => item.status === 'active').length, 1);
  assert.equal(aggregate.revisions.filter(item => item.status === 'superseded').length, 1);
});

test('human approval can resolve a conflict with exactly one active revision', async () => {
  const { store, domain } = fixture();
  await domain.apply(packageCandidate(), evidence('记住：这个项目使用 pnpm。'), 'op-approval-old');
  const conflict = await domain.apply(packageCandidate('npm'), evidence('记住：这个项目使用 npm。'), 'op-approval-conflict');
  assert.equal(conflict.status, 'conflict');
  const approval = await domain.approve(conflict.proposalId, A);
  assert.equal(approval.status, 'corrected');
  assert.equal((await domain.recall(A))[0].value, 'npm');
  const aggregate = Object.values((await store.read()).facts)[0];
  assert.equal(aggregate.revisions.filter(item => item.status === 'active').length, 1);
  assert.equal(aggregate.revisions.filter(item => item.status === 'superseded').length, 1);
});

test('unsupported durable facts are proposals and approval enforces the supplied namespace and base revision', async () => {
  const { domain } = fixture();
  const make = (value) => ({ kind: 'personal', key: 'work.time', value, action: 'remember', quote: `我的工作时间偏好是${value}` });
  const morning = await domain.apply(make('上午'), evidence('记住：我的工作时间偏好是上午。'), 'op-morning');
  const evening = await domain.apply(make('下午'), evidence('记住：我的工作时间偏好是下午。'), 'op-evening');
  assert.equal(morning.status, 'proposed');
  assert.equal(evening.status, 'proposed');
  assert.deepEqual(await domain.recall(A), []);
  assert.equal((await domain.listProposals(A)).length, 2);
  assert.deepEqual(await domain.listProposals({ ...A, userId: 'another-user' }), []);
  const unauthorized = await domain.approve(morning.proposalId, { ...A, agentId: 'another-agent' });
  assert.ok(['rejected', 'suppressed'].includes(unauthorized.status));
  assert.deepEqual(await domain.recall(A), []);
  await domain.approve(morning.proposalId, A);
  assert.equal((await domain.recall(A))[0].value, '上午');
  const stale = await domain.approve(evening.proposalId, A);
  assert.ok(['rejected', 'suppressed', 'conflict'].includes(stale.status));
  assert.equal((await domain.recall(A))[0].value, '上午', 'a stale proposal must not overwrite an approved revision');
});

test('forget invalidates an existing pending proposal; an old approval cannot resurrect it', async () => {
  const { store, domain } = fixture('propose');
  const pending = await domain.apply(packageCandidate(), evidence('记住：这个项目使用 pnpm。'), 'op-propose');
  assert.equal(pending.status, 'proposed');
  const forgot = await domain.apply(
    { kind: 'project', key: 'project.packageManager', action: 'forget' },
    evidence('忘记这个项目的包管理器偏好。'), 'op-forget-pending',
  );
  assert.equal(forgot.status, 'forgotten');
  const approved = await domain.approve(pending.proposalId, A);
  assert.ok(['rejected', 'suppressed'].includes(approved.status));
  assert.deepEqual(await domain.recall(A), []);
  assert.equal(JSON.stringify(await store.read()).includes('pnpm'), false);
});

test('replaying the same operation does not duplicate its successful effect', async () => {
  const { domain } = fixture();
  const ev = evidence('记住：这个项目使用 pnpm。');
  await domain.apply(packageCandidate(), ev, 'op-stable');
  const second = await domain.apply(packageCandidate(), ev, 'op-stable');
  assert.equal(second.status, 'replayed');
  assert.equal((await domain.recall(A)).length, 1);
});

test('trusted manual deletion forgets an approved unsupported fact and invalidates every pending revision', async () => {
  const { store, domain } = fixture();
  const claim = value => ({ kind: 'personal', key: 'work.time', value, action: 'remember' });
  const first = await domain.apply(claim('上午'), evidence('记住：我的工作时间偏好是上午。'), 'op-manual-morning');
  await domain.approve(first.proposalId, A);
  const pending = await domain.apply(claim('下午'), evidence('记住：我的工作时间偏好是下午。'), 'op-manual-pending');
  assert.equal(pending.status, 'conflict');
  const forgotten = await domain.forgetFact({ kind: 'personal', key: 'work.time' }, B, 'manual-forget-work-time');
  assert.equal(forgotten.status, 'forgotten');
  assert.deepEqual(await domain.recall(A), []);
  assert.deepEqual(await domain.recall(B), []);
  const state = JSON.stringify(await store.read());
  assert.equal(state.includes('上午'), false);
  assert.equal(state.includes('下午'), false);
  assert.ok(['rejected', 'suppressed'].includes((await domain.approve(pending.proposalId, A)).status));
  assert.ok(['rejected', 'suppressed'].includes((await domain.apply(claim('上午'), evidence('记住：我的工作时间偏好是上午。'), 'op-after-manual-forget')).status));
  assert.equal((await domain.forgetFact({ kind: 'personal', key: 'work.time' }, B, 'manual-forget-work-time')).status, 'replayed');
  assert.equal((await domain.forgetFact({ kind: 'personal', key: 'work.other' }, B, 'manual-forget-work-time')).status, 'rejected');
});

test('manual deletion in a different principal namespace leaves the original fact intact and unsafe keys reject', async () => {
  const { domain } = fixture();
  await domain.apply(packageCandidate(), evidence('记住：这个项目使用 pnpm。'), 'op-deletion-principal');
  await domain.forgetFact({ kind: 'project', key: 'project.packageManager' }, { ...A, userId: 'another-user' }, 'manual-wrong-principal');
  assert.equal((await domain.recall(A))[0].value, 'pnpm');
  assert.equal((await domain.forgetFact({ kind: 'project', key: '__proto__' }, A, 'manual-dangerous-key')).status, 'rejected');
  assert.equal((await domain.recall(A))[0].value, 'pnpm');
});
