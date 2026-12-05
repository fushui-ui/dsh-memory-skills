/** DSH Storage Domain adapter. No filesystem or fallback backend. */
const FORBIDDEN = new Set(['__proto__', 'prototype', 'constructor']);
const ROOT_KEYS = ['schemaVersion', 'facts', 'proposals', 'operations', 'jobs', 'budget', 'skills'];

export function initialHostState() {
  return { schemaVersion: 1, facts: {}, proposals: {}, operations: {}, jobs: {}, budget: { calls: 0, inputBytes: 0, history: [] } };
}

function jsonCheck(value, seen = new Set()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number' && Number.isFinite(value)) return;
  if (typeof value !== 'object' || seen.has(value)) throw new TypeError('HOST_NON_JSON_STATE');
  if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) throw new TypeError('HOST_NON_JSON_STATE');
  seen.add(value);
  for (const [key, item] of Object.entries(value)) {
    if (FORBIDDEN.has(key)) throw new TypeError('HOST_UNSAFE_STATE_KEY');
    jsonCheck(item, seen);
  }
  seen.delete(value);
}

export function validateHostState(value, maxBytes = 4 * 1024 * 1024) {
  jsonCheck(value);
  if (!value || Array.isArray(value) || value.schemaVersion !== 1 || Object.keys(value).some(key => !ROOT_KEYS.includes(key))) throw new TypeError('HOST_INVALID_STATE');
  for (const key of ['facts', 'proposals', 'operations', 'jobs', 'budget']) {
    if (!value[key] || typeof value[key] !== 'object' || Array.isArray(value[key])) throw new TypeError('HOST_INVALID_STATE');
  }
  if (Object.hasOwn(value, 'skills') && (!value.skills || typeof value.skills !== 'object' || Array.isArray(value.skills))) throw new TypeError('HOST_INVALID_STATE');
  if (!Number.isSafeInteger(value.budget.calls) || value.budget.calls < 0 || !Number.isSafeInteger(value.budget.inputBytes) || value.budget.inputBytes < 0 || !Array.isArray(value.budget.history)) throw new TypeError('HOST_INVALID_STATE');
  if (Buffer.byteLength(JSON.stringify(value), 'utf8') > maxBytes) throw new RangeError('HOST_STATE_BUDGET');
  return value;
}

/** One adapter owns one already-open native Domain handle. DomainFacility.open enforces unique names. */
export class DshDomainStore {
  #domain; #table; #key; #tail = Promise.resolve(); #closed = false; #closing; #maxBytes;
  constructor(domain, table, key, maxBytes) {
    this.#domain = domain; this.#table = table; this.#key = key; this.#maxBytes = maxBytes;
  }
  static async open({ domain, tableName = 'state', recordKey = 'root', initialState = initialHostState, maxStateBytes = 4 * 1024 * 1024 } = {}) {
    if (!domain || typeof domain.table !== 'function' || typeof domain.close !== 'function') throw new TypeError('HOST_DOMAIN_REQUIRED');
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(tableName) || !/^[a-z][a-z0-9-]{0,63}$/.test(recordKey)) throw new TypeError('HOST_INVALID_STORAGE_NAME');
    if (!Number.isSafeInteger(maxStateBytes) || maxStateBytes < 1024 || maxStateBytes > 64 * 1024 * 1024) throw new TypeError('HOST_INVALID_STORAGE_BUDGET');
    const table = domain.table(tableName);
    if (!table || !['get', 'put', 'update'].every(name => typeof table[name] === 'function')) throw new TypeError('HOST_DOMAIN_TABLE_REQUIRED');
    const current = table.get(recordKey);
    if (current === undefined) {
      const state = validateHostState(structuredClone(initialState()), maxStateBytes);
      await table.put(recordKey, { revision: 0, state });
    } else checkEnvelope(current, maxStateBytes);
    return new DshDomainStore(domain, table, recordKey, maxStateBytes);
  }
  async read() {
    if (this.#closed) throw new Error('HOST_STORE_CLOSED');
    await this.#tail;
    const envelope = checkEnvelope(this.#table.get(this.#key), this.#maxBytes);
    return structuredClone(envelope.state);
  }
  transaction(transform) {
    if (this.#closed) return Promise.reject(new Error('HOST_STORE_CLOSED'));
    if (typeof transform !== 'function') return Promise.reject(new TypeError('HOST_TRANSFORM_REQUIRED'));
    const result = this.#tail.then(async () => {
      const before = structuredClone(checkEnvelope(this.#table.get(this.#key), this.#maxBytes));
      const next = structuredClone(before.state);
      const resultValue = await transform(next);
      validateHostState(next, this.#maxBytes);
      if (resultValue !== undefined) jsonCheck(resultValue);
      const detachedResult = structuredClone(resultValue);
      await this.#table.update(this.#key, current => {
        checkEnvelope(current, this.#maxBytes);
        if (current.revision !== before.revision) throw new Error('HOST_STORAGE_CONFLICT');
        if (!Number.isSafeInteger(current.revision + 1)) throw new RangeError('HOST_REVISION_EXHAUSTED');
        return { revision: current.revision + 1, state: structuredClone(next) };
      });
      return detachedResult;
    });
    this.#tail = result.then(() => {}, () => {});
    return result;
  }
  close() {
    if (this.#closing) return this.#closing;
    this.#closed = true;
    this.#closing = this.#tail.then(() => this.#domain.close());
    return this.#closing;
  }
}

function checkEnvelope(value, maxBytes) {
  if (!value || !Number.isSafeInteger(value.revision) || value.revision < 0) throw new TypeError('HOST_INVALID_ENVELOPE');
  validateHostState(value.state, maxBytes);
  return value;
}

/** Called only by a real Loader apply path after explicit peer modules are available. */
export function createNativeDomainSpec({ defineDomain, domainTable, z, domainName = 'dsh-memory-mvp' }) {
  if (typeof defineDomain !== 'function' || typeof domainTable !== 'function' || typeof z?.object !== 'function') throw new TypeError('HOST_DECLARATION_SDK_REQUIRED');
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(domainName)) throw new TypeError('HOST_INVALID_STORAGE_NAME');
  const envelope = z.object({ revision: z.number().int().nonnegative(), state: z.custom(value => {
    try { validateHostState(value); return true; } catch { return false; }
  }) }).strict();
  return defineDomain({ name: domainName, version: 1, tables: { state: domainTable(envelope) } });
}
