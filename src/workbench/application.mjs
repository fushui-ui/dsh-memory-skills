import { mkdir, lstat, readFile } from 'node:fs/promises';
import { resolve, relative, isAbsolute, dirname, join, parse } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { JsonFileStore } from '../storage.mjs';
import { MemoryDomain } from '../memory.mjs';
import { MemoryPipeline } from '../pipeline.mjs';
import { MockExtractor } from '../mock-extractor.mjs';
import { SafeSkillPublisher } from '../skills/publisher.mjs';
import { SkillLearningService } from '../skills/service.mjs';
import { MockSkillReviewer } from '../skills/mock-reviewer.mjs';
import { isPlainRecord, boundedString, sameScope } from '../policy.mjs';

export const WORKBENCH_PROJECT_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SCOPES = Object.freeze({
  alpha: Object.freeze({ userId: 'workbench-user', profileId: 'workbench-profile', agentId: 'workbench-agent', projectId: 'workbench://project/alpha' }),
  beta: Object.freeze({ userId: 'workbench-user', profileId: 'workbench-profile', agentId: 'workbench-agent', projectId: 'workbench://project/beta' }),
});
const reject = (reason = 'INVALID_REQUEST') => ({ status: 'rejected', reason });
const hash = (value) => createHash('sha256').update(value).digest('hex');
const exact = (object, keys) => isPlainRecord(object) && Object.keys(object).length === keys.length
  && Object.keys(object).every((key) => keys.includes(key));
const idValid = (value) => boundedString(value, 128);

/** Validate owned paths before creating any directory; no user-supplied scope/path reaches an API. */
export async function assertWorkbenchOwnedPath(input) {
  if (typeof input !== 'string' || !input || /[\u0000-\u001f]/u.test(input) || /^[/\\]{2}/u.test(input)) {
    throw new Error('WORKBENCH_PATH_REFUSED');
  }
  const full = resolve(WORKBENCH_PROJECT_ROOT, input);
  const rel = relative(WORKBENCH_PROJECT_ROOT, full);
  if (!rel || rel === '..' || rel.startsWith('../') || rel.startsWith('..\\') || isAbsolute(rel)) {
    throw new Error('WORKBENCH_PATH_REFUSED');
  }
  const original = input.slice(parse(input).root.length).split(/[/\\]/u).filter(Boolean);
  if (original.some((part) => part === '.' || part === '..' || /[:]/u.test(part)
    || /[. ]$/u.test(part) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part))) {
    throw new Error('WORKBENCH_PATH_REFUSED');
  }
  const paths = [];
  for (let current = full; ; current = dirname(current)) {
    paths.push(current);
    try {
      const stat = await lstat(current);
      if (stat.isSymbolicLink()) throw new Error('WORKBENCH_LINK_REFUSED');
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (dirname(current) === current) break;
  }
  // lstat covers normal symlinks/junctions; inspect the wider Windows reparse attribute as well.
  if (process.platform === 'win32') {
    const shell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const script = '$ErrorActionPreference="Stop"; $paths=ConvertFrom-Json $env:WB_GUARD_PATHS; foreach($p in $paths){ if(Test-Path -LiteralPath $p){ $a=[IO.File]::GetAttributes($p); if(($a -band [IO.FileAttributes]::ReparsePoint)-ne 0){exit 12} } }';
    try {
      await promisify(execFile)(shell, ['-NoProfile', '-NonInteractive', '-Command', script], {
        windowsHide: true, timeout: 10000, maxBuffer: 1024,
        env: { ...process.env, WB_GUARD_PATHS: JSON.stringify(paths) },
      });
    } catch { throw new Error('WORKBENCH_LINK_OR_PATH_REFUSED'); }
  }
  return full;
}

function captureQuery(query) {
  if (query === undefined) return {};
  if (query instanceof URLSearchParams) {
    const result = Object.create(null);
    for (const [key, value] of query.entries()) {
      if (Object.hasOwn(result, key)) throw new Error('QUERY_DUPLICATE');
      result[key] = value;
    }
    return result;
  }
  if (!isPlainRecord(query) || Object.values(query).some((value) => typeof value !== 'string')) throw new Error('QUERY_INVALID');
  return structuredClone(query);
}

/** All data is local synthetic-workbench state; this does not register anything in DSH. */
export async function createWorkbench({ dataDirectory = 'data/workbench' } = {}) {
  const data = await assertWorkbenchOwnedPath(dataDirectory);
  await mkdir(data, { recursive: true, mode: 0o700 });
  await assertWorkbenchOwnedPath(data);
  let store, publisher;
  try {
    const stateDirectory = await assertWorkbenchOwnedPath(join(data, 'state'));
    const skillsDirectory = await assertWorkbenchOwnedPath(join(data, 'skills'));
    store = await JsonFileStore.open(stateDirectory);
    publisher = await SafeSkillPublisher.open(skillsDirectory);
    const domain = new MemoryDomain({ store, mode: 'auto' });
    const pipeline = new MemoryPipeline({ store, domain, extractor: new MockExtractor() });
    const skills = new SkillLearningService({ store, publisher, reviewer: new MockSkillReviewer() });
    const fixtures = {};
    for (const [key, filename] of [['v1', 'task-v1.json'], ['v2', 'task-v2.json'], ['failed', 'task-failed.json']]) {
      fixtures[key] = JSON.parse(await readFile(join(WORKBENCH_PROJECT_ROOT, 'fixtures', 'skills', filename), 'utf8'));
    }
    let tail = Promise.resolve(), closing = false, closePromise;
    const run = async (method, pathname, query, body) => {
      if (method === 'GET' && pathname === '/api/bootstrap') {
        if (!exact(query, [])) return reject();
        return { scopes: [{ key: 'alpha', label: 'Alpha 合成项目' }, { key: 'beta', label: 'Beta 合成项目' }], mode: 'mock-only', nativeDshVerified: false };
      }
      if (method === 'GET' && pathname === '/api/state') {
        if (!exact(query, ['scope']) || !Object.hasOwn(SCOPES, query.scope)) return reject('INVALID_SCOPE');
        const scope = structuredClone(SCOPES[query.scope]);
        const state = await store.read();
        const managed = [];
        for (const workflow of Object.values(state.skills?.workflows ?? {})) {
          if (!sameScope(workflow.scope, scope, 'project')) continue;
          const current = await publisher.current(scope, workflow.name);
          if (current) managed.push({ name: workflow.name, current, history: await publisher.history(scope, workflow.name) });
        }
        return {
          scopeKey: query.scope, scope, mode: 'mock-only',
          memory: { facts: await domain.recall(scope, { limit: 100 }), proposals: await domain.listProposals(scope) },
          skills: { candidates: await skills.listCandidates(scope), managed },
          budget: { calls: state.budget.calls, inputBytes: state.budget.inputBytes }, nativeDshVerified: false,
        };
      }
      if (method === 'GET' && pathname === '/api/candidate') {
        if (!exact(query, ['scope', 'id']) || !Object.hasOwn(SCOPES, query.scope) || !idValid(query.id)) return reject();
        return skills.viewCandidate(query.id, structuredClone(SCOPES[query.scope]));
      }
      if (method !== 'POST' || !exact(query, []) || !isPlainRecord(body)
        || !Object.hasOwn(body, 'scopeKey') || !Object.hasOwn(SCOPES, body.scopeKey)) return reject();
      const scope = structuredClone(SCOPES[body.scopeKey]);
      if (pathname === '/api/memory/ingest') {
        if (!exact(body, ['scopeKey', 'text', 'requestId']) || typeof body.text !== 'string'
          || Buffer.byteLength(body.text, 'utf8') > 4096 || !idValid(body.requestId)) return reject();
        const identity = hash(`${body.scopeKey}\0${body.requestId}`);
        return pipeline.ingest({ id: `workbench-evidence-${identity}`, taskId: `workbench-task-${identity}`, scope,
          source: { kind: 'user', sessionId: `workbench-memory-${identity}`, seq: 0 }, text: body.text });
      }
      if (pathname === '/api/memory/forget') {
        if (!exact(body, ['scopeKey', 'kind', 'key', 'requestId']) || !idValid(body.requestId)) return reject();
        return domain.forgetFact({ kind: body.kind, key: body.key }, scope, body.requestId);
      }
      if (pathname === '/api/memory/approve') {
        if (!exact(body, ['scopeKey', 'proposalId']) || !idValid(body.proposalId)) return reject();
        return domain.approve(body.proposalId, scope);
      }
      if (pathname === '/api/skills/learn') {
        if (!exact(body, ['scopeKey', 'fixture']) || !Object.hasOwn(fixtures, body.fixture)) return reject();
        const task = structuredClone(fixtures[body.fixture]);
        task.scope = scope;
        task.id = `workbench-synthetic-${body.scopeKey}-${body.fixture}`;
        task.source = { kind: 'verified-task', sessionId: `workbench-skills-${body.scopeKey}`, seq: { v1: 1, v2: 2, failed: 3 }[body.fixture] };
        return skills.learn(task);
      }
      if (pathname === '/api/skills/approve') {
        if (!exact(body, ['scopeKey', 'candidateId', 'approvalHash', 'requestId'])
          || !idValid(body.candidateId) || !idValid(body.requestId)) return reject();
        return skills.approve(body.candidateId, scope, { approvalHash: body.approvalHash, requestId: body.requestId });
      }
      if (pathname === '/api/skills/restore') {
        if (!exact(body, ['scopeKey', 'name', 'version', 'expectedHash', 'requestId']) || !idValid(body.requestId)) return reject();
        return skills.restore(scope, body.name, body.version, { expectedHash: body.expectedHash, requestId: body.requestId });
      }
      return reject('UNKNOWN_ROUTE');
    };
    return {
      dataDirectory: data,
      dispatch(method, pathname, query, body) {
        if (closing) return Promise.resolve(reject('WORKBENCH_CLOSED'));
        try { query = captureQuery(query); body = structuredClone(body); }
        catch { return Promise.resolve(reject()); }
        const work = tail.then(() => run(method, pathname, query, body)).catch(() => ({ status: 'failed', reason: 'WORKBENCH_OPERATION_FAILED' }));
        tail = work.then(() => {}, () => {});
        return work;
      },
      close() {
        if (closePromise) return closePromise;
        closing = true;
        closePromise = tail.then(async () => {
          let failed = false;
          try { await publisher.close(); } catch { failed = true; }
          try { await store.close(); } catch { failed = true; }
          if (failed) throw new Error('WORKBENCH_CLOSE_FAILED');
        });
        return closePromise;
      },
    };
  } catch {
    try { await publisher?.close(); } catch { /* Startup cleanup only, no raw error output. */ }
    try { await store?.close(); } catch { /* Startup cleanup only, no raw error output. */ }
    throw new Error('WORKBENCH_INITIALIZATION_FAILED');
  }
}
