import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve, relative, isAbsolute, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JsonFileStore } from './src/storage.mjs';
import { MemoryDomain } from './src/memory.mjs';
import { MemoryPipeline } from './src/pipeline.mjs';
import { MockExtractor } from './src/mock-extractor.mjs';
const root = dirname(fileURLToPath(import.meta.url));
function withinRoot(path) {
  const full = resolve(root, path); const rel = relative(root, full);
  if (!rel || rel === '..' || rel.startsWith('..\\') || rel.startsWith('../') || isAbsolute(rel)) throw new Error('DATA_PATH_OUTSIDE_DEV_ROOT');
  return full;
}
const argv = process.argv.slice(2), command = argv.shift(); const options = {};
for (let i = 0; i < argv.length; i += 2) {
  if (!['--data', '--input', '--scope', '--proposal', '--kind', '--key', '--request-id'].includes(argv[i]) || !argv[i+1]) throw new Error('INVALID_ARGUMENTS');
  options[argv[i]] = argv[i+1];
}
let store;
try {
  if (!['ingest', 'recall', 'proposals', 'approve', 'forget', 'status'].includes(command) || !options['--data']) throw new Error('USAGE_REQUIRED');
  store = await JsonFileStore.open(withinRoot(options['--data']));
  const domain = new MemoryDomain({ store }); const extractor = new MockExtractor();
  const pipeline = new MemoryPipeline({ store, domain, extractor }); let result;
  if (command === 'ingest') {
    if (!options['--input']) throw new Error('INPUT_REQUIRED');
    result = await pipeline.ingest(JSON.parse(await readFile(withinRoot(options['--input']), 'utf8')));
  } else if (command === 'status') {
    const state = await store.read(); result = { schemaVersion: state.schemaVersion, factAggregates: Object.keys(state.facts).length, jobs: Object.keys(state.jobs).length, mockCallsCharged: state.budget.calls, inputBytesCharged: state.budget.inputBytes };
  } else {
    if (!options['--scope']) throw new Error('SCOPE_REQUIRED');
    const scope = JSON.parse(await readFile(withinRoot(options['--scope']), 'utf8'));
    result = command === 'recall' ? await domain.recall(scope) : command === 'proposals' ? await domain.listProposals(scope) : command === 'forget' ? await domain.forgetFact({ kind: options['--kind'], key: options['--key'] }, scope, options['--request-id'] ?? randomUUID()) : await domain.approve(options['--proposal'], scope);
  }
  process.stdout.write(JSON.stringify(result) + '\n');
} catch (e) {
  const code = typeof e.message === 'string' && /^[A-Z][A-Z0-9_]{1,80}$/.test(e.message) ? e.message : 'COMMAND_FAILED';
  process.stderr.write(code + '\n'); process.exitCode = 1;
} finally { if (store) await store.close(); }
