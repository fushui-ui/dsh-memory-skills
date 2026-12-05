import { createHash } from 'node:crypto';
import {
  preflightEvidence, validateCandidate, boundedString, validScope, scopeFor, sameScope, isPlainRecord,
} from './policy.mjs';

const REF_LIMIT = 32;
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const own = (object, key) => Object.hasOwn(object, key) ? object[key] : undefined;
const normalizeValue = (value) => value.normalize('NFKC').trim().replace(/\s+/gu, ' ');
const canonicalValue = (candidate) => candidate.key === 'response.language' && candidate.value === '简体中文'
  ? '中文' : normalizeValue(candidate.value);
const refsFor = (evidence) => [{ evidenceId: evidence.id, sessionId: evidence.source.sessionId, seq: evidence.source.seq }];

function requireTables(state) {
  if (!isPlainRecord(state) || !['facts', 'proposals', 'operations'].every((key) => isPlainRecord(state[key]))) {
    throw new TypeError('invalid_memory_state');
  }
}

function nowFrom(clock) {
  const value = clock();
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError('invalid_clock');
  return value;
}

function factIdentity(candidate, scope) {
  return 'fact-' + digest([scopeFor(scope, candidate.kind), candidate.kind, candidate.key]).slice(0, 40);
}

function appendRefs(oldRefs, newRefs) {
  const refs = Array.isArray(oldRefs) ? oldRefs : [];
  const combined = [...refs];
  for (const ref of newRefs) {
    if (!combined.some((old) => old.evidenceId === ref.evidenceId && old.sessionId === ref.sessionId && old.seq === ref.seq)) {
      combined.push(ref);
    }
  }
  return combined.slice(-REF_LIMIT);
}

function aggregateFor(factId, candidate, scope, now) {
  return {
    factId, kind: candidate.kind, key: candidate.key, scope: scopeFor(scope, candidate.kind),
    revisions: [], currentRevisionId: null, aggregateRevision: 0, forgetEpoch: 0,
    appliedOperationIds: [], createdAt: now, updatedAt: now,
  };
}

function activeRevision(aggregate) {
  if (!aggregate || aggregate.forgetEpoch > 0 || !Array.isArray(aggregate.revisions)) return undefined;
  return aggregate.revisions.find((revision) => revision.id === aggregate.currentRevisionId && revision.status === 'active');
}

function scrubFact(state, aggregate, now) {
  for (const revision of aggregate.revisions) {
    delete revision.value;
    revision.status = 'tombstoned';
  }
  aggregate.currentRevisionId = null;
  aggregate.conflicted = false;
  aggregate.forgetEpoch += 1;
  aggregate.aggregateRevision += 1;
  aggregate.updatedAt = now;
  aggregate.forgottenAt = now;
  for (const proposal of Object.values(state.proposals)) {
    if (proposal.factId === aggregate.factId) {
      delete proposal.value;
      proposal.status = 'tombstoned';
    }
  }
}

function publish(aggregate, value, refs, now, operationId) {
  const prior = activeRevision(aggregate);
  if (prior) prior.status = 'superseded';
  const revision = aggregate.revisions.reduce((max, item) => Math.max(max, item.revision), 0) + 1;
  const next = { id: 'r' + revision, revision, status: 'active', value, sourceRefs: refs, createdAt: now };
  aggregate.revisions.push(next);
  aggregate.currentRevisionId = next.id;
  aggregate.conflicted = false;
  aggregate.aggregateRevision += 1;
  aggregate.updatedAt = now;
  aggregate.appliedOperationIds = [...aggregate.appliedOperationIds, operationId].slice(-128);
  return { status: prior ? 'corrected' : 'created', factId: aggregate.factId };
}

function proposalFor(state, aggregate, factId, candidate, evidence, now) {
  const baseRevision = aggregate?.aggregateRevision ?? 0;
  const forgetEpoch = aggregate?.forgetEpoch ?? 0;
  const scope = scopeFor(evidence.scope, candidate.kind);
  const proposalId = 'proposal-' + digest([
    scope, factId, candidate.action, canonicalValue(candidate), baseRevision, forgetEpoch,
  ]).slice(0, 40);
  const existing = own(state.proposals, proposalId);
  if (existing && ['pending', 'conflict'].includes(existing.status)) {
    existing.sourceRefs = appendRefs(existing.sourceRefs, refsFor(evidence));
    return proposalId;
  }
  state.proposals[proposalId] = {
    proposalId, factId, kind: candidate.kind, key: candidate.key, value: canonicalValue(candidate),
    action: candidate.action, scope, baseRevision, forgetEpoch, status: 'pending',
    sourceRefs: refsFor(evidence), createdAt: now,
  };
  return proposalId;
}

/** Stores only admitted fact values, proposals and source references, never evidence text. */
export class MemoryDomain {
  constructor({ store, clock = () => Date.now(), mode = 'auto' } = {}) {
    if (!store || typeof store.read !== 'function' || typeof store.transaction !== 'function'
      || typeof clock !== 'function' || !['off', 'propose', 'auto'].includes(mode)) {
      throw new TypeError('invalid_domain_configuration');
    }
    this.store = store;
    this.clock = clock;
    this.mode = mode;
  }

  async apply(candidate, evidence, operationId) {
    // Admission and the queued durable write must observe the same detached input.
    // Otherwise a caller can mutate a previously admitted object while it awaits its write slot.
    try {
      const detached = structuredClone({ candidate, evidence });
      candidate = detached.candidate;
      evidence = detached.evidence;
    } catch {
      return { status: 'rejected', reason: 'invalid_input' };
    }
    const admission = preflightEvidence(evidence);
    if (!admission.ok) return { status: 'rejected', reason: admission.reason };
    const policy = validateCandidate(candidate, evidence);
    if (!policy.ok) return { status: 'rejected', reason: policy.reason };
    if (!boundedString(operationId, 512)) return { status: 'rejected', reason: 'invalid_operation' };
    const now = nowFrom(this.clock);
    const factId = factIdentity(candidate, evidence.scope);
    const admittedScope = scopeFor(evidence.scope, 'project');
    const opKey = 'operation-' + digest([admittedScope, operationId]);
    const requestDigest = digest([
      candidate.kind, candidate.key, candidate.action, candidate.value ?? null, candidate.quote ?? null,
      evidence.id, evidence.taskId, admittedScope, evidence.source.kind,
      evidence.source.sessionId, evidence.source.seq, evidence.text,
    ]);
    return this.store.transaction((state) => {
      requireTables(state);
      const existingOperation = own(state.operations, opKey);
      if (existingOperation) {
        if (existingOperation.requestDigest !== requestDigest) return { status: 'rejected', reason: 'operation_conflict' };
        return {
          status: 'replayed',
          ...(existingOperation.result.factId ? { factId: existingOperation.result.factId } : {}),
          ...(existingOperation.result.proposalId ? { proposalId: existingOperation.result.proposalId } : {}),
        };
      }
      const finish = (result) => {
        state.operations[opKey] = { requestDigest, factId, result, at: now };
        return result;
      };
      let aggregate = own(state.facts, factId);
      if (candidate.action === 'forget') {
        if (!aggregate) state.facts[factId] = aggregate = aggregateFor(factId, candidate, evidence.scope, now);
        scrubFact(state, aggregate, now);
        return finish({ status: 'forgotten', factId });
      }
      if (aggregate?.forgetEpoch > 0) return finish({ status: 'suppressed', factId, reason: 'forgotten_fact' });
      if (this.mode === 'off') return finish({ status: 'suppressed', reason: 'mode_off' });
      const current = activeRevision(aggregate);
      if (current && !aggregate.conflicted && canonicalValue({ key: aggregate.key, value: current.value }) === canonicalValue(candidate)) {
        current.sourceRefs = appendRefs(current.sourceRefs, refsFor(evidence));
        aggregate.aggregateRevision += 1;
        aggregate.updatedAt = now;
        return finish({ status: 'deduplicated', factId });
      }
      if (current && candidate.action !== 'correct') {
        if (!aggregate.conflicted) {
          aggregate.conflicted = true;
          aggregate.aggregateRevision += 1;
          aggregate.updatedAt = now;
        }
        const proposalId = proposalFor(state, aggregate, factId, candidate, evidence, now);
        state.proposals[proposalId].status = 'conflict';
        return finish({ status: 'conflict', factId, proposalId, reason: 'explicit_correction_required' });
      }
      if (this.mode === 'propose' || !policy.autoEligible) {
        const proposalId = proposalFor(state, aggregate, factId, candidate, evidence, now);
        return finish({ status: 'proposed', factId, proposalId });
      }
      if (!aggregate) state.facts[factId] = aggregate = aggregateFor(factId, candidate, evidence.scope, now);
      return finish(publish(aggregate, canonicalValue(candidate), refsFor(evidence), now, opKey));
    });
  }

  async recall(scope, { query = '', limit = 10 } = {}) {
    if (!validScope(scope) || typeof query !== 'string' || new TextEncoder().encode(query).byteLength > 4096
      || !Number.isSafeInteger(limit) || limit < 0 || limit > 100) throw new TypeError('invalid_recall_request');
    scope = structuredClone(scope);
    const now = nowFrom(this.clock);
    const state = await this.store.read();
    requireTables(state);
    const search = query.normalize('NFKC').toLocaleLowerCase();
    const facts = [];
    for (const aggregate of Object.values(state.facts)) {
      if (!sameScope(aggregate.scope, scope, aggregate.kind) || aggregate.conflicted) continue;
      const current = activeRevision(aggregate);
      if (!current || typeof current.value !== 'string') continue;
      const expiresAt = current.expiresAt ?? aggregate.expiresAt;
      if (expiresAt !== undefined && (!Number.isSafeInteger(expiresAt) || expiresAt <= now)) continue;
      if (search && ![aggregate.key, current.value].some((value) => value.normalize('NFKC').toLocaleLowerCase().includes(search))) continue;
      facts.push({ factId: aggregate.factId, kind: aggregate.kind, key: aggregate.key, value: current.value,
        revision: current.revision, sourceRefs: structuredClone(current.sourceRefs) });
    }
    return facts.sort((left, right) => left.factId.localeCompare(right.factId)).slice(0, limit);
  }

  async listProposals(scope) {
    if (!validScope(scope)) throw new TypeError('invalid_scope');
    scope = structuredClone(scope);
    const state = await this.store.read();
    requireTables(state);
    return Object.values(state.proposals)
      .filter((proposal) => ['pending', 'conflict'].includes(proposal.status) && sameScope(proposal.scope, scope, proposal.kind))
      .map((proposal) => structuredClone(proposal));
  }

  /** Trusted local management API; not an extractor candidate or an automatic grammar escape. */
  async forgetFact(selector, scope, requestId) {
    try {
      const detached = structuredClone({ selector, scope });
      selector = detached.selector;
      scope = detached.scope;
    } catch {
      return { status: 'rejected', reason: 'invalid_forget_request' };
    }
    if (!isPlainRecord(selector) || Object.keys(selector).length !== 2
      || !Object.hasOwn(selector, 'kind') || !Object.hasOwn(selector, 'key')
      || !['personal', 'project'].includes(selector.kind)
      || !boundedString(selector.key, 128)
      || !/^[A-Za-z][A-Za-z0-9_-]*(?:\.[A-Za-z][A-Za-z0-9_-]*)*$/u.test(selector.key)
      || selector.key.split('.').some((part) => ['__proto__', 'prototype', 'constructor'].includes(part))
      || !validScope(scope) || !boundedString(requestId, 512)) {
      return { status: 'rejected', reason: 'invalid_forget_request' };
    }
    const factId = factIdentity(selector, scope);
    const opKey = 'management-forget-' + digest([scopeFor(scope, selector.kind), requestId]);
    const requestDigest = digest([scopeFor(scope, selector.kind), selector.kind, selector.key]);
    const now = nowFrom(this.clock);
    return this.store.transaction((state) => {
      requireTables(state);
      const prior = own(state.operations, opKey);
      if (prior) return prior.requestDigest === requestDigest
        ? { status: 'replayed', factId }
        : { status: 'rejected', reason: 'operation_conflict' };
      let aggregate = own(state.facts, factId);
      if (!aggregate) state.facts[factId] = aggregate = aggregateFor(factId, selector, scope, now);
      scrubFact(state, aggregate, now);
      const result = { status: 'forgotten', factId };
      state.operations[opKey] = { requestDigest, factId, result, at: now };
      return result;
    });
  }

  async approve(proposalId, scope) {
    if (!boundedString(proposalId, 128) || !validScope(scope)) return { status: 'rejected', reason: 'invalid_approval' };
    scope = structuredClone(scope);
    const now = nowFrom(this.clock);
    return this.store.transaction((state) => {
      requireTables(state);
      const proposal = own(state.proposals, proposalId);
      if (!proposal || !sameScope(proposal.scope, scope, proposal.kind)) return { status: 'rejected', reason: 'proposal_not_accessible' };
      if (proposal.status === 'approved') return { status: 'replayed', factId: proposal.factId, proposalId };
      if (!['pending', 'conflict'].includes(proposal.status)) return { status: 'rejected', reason: 'proposal_not_pending' };
      let aggregate = own(state.facts, proposal.factId);
      if ((aggregate?.forgetEpoch ?? 0) > 0 || proposal.forgetEpoch !== (aggregate?.forgetEpoch ?? 0)) {
        delete proposal.value;
        proposal.status = 'tombstoned';
        return { status: 'rejected', reason: 'forgotten_fact' };
      }
      if (proposal.baseRevision !== (aggregate?.aggregateRevision ?? 0)) {
        proposal.status = 'stale';
        return { status: 'rejected', reason: 'stale_proposal' };
      }
      if (typeof proposal.value !== 'string') return { status: 'rejected', reason: 'invalid_proposal' };
      if (!aggregate) state.facts[proposal.factId] = aggregate = aggregateFor(proposal.factId, proposal, scope, now);
      const result = publish(aggregate, canonicalValue(proposal), structuredClone(proposal.sourceRefs), now, 'approval-' + proposalId);
      proposal.status = 'approved';
      proposal.approvedAt = now;
      return { ...result, proposalId };
    });
  }
}
