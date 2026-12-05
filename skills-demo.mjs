import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { JsonFileStore } from './src/storage.mjs';
import { SkillLearningService } from './src/skills/service.mjs';
import { SafeSkillPublisher } from './src/skills/publisher.mjs';
import { MockSkillReviewer } from './src/skills/mock-reviewer.mjs';
const root = dirname(fileURLToPath(import.meta.url));
const base = join(root, 'artifacts', 'skills', 'demo-runs', randomUUID());
await mkdir(base, { recursive: true });
const store = await JsonFileStore.open(join(base, 'state'));
let publisher;
try {
  publisher = await SafeSkillPublisher.open(join(base, 'files'));
  const service = new SkillLearningService({ store, publisher, reviewer: new MockSkillReviewer() });
  const task = JSON.parse(await readFile(join(root, 'fixtures/skills/task-v1.json'), 'utf8'));
  const candidate = await service.learn(task);
  const beforeApproval = await publisher.current(task.scope, task.name);
  if (!process.argv.includes('--exercise-approval-fixture')) {
    process.stdout.write(JSON.stringify({ mode: 'candidate-only', candidateStatus: candidate.status, candidateId: candidate.candidateId, approvalHash: candidate.approvalHash, beforeApproval, published: false, base }) + '\n');
  } else {
    // Explicit test-driver option simulates local operator approvals on synthetic fixtures only.
    const first = await service.approve(candidate.candidateId, task.scope, { approvalHash: candidate.approvalHash, requestId: 'fixture-approve-v1' });
    const current1 = await publisher.current(task.scope, task.name);
    const task2 = JSON.parse(await readFile(join(root, 'fixtures/skills/task-v2.json'), 'utf8'));
    const update = await service.learn(task2);
    await service.approve(update.candidateId, task.scope, { approvalHash: update.approvalHash, requestId: 'fixture-approve-v2' });
    const current2 = await publisher.current(task.scope, task.name);
    await service.restore(task.scope, task.name, current1.version, { expectedHash: current2.hash, requestId: 'fixture-restore-v1' });
    const restored = await publisher.current(task.scope, task.name);
    await service.restore(task.scope, task.name, current2.version, { expectedHash: restored.hash, requestId: 'fixture-undo-restore' });
    const undoRestore = await publisher.current(task.scope, task.name);
    const history = await publisher.history(task.scope, task.name);
    process.stdout.write(JSON.stringify({ mode: 'explicit-synthetic-approval-fixture', beforeApproval, publishedStatus: first.status, version1: current1.version, version2: current2.version, sameSkillName: current1.name === current2.name, updateChangedHash: current1.hash !== current2.hash, restoreMatchesVersion1: restored.hash === current1.hash, restoreCreatedNewVersion: restored.version !== current1.version, undoRestoreMatchesVersion2: undoRestore.hash === current2.hash, historyCount: history.length, nativeDshDiscoveryVerified: false, base }) + '\n');
  }
} finally { if (publisher) await publisher.close(); await store.close(); }
