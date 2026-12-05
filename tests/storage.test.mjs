import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { JsonFileStore } from '../src/storage.mjs';
const root = dirname(dirname(fileURLToPath(import.meta.url)));
async function fresh() { const p = join(root, 'tests', '.tmp', 'storage-' + randomUUID()); await mkdir(p, { recursive: true }); return p; }

test('file store serializes independent async transforms and detaches reads/results', async () => {
  const dir = await fresh(); const s = await JsonFileStore.open(dir);
  try {
    await Promise.all(Array.from({ length: 30 }, () => s.transaction(async st => { await Promise.resolve(); st.budget.calls++; })));
    assert.equal((await s.read()).budget.calls, 30);
    const value = await s.read(); value.budget.calls = 999;
    assert.equal((await s.read()).budget.calls, 30);
  } finally { await s.close(); }
});
test('transform failure cannot publish state and later transactions still work', async () => {
  const dir = await fresh(); const s = await JsonFileStore.open(dir);
  try {
    await assert.rejects(s.transaction(st => { st.budget.calls = 99; throw new Error('synthetic'); }));
    assert.equal((await s.read()).budget.calls, 0);
    await s.transaction(st => { st.budget.calls = 1; }); assert.equal((await s.read()).budget.calls, 1);
  } finally { await s.close(); }
});
test('state-size failure preserves the pristine durable file bytes', async () => {
  const dir = await fresh(); const s = await JsonFileStore.open(dir, { maxStateBytes: 512 });
  try {
    await s.transaction(st => { st.budget.calls = 1; });
    const before = await readFile(join(dir, 'memory-state.json'));
    await assert.rejects(s.transaction(st => { st.facts.tooLarge = 'x'.repeat(2048); }), /STATE_SIZE_LIMIT/);
    const after = await readFile(join(dir, 'memory-state.json'));
    assert.deepEqual(createHash('sha256').update(after).digest(), createHash('sha256').update(before).digest());
    assert.equal((await s.read()).facts.tooLarge, undefined);
  } finally { await s.close(); }
});
test('second file-store owner is refused; close permits a cold new owner', async () => {
  const dir = await fresh(); const s = await JsonFileStore.open(dir);
  await assert.rejects(JsonFileStore.open(dir), /STORE_LOCKED/); await s.close();
  const other = await JsonFileStore.open(dir); await other.close();
});
test('corrupt state fails closed without resetting or overwriting it', async () => {
  const dir = await fresh(); const file = join(dir, 'memory-state.json');
  await writeFile(file, '{synthetic-invalid-json');
  await assert.rejects(JsonFileStore.open(dir)); assert.equal(await readFile(file, 'utf8'), '{synthetic-invalid-json');
});
function cli(dir, command, flags) {
  const p = spawnSync(process.execPath, [join(root, 'cli.mjs'), command, '--data', dir, ...flags], { cwd: root, encoding: 'utf8' });
  assert.equal(p.status, 0, p.stderr); assert.equal(p.stderr, ''); return JSON.parse(p.stdout);
}
test('separate actual Node CLI processes retain, correct, forget and replay the same synthetic input', async () => {
  const dir = await fresh(); const scope = ['--scope', 'fixtures/scope-a.json'];
  assert.equal(cli(dir, 'ingest', ['--input', 'fixtures/project-pnpm.json']).results[0].status, 'created');
  assert.equal(cli(dir, 'recall', scope)[0].value, 'pnpm');
  assert.equal(cli(dir, 'ingest', ['--input', 'fixtures/project-npm.json']).results[0].status, 'corrected');
  assert.deepEqual(cli(dir, 'recall', scope).map(x => x.value), ['npm']);
  assert.equal(cli(dir, 'ingest', ['--input', 'fixtures/forget-project.json']).results[0].status, 'forgotten');
  assert.deepEqual(cli(dir, 'recall', scope), []);
  assert.equal(cli(dir, 'ingest', ['--input', 'fixtures/project-pnpm.json']).status, 'replayed');
  assert.deepEqual(cli(dir, 'recall', scope), []);
});
test('CLI refuses data writes outside the isolated development root', async () => {
  const p = spawnSync(process.execPath, [join(root, 'cli.mjs'), 'status', '--data', '..'], { cwd: root, encoding: 'utf8' });
  assert.equal(p.status, 1); assert.equal(p.stderr.trim(), 'DATA_PATH_OUTSIDE_DEV_ROOT');
});

test('retained transaction references cannot diverge durable and in-memory publication', async () => {
  const dir = await fresh(); const s = await JsonFileStore.open(dir);
  try {
    const result = await s.transaction(st => {
      st.budget.calls = 1; const output = { count: 1 };
      setImmediate(() => { st.budget.calls = 999; output.count = 999; });
      return output;
    });
    assert.equal(result.count, 1);
    assert.equal((await s.read()).budget.calls, 1);
    assert.equal(JSON.parse(await readFile(join(dir, 'memory-state.json'), 'utf8')).budget.calls, 1);
  } finally { await s.close(); }
});
