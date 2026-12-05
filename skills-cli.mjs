import { readFile, lstat } from 'node:fs/promises';
import { resolve, relative, isAbsolute, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JsonFileStore } from './src/storage.mjs';
import { SafeSkillPublisher } from './src/skills/publisher.mjs';
import { SkillLearningService } from './src/skills/service.mjs';
import { MockSkillReviewer } from './src/skills/mock-reviewer.mjs';
const root = dirname(fileURLToPath(import.meta.url));
async function ownedPath(path) {
  const full = resolve(root, path), rel = relative(root, full);
  if (!rel || rel === '..' || rel.startsWith('../') || rel.startsWith('..\\') || isAbsolute(rel)) throw new Error('PATH_OUTSIDE_DEV_ROOT');
  let current = full;
  while (true) {
    try { if ((await lstat(current)).isSymbolicLink()) throw new Error('SYMLINK_REFUSED'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (current === root) break;
    current = dirname(current);
  }
  return full;
}
let store, publisher;
try {
  const args = process.argv.slice(2), command = args.shift(), flags = {};
  for (let i = 0; i < args.length; i += 2) {
    if (!['--data','--root','--input','--scope','--candidate','--hash','--request-id','--name','--version','--expected-hash'].includes(args[i]) || !args[i+1]) throw new Error('INVALID_ARGUMENTS');
    flags[args[i]] = args[i+1];
  }
  if (!['learn','candidates','view','approve','current','history','restore','catalog-root'].includes(command) || !flags['--data'] || !flags['--root']) throw new Error('USAGE_REQUIRED');
  store = await JsonFileStore.open(await ownedPath(flags['--data']));
  publisher = await SafeSkillPublisher.open(await ownedPath(flags['--root']));
  const service = new SkillLearningService({ store, publisher, reviewer: new MockSkillReviewer() });
  let scope, result;
  if (command === 'learn') {
    if (!flags['--input']) throw new Error('INPUT_REQUIRED');
    result = await service.learn(JSON.parse(await readFile(await ownedPath(flags['--input']), 'utf8')));
  } else {
    if (!flags['--scope']) throw new Error('SCOPE_REQUIRED');
    scope = JSON.parse(await readFile(await ownedPath(flags['--scope']), 'utf8'));
    if (command === 'candidates') result = await service.listCandidates(scope);
    if (command === 'view') result = await service.viewCandidate(flags['--candidate'], scope);
    if (command === 'approve') {
      if (!flags['--hash'] || !flags['--request-id']) throw new Error('EXACT_APPROVAL_REQUIRED');
      result = await service.approve(flags['--candidate'], scope, { approvalHash: flags['--hash'], requestId: flags['--request-id'] });
    }
    if (command === 'current') result = await publisher.current(scope, flags['--name']);
    if (command === 'history') result = await publisher.history(scope, flags['--name']);
    if (command === 'catalog-root') result = { path: await publisher.catalogRoot(scope), nativeDiscoveryVerified: false };
    if (command === 'restore') {
      if (!flags['--expected-hash'] || !flags['--request-id']) throw new Error('EXACT_RESTORE_REQUIRED');
      result = await service.restore(scope, flags['--name'], flags['--version'], { expectedHash: flags['--expected-hash'], requestId: flags['--request-id'] });
    }
  }
  process.stdout.write(JSON.stringify(result) + '\n');
} catch (error) {
  const message = typeof error.message === 'string' && /^[a-zA-Z][a-zA-Z0-9_-]{1,100}$/.test(error.message) ? error.message : 'COMMAND_FAILED';
  process.stderr.write(message + '\n'); process.exitCode = 1;
} finally {
  try { if (publisher) await publisher.close(); } catch { process.stderr.write('PUBLISHER_CLOSE_FAILED\n'); process.exitCode = 1; }
  try { if (store) await store.close(); } catch { process.stderr.write('STORE_CLOSE_FAILED\n'); process.exitCode = 1; }
}
