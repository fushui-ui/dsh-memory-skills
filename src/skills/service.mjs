import { createHash } from 'node:crypto';
import { boundedString, validScope, isPlainRecord, scopeFor, sameScope } from '../policy.mjs';
import { preflightTask, validateReview, renderSkillMarkdown, validateSkillMarkdown, validSkillName } from './policy.mjs';

const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const contentHash = (content) => createHash('sha256').update(content).digest('hex');
const HASH = /^[a-f0-9]{64}$/u;
const own = (object, key) => Object.hasOwn(object, key) ? object[key] : undefined;
const scopeKey = (scope) => scopeFor(scope, 'project');
const workflowId = (scope, workflowKey) => 'workflow-' + hash([scopeKey(scope), workflowKey]);
const approvalOf = (candidate) => hash([
  scopeKey(candidate.scope), candidate.workflowKey, candidate.name, candidate.contentHash, candidate.baseHash,
]);
const failure = (reason) => ({ status: 'failed', reason });
const rejection = (reason) => ({ status: 'rejected', reason });

function skillsState(state) {
  if (state.skills === undefined) state.skills = { candidates: {}, jobs: {}, operations: {}, workflows: {} };
  if (!isPlainRecord(state.skills)
    || !['candidates', 'jobs', 'operations', 'workflows'].every((key) => isPlainRecord(state.skills[key]))
    || !isPlainRecord(state.budget) || !Number.isSafeInteger(state.budget.calls)
    || !Number.isSafeInteger(state.budget.inputBytes) || !Array.isArray(state.budget.history)) {
    throw new Error('SKILLS_STATE_INVALID');
  }
  return state.skills;
}

function taskDigest(task) {
  return hash([task.id, scopeKey(task.scope), task.source.kind, task.source.sessionId, task.source.seq,
    task.status, task.reusable, task.workflowKey, task.name, task.description,
    task.steps.map((step) => [step.id, step.instruction, step.verification])]);
}

function references(task, review) {
  return [{ taskId: task.id, sessionId: task.source.sessionId, seq: task.source.seq,
    stepIds: review.steps.map((step) => step.sourceStepId) }];
}

function mergeReferences(left, right) {
  const result = [...left];
  for (const ref of right) if (!result.some((old) => JSON.stringify(old) === JSON.stringify(ref))) result.push(ref);
  return result.slice(-32);
}

function safeCurrent(current, name) {
  if (current === null) return null;
  if (!isPlainRecord(current) || current.name !== name || typeof current.content !== 'string'
    || !HASH.test(current.hash) || contentHash(current.content) !== current.hash
    || !validateSkillMarkdown(current.content, name).ok) throw new Error('SKILL_CURRENT_INVALID');
  return current;
}

function candidateMetadata(candidate) {
  return {
    candidateId: candidate.candidateId, scope: candidate.scope, workflowKey: candidate.workflowKey,
    name: candidate.name, contentHash: candidate.contentHash, baseHash: candidate.baseHash,
    approvalHash: candidate.approvalHash, sourceRefs: candidate.sourceRefs, status: candidate.status,
  };
}

function resolveWorkflow(skills, task) {
  const id = workflowId(task.scope, task.workflowKey);
  const workflow = own(skills.workflows, id);
  if (workflow && workflow.name !== task.name) return { error: 'workflow_rename_refused' };
  for (const other of Object.values(skills.workflows)) {
    if (sameScope(other.scope, task.scope, 'project') && other.name === task.name && other.workflowKey !== task.workflowKey) {
      return { error: 'skill_name_collision' };
    }
  }
  return { id, workflow };
}

/** Candidate governance only: learning never invokes the publisher's mutation API. */
export class SkillLearningService {
  constructor({ store, publisher, reviewer, maxCalls = 100, maxInputBytes = 65536, maxAttempts = 2 } = {}) {
    if (!store || typeof store.read !== 'function' || typeof store.transaction !== 'function'
      || !publisher || !['current', 'publish', 'history', 'restore'].every((key) => typeof publisher[key] === 'function')
      || !reviewer || typeof reviewer.review !== 'function'
      || !Number.isSafeInteger(maxCalls) || maxCalls < 0
      || !Number.isSafeInteger(maxInputBytes) || maxInputBytes < 0
      || !Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 10) {
      throw new TypeError('SKILLS_CONFIGURATION_INVALID');
    }
    this.store = store;
    this.publisher = publisher;
    this.reviewer = reviewer;
    this.maxCalls = maxCalls;
    this.maxInputBytes = maxInputBytes;
    this.maxAttempts = maxAttempts;
    this._tail = Promise.resolve();
  }

  _enqueue(run) {
    const result = this._tail.then(run);
    this._tail = result.then(() => {}, () => {});
    return result.catch(() => failure('skills_state_error'));
  }

  learn(task) {
    try { task = structuredClone(task); }
    catch { return Promise.resolve(rejection('invalid_task')); }
    const admission = preflightTask(task);
    if (!admission.ok) return Promise.resolve(rejection(admission.reason));
    return this._enqueue(() => this._learn(task));
  }

  async _learn(task) {
    const jobId = 'skill-job-' + hash([scopeKey(task.scope), task.id]);
    const inputDigest = taskDigest(task);
    const inputBytes = Buffer.byteLength(JSON.stringify(task), 'utf8');
    const setup = await this.store.transaction((state) => {
      const skills = skillsState(state);
      const workflow = resolveWorkflow(skills, task);
      if (workflow.error) return { done: rejection(workflow.error) };
      const prior = own(skills.jobs, jobId);
      if (prior && prior.inputDigest !== inputDigest) return { done: rejection('task_payload_changed') };
      if (prior?.status === 'completed') return { done: { ...prior.result, status: 'replayed' } };
      if (prior?.status === 'rejected') return { done: rejection(prior.reason) };
      if (!prior) skills.jobs[jobId] = {
        jobId, inputDigest, sourceRefs: [{ taskId: task.id, sessionId: task.source.sessionId, seq: task.source.seq }],
        status: 'pending', attempts: 0,
      };
      return { attempts: skills.jobs[jobId].attempts };
    });
    if (setup.done) return setup.done;
    let current;
    try { current = safeCurrent(await this.publisher.current(task.scope, task.name), task.name); }
    catch { return failure('publisher_state_unavailable'); }
    while (true) {
      const reservation = await this.store.transaction((state) => {
        const skills = skillsState(state);
        const job = skills.jobs[jobId];
        if (job.attempts >= this.maxAttempts) {
          job.status = 'failed'; job.reason = 'review_attempts_exhausted';
          return { result: failure('review_attempts_exhausted') };
        }
        if (state.budget.calls >= this.maxCalls || state.budget.inputBytes + inputBytes > this.maxInputBytes) {
          job.status = 'budget_exhausted';
          return { result: { status: 'budget_exhausted', reason: 'review_budget_exhausted' } };
        }
        job.attempts += 1;
        job.status = 'reviewing';
        state.budget.calls += 1;
        state.budget.inputBytes += inputBytes;
        state.budget.history.push({ component: 'skills', jobId, attempt: job.attempts, inputBytes });
        return { attempt: job.attempts };
      });
      if (reservation.result) return reservation.result;
      let review;
      try { review = structuredClone(await this.reviewer.review(structuredClone(task), { attempt: reservation.attempt })); }
      catch {
        await this.store.transaction((state) => { skillsState(state).jobs[jobId].status = 'failed'; });
        continue;
      }
      const validation = validateReview(review, task);
      if (!validation.ok) {
        await this.store.transaction((state) => {
          const job = skillsState(state).jobs[jobId]; job.status = 'rejected'; job.reason = validation.reason;
        });
        return rejection(validation.reason);
      }
      let content;
      try { content = renderSkillMarkdown(review); }
      catch {
        await this.store.transaction((state) => {
          const job = skillsState(state).jobs[jobId]; job.status = 'rejected'; job.reason = 'skill_render_rejected';
        });
        return rejection('skill_render_rejected');
      }
      const desiredHash = contentHash(content);
      const baseHash = current?.hash ?? null;
      return this.store.transaction((state) => {
        const skills = skillsState(state);
        const workflow = resolveWorkflow(skills, task);
        if (workflow.error) {
          skills.jobs[jobId].status = 'rejected'; skills.jobs[jobId].reason = workflow.error;
          return rejection(workflow.error);
        }
        const refs = references(task, review);
        let result;
        if (baseHash === desiredHash) {
          result = { status: 'deduplicated', baseHash };
        } else {
          const candidateId = 'skill-candidate-' + hash([scopeKey(task.scope), task.workflowKey, task.name, desiredHash, baseHash]);
          let candidate = own(skills.candidates, candidateId);
          if (candidate?.status === 'stale') {
            skills.jobs[jobId].status = 'rejected'; skills.jobs[jobId].reason = 'stale_candidate';
            return rejection('stale_candidate');
          }
          const reused = candidate !== undefined;
          if (!candidate) {
            candidate = {
              candidateId, scope: scopeKey(task.scope), workflowKey: task.workflowKey, name: task.name,
              content, contentHash: desiredHash, baseHash, sourceRefs: refs, status: 'pending',
            };
            candidate.approvalHash = approvalOf(candidate);
            skills.candidates[candidateId] = candidate;
          } else candidate.sourceRefs = mergeReferences(candidate.sourceRefs, refs);
          result = { status: reused ? 'deduplicated' : 'proposed', candidateId,
            approvalHash: candidate.approvalHash, baseHash };
        }
        if (!workflow.workflow) skills.workflows[workflow.id] = {
          scope: scopeKey(task.scope), workflowKey: task.workflowKey, name: task.name,
        };
        const job = skills.jobs[jobId];
        job.status = 'completed'; job.result = result;
        return result;
      });
    }
  }

  async listCandidates(scope) {
    try { scope = structuredClone(scope); } catch { return rejection('invalid_scope'); }
    if (!validScope(scope)) return rejection('invalid_scope');
    await this._tail;
    const state = await this.store.read();
    if (state.skills === undefined) return [];
    return Object.values(skillsState(state).candidates)
      .filter((candidate) => ['pending', 'stale'].includes(candidate.status) && sameScope(candidate.scope, scope, 'project'))
      .map((candidate) => structuredClone(candidateMetadata(candidate)));
  }

  async viewCandidate(candidateId, scope) {
    try { scope = structuredClone(scope); } catch { return rejection('invalid_scope'); }
    if (!boundedString(candidateId, 128) || !validScope(scope)) return rejection('invalid_candidate_request');
    await this._tail;
    const state = await this.store.read();
    const candidate = state.skills && own(skillsState(state).candidates, candidateId);
    if (!candidate || !sameScope(candidate.scope, scope, 'project')) return rejection('candidate_not_accessible');
    let current;
    try { current = safeCurrent(await this.publisher.current(scope, candidate.name), candidate.name); }
    catch { return { ...structuredClone(candidate), baseContent: null, baseChanged: true, currentState: 'unavailable' }; }
    return {
      ...structuredClone(candidate), baseContent: current?.hash === candidate.baseHash ? current.content : null,
      currentContent: current?.content ?? null, currentHash: current?.hash ?? null,
      baseChanged: (current?.hash ?? null) !== candidate.baseHash,
    };
  }

  approve(candidateId, scope, options) {
    try { ({ scope, options } = structuredClone({ scope, options })); }
    catch { return Promise.resolve(rejection('invalid_approval')); }
    if (!boundedString(candidateId, 128) || !validScope(scope) || !isPlainRecord(options)
      || Object.keys(options).length !== 2 || !HASH.test(options.approvalHash)
      || !boundedString(options.requestId, 512)) return Promise.resolve(rejection('invalid_approval'));
    return this._enqueue(() => this._approve(candidateId, scope, options));
  }

  async _markStale(candidateId) {
    await this.store.transaction((state) => {
      const candidate = own(skillsState(state).candidates, candidateId);
      if (candidate && candidate.status !== 'published') candidate.status = 'stale';
    });
  }

  async _approve(candidateId, scope, options) {
    const opId = 'skill-approve-' + hash([scopeKey(scope), options.requestId]);
    const requestDigest = hash([candidateId, options.approvalHash]);
    const state = await this.store.read();
    const skills = state.skills && skillsState(state);
    const candidate = skills && own(skills.candidates, candidateId);
    if (!candidate || !sameScope(candidate.scope, scope, 'project')) return rejection('candidate_not_accessible');
    if (candidate.contentHash !== contentHash(candidate.content) || approvalOf(candidate) !== candidate.approvalHash
      || options.approvalHash !== candidate.approvalHash || !validateSkillMarkdown(candidate.content, candidate.name).ok) {
      return rejection('approval_hash_mismatch');
    }
    const prior = own(skills.operations, opId);
    if (prior && prior.requestDigest !== requestDigest) return rejection('approval_request_changed');
    if (prior?.status === 'completed') return { ...prior.result, status: 'replayed' };
    if (candidate.status === 'published') return { status: 'replayed', candidateId,
      name: candidate.name, hash: candidate.contentHash };
    if (candidate.status !== 'pending') return rejection('stale_candidate');
    let current;
    try { current = safeCurrent(await this.publisher.current(scope, candidate.name), candidate.name); }
    catch { await this._markStale(candidateId); return rejection('publisher_state_untrusted'); }
    const currentHash = current?.hash ?? null;
    if (currentHash !== candidate.baseHash && !(prior?.status === 'prepared' && currentHash === candidate.contentHash)) {
      await this._markStale(candidateId);
      return rejection('stale_base');
    }
    await this.store.transaction((next) => {
      const table = skillsState(next).operations;
      const existing = own(table, opId);
      if (existing && existing.requestDigest !== requestDigest) throw new Error('APPROVAL_OPERATION_DRIFT');
      if (!existing) table[opId] = { status: 'prepared', requestDigest, candidateId,
        approvalHash: candidate.approvalHash, baseHash: candidate.baseHash, contentHash: candidate.contentHash };
    });
    let receipt;
    try {
      receipt = await this.publisher.publish({ scope, name: candidate.name, content: candidate.content,
        expectedHash: candidate.baseHash, operationId: opId });
    } catch {
      try {
        const after = safeCurrent(await this.publisher.current(scope, candidate.name), candidate.name);
        if ((after?.hash ?? null) !== candidate.baseHash && after?.hash !== candidate.contentHash) await this._markStale(candidateId);
      } catch { await this._markStale(candidateId); }
      return failure('publication_failed');
    }
    const result = { status: receipt.status, candidateId, name: receipt.name, hash: receipt.hash,
      version: receipt.version, path: receipt.path };
    try {
      await this.store.transaction((next) => {
        const table = skillsState(next);
        const live = table.candidates[candidateId];
        if (!live || live.approvalHash !== candidate.approvalHash || live.contentHash !== candidate.contentHash) {
          throw new Error('APPROVAL_CANDIDATE_DRIFT');
        }
        live.status = 'published';
        for (const other of Object.values(table.candidates)) {
          if (other.candidateId !== candidateId && other.workflowKey === candidate.workflowKey
            && sameScope(other.scope, scope, 'project') && other.status === 'pending') other.status = 'stale';
        }
        table.operations[opId].status = 'completed'; table.operations[opId].result = result;
      });
    } catch { return failure('publication_state_commit_failed'); }
    return result;
  }

  restore(scope, name, version, options) {
    try { ({ scope, options } = structuredClone({ scope, options })); }
    catch { return Promise.resolve(rejection('invalid_restore')); }
    if (!validScope(scope) || !validSkillName(name) || typeof version !== 'string' || !/^v-[a-f0-9]{32}$/u.test(version)
      || !isPlainRecord(options) || Object.keys(options).length !== 2 || !HASH.test(options.expectedHash)
      || !boundedString(options.requestId, 512)) return Promise.resolve(rejection('invalid_restore'));
    return this._enqueue(async () => {
      const operationId = 'skill-restore-' + hash([scopeKey(scope), options.requestId]);
      const requestDigest = hash([name, version, options.expectedHash]);
      const prior = await this.store.transaction((state) => {
        const table = skillsState(state).operations;
        const old = own(table, operationId);
        if (old && old.requestDigest !== requestDigest) return { result: rejection('restore_request_changed') };
        if (old?.status === 'completed') return { result: { ...old.result, status: 'replayed' } };
        if (!old) table[operationId] = { requestDigest, status: 'prepared', name, version, expectedHash: options.expectedHash };
        return {};
      });
      if (prior.result) return prior.result;
      let receipt;
      try { receipt = await this.publisher.restore({ scope, name, version,
        expectedHash: options.expectedHash, operationId }); }
      catch { return failure('restore_failed'); }
      const result = { status: receipt.status, name: receipt.name, hash: receipt.hash,
        version: receipt.version, path: receipt.path };
      try {
        await this.store.transaction((state) => {
          const operation = skillsState(state).operations[operationId];
          if (operation.requestDigest !== requestDigest) throw new Error('RESTORE_OPERATION_DRIFT');
          operation.status = 'completed'; operation.result = result;
        });
      } catch { return failure('restore_state_commit_failed'); }
      return result;
    });
  }
}
