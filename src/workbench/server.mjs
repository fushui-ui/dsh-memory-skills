import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createWorkbench, assertWorkbenchOwnedPath, WORKBENCH_PROJECT_ROOT } from './application.mjs';

const BODY_LIMIT = 32768;
const API_METHODS = new Map([
  ['/api/bootstrap', 'GET'], ['/api/state', 'GET'], ['/api/candidate', 'GET'],
  ['/api/memory/ingest', 'POST'], ['/api/memory/forget', 'POST'], ['/api/memory/approve', 'POST'],
  ['/api/skills/learn', 'POST'], ['/api/skills/approve', 'POST'], ['/api/skills/restore', 'POST'],
]);
const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; object-src 'none'",
  'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
};
class ProtocolError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code; }
}
function countHeader(request, name) {
  let count = 0;
  for (let index = 0; index < request.rawHeaders.length; index += 2) if (request.rawHeaders[index].toLowerCase() === name) count++;
  return count;
}
function json(response, status, value, extra = {}) {
  response.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8', ...extra });
  response.end(JSON.stringify(value));
}
function refused(response, status, reason, extra) { json(response, status, { status: 'rejected', reason }, extra); }
function tokenMatches(supplied, token) {
  if (typeof supplied !== 'string' || !/^[a-f0-9]{64}$/u.test(supplied)) return false;
  return timingSafeEqual(Buffer.from(supplied, 'hex'), token);
}
function readJson(request) {
  return new Promise((resolve, reject) => {
    let size = 0, done = false, chunks = [];
    const fail = (status, code) => { if (!done) { done = true; chunks = []; reject(new ProtocolError(status, code)); } };
    const length = request.headers['content-length'];
    if (length !== undefined && (!/^\d+$/u.test(length) || Number(length) > BODY_LIMIT)) {
      request.resume(); fail(413, 'BODY_TOO_LARGE'); return;
    }
    request.on('data', (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > BODY_LIMIT) { fail(413, 'BODY_TOO_LARGE'); return; }
      chunks.push(chunk);
    });
    request.on('end', () => {
      if (done) return;
      try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
        const value = JSON.parse(text);
        if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('NOT_OBJECT');
        done = true; chunks = []; resolve(value);
      } catch { fail(400, 'INVALID_JSON_BODY'); }
    });
    request.on('aborted', () => fail(400, 'INCOMPLETE_BODY'));
    request.on('error', () => fail(400, 'INCOMPLETE_BODY'));
  });
}

/** Importing this module never listens; the only permitted bind address is literal loopback IPv4. */
export async function startWorkbench({ dataDirectory = 'data/workbench', port = 0, host = '127.0.0.1' } = {}) {
  if (host !== '127.0.0.1' || !Number.isInteger(port) || port < 0 || port > 65535) throw new Error('WORKBENCH_LISTEN_REFUSED');
  const token = randomBytes(32);
  let app, server;
  try {
    const assets = new Map();
    for (const [route, filename, type] of [
      ['/', 'index.html', 'text/html; charset=utf-8'], ['/index.html', 'index.html', 'text/html; charset=utf-8'],
      ['/app.js', 'app.js', 'text/javascript; charset=utf-8'], ['/style.css', 'style.css', 'text/css; charset=utf-8'],
    ]) {
      const file = await assertWorkbenchOwnedPath(join(WORKBENCH_PROJECT_ROOT, 'workbench', filename));
      const bytes = await readFile(file);
      const content = filename === 'index.html'
        ? bytes.toString('utf8').replace(/(<meta\s+name="workbench-token"\s+content=")[^"]*("\s*\/?>)/u, `$1${token.toString('hex')}$2`) : bytes;
      if (filename === 'index.html' && !content.includes(`name="workbench-token" content="${token.toString('hex')}"`)) {
        throw new Error('WORKBENCH_HTML_TOKEN_SLOT_MISSING');
      }
      assets.set(route, { content, type });
    }
    app = await createWorkbench({ dataDirectory });
    let expectedHost, origin;
    server = createServer({ maxHeaderSize: 16384 }, async (request, response) => {
      try {
        if (countHeader(request, 'host') !== 1 || request.headers.host !== expectedHost) throw new ProtocolError(403, 'HOST_REFUSED');
        if (countHeader(request, 'origin') > 1 || (request.headers.origin !== undefined && request.headers.origin !== origin)) {
          throw new ProtocolError(403, 'ORIGIN_REFUSED');
        }
        if (typeof request.url !== 'string' || request.url.length > 8192 || !request.url.startsWith('/')
          || request.url.startsWith('//') || request.url.includes('%') || request.url.includes('\\')) {
          throw new ProtocolError(400, 'REQUEST_TARGET_REFUSED');
        }
        const parsed = new URL(request.url, origin);
        if (parsed.pathname.startsWith('/api')) {
          if (countHeader(request, 'x-workbench-token') !== 1 || !tokenMatches(request.headers['x-workbench-token'], token)) {
            throw new ProtocolError(403, 'TOKEN_REFUSED');
          }
          const expectedMethod = API_METHODS.get(parsed.pathname);
          if (!expectedMethod) throw new ProtocolError(404, 'ROUTE_NOT_FOUND');
          if (request.method !== expectedMethod) {
            refused(response, 405, 'METHOD_REFUSED', { Allow: expectedMethod }); request.resume(); return;
          }
          let body;
          if (request.method === 'POST') {
            if (countHeader(request, 'content-type') !== 1
              || !/^application\/json(?:\s*;\s*charset=utf-8)?$/iu.test(request.headers['content-type'] ?? '')
              || (request.headers['content-encoding'] !== undefined && request.headers['content-encoding'] !== 'identity')) {
              throw new ProtocolError(415, 'JSON_CONTENT_TYPE_REQUIRED');
            }
            body = await readJson(request);
          } else if (request.headers['transfer-encoding'] || Number(request.headers['content-length'] ?? 0) > 0) {
            throw new ProtocolError(400, 'GET_BODY_REFUSED');
          }
          const result = await app.dispatch(request.method, parsed.pathname, parsed.searchParams, body);
          const status = result?.status === 'rejected' && ['INVALID_REQUEST', 'INVALID_SCOPE', 'UNKNOWN_ROUTE'].includes(result.reason) ? 400
            : result?.status === 'failed' && result.reason === 'WORKBENCH_OPERATION_FAILED' ? 500 : 200;
          json(response, status, result);
          return;
        }
        const asset = assets.get(parsed.pathname);
        if (!asset || parsed.search) throw new ProtocolError(404, 'ROUTE_NOT_FOUND');
        if (request.method !== 'GET') { refused(response, 405, 'METHOD_REFUSED', { Allow: 'GET' }); request.resume(); return; }
        response.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': asset.type }); response.end(asset.content);
      } catch (error) {
        request.resume();
        if (!response.headersSent) refused(response, error instanceof ProtocolError ? error.status : 500,
          error instanceof ProtocolError ? error.code : 'WORKBENCH_REQUEST_FAILED', { Connection: 'close' });
        else response.end();
      }
    });
    server.requestTimeout = 15000; server.headersTimeout = 10000; server.keepAliveTimeout = 2000;
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => { server.removeListener('error', reject); resolve(); });
    });
    const actualPort = server.address().port;
    expectedHost = `127.0.0.1:${actualPort}`; origin = `http://${expectedHost}`;
    let closePromise;
    return { url: origin, port: actualPort, close() {
      if (!closePromise) closePromise = new Promise((resolve, reject) => {
        server.close((error) => error ? reject(new Error('WORKBENCH_HTTP_CLOSE_FAILED')) : resolve());
        server.closeIdleConnections();
      }).then(() => app.close());
      return closePromise;
    } };
  } catch {
    if (server?.listening) await new Promise((resolve) => server.close(resolve));
    try { await app?.close(); } catch { /* Cleanup contains all private implementation errors. */ }
    throw new Error('WORKBENCH_START_FAILED');
  }
}
