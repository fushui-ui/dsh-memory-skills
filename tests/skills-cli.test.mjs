import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
const root = dirname(dirname(fileURLToPath(import.meta.url)));
async function environment() {
  const base = join(root, 'tests', '.tmp', 'skills-cli-' + randomUUID());
  await mkdir(base, { recursive: true });
  return { data: join(base, 'state'), published: join(base, 'skills'), logs: [] };
}
function cli(env, command, flags = []) {
  const argv = [join(root, 'skills-cli.mjs'), command, '--data', env.data, '--root', env.published, ...flags];
  const p = spawnSync(process.execPath, argv, { cwd: root, encoding: 'utf8' });
  env.logs.push({ argv, exit: p.status, stdout: p.stdout, stderr: p.stderr });
  assert.equal(p.status, 0, p.stderr); assert.equal(p.stderr, '');
  return JSON.parse(p.stdout);
}
const scope = ['--scope', 'fixtures/scope-a.json'];
const name = 'isolated-regression-workflow';
const hash = content => createHash('sha256').update(content).digest('hex');
test('actual CLI processes require exact approval, publish an update, restore history and preserve scope', async () => {
  const env = await environment();
  const first = cli(env, 'learn', ['--input', 'fixtures/skills/task-v1.json']);
  assert.equal(first.status, 'proposed'); assert.ok(first.candidateId); assert.ok(first.approvalHash);
  assert.equal(cli(env, 'current', [...scope, '--name', name]), null);
  const wrong = cli(env, 'approve', [...scope, '--candidate', first.candidateId, '--hash', '0'.repeat(64), '--request-id', 'wrong-hash']);
  assert.notEqual(wrong.status, 'published');
  assert.equal(cli(env, 'current', [...scope, '--name', name]), null);
  const published = cli(env, 'approve', [...scope, '--candidate', first.candidateId, '--hash', first.approvalHash, '--request-id', 'approve-v1']);
  assert.equal(published.status, 'published');
  const current1 = cli(env, 'current', [...scope, '--name', name]);
  assert.equal(hash(await readFile(current1.path, 'utf8')), current1.hash);
  assert.match(current1.content, /^---\r?\nname:/);
  assert.equal(cli(env, 'current', ['--scope', 'fixtures/scope-b.json', '--name', name]), null);
  assert.equal(cli(env, 'learn', ['--input', 'fixtures/skills/task-v1.json']).status, 'replayed');
  const second = cli(env, 'learn', ['--input', 'fixtures/skills/task-v2.json']);
  assert.equal(second.status, 'proposed');
  assert.equal(second.baseHash, current1.hash);
  cli(env, 'approve', [...scope, '--candidate', second.candidateId, '--hash', second.approvalHash, '--request-id', 'approve-v2']);
  const current2 = cli(env, 'current', [...scope, '--name', name]);
  assert.notEqual(current2.hash, current1.hash);
  const restored = cli(env, 'restore', [...scope, '--name', name, '--version', current1.version, '--expected-hash', current2.hash, '--request-id', 'restore-v1']);
  assert.equal(restored.status, 'published');
  const current3 = cli(env, 'current', [...scope, '--name', name]);
  assert.equal(current3.hash, current1.hash); assert.notEqual(current3.version, current1.version);
  const again = cli(env, 'restore', [...scope, '--name', name, '--version', current2.version, '--expected-hash', current3.hash, '--request-id', 'undo-restore']);
  assert.equal(again.status, 'published');
  assert.equal(cli(env, 'current', [...scope, '--name', name]).hash, current2.hash);
  assert.equal(cli(env, 'history', [...scope, '--name', name]).length, 4);
});
test('CLI failed task creates no candidate and a missing explicit approval hash is refused', async () => {
  const env = await environment();
  assert.equal(cli(env, 'learn', ['--input', 'fixtures/skills/task-failed.json']).status, 'rejected');
  assert.equal(cli(env, 'candidates', scope).length, 0);
  const p = spawnSync(process.execPath, [join(root, 'skills-cli.mjs'), 'approve', '--data', env.data, '--root', env.published, ...scope, '--candidate', 'anything', '--request-id', 'x'], { cwd: root, encoding: 'utf8' });
  assert.equal(p.status, 1); assert.equal(p.stderr.trim(), 'EXACT_APPROVAL_REQUIRED');
});
