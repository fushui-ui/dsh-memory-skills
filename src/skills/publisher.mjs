/** Approved SKILL.md publisher. No loader, scripts, SDK imports or live DSH configuration. */
import * as fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { validScope, boundedString } from '../policy.mjs';
import { validateSkillMarkdown } from './policy.mjs';

const exec = promisify(execFile);
const HEX = /^[a-f0-9]{64}$/;
const VERSION = /^v-[a-f0-9]{32}$/;
const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu;
const CONSTRUCTION = Symbol('approved-publisher');
const sha = value => createHash('sha256').update(value).digest('hex');
const fail = code => { throw new Error(code); };
const own = (object, key) => Object.hasOwn(object, key) ? object[key] : undefined;
function nameCheck(name) { if (typeof name !== 'string' || name.length > 64 || !NAME.test(name) || RESERVED.test(name)) fail('SKILL_INVALID_NAME'); return name; }
function scopeKey(scope) {
  if (!validScope(scope)) fail('SKILL_INVALID_SCOPE');
  return sha(JSON.stringify([scope.userId, scope.profileId, scope.agentId, scope.projectId]));
}
function requestCopy(input) { try { return structuredClone(input); } catch { fail('SKILL_INVALID_REQUEST'); } }
function request(input) {
  const copy = requestCopy(input);
  if (!copy || !boundedString(copy.operationId, 512)) fail('SKILL_INVALID_OPERATION');
  const hashScope = scopeKey(copy.scope); nameCheck(copy.name);
  if (copy.expectedHash !== null && !HEX.test(copy.expectedHash)) fail('SKILL_INVALID_BASE_HASH');
  const validity = validateSkillMarkdown(copy.content, copy.name);
  if (!validity?.ok) fail('SKILL_INVALID_MARKDOWN');
  const hash = sha(copy.content); const operationKey = sha(copy.operationId);
  const payload = { scopeHash: hashScope, name: copy.name, hash, expectedHash: copy.expectedHash, operationKey };
  return { ...payload, content: copy.content, fingerprint: sha(JSON.stringify(payload)) };
}
function versionOf(fingerprint) { return `v-${sha(fingerprint).slice(0, 32)}`; }
function validJournal(journal) {
  if (!journal || journal.schema !== 1 || !HEX.test(journal.scopeHash) || !HEX.test(journal.hash) || !HEX.test(journal.operationKey) || !HEX.test(journal.fingerprint)
    || !VERSION.test(journal.version) || (journal.expectedHash !== null && !HEX.test(journal.expectedHash)) || !Number.isSafeInteger(journal.at) || journal.at < 0) fail('SKILL_INVALID_JOURNAL');
  nameCheck(journal.name);
  const payload = { scopeHash: journal.scopeHash, name: journal.name, hash: journal.hash, expectedHash: journal.expectedHash, operationKey: journal.operationKey };
  if (sha(JSON.stringify(payload)) !== journal.fingerprint || versionOf(journal.fingerprint) !== journal.version) fail('SKILL_INVALID_JOURNAL');
  return journal;
}
function validateManifest(manifest) {
  if (!manifest || manifest.schema !== 1 || !manifest.skills || !manifest.operations || typeof manifest.skills !== 'object' || typeof manifest.operations !== 'object' || Array.isArray(manifest.skills) || Array.isArray(manifest.operations)) fail('SKILL_INVALID_MANIFEST');
  for (const [scopeHash, skills] of Object.entries(manifest.skills)) {
    if (!HEX.test(scopeHash) || !skills || typeof skills !== 'object' || Array.isArray(skills)) fail('SKILL_INVALID_MANIFEST');
    for (const [name, record] of Object.entries(skills)) {
      nameCheck(name);
      if (!record || !HEX.test(record.hash) || !VERSION.test(record.version) || !Array.isArray(record.history) || !record.history.length) fail('SKILL_INVALID_MANIFEST');
      const versions = new Set();
      for (const row of record.history) {
        if (!row || !HEX.test(row.hash) || !VERSION.test(row.version) || !HEX.test(row.operationKey) || !Number.isSafeInteger(row.at) || row.at < 0 || versions.has(row.version)) fail('SKILL_INVALID_MANIFEST');
        versions.add(row.version);
      }
      if (record.history.at(-1).hash !== record.hash || record.history.at(-1).version !== record.version) fail('SKILL_INVALID_MANIFEST');
    }
  }
  for (const [key, row] of Object.entries(manifest.operations)) {
    if (!HEX.test(key) || !row || !HEX.test(row.fingerprint) || !HEX.test(row.scopeHash) || !HEX.test(row.hash) || !VERSION.test(row.version)) fail('SKILL_INVALID_MANIFEST');
    nameCheck(row.name);
    const record = own(own(manifest.skills, row.scopeHash) ?? {}, row.name);
    if (!record?.history.some(version => version.version === row.version && version.hash === row.hash && version.operationKey === key)) fail('SKILL_INVALID_MANIFEST');
  }
  for (const [scopeHash, skills] of Object.entries(manifest.skills)) for (const [name, record] of Object.entries(skills)) for (const version of record.history) {
    const op = own(manifest.operations, version.operationKey);
    if (!op || op.scopeHash !== scopeHash || op.name !== name || op.version !== version.version || op.hash !== version.hash) fail('SKILL_INVALID_MANIFEST');
  }
  return manifest;
}

/** lstat plus Windows ReparsePoint attributes; fail closed if native attribute probe fails. */
async function guard(paths, native = false) {
  const all = new Set();
  for (let candidate of paths) {
    while (true) { all.add(candidate); const parent = path.dirname(candidate); if (parent === candidate) break; candidate = parent; }
  }
  const existing = [];
  for (const file of all) {
    let stat;
    try { stat = await fs.lstat(file); } catch (error) { if (error.code === 'ENOENT') continue; fail('SKILL_UNSAFE_PATH'); }
    if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) fail('SKILL_UNSAFE_PATH');
    existing.push(file);
  }
  if (process.platform === 'win32' && native) {
    const systemRoot = process.env.SystemRoot;
    if (!systemRoot || !path.isAbsolute(systemRoot)) fail('SKILL_REPARSE_CHECK_UNAVAILABLE');
    const command = "$ErrorActionPreference='Stop'; foreach($p in ($env:DSH_SKILL_GUARD_PATHS | ConvertFrom-Json)) { if(((Get-Item -Force -LiteralPath $p).Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { [Console]::Out.Write('REPARSE'); exit 0 } }; [Console]::Out.Write('SAFE')";
    let output;
    try { output = await exec(path.join(systemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command], { windowsHide: true, timeout: 15000, maxBuffer: 128, env: { ...process.env, DSH_SKILL_GUARD_PATHS: JSON.stringify(existing) } }); }
    catch { fail('SKILL_REPARSE_CHECK_UNAVAILABLE'); }
    if (output.stdout !== 'SAFE') fail('SKILL_UNSAFE_PATH');
  }
}
async function read(file, { absent = false, max = 1048576 } = {}) {
  await guard([file]); let handle;
  try {
    handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const stat = await handle.stat(); if (!stat.isFile() || stat.size > max) fail('SKILL_INVALID_FILE');
    const bytes = await handle.readFile(); await guard([file]); return bytes;
  } catch (error) { if (absent && error.code === 'ENOENT') return null; if (/^SKILL_/.test(error.message)) throw error; fail('SKILL_READ_FAILED'); }
  finally { await handle?.close(); }
}
async function knownUnlink(file) {
  const bytes = await read(file, { absent: true });
  if (bytes !== null) { await guard([file]); await fs.unlink(file); }
}
async function atomic(file, bytes, { expectedHash, tag = randomUUID() } = {}) {
  const temporary = path.join(path.dirname(file), `.pending-${tag}.tmp`);
  await guard([file, temporary], true);
  const current = await read(file, { absent: true });
  if (expectedHash !== undefined && (current === null ? null : sha(current)) !== expectedHash) fail('SKILL_FILE_DRIFT');
  let handle;
  try {
    handle = await fs.open(temporary, 'wx', 0o600); await handle.writeFile(bytes); await handle.sync(); await handle.close(); handle = undefined;
    await guard([file, temporary], true);
    const latest = await read(file, { absent: true });
    if (expectedHash !== undefined && (latest === null ? null : sha(latest)) !== expectedHash) fail('SKILL_FILE_DRIFT');
    await fs.rename(temporary, file);
  } catch (error) {
    await handle?.close();
    // Fixed individual file cleanup only; never recursive remove/move.
    try { await knownUnlink(temporary); } catch { /* Unsafe or inaccessible temp remains for inspection. */ }
    if (/^SKILL_/.test(error.message)) throw error;
    fail('SKILL_WRITE_FAILED');
  }
}
async function json(file, absent = false) {
  const bytes = await read(file, { absent }); if (bytes === null) return null;
  try { return { data: JSON.parse(bytes.toString('utf8')), hash: sha(bytes) }; } catch { fail('SKILL_INVALID_JSON'); }
}

export class SafeSkillPublisher {
  #root; #token; #tail = Promise.resolve(); #closed = false; #closing;
  constructor(root, token, capability) { if (capability !== CONSTRUCTION) fail('SKILL_USE_OPEN'); this.#root = root; this.#token = token; }
  static async open(rootDirectory) {
    if (typeof rootDirectory !== 'string' || !path.isAbsolute(rootDirectory) || /[\u0000-\u001f]/u.test(rootDirectory) || /^[/\\]{2}/u.test(rootDirectory)) fail('SKILL_INVALID_ROOT');
    const parsed = path.parse(rootDirectory); const components = rootDirectory.slice(parsed.root.length).split(/[/\\]/u).filter(Boolean);
    if (components.some(part => part === '.' || part === '..' || RESERVED.test(part) || /[:]/u.test(part) || /[. ]$/u.test(part))) fail('SKILL_INVALID_ROOT');
    const root = path.resolve(rootDirectory); await guard([root], true);
    try { await fs.mkdir(root, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') fail('SKILL_ROOT_CREATE_FAILED'); }
    await guard([root], true); if (!(await fs.lstat(root)).isDirectory()) fail('SKILL_INVALID_ROOT');
    const lock = path.join(root, '.publisher.lock'); await guard([lock], true); const token = randomUUID();
    for (let attempt = 0; attempt < 2; attempt++) {
      let handle;
      try { handle = await fs.open(lock, 'wx', 0o600); await handle.writeFile(JSON.stringify({ pid: process.pid, token })); await handle.sync(); await handle.close(); break; }
      catch (error) {
        await handle?.close(); if (error.code !== 'EEXIST' || attempt) fail('SKILL_PUBLISHER_LOCKED');
        const owner = await json(lock); const pid = owner?.data?.pid;
        if (!Number.isSafeInteger(pid) || pid <= 0) fail('SKILL_INVALID_LOCK');
        let alive = true;
        try { process.kill(pid, 0); } catch (probe) { if (probe.code === 'ESRCH') alive = false; }
        if (alive) fail('SKILL_PUBLISHER_LOCKED');
        await knownUnlink(lock);
      }
    }
    const publisher = new SafeSkillPublisher(root, token, CONSTRUCTION);
    try {
      const manifest = await json(path.join(root, 'manifest.json'), true);
      if (!manifest) {
        if ((await fs.readdir(root)).some(name => name !== '.publisher.lock')) fail('SKILL_MANIFEST_MISSING');
        await atomic(path.join(root, 'manifest.json'), JSON.stringify({ schema: 1, skills: {}, operations: {} }), { expectedHash: null });
      } else validateManifest(manifest.data);
      await publisher.#recover(); return publisher;
    } catch (error) { await publisher.close(); throw error; }
  }
  #queue(work) {
    if (this.#closed) return Promise.reject(new Error('SKILL_PUBLISHER_CLOSED'));
    const result = this.#tail.then(async () => { await guard([this.#root, this.#file('manifest.json'), this.#file('.publisher.lock')], true); const owner = await json(this.#file('.publisher.lock')); if (owner.data.token !== this.#token || owner.data.pid !== process.pid) fail('SKILL_LOCK_DRIFT'); await this.#recover(); return work(); });
    this.#tail = result.then(() => {}, () => {}); return result;
  }
  #file(...parts) {
    const result = path.join(this.#root, ...parts); const relative = path.relative(this.#root, result);
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) fail('SKILL_PATH_ESCAPE');
    return result;
  }
  #live(scopeHash, name) { return this.#file('catalogs', scopeHash, name, 'SKILL.md'); }
  #history(scopeHash, name, version) { return this.#file('history', scopeHash, name, `${version}.md`); }
  async #dirs(...parts) {
    let current = this.#root;
    for (const part of parts) {
      current = path.join(current, part); await guard([current]);
      try { await fs.mkdir(current, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') fail('SKILL_DIRECTORY_FAILED'); }
      await guard([current]); if (!(await fs.lstat(current)).isDirectory()) fail('SKILL_UNSAFE_PATH');
    }
  }
  async #manifest() { const loaded = await json(this.#file('manifest.json')); validateManifest(loaded.data); return loaded; }
  async #current(scopeHash, name, manifest) {
    const row = own(own(manifest.skills, scopeHash) ?? {}, name); const file = this.#live(scopeHash, name);
    await guard([file], true); const bytes = await read(file, { absent: true, max: 8192 });
    if (!row && bytes === null) return null;
    if (!row || bytes === null || sha(bytes) !== row.hash) fail('SKILL_FILE_DRIFT');
    const content = bytes.toString('utf8'); if (!validateSkillMarkdown(content, name)?.ok) fail('SKILL_INVALID_MARKDOWN');
    return { name, hash: row.hash, version: row.version, content, path: file };
  }
  current(scope, name) {
    const hashScope = scopeKey(requestCopy(scope)); nameCheck(name);
    return this.#queue(async () => this.#current(hashScope, name, (await this.#manifest()).data));
  }
  catalogRoot(scope) {
    const hashScope = scopeKey(requestCopy(scope));
    return this.#queue(async () => { await this.#dirs('catalogs', hashScope); return this.#file('catalogs', hashScope); });
  }
  publish(input) {
    let approved;
    try { approved = request(input); } catch (error) { return Promise.reject(error); }
    return this.#queue(() => this.#publish(approved));
  }
  async #publish(approved) {
    const loaded = await this.#manifest(); const manifest = loaded.data;
    const current = await this.#current(approved.scopeHash, approved.name, manifest);
    const replay = own(manifest.operations, approved.operationKey);
    if (replay) {
      if (replay.fingerprint !== approved.fingerprint) fail('SKILL_OPERATION_CONFLICT');
      return { status: 'replayed', name: replay.name, hash: replay.hash, version: replay.version, path: this.#live(replay.scopeHash, replay.name) };
    }
    if ((current?.hash ?? null) !== approved.expectedHash) fail('SKILL_STALE_BASE');
    const version = versionOf(approved.fingerprint);
    await this.#dirs('catalogs', approved.scopeHash, approved.name); await this.#dirs('history', approved.scopeHash, approved.name);
    const historical = this.#history(approved.scopeHash, approved.name, version); const oldHistory = await read(historical, { absent: true, max: 8192 });
    if (oldHistory && sha(oldHistory) !== approved.hash) fail('SKILL_HISTORY_DRIFT');
    if (!oldHistory) await atomic(historical, approved.content, { expectedHash: null });
    const journal = { schema: 1, scopeHash: approved.scopeHash, name: approved.name, expectedHash: approved.expectedHash, hash: approved.hash, version, operationKey: approved.operationKey, fingerprint: approved.fingerprint, at: Date.now() };
    await atomic(this.#file('journal.json'), JSON.stringify(journal), { expectedHash: null });
    await this.#recover();
    return { status: 'published', name: approved.name, hash: approved.hash, version, path: this.#live(approved.scopeHash, approved.name) };
  }
  async #recover() {
    const loadedJournal = await json(this.#file('journal.json'), true); if (!loadedJournal) return;
    const j = validJournal(loadedJournal.data); const loaded = await this.#manifest(); const m = loaded.data;
    const historical = await read(this.#history(j.scopeHash, j.name, j.version), { max: 8192 });
    if (sha(historical) !== j.hash || !validateSkillMarkdown(historical.toString('utf8'), j.name)?.ok) fail('SKILL_HISTORY_DRIFT');
    const live = this.#live(j.scopeHash, j.name); await guard([live], true); const actual = await read(live, { absent: true, max: 8192 }); const actualHash = actual === null ? null : sha(actual);
    const committed = own(m.operations, j.operationKey);
    if (committed) {
      if (committed.fingerprint !== j.fingerprint || actualHash !== j.hash) fail('SKILL_RECOVERY_DRIFT');
      await knownUnlink(this.#file('journal.json')); return;
    }
    const prior = own(own(m.skills, j.scopeHash) ?? {}, j.name);
    if ((prior?.hash ?? null) !== j.expectedHash || (actualHash !== j.expectedHash && actualHash !== j.hash)) fail('SKILL_RECOVERY_DRIFT');
    const history = prior ? [...prior.history] : [];
    if (history.some(row => row.version === j.version)) fail('SKILL_RECOVERY_DRIFT');
    history.push({ version: j.version, hash: j.hash, operationKey: j.operationKey, at: j.at });
    if (!Object.hasOwn(m.skills, j.scopeHash)) m.skills[j.scopeHash] = {};
    m.skills[j.scopeHash][j.name] = { hash: j.hash, version: j.version, history };
    m.operations[j.operationKey] = { fingerprint: j.fingerprint, scopeHash: j.scopeHash, name: j.name, hash: j.hash, version: j.version };
    validateManifest(m);
    const encoded = JSON.stringify(m); if (Buffer.byteLength(encoded, 'utf8') > 1048576) fail('SKILL_MANIFEST_BUDGET');
    if (actualHash !== j.hash) await atomic(live, historical, { expectedHash: j.expectedHash });
    await atomic(this.#file('manifest.json'), encoded, { expectedHash: loaded.hash });
    await knownUnlink(this.#file('journal.json'));
  }
  history(scope, name) {
    const hashScope = scopeKey(requestCopy(scope)); nameCheck(name);
    return this.#queue(async () => {
      const manifest = (await this.#manifest()).data; await this.#current(hashScope, name, manifest);
      const record = own(own(manifest.skills, hashScope) ?? {}, name); if (!record) return [];
      const result = [];
      for (const row of [...record.history].reverse()) {
        const content = await read(this.#history(hashScope, name, row.version), { max: 8192 });
        if (sha(content) !== row.hash) fail('SKILL_HISTORY_DRIFT');
        result.push({ ...row });
      }
      return result;
    });
  }
  restore(input) {
    const copy = requestCopy(input); const hashScope = scopeKey(copy?.scope); nameCheck(copy?.name);
    if (!VERSION.test(copy?.version)) return Promise.reject(new Error('SKILL_INVALID_VERSION'));
    return this.#queue(async () => {
      const m = (await this.#manifest()).data; await this.#current(hashScope, copy.name, m);
      const record = own(own(m.skills, hashScope) ?? {}, copy.name);
      const selected = record?.history.find(row => row.version === copy.version); if (!selected) fail('SKILL_VERSION_NOT_FOUND');
      const bytes = await read(this.#history(hashScope, copy.name, copy.version), { max: 8192 }); if (sha(bytes) !== selected.hash) fail('SKILL_HISTORY_DRIFT');
      return this.#publish(request({ ...copy, content: bytes.toString('utf8') }));
    });
  }
  close() {
    if (this.#closing) return this.#closing; this.#closed = true;
    this.#closing = this.#tail.then(async () => {
      const lock = await json(this.#file('.publisher.lock'), true);
      if (lock?.data?.token !== this.#token) fail('SKILL_LOCK_DRIFT');
      await knownUnlink(this.#file('.publisher.lock'));
    });
    return this.#closing;
  }
}
