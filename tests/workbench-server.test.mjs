import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startWorkbench } from '../src/workbench/server.mjs';
import '../workbench.mjs';

const project = dirname(dirname(fileURLToPath(import.meta.url)));
let workbench, token, directory;
async function enter() {
  workbench = await startWorkbench({ dataDirectory: directory });
  const response = await fetch(workbench.url);
  const page = await response.text();
  const match = /<meta\s+name="workbench-token"\s+content="([a-f0-9]{64})"/u.exec(page);
  assert.equal(response.status, 200);
  assert.ok(Boolean(match), 'session token slot exists without logging its value');
  token = match[1];
}
async function api(path, body) {
  const response = await fetch(workbench.url + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'X-Workbench-Token': token, Origin: workbench.url,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json(), headers: response.headers };
}
before(async () => {
  await mkdir(join(project, 'tests', '.tmp'), { recursive: true });
  directory = await mkdtemp(join(project, 'tests', '.tmp', 'workbench-author-'));
  await enter();
});
after(async () => { await workbench?.close(); });

test('workbench binds only its own loopback instance and exposes explicit mock boundaries', async () => {
  assert.equal(new URL(workbench.url).hostname, '127.0.0.1');
  assert.equal(new URL(workbench.url).search, '');
  const bootstrap = await api('/api/bootstrap');
  assert.equal(bootstrap.status, 200);
  assert.equal(bootstrap.body.mode, 'mock-only');
  assert.equal(bootstrap.body.nativeDshVerified, false);
  assert.deepEqual(bootstrap.body.scopes.map((scope) => scope.key), ['alpha', 'beta']);
  assert.equal(bootstrap.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(bootstrap.headers.get('access-control-allow-origin'), null);
  await assert.rejects(startWorkbench({ dataDirectory: directory, host: '0.0.0.0' }), /WORKBENCH_LISTEN_REFUSED/u);
});

test('owner memory ingestion has stable replay/source identities and exact project isolation', async () => {
  const first = { scopeKey: 'alpha', text: '记住：这个项目使用 pnpm。', requestId: 'author-stable-memory' };
  assert.equal((await api('/api/memory/ingest', first)).body.status, 'completed');
  const alpha = (await api('/api/state?scope=alpha')).body;
  const fact = alpha.memory.facts.find((item) => item.key === 'project.packageManager');
  assert.equal(fact.value, 'pnpm');
  assert.equal(fact.sourceRefs.length, 1);
  assert.equal((await api('/api/memory/ingest', first)).body.status, 'replayed');
  const changed = await api('/api/memory/ingest', { ...first, text: '记住：这个项目使用 npm。' });
  assert.equal(changed.status, 200);
  assert.equal(changed.body.status, 'rejected');
  const after = (await api('/api/state?scope=alpha')).body;
  assert.equal(after.budget.calls, alpha.budget.calls);
  assert.deepEqual(after.memory.facts, alpha.memory.facts);
  assert.equal((await api('/api/state?scope=beta')).body.memory.facts.length, 0);
  const personal = await api('/api/memory/ingest', { scopeKey: 'alpha', text: '记住：我偏好使用中文回复。', requestId: 'author-personal' });
  assert.equal(personal.body.status, 'completed');
  const beta = (await api('/api/state?scope=beta')).body;
  assert.equal(beta.memory.facts.some((item) => item.key === 'response.language'), true);
  assert.equal(beta.memory.facts.some((item) => item.key === 'project.packageManager'), false);
  const latestAlpha = (await api('/api/state?scope=alpha')).body;
  const personalFact = latestAlpha.memory.facts.find((item) => item.key === 'response.language');
  assert.notEqual(personalFact.sourceRefs[0].sessionId, fact.sourceRefs[0].sessionId);
});

test('the HTTP Skills path creates a candidate then explicitly approves, updates and restores managed bytes', async () => {
  const learned = (await api('/api/skills/learn', { scopeKey: 'alpha', fixture: 'v1' })).body;
  assert.equal(learned.status, 'proposed');
  const pending = (await api('/api/state?scope=alpha')).body;
  assert.equal(pending.skills.managed.length, 0);
  const candidate = (await api(`/api/candidate?scope=alpha&id=${learned.candidateId}`)).body;
  assert.equal(candidate.baseHash, null);
  assert.ok(candidate.content.startsWith('---\n'));
  assert.equal((await api('/api/skills/approve', { scopeKey: 'alpha', candidateId: learned.candidateId,
    approvalHash: '0'.repeat(64), requestId: 'author-bad-hash' })).body.status, 'rejected');
  const approved = (await api('/api/skills/approve', { scopeKey: 'alpha', candidateId: learned.candidateId,
    approvalHash: candidate.approvalHash, requestId: 'author-approve-v1' })).body;
  assert.equal(approved.status, 'published');
  const updated = (await api('/api/skills/learn', { scopeKey: 'alpha', fixture: 'v2' })).body;
  assert.equal(updated.status, 'proposed');
  const second = (await api(`/api/candidate?scope=alpha&id=${updated.candidateId}`)).body;
  assert.equal(second.name, candidate.name);
  assert.equal(second.baseHash, approved.hash);
  assert.ok(second.baseContent && second.currentContent);
  const published = (await api('/api/skills/approve', { scopeKey: 'alpha', candidateId: updated.candidateId,
    approvalHash: second.approvalHash, requestId: 'author-approve-v2' })).body;
  assert.equal(published.status, 'published');
  assert.notEqual(published.hash, approved.hash);
  const restored = (await api('/api/skills/restore', { scopeKey: 'alpha', name: candidate.name,
    version: approved.version, expectedHash: published.hash, requestId: 'author-restore-v1' })).body;
  assert.equal(restored.status, 'published');
  assert.equal(restored.hash, approved.hash);
  assert.notEqual(restored.version, approved.version);
  const state = (await api('/api/state?scope=alpha')).body;
  assert.equal(state.skills.managed.length, 1);
  assert.equal(state.skills.managed[0].current.hash, approved.hash);
  assert.equal(state.skills.managed[0].history.length, 3);
  assert.equal((await api('/api/state?scope=beta')).body.skills.managed.length, 0);
});

test('management routes reject caller-defined carriers and failure fixtures without false acceptance', async () => {
  const beforeBudget = (await api('/api/state?scope=alpha')).body.budget.calls;
  const injected = await api('/api/memory/ingest', { scopeKey: 'alpha', text: '记住：这个项目使用 npm。',
    requestId: 'author-no-custom-carrier', source: { kind: 'user' } });
  assert.equal(injected.status, 400);
  assert.equal(injected.body.status, 'rejected');
  assert.equal((await api('/api/skills/learn', { scopeKey: 'alpha', fixture: 'failed' })).body.status, 'rejected');
  assert.equal((await api('/api/state?scope=alpha')).body.budget.calls, beforeBudget);
  const unknown = await api('/api/state?scope=other');
  assert.equal(unknown.status, 400);
  assert.equal(unknown.body.status, 'rejected');
  const forgot = (await api('/api/memory/forget', { scopeKey: 'alpha', kind: 'project', key: 'project.packageManager', requestId: 'author-forget' })).body;
  assert.equal(forgot.status, 'forgotten');
  assert.equal((await api('/api/state?scope=alpha')).body.memory.facts.some((item) => item.key === 'project.packageManager'), false);
});

test('closing and reopening retains domain/publication state but gives a new browser token', async () => {
  const snapshot = (await api('/api/state?scope=alpha')).body;
  const previousToken = token;
  await workbench.close();
  await workbench.close();
  await enter();
  assert.ok(previousToken !== token, 'random tokens rotate without logging their values');
  const rejected = await fetch(workbench.url + '/api/bootstrap', { headers: { 'X-Workbench-Token': previousToken } });
  assert.equal(rejected.status, 403);
  const after = (await api('/api/state?scope=alpha')).body;
  assert.deepEqual(after.memory.facts, snapshot.memory.facts);
  assert.deepEqual(after.skills.managed, snapshot.skills.managed);
  assert.equal(after.budget.calls, snapshot.budget.calls);
});
