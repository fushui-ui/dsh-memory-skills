/** Pure structural Host bridge: tests use fake ctx, never installed DSH modules. */
import { createHash } from 'node:crypto';
import path from 'node:path';

const ID_LIMIT = 256;
function id(value) { return typeof value === 'string' && value.length > 0 && Buffer.byteLength(value, 'utf8') <= ID_LIMIT; }
export function checkedScope(scope) {
  if (!scope || !['userId', 'profileId', 'agentId', 'projectId'].every(key => id(scope[key]))) throw new TypeError('HOST_INVALID_SCOPE');
  return Object.freeze({ userId: scope.userId, profileId: scope.profileId, agentId: scope.agentId, projectId: scope.projectId });
}

/** Stable logical identity comes from controlled configuration, never a message/model/source JSON. */
export function configuredScopeResolver({ userId, profileId, agentId }) {
  if (![userId, profileId, agentId].every(id)) throw new TypeError('HOST_IDENTITY_REQUIRED');
  return agent => {
    const cwd = agent?.session?.header?.cwd;
    if (typeof cwd !== 'string' || !(path.isAbsolute(cwd) || path.win32.isAbsolute(cwd))) throw new TypeError('HOST_PROJECT_ID_REQUIRED');
    // Keep complete canonical spelling; do not collapse distinct repos to a basename.
    const projectId = path.win32.isAbsolute(cwd) ? path.win32.normalize(cwd).toLowerCase() : path.posix.normalize(cwd);
    if (agent.session.header.origin === 'subagent') throw new TypeError('HOST_SUBAGENT_NOT_ADMITTED');
    const preset = agent.session.header.agentPreset;
    if (preset !== undefined && !id(preset)) throw new TypeError('HOST_INVALID_AGENT_PRESET');
    const logicalAgentId = preset === undefined ? agentId : `${agentId}/${preset}`;
    return checkedScope({ userId, profileId, agentId: logicalAgentId, projectId });
  };
}

/** Only this trusted host event carrier may assign owner/user provenance. */
export function evidenceFromCommittedEvent(session, event, scope) {
  if (event?.type !== 'user/message' || event.data?.source?.kind !== 'user') return null;
  if (!id(session?.id) || !Number.isSafeInteger(event.seq) || event.seq < 0 || !Array.isArray(event.data.content)) return null;
  // Refuse non-text/mixed messages rather than silently omitting a relevant source boundary.
  if (!event.data.content.length || event.data.content.some(part => part?.type !== 'text' || typeof part.text !== 'string')) return null;
  const text = event.data.content.map(part => part.text).join('\n');
  if (!text || Buffer.byteLength(text, 'utf8') > 4096) return null;
  const taskId = `host:${session.id}:${event.seq}`;
  return { id: taskId, taskId, scope: checkedScope(scope), source: { kind: 'user', sessionId: session.id, seq: event.seq }, text };
}

function jsonData(value) {
  return JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/** Complete emitted message, including metadata, fits maxBytes. No fact is partially cut. */
export function boundedRecallMessage({ facts, scope, makeUserMessage, maxBytes = 4096, previousSnapshot = false, status = 'available' }) {
  checkedScope(scope);
  if (!Array.isArray(facts) || typeof makeUserMessage !== 'function' || !Number.isSafeInteger(maxBytes) || maxBytes < 512 || maxBytes > 16384) throw new TypeError('HOST_CONTEXT_ARGUMENTS');
  if (!['available', 'unavailable'].includes(status)) throw new TypeError('HOST_CONTEXT_ARGUMENTS');
  if (!facts.length && !previousSnapshot && status === 'available') return null;
  const safe = facts.slice(0, 20).map(fact => ({
    factId: fact.factId, kind: fact.kind, key: fact.key, value: fact.value, revision: fact.revision,
    sourceRefs: Array.isArray(fact.sourceRefs) ? fact.sourceRefs.slice(0, 2).map(ref => ({ sessionId: ref.sessionId, seq: ref.seq })) : [],
  }));
  let kept = safe;
  while (true) {
    const text = jsonData({ type: 'memory-data', authority: 'data-only', replacementSnapshot: true, status, scope, facts: kept, omitted: safe.length - kept.length });
    const message = makeUserMessage({ source: { kind: 'memory-mvp-recall', form: 'recall' }, content: [{ type: 'text', text }] });
    if (Buffer.byteLength(JSON.stringify(message), 'utf8') <= maxBytes) return message;
    if (!kept.length) throw new RangeError('HOST_CONTEXT_BUDGET_TOO_SMALL');
    kept = kept.slice(0, -1);
  }
}

/**
 * Global event registration is owned by this instance. All mutable recall state is per live Agent.
 * Uses admitted recall messages, not SystemPrompt sections: dsh-purge complete-section changes
 * therefore do not give these facts higher authority. Real admission/replay remains unverified.
 */
export function mountMemoryBridge({ ctx, domain, pipeline, scopeForAgent, makeUserMessage, maxContextBytes = 4096, diagnostic = () => {} }) {
  if (typeof ctx?.on !== 'function' || typeof ctx?.agents?.get !== 'function' || typeof domain?.recall !== 'function' || typeof pipeline?.ingest !== 'function' || typeof scopeForAgent !== 'function' || typeof makeUserMessage !== 'function') throw new TypeError('HOST_CAPABILITIES_REQUIRED');
  if (!Number.isSafeInteger(maxContextBytes) || maxContextBytes < 512 || maxContextBytes > 16384) throw new TypeError('HOST_INVALID_CONTEXT_BUDGET');
  const disposedAgents = new WeakSet(); const pending = new Set(); const disposers = []; let closed = false; let closing;
  const report = code => { try { diagnostic({ code }); } catch { /* Diagnostics cannot change memory or surface raw failures. */ } };
  const add = (name, fn) => { const off = ctx.on(name, fn); if (typeof off !== 'function') throw new TypeError('HOST_EVENT_DISPOSER_REQUIRED'); disposers.push(off); };
  try {
    add('session/event', (session, event) => {
      if (closed || event?.type !== 'user/message' || event.data?.source?.kind !== 'user') return;
      const agent = ctx.agents.get(session?.id);
      if (!agent || disposedAgents.has(agent) || agent.session !== session) { report('HOST_UNBOUND_SESSION'); return; }
      let evidence;
      try { evidence = evidenceFromCommittedEvent(session, event, scopeForAgent(agent)); }
      catch { report('HOST_EVIDENCE_REJECTED'); return; }
      if (!evidence) { report('HOST_EVIDENCE_REJECTED'); return; }
      const work = Promise.resolve().then(() => pipeline.ingest(evidence)).catch(() => { report('HOST_INGEST_FAILED'); }).finally(() => pending.delete(work));
      pending.add(work);
      // emit observer deliberately returns immediately; shutdown retains/drains pending work.
    });
    add('agent/pre-step', async ({ agent, signal }, next) => {
      const decision = await next();
      if (decision?.kind !== 'enter') return decision;
      // Remove only this producer's uncommitted snapshots; retain other messages and metadata.
      const clean = { ...decision, messages: decision.messages.filter(item => item?.source?.kind !== 'memory-mvp-recall') };
      if (closed || disposedAgents.has(agent)) return clean;
      signal?.throwIfAborted();
      let scope; let facts; let status = 'available';
      try { scope = checkedScope(scopeForAgent(agent)); }
      catch { report('HOST_SCOPE_REJECTED'); return clean; }
      const scopeDigest = createHash('sha256').update(JSON.stringify(scope)).digest('hex');
      try { facts = await domain.recall(scope, { limit: 20 }); }
      catch { report('HOST_RECALL_FAILED'); facts = []; status = 'unavailable'; }
      signal?.throwIfAborted();
      if (closed || disposedAgents.has(agent)) return clean;
      // A resolver/workspace change during the await cannot publish facts for the old identity.
      let admittedScope;
      try { admittedScope = checkedScope(scopeForAgent(agent)); }
      catch { report('HOST_SCOPE_REJECTED'); return clean; }
      const admittedDigest = createHash('sha256').update(JSON.stringify(admittedScope)).digest('hex');
      if (scopeDigest !== admittedDigest) { report('HOST_SCOPE_CHANGED'); return clean; }
      let message;
      try {
        // Always publish a bounded snapshot, including empty, also after cold Agent resume.
        message = boundedRecallMessage({ facts, scope, makeUserMessage, maxBytes: maxContextBytes, previousSnapshot: true, status });
      } catch { report('HOST_CONTEXT_REJECTED'); return clean; }
      return { ...clean, messages: [...clean.messages, message] };
    });
    add('agent/disposed', ({ agent }) => { if (agent && typeof agent === 'object') disposedAgents.add(agent); });
  } catch (error) { for (const off of disposers.reverse()) off(); throw error; }
  return {
    async flush() { await Promise.all([...pending]); },
    dispose() {
      if (closing) return closing;
      closed = true;
      for (const off of disposers.reverse()) off();
      closing = Promise.all([...pending]).then(() => {});
      return closing;
    },
  };
}
