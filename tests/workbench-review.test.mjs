import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startWorkbench } from '../src/workbench/server.mjs';

// Independent HTTP black-box review. All text/tasks are synthetic. This is
// neither a browser rendering test nor an actual DSH/LLM integration test.
const temporaryRoot = join(dirname(fileURLToPath(import.meta.url)), '.tmp');
let dataDirectory;
let workbench;
let token;
const sessionTokens = new Set();
let origin;
let authority;
let pendingCandidate;
let requestSequence = 0;
const diagnosticOutput = [];
const originalConsole = { log: console.log, error: console.error, warn: console.warn };

function request(method, path, options = {}) {
  const { authenticated = true, headers = {}, body, rawBody, chunked = false, withoutHost = false } = options;
  const serialized = rawBody !== undefined ? rawBody : body !== undefined ? JSON.stringify(body) : undefined;
  const normalizedHeaders = { ...(withoutHost ? {} : { host: authority }), ...(authenticated ? { 'x-workbench-token': token } : {}), ...headers };
  if (serialized !== undefined && !chunked && !Object.hasOwn(normalizedHeaders, 'content-length')) normalizedHeaders['content-length'] = Buffer.byteLength(serialized);
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port: workbench.port, method, path, agent: false,
      setHost: !withoutHost, headers: normalizedHeaders }, res => {
      const chunks = [];
      let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (size > 256 * 1024) req.destroy(new Error('REVIEW_RESPONSE_TOO_LARGE'));
        else chunks.push(chunk);
      });
      res.on('aborted', () => reject(new Error('REVIEW_RESPONSE_ABORTED')));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json;
        try { json = JSON.parse(text); } catch { /* HTML/static/error shape is separately asserted. */ }
        resolve({ statusCode: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.setTimeout(30_000, () => req.destroy(new Error('REVIEW_REQUEST_TIMEOUT')));
    req.on('error', reject);
    if (serialized !== undefined) {
      if (chunked) {
        for (let offset = 0; offset < serialized.length; offset += 1024) req.write(serialized.slice(offset, offset + 1024));
      } else req.write(serialized);
    }
    req.end();
  });
}

function assertProtocolDenied(response, expectedStatus) {
  if (expectedStatus !== undefined) assert.equal(response.statusCode, expectedStatus);
  else assert.ok(response.statusCode >= 400 && response.statusCode < 500, 'unsafe request must be denied with a client error');
  assert.equal(Object.hasOwn(response.headers, 'access-control-allow-origin'), false);
  assert.equal(response.text.includes(token), false, 'error response must not disclose the current session token');
  assert.ok(response.text.length < 4096, 'protocol errors must be bounded');
}

async function apiState(scope = 'alpha') {
  const response = await request('GET', `/api/state?scope=${scope}`);
  assert.equal(response.statusCode, 200);
  assert.ok(response.json && typeof response.json === 'object');
  return response.json;
}

async function post(path, body, headers = {}) {
  return request('POST', path, { body, headers: { origin, 'content-type': 'application/json', ...headers } });
}

async function bindWorkbench() {
  origin = new URL(workbench.url).origin;
  authority = new URL(workbench.url).host;
  const page = await request('GET', '/', { authenticated: false });
  assert.equal(page.statusCode, 200);
  const matched = /<meta\s+name=["']workbench-token["']\s+content=["']([a-f0-9]{64})["']/i.exec(page.text);
  assert.ok(matched, 'the same-origin entry page must contain the local session token meta');
  token = matched[1];
  sessionTokens.add(token);
  assert.ok(new URL(workbench.url).search === '', 'the startup URL must not put the token in a query string');
}

before(async () => {
  // Suppress and inspect application console output instead of ever copying a
  // leaked token/body into the test log. node:test reporting is unaffected.
  for (const key of Object.keys(originalConsole)) console[key] = (...values) => diagnosticOutput.push(values.map(value => typeof value === 'string' ? value : '[non-string]').join(' '));
  await mkdir(temporaryRoot, { recursive: true });
  dataDirectory = await mkdtemp(join(temporaryRoot, 'workbench-review-'));
  workbench = await startWorkbench({ dataDirectory, port: 0 });
  await bindWorkbench();
});

after(async () => {
  try {
    await workbench?.close();
    assert.equal(diagnosticOutput.some(line => [...sessionTokens].some(value => line.includes(value))), false, 'application diagnostics must not contain any observed session token');
    assert.equal(diagnosticOutput.some(line => line.includes('HTTP_REVIEW_PRIVATE_BODY_MARKER')), false, 'application diagnostics must not contain request bodies');
  } finally { Object.assign(console, originalConsole); }
});

test('entry and API expose explicit mock-only status and defensive response headers', async () => {
  const page = await request('GET', '/', { authenticated: false });
  assert.equal(page.statusCode, 200);
  assert.match(page.headers['content-security-policy'] ?? '', /script-src\s+'self'/);
  assert.match(page.headers['content-security-policy'] ?? '', /connect-src\s+'self'/);
  assert.match(page.headers['content-security-policy'] ?? '', /frame-ancestors\s+'none'/);
  assert.equal(page.headers['x-content-type-options'], 'nosniff');
  assert.equal(page.headers['referrer-policy'], 'no-referrer');
  assert.match(page.headers['cache-control'] ?? '', /no-store/);
  const bootstrap = await request('GET', '/api/bootstrap');
  assert.equal(bootstrap.statusCode, 200);
  assert.equal(bootstrap.json.mode, 'mock-only');
  assert.equal(bootstrap.json.nativeDshVerified, false);
  assert.deepEqual(bootstrap.json.scopes.map(row => row.key).sort(), ['alpha', 'beta']);
  assert.equal(bootstrap.text.includes(token), false);
});

test('every API rejects missing, query-supplied, malformed-length and incorrect session tokens', async () => {
  for (const path of ['/api/bootstrap', '/api/state?scope=alpha', '/api/candidate?scope=alpha&id=missing']) {
    assertProtocolDenied(await request('GET', path, { authenticated: false }), 403);
  }
  for (const path of ['/api/memory/forget', '/api/memory/approve', '/api/skills/learn', '/api/skills/approve', '/api/skills/restore']) {
    assertProtocolDenied(await request('POST', path, { authenticated: false, headers: { origin, 'content-type': 'application/json' }, body: { scopeKey: 'alpha' } }), 403);
  }
  assertProtocolDenied(await request('GET', '/api/bootstrap', { headers: { 'x-workbench-token': '0'.repeat(64) } }));
  assertProtocolDenied(await request('GET', '/api/bootstrap', { headers: { 'x-workbench-token': '0'.repeat(1024) } }));
  assertProtocolDenied(await request('GET', `/api/bootstrap?token=${token}`, { authenticated: false }));
  assertProtocolDenied(await request('POST', '/api/memory/ingest', { authenticated: false, headers: { origin, 'content-type': 'application/json' }, body: { scopeKey: 'alpha', text: '记住：这个项目使用 pnpm。', requestId: 'unauthenticated' } }));
  assert.equal((await request('GET', '/api/bootstrap')).statusCode, 200, 'failed auth must not kill the local service');
});

test('Host and Origin fencing also protect static pages and never open a CORS response', async () => {
  for (const host of [`localhost:${workbench.port}`, `example.invalid:${workbench.port}`, `127.0.0.1:${workbench.port + 1}`]) {
    assertProtocolDenied(await request('GET', '/api/bootstrap', { headers: { host } }));
    assertProtocolDenied(await request('GET', '/', { authenticated: false, headers: { host } }));
  }
  assertProtocolDenied(await request('GET', '/api/bootstrap', { withoutHost: true }));
  for (const badOrigin of ['null', 'https://example.invalid', `http://localhost:${workbench.port}`, `${origin}/not-an-origin`]) {
    assertProtocolDenied(await request('GET', '/api/bootstrap', { headers: { origin: badOrigin } }));
    assertProtocolDenied(await request('GET', '/', { authenticated: false, headers: { origin: badOrigin } }));
  }
  const accepted = await request('GET', '/api/bootstrap', { headers: { origin } });
  assert.equal(accepted.statusCode, 200);
  assert.equal(Object.hasOwn(accepted.headers, 'access-control-allow-origin'), false);
});

test('unsupported method/path/static traversal and preflight requests do not reach business operations', async () => {
  for (const method of ['PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
    assertProtocolDenied(await request(method, '/api/bootstrap', { headers: { origin, 'access-control-request-method': 'POST' } }));
  }
  for (const path of ['/api/not-a-route', '/does-not-exist.js', '/../package.json', '/%2e%2e/package.json', '/data/memory-state.json', '/api/state/../../package.json']) {
    assertProtocolDenied(await request('GET', path));
  }
  const head = await request('HEAD', '/');
  assert.ok(head.statusCode >= 400 && head.statusCode < 500);
  assert.equal(head.text, '');
  assert.equal((await request('GET', '/api/bootstrap')).statusCode, 200);
});

test('JSON type, malformed JSON and both declared/chunked body-size overflows fail without reflecting input', async () => {
  const body = { scopeKey: 'alpha', text: 'HTTP_REVIEW_PRIVATE_BODY_MARKER', requestId: 'body-probe' };
  for (const contentType of ['text/plain', 'application/jsonp']) {
    assertProtocolDenied(await request('POST', '/api/memory/ingest', { body, headers: { origin, 'content-type': contentType } }), 415);
  }
  assertProtocolDenied(await request('POST', '/api/memory/ingest', { body, headers: { origin } }), 415);
  const malformed = await request('POST', '/api/memory/ingest', { rawBody: '{"private":"HTTP_REVIEW_PRIVATE_BODY_MARKER"', headers: { origin, 'content-type': 'application/json' } });
  assertProtocolDenied(malformed, 400);
  assert.equal(malformed.text.includes('HTTP_REVIEW_PRIVATE_BODY_MARKER'), false);
  for (const rawBody of ['null', '[]', '42']) {
    assertProtocolDenied(await request('POST', '/api/memory/ingest', { rawBody, headers: { origin, 'content-type': 'application/json' } }), 400);
  }
  const oversized = JSON.stringify({ ...body, text: 'x'.repeat(33 * 1024) });
  assertProtocolDenied(await request('POST', '/api/memory/ingest', { rawBody: oversized, headers: { origin, 'content-type': 'application/json' } }), 413);
  assertProtocolDenied(await request('POST', '/api/memory/ingest', { rawBody: oversized, chunked: true, headers: { origin, 'content-type': 'application/json' } }), 413);
  assert.equal((await request('GET', '/api/bootstrap')).statusCode, 200);
});

test('arbitrary scope/source/path/task fields and unknown or duplicate selectors are rejected before spending budget', async () => {
  const beforeState = await apiState();
  for (const extra of [
    { scope: { userId: 'attacker', projectId: 'forged' } },
    { source: { kind: 'user' } },
    { path: 'outside.json' },
    { dataDirectory: 'another-location' },
  ]) {
    assertProtocolDenied(await post('/api/memory/ingest', { scopeKey: 'alpha', text: '记住：这个项目使用 pnpm。', requestId: `forged-${++requestSequence}`, ...extra }), 400);
  }
  assertProtocolDenied(await post('/api/skills/learn', { scopeKey: 'alpha', fixture: 'v1', task: { status: 'succeeded', source: { kind: 'verified-task' } } }), 400);
  assertProtocolDenied(await post('/api/memory/ingest', { scopeKey: '__proto__', text: '记住：这个项目使用 pnpm。', requestId: 'unknown-scope' }), 400);
  for (const path of ['/api/state?scope=unknown', '/api/state?scope=alpha&scope=beta', '/api/state?scope=alpha&path=private']) assertProtocolDenied(await request('GET', path), 400);
  assert.equal((await apiState()).budget.calls, beforeState.budget.calls);
});

test('stable HTTP request IDs replay without new source identity or budget and reject changed payloads', async () => {
  const body = { scopeKey: 'alpha', text: '记住：这个项目使用 pnpm。', requestId: 'stable-http-memory-task' };
  const first = await post('/api/memory/ingest', body);
  assert.equal(first.statusCode, 200);
  assert.equal(first.json.status, 'completed');
  const beforeReplay = await apiState();
  assert.ok(beforeReplay.memory.facts.some(fact => fact.key === 'project.packageManager' && fact.value === 'pnpm'));
  const replay = await post('/api/memory/ingest', body);
  assert.equal(replay.statusCode, 200);
  assert.equal(replay.json.status, 'replayed');
  const changed = await post('/api/memory/ingest', { ...body, text: '记住：这个项目使用 npm。' });
  assert.equal(changed.statusCode, 200);
  assert.equal(changed.json.status, 'rejected', 'HTTP success must not be confused with a business acceptance');
  const afterReplay = await apiState();
  assert.equal(afterReplay.budget.calls, beforeReplay.budget.calls);
  assert.ok(afterReplay.memory.facts.some(fact => fact.key === 'project.packageManager' && fact.value === 'pnpm'));
});

test('fixed Alpha/Beta mapping isolates project facts while allowing chosen personal preferences to share', async () => {
  const betaBefore = await apiState('beta');
  assert.equal(betaBefore.memory.facts.some(fact => fact.key === 'project.packageManager'), false);
  const personal = await post('/api/memory/ingest', { scopeKey: 'alpha', text: '记住：我偏好使用中文回复。', requestId: 'personal-language-http' });
  assert.equal(personal.json.status, 'completed');
  const alpha = await apiState('alpha');
  const beta = await apiState('beta');
  assert.notEqual(alpha.scope.projectId, beta.scope.projectId);
  assert.ok(beta.memory.facts.some(fact => fact.key === 'response.language' && fact.value === '中文'));
  assert.equal(beta.memory.facts.some(fact => fact.key === 'project.packageManager'), false);
});

test('HTTP Skills learning remains pending; wrong scope/hash and production-task uploads cannot publish', async () => {
  const learned = await post('/api/skills/learn', { scopeKey: 'alpha', fixture: 'v1' });
  assert.equal(learned.statusCode, 200);
  assert.ok(['proposed', 'deduplicated', 'replayed'].includes(learned.json.status));
  pendingCandidate = learned.json.candidateId;
  assert.ok(typeof pendingCandidate === 'string');
  const viewed = await request('GET', `/api/candidate?scope=alpha&id=${encodeURIComponent(pendingCandidate)}`);
  assert.equal(viewed.statusCode, 200);
  assert.ok(typeof viewed.json.content === 'string' && viewed.json.content.startsWith('---\n'));
  assert.ok(Array.isArray(viewed.json.sourceRefs) && viewed.json.sourceRefs.length > 0);
  assert.equal((await apiState('alpha')).skills.managed.length, 0);
  const wrongScope = await request('GET', `/api/candidate?scope=beta&id=${encodeURIComponent(pendingCandidate)}`);
  assert.equal(wrongScope.statusCode, 200);
  assert.equal(wrongScope.json.status, 'rejected');
  assert.equal(Object.hasOwn(wrongScope.json, 'content'), false);
  const denied = await post('/api/skills/approve', { scopeKey: 'alpha', candidateId: pendingCandidate, approvalHash: '0'.repeat(64), requestId: 'wrong-human-hash' });
  assert.equal(denied.statusCode, 200);
  assert.equal(denied.json.status, 'rejected');
  const crossScope = await post('/api/skills/approve', { scopeKey: 'beta', candidateId: pendingCandidate, approvalHash: viewed.json.approvalHash, requestId: 'wrong-human-scope' });
  assert.equal(crossScope.json.status, 'rejected');
  assert.equal((await apiState('alpha')).skills.managed.length, 0);
  assert.equal((await apiState('beta')).skills.managed.length, 0);
});

test('business-level failed fixture or missing management target returns visible rejection, not synthetic success', async () => {
  const failed = await post('/api/skills/learn', { scopeKey: 'alpha', fixture: 'failed' });
  assert.equal(failed.statusCode, 200);
  assert.equal(failed.json.status, 'rejected');
  const missing = await post('/api/memory/approve', { scopeKey: 'alpha', proposalId: 'missing-proposal' });
  assert.equal(missing.statusCode, 200);
  assert.equal(missing.json.status, 'rejected');
  assert.equal((await apiState()).skills.managed.length, 0);
});

test('HTTP forgetting suppresses old stable-task replay without claiming provider/history erasure', async () => {
  const forgot = await post('/api/memory/forget', { scopeKey: 'alpha', kind: 'project', key: 'project.packageManager', requestId: 'http-forget-package' });
  assert.equal(forgot.statusCode, 200);
  assert.equal(forgot.json.status, 'forgotten');
  assert.equal((await apiState()).memory.facts.some(fact => fact.key === 'project.packageManager'), false);
  const replay = await post('/api/memory/ingest', { scopeKey: 'alpha', text: '记住：这个项目使用 pnpm。', requestId: 'stable-http-memory-task' });
  assert.equal(replay.json.status, 'replayed');
  assert.equal((await apiState()).memory.facts.some(fact => fact.key === 'project.packageManager'), false);
});

test('clean service reopen preserves state/candidates/replay but rotates and rejects the old session token', async () => {
  const beforeState = await apiState();
  const previousToken = token;
  const previousPort = workbench.port;
  await workbench.close();
  await workbench.close();
  await assert.rejects(new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port: previousPort, path: '/', method: 'GET', agent: false }, response => { response.resume(); resolve(); });
    req.on('error', reject); req.setTimeout(1000, () => req.destroy(new Error('CLOSED_SERVICE_TIMEOUT'))); req.end();
  }));
  workbench = await startWorkbench({ dataDirectory, port: 0 });
  await bindWorkbench();
  assert.ok(token !== previousToken, 'a new instance must use a fresh random session token');
  assertProtocolDenied(await request('GET', '/api/bootstrap', { headers: { 'x-workbench-token': previousToken } }));
  const afterState = await apiState();
  assert.deepEqual(afterState.memory.facts, beforeState.memory.facts);
  assert.equal(afterState.budget.calls, beforeState.budget.calls);
  assert.ok(afterState.skills.candidates.some(candidate => candidate.candidateId === pendingCandidate));
  assert.equal(afterState.skills.managed.length, 0);
  const replay = await post('/api/memory/ingest', { scopeKey: 'alpha', text: '记住：这个项目使用 pnpm。', requestId: 'stable-http-memory-task' });
  assert.equal(replay.json.status, 'replayed');
  assert.equal((await apiState()).budget.calls, beforeState.budget.calls);
});
