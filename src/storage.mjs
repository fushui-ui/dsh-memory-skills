import { mkdir, open, readFile, rename, unlink, lstat } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { randomUUID } from 'node:crypto';

export function initialState() {
  return { schemaVersion: 1, facts: {}, proposals: {}, operations: {}, jobs: {}, budget: { calls: 0, inputBytes: 0, history: [] } };
}
function assertJson(value, seen = new Set()) {
  if (value === null || ['string', 'boolean'].includes(typeof value)) return;
  if (typeof value === 'number' && Number.isFinite(value)) return;
  if (typeof value !== 'object' || seen.has(value)) throw new Error('STATE_NOT_JSON');
  if (!Array.isArray(value) && ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw new Error('STATE_NOT_JSON');
  seen.add(value);
  for (const [key, item] of Object.entries(value)) {
    if (['__proto__', 'prototype', 'constructor'].includes(key)) throw new Error('STATE_UNSAFE_KEY');
    assertJson(item, seen);
  }
  seen.delete(value);
}
function validateState(state) {
  assertJson(state);
  if (!state || state.schemaVersion !== 1) throw new Error('STATE_SCHEMA_INVALID');
  for (const name of ['facts', 'proposals', 'operations', 'jobs']) {
    if (!state[name] || typeof state[name] !== 'object' || Array.isArray(state[name])) throw new Error('STATE_SCHEMA_INVALID');
  }
  if (!state.budget || !Number.isSafeInteger(state.budget.calls) || state.budget.calls < 0 || !Number.isSafeInteger(state.budget.inputBytes) || state.budget.inputBytes < 0 || !Array.isArray(state.budget.history)) throw new Error('STATE_SCHEMA_INVALID');
}
async function rejectLink(path) {
  try { if ((await lstat(path)).isSymbolicLink()) throw new Error('STORE_SYMLINK_REFUSED'); }
  catch (e) { if (e.code !== 'ENOENT') throw e; }
}
/** Standalone test carrier; actual DSH uses its Storage Domain adapter, not this backend. */
export class JsonFileStore {
  static async open(directory, { maxStateBytes = 4 * 1024 * 1024 } = {}) {
    if (!Number.isSafeInteger(maxStateBytes) || maxStateBytes < 512) throw new TypeError('MAX_STATE_BYTES_INVALID');
    const dir = resolve(directory);
    await rejectLink(dir);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const statePath = join(dir, 'memory-state.json');
    const lockPath = join(dir, 'memory-state.lock');
    await rejectLink(statePath); await rejectLink(lockPath);
    let lock;
    try { lock = await open(lockPath, 'wx', 0o600); }
    catch (e) { if (e.code === 'EEXIST') throw new Error('STORE_LOCKED'); throw e; }
    const token = randomUUID();
    try {
      await lock.writeFile(JSON.stringify({ pid: process.pid, token })); await lock.sync(); await lock.close();
      let state;
      try {
        const raw = await readFile(statePath);
        if (raw.length > maxStateBytes) throw new Error('STATE_SIZE_LIMIT');
        state = JSON.parse(raw.toString('utf8'));
      } catch (e) { if (e.code !== 'ENOENT') throw e; state = initialState(); }
      validateState(state);
      return new JsonFileStore(dir, state, token, maxStateBytes);
    } catch (e) { await lock.close().catch(() => {}); await unlink(lockPath).catch(() => {}); throw e; }
  }
  constructor(dir, state, token, maxStateBytes) {
    this.directory = dir; this.statePath = join(dir, 'memory-state.json'); this.lockPath = join(dir, 'memory-state.lock');
    this._state = structuredClone(state); this._token = token; this._limit = maxStateBytes; this._tail = Promise.resolve(); this._closing = false;
  }
  async read() { await this._tail; if (this._closing) throw new Error('STORE_CLOSED'); return structuredClone(this._state); }
  transaction(fn) {
    if (this._closing) return Promise.reject(new Error('STORE_CLOSED'));
    const work = this._tail.then(async () => {
      const next = structuredClone(this._state); const result = await fn(next);
      const committed = structuredClone(next); validateState(committed);
      const detachedResult = structuredClone(result);
      if (detachedResult !== undefined) assertJson(detachedResult);
      const bytes = Buffer.from(JSON.stringify(committed) + '\n');
      if (bytes.length > this._limit) throw new Error('STATE_SIZE_LIMIT');
      const temp = join(this.directory, `.memory-state-${randomUUID()}.tmp`);
      try {
        const handle = await open(temp, 'wx', 0o600);
        try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
        await rename(temp, this.statePath);
      } catch (e) { await unlink(temp).catch(() => {}); throw e; }
      this._state = committed;
      return detachedResult;
    });
    this._tail = work.then(() => {}, () => {}); return work;
  }
  async close() {
    if (this._closing) return this._closePromise;
    this._closing = true;
    this._closePromise = this._tail.then(async () => {
      const owner = JSON.parse(await readFile(this.lockPath, 'utf8'));
      if (owner.token !== this._token) throw new Error('STORE_LOCK_OWNERSHIP_CHANGED');
      await unlink(this.lockPath);
    });
    return this._closePromise;
  }
}
