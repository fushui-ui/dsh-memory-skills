import { createHash } from 'node:crypto';
import { preflightEvidence } from './policy.mjs';
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const clone = value => structuredClone(value);
export class MemoryPipeline {
  constructor({ store, domain, extractor, maxCalls = 100, maxInputBytes = 65536, maxAttempts = 2, maxJobs = 256 }) {
    if (!store || !domain || typeof extractor?.extract !== 'function') throw new TypeError('PIPELINE_DEPENDENCIES_INVALID');
    for (const n of [maxCalls, maxInputBytes, maxAttempts, maxJobs]) if (!Number.isSafeInteger(n) || n < 1) throw new TypeError('BUDGET_INVALID');
    this.store = store; this.domain = domain; this.extractor = extractor;
    this.maxCalls = maxCalls; this.maxInputBytes = maxInputBytes; this.maxAttempts = maxAttempts; this.maxJobs = maxJobs; this.tail = Promise.resolve();
  }
  ingest(input) {
    let evidence;
    try { evidence = clone(input); } catch { return Promise.resolve({ status: 'rejected', reason: 'EVIDENCE_INVALID' }); }
    const work = this.tail.then(() => this._run(evidence));
    this.tail = work.then(() => {}, () => {}); return work;
  }
  async _run(evidence) {
    if (this.domain.mode === 'off') return { status: 'rejected', reason: 'MODE_OFF' };
    const preflight = preflightEvidence(evidence);
    if (!preflight.ok) return { status: 'rejected', reason: preflight.reason || 'EVIDENCE_REJECTED' };
    const identity = [evidence.scope.userId, evidence.scope.profileId, evidence.scope.agentId, evidence.scope.projectId, evidence.taskId];
    const jobId = hash(identity);
    const digest = hash({ id: evidence.id, taskId: evidence.taskId, scope: identity.slice(0,4), source: evidence.source, text: evidence.text });
    const admitted = await this.store.transaction(state => {
      const old = state.jobs[jobId];
      if (old) {
        if (old.digest !== digest) return { status: 'rejected', reason: 'TASK_INPUT_CHANGED' };
        if (old.status === 'completed') return { status: 'replayed', results: clone(old.results), attempts: old.attempts };
        return { status: 'admitted' };
      }
      if (Object.keys(state.jobs).length >= this.maxJobs) return { status: 'rejected', reason: 'QUEUE_CAPACITY' };
      state.jobs[jobId] = { digest, status: 'queued', attempts: 0, sourceRef: { evidenceId: evidence.id, sessionId: evidence.source.sessionId, seq: evidence.source.seq }, results: [] };
      return { status: 'admitted' };
    });
    if (admitted.status !== 'admitted') return admitted;
    const inputBytes = Buffer.byteLength(evidence.text, 'utf8');
    for (;;) {
      const reservation = await this.store.transaction(state => {
        const job = state.jobs[jobId];
        if (job.attempts >= this.maxAttempts) { job.status = 'failed'; job.error = 'ATTEMPTS_EXHAUSTED'; return { ok: false, status: 'failed', attempts: job.attempts, reason: 'ATTEMPTS_EXHAUSTED' }; }
        if (state.budget.calls >= this.maxCalls || state.budget.inputBytes + inputBytes > this.maxInputBytes) {
          job.status = 'budget_exhausted'; return { ok: false, status: 'budget_exhausted', attempts: job.attempts, reason: 'BUDGET_EXHAUSTED' };
        }
        job.attempts++; job.status = 'running'; state.budget.calls++; state.budget.inputBytes += inputBytes;
        state.budget.history.push({ jobId, attempt: job.attempts, inputBytes });
        return { ok: true, attempt: job.attempts };
      });
      if (!reservation.ok) { const { ok, ...result } = reservation; return result; }
      let candidates;
      try {
        candidates = clone(await this.extractor.extract(clone(evidence), { attempt: reservation.attempt }));
        if (!Array.isArray(candidates) || candidates.length > 8 || Buffer.byteLength(JSON.stringify(candidates), 'utf8') > 8192) throw new Error('MODEL_OUTPUT_INVALID');
      } catch {
        await this.store.transaction(state => { state.jobs[jobId].status = 'failed'; state.jobs[jobId].error = 'EXTRACTOR_FAILED'; });
        continue;
      }
      candidates = clone(candidates);
      const candidateDigest = hash(candidates);
      const outputStable = await this.store.transaction(state => {
        const job = state.jobs[jobId];
        if (job.candidateDigest && job.candidateDigest !== candidateDigest) {
          job.status = 'failed'; job.error = 'OUTPUT_CHANGED_ON_RETRY'; return false;
        }
        job.candidateDigest = candidateDigest; return true;
      });
      if (!outputStable) return { status: 'failed', reason: 'OUTPUT_CHANGED_ON_RETRY', attempts: reservation.attempt };
      const results = [];
      try {
        for (let index = 0; index < candidates.length; index++) {
          results.push(await this.domain.apply(candidates[index], evidence, `${jobId}:${index}`));
        }
      } catch {
        // Prior candidate effects may already be durable. Preserve stable operation IDs and
        // require matching resubmission; never echo an exception or pretend all effects rolled back.
        try {
          await this.store.transaction(state => { state.jobs[jobId].status = 'failed'; state.jobs[jobId].error = 'SUBMISSION_FAILED'; });
        } catch { return { status: 'failed', reason: 'SUBMISSION_STATE_UNKNOWN', attempts: reservation.attempt }; }
        return { status: 'failed', reason: 'SUBMISSION_FAILED', attempts: reservation.attempt };
      }
      // Source facts carry stable operation IDs; crash before this job mark safely replays effects.
      return this.store.transaction(state => {
        const job = state.jobs[jobId]; job.status = 'completed'; job.results = clone(results); delete job.error;
        return { status: 'completed', results: clone(results), attempts: job.attempts };
      });
    }
  }
}
