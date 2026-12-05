import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { initialHostState, validateHostState } from '../src/host/domain-store.mjs';
import { SafeSkillPublisher } from '../src/skills/publisher.mjs';
import { renderSkillMarkdown } from '../src/skills/policy.mjs';

const parent = path.join(path.dirname(fileURLToPath(import.meta.url)), '.tmp');
const scope = { userId: 'owner', profileId: 'dev', agentId: 'assistant', projectId: 'C:\\project-one' };
const name = 'review-procedure';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const markdown = variant => renderSkillMarkdown({ name, description: 'Use for a repeatable review procedure.', workflowKey: 'review', steps: [
  { sourceStepId: 'a', instruction: 'Inspect the documented requirements.' },
  { sourceStepId: 'b', instruction: variant ?? 'Check the focused acceptance examples.' },
  { sourceStepId: 'c', instruction: 'Report the observed result and remaining gaps.' },
] });
async function directory(label) { await fs.mkdir(parent, { recursive: true }); return path.join(parent, `publisher-${label}-${randomUUID()}`); }
async function using(label, fn) { const root = await directory(label); const publisher = await SafeSkillPublisher.open(root); try { await fn(publisher, root); } finally { await publisher.close(); } }
const publish = (publisher, content = markdown(), expectedHash = null, operationId = randomUUID()) => publisher.publish({ scope, name, content, expectedHash, operationId });

test('publisher creates only a per-scope managed SKILL.md and bounded history metadata', async () => {
  await using('basic', async publisher => {
    assert.equal(await publisher.current(scope, name), null); const result = await publish(publisher);
    assert.equal(result.status, 'published'); assert.equal(result.hash, digest(markdown())); assert.match(result.version, /^v-[a-f0-9]{32}$/);
    assert.equal(await fs.readFile(result.path, 'utf8'), markdown()); assert.equal(path.basename(path.dirname(result.path)), name);
    const catalog = await publisher.catalogRoot(scope); assert.equal(path.dirname(path.dirname(result.path)), catalog);
    const current = await publisher.current(scope, name); assert.equal(current.content, markdown()); assert.equal((await publisher.history(scope, name)).length, 1);
    const other = { ...scope, projectId: 'C:\\project-two' }; assert.equal(await publisher.current(other, name), null); assert.notEqual(await publisher.catalogRoot(other), catalog);
  });
});
test('same operation is replayed without duplicate history and differing mutation is rejected', async () => {
  await using('replay', async publisher => {
    const op = 'approval-1'; const first = await publish(publisher, markdown(), null, op); const repeated = await publish(publisher, markdown(), null, op);
    assert.equal(repeated.status, 'replayed'); assert.equal(repeated.version, first.version); assert.equal((await publisher.history(scope, name)).length, 1);
    await assert.rejects(publish(publisher, markdown('Check the isolated review examples.'), first.hash, op), /SKILL_OPERATION_CONFLICT/);
  });
});
test('expected base hash enforces create/update and restore creates a new undoable version', async () => {
  await using('restore', async publisher => {
    const first = await publish(publisher); await assert.rejects(publish(publisher), /SKILL_STALE_BASE/);
    const second = await publish(publisher, markdown('Check the isolated review examples.'), first.hash);
    await assert.rejects(publish(publisher, markdown(), first.hash), /SKILL_STALE_BASE/);
    const restored = await publisher.restore({ scope, name, version: first.version, expectedHash: second.hash, operationId: 'restore-first' });
    assert.equal(restored.hash, first.hash); assert.notEqual(restored.version, first.version);
    const undoRestore = await publisher.restore({ scope, name, version: second.version, expectedHash: restored.hash, operationId: 'undo-restore' });
    assert.equal(undoRestore.hash, second.hash); const history = await publisher.history(scope, name); assert.equal(history.length, 4); assert.equal(history[0].version, undoRestore.version);
  });
});
test('unknown manual file drift is never overwritten or accepted as publisher current', async () => {
  await using('drift', async publisher => {
    const first = await publish(publisher); await fs.writeFile(first.path, markdown('Check the changed manual examples.'));
    await assert.rejects(publisher.current(scope, name), /SKILL_FILE_DRIFT/); await assert.rejects(publish(publisher, markdown(), first.hash), /SKILL_FILE_DRIFT/);
    assert.equal(await fs.readFile(first.path, 'utf8'), markdown('Check the changed manual examples.'));
  });
});
test('publisher lock is exclusive and persists/reopens metadata across instances', async () => {
  const root = await directory('lock'); const first = await SafeSkillPublisher.open(root); const result = await publish(first);
  await assert.rejects(SafeSkillPublisher.open(root), /SKILL_PUBLISHER_LOCKED/); await first.close();
  const second = await SafeSkillPublisher.open(root); try { assert.equal((await second.current(scope, name)).hash, result.hash); assert.equal((await second.history(scope, name)).length, 1); } finally { await second.close(); }
  await assert.rejects(second.current(scope, name), /SKILL_PUBLISHER_CLOSED/);
});
test('path, invalid markdown and history version attacks fail before a live skill is published', async () => {
  await using('invalid', async publisher => {
    for (const badName of ['../escape', '/absolute', 'C:\\escape', 'x:y', '\\\\host\\share', 'name/child', '.hidden', 'con', 'nul', 'com1', 'x'.repeat(65)]) await assert.rejects(publisher.publish({ scope, name: badName, content: markdown(), expectedHash: null, operationId: 'bad' }), /SKILL_INVALID_NAME/);
    await assert.rejects(publish(publisher, markdown() + '\0'), /SKILL_INVALID_MARKDOWN/);
    await assert.rejects(publisher.restore({ scope, name, version: '../x', expectedHash: null, operationId: 'bad-version' }), /SKILL_INVALID_VERSION/);
    await assert.rejects(publisher.publish({ scope, name, content: markdown(), expectedHash: 'bad', operationId: 'bad-hash' }), /SKILL_INVALID_BASE_HASH/);
    assert.equal(await publisher.current(scope, name), null);
  });
});
test('junction/symlink directory roots are rejected without touching destination', async () => {
  await fs.mkdir(parent, { recursive: true }); const destination = await directory('destination'); await fs.mkdir(destination);
  const marker = path.join(destination, 'marker.txt'); await fs.writeFile(marker, 'unchanged destination');
  const link = await directory('link'); await fs.symlink(destination, link, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(SafeSkillPublisher.open(link), /SKILL_UNSAFE_PATH/); assert.equal(await fs.readFile(marker, 'utf8'), 'unchanged destination');
});
test('file symlink redirection is rejected, or explicitly skipped when creation lacks Windows permission', async t => {
  await using('file-link', async (publisher, root) => {
    const result = await publish(publisher); const external = path.join(root, 'external.md'); await fs.writeFile(external, 'unchanged destination'); await fs.unlink(result.path);
    try { await fs.symlink(external, result.path, 'file'); }
    catch (error) { if (process.platform === 'win32' && error.code === 'EPERM') { t.skip('Windows file symlink creation denied (EPERM); this subcase was not executed'); return; } throw error; }
    await assert.rejects(publisher.current(scope, name), /SKILL_UNSAFE_PATH/); assert.equal(await fs.readFile(external, 'utf8'), 'unchanged destination');
  });
});
test('two concurrent approved writes with one base cannot both overwrite the same current version', async () => {
  await using('concurrent', async publisher => {
    const first = await publish(publisher); const results = await Promise.allSettled([
      publish(publisher, markdown('Check the first isolated review examples.'), first.hash, 'concurrent-one'),
      publish(publisher, markdown('Check the second isolated review examples.'), first.hash, 'concurrent-two'),
    ]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1); assert.equal(results.filter(result => result.status === 'rejected').length, 1); assert.equal((await publisher.history(scope, name)).length, 2);
  });
});

async function recoveryFixture(root, publisher, afterRename = false, drift = false) {
  const first = await publish(publisher); const before = await fs.readFile(path.join(root, 'manifest.json'), 'utf8');
  const second = await publish(publisher, markdown('Check the recovered review examples.'), first.hash, 'recover-operation');
  const manifest = JSON.parse(await fs.readFile(path.join(root, 'manifest.json'), 'utf8')); const operationKey = digest('recover-operation'); const op = manifest.operations[operationKey];
  const row = manifest.skills[op.scopeHash][name].history.at(-1);
  await publisher.close(); await fs.writeFile(path.join(root, 'manifest.json'), before);
  await fs.writeFile(second.path, drift ? markdown('Check the unexpected drift examples.') : afterRename ? markdown('Check the recovered review examples.') : markdown());
  const payload = { scopeHash: op.scopeHash, name, hash: op.hash, expectedHash: first.hash, operationKey };
  await fs.writeFile(path.join(root, 'journal.json'), JSON.stringify({ schema: 1, ...payload, fingerprint: digest(JSON.stringify(payload)), version: second.version, at: row.at }));
  return { first, second };
}
test('approved journal recovery completes before-rename and after-rename crashes idempotently', async () => {
  for (const afterRename of [false, true]) {
    const root = await directory(`recovery-${afterRename}`); const publisher = await SafeSkillPublisher.open(root); const { second } = await recoveryFixture(root, publisher, afterRename);
    const reopened = await SafeSkillPublisher.open(root); try {
      assert.equal((await reopened.current(scope, name)).hash, second.hash); assert.equal((await reopened.history(scope, name)).length, 2);
      const replay = await publish(reopened, markdown('Check the recovered review examples.'), digest(markdown()), 'recover-operation'); assert.equal(replay.status, 'replayed'); assert.equal(replay.version, second.version);
      await assert.rejects(fs.stat(path.join(root, 'journal.json')), { code: 'ENOENT' });
    } finally { await reopened.close(); }
  }
});
test('journal with unexpected current bytes fails closed and preserves drift for inspection', async () => {
  const root = await directory('recovery-drift'); const publisher = await SafeSkillPublisher.open(root); const { second } = await recoveryFixture(root, publisher, false, true);
  await assert.rejects(SafeSkillPublisher.open(root), /SKILL_RECOVERY_DRIFT/); assert.equal(await fs.readFile(second.path, 'utf8'), markdown('Check the unexpected drift examples.'));
});

test('publisher direct construction cannot bypass absolute-root and exclusive-lock setup', () => { assert.throws(() => new SafeSkillPublisher('/unsafe', 'token'), /SKILL_USE_OPEN/); });

test('native host schema accepts optional Skills without changing Memory initial state', () => { const old = initialHostState(); assert.ok(!Object.hasOwn(old, 'skills')); validateHostState(old); validateHostState({ ...old, skills: { candidates: {}, jobs: {}, operations: {}, workflows: {} } }); for (const skills of [null, [], 'bad']) assert.throws(() => validateHostState({ ...old, skills }), /HOST_INVALID_STATE/); });
