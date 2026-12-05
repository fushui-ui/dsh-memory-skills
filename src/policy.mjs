/** Deterministic, deliberately narrow admission policy; not a semantic classifier. */
const ENCODER = new TextEncoder();
const SCOPE_KEYS = ['userId', 'profileId', 'agentId', 'projectId'];
const DANGEROUS = new Set(['__proto__', 'prototype', 'constructor']);
const SUPPORTED = new Map([
  ['response.language', { kind: 'personal', values: ['中文', '简体中文', 'English'] }],
  ['project.packageManager', { kind: 'project', values: ['pnpm', 'npm', 'yarn'] }],
]);

export function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

export function boundedString(value, maxBytes = 512) {
  return typeof value === 'string' && value.trim().length > 0
    && ENCODER.encode(value).byteLength <= maxBytes && !/[\u0000-\u001f\u007f]/u.test(value);
}

export function validScope(scope) {
  return isPlainRecord(scope) && Object.keys(scope).length === SCOPE_KEYS.length
    && SCOPE_KEYS.every((key) => Object.hasOwn(scope, key) && boundedString(scope[key]));
}

export function scopeFor(scope, kind) {
  const result = { userId: scope.userId, profileId: scope.profileId, agentId: scope.agentId };
  if (kind === 'project') result.projectId = scope.projectId;
  return result;
}

export function sameScope(left, right, kind) {
  const keys = kind === 'personal' ? SCOPE_KEYS.slice(0, 3) : SCOPE_KEYS;
  return isPlainRecord(left) && isPlainRecord(right) && keys.every((key) => left[key] === right[key]);
}

/** Best effort only. Unknown, encoded or novel credentials cannot all be recognized. */
export function sensitiveText(text) {
  return /(?:-----BEGIN (?:[A-Z ]*PRIVATE KEY|OPENSSH PRIVATE KEY)-----|\b(?:sk[-_]|gh[pousr]_|github_pat_|AKIA)[A-Za-z0-9_\-]{8,}|\bBearer\s+[A-Za-z0-9._~+\/-]{8,}|\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|(?:api[ _-]?key|access[ _-]?token|secret|password|密码|密钥|口令)\s*(?:[=:：]|是|为)\s*\S+)/iu.test(text);
}

function onlyKeys(object, keys) {
  return Object.keys(object).every((key) => keys.includes(key) && !DANGEROUS.has(key));
}

export function preflightEvidence(evidence) {
  if (!isPlainRecord(evidence)
    || !onlyKeys(evidence, ['id', 'taskId', 'scope', 'source', 'text'])
    || !boundedString(evidence.id) || !boundedString(evidence.taskId)
    || !validScope(evidence.scope) || !isPlainRecord(evidence.source)
    || !onlyKeys(evidence.source, ['kind', 'sessionId', 'seq'])
    || !boundedString(evidence.source.sessionId)
    || !Number.isSafeInteger(evidence.source.seq) || evidence.source.seq < 0
    || typeof evidence.text !== 'string' || !evidence.text.trim()
    || ENCODER.encode(evidence.text).byteLength > 4096
    || /\u0000/u.test(evidence.text)) return { ok: false, reason: 'invalid_evidence' };
  if (evidence.source.kind !== 'user') return { ok: false, reason: 'untrusted_origin' };
  if (sensitiveText(evidence.text)) return { ok: false, reason: 'sensitive_input' };
  return { ok: true };
}

function bare(text) {
  return text.trim().replace(/[。.!！]+$/u, '').trim();
}

/** The carrier supplies origin; this parser only recognizes the documented fixtures. */
export function groundedStatement(text) {
  const statement = bare(text);
  let match = /^(记住|更正)\s*[：:]\s*这个项目(?:使用|改用)\s*(pnpm|npm|yarn)$/u.exec(statement);
  if (match) return {
    action: match[1] === '记住' ? 'remember' : 'correct', kind: 'project',
    key: 'project.packageManager', value: match[2], autoEligible: true,
  };
  match = /^(记住|更正)\s*[：:]\s*我偏好使用\s*(中文|简体中文|English)\s*回复$/u.exec(statement);
  if (match) return {
    action: match[1] === '记住' ? 'remember' : 'correct', kind: 'personal',
    key: 'response.language', value: match[2], autoEligible: true,
  };
  if (/^忘记这个项目的包管理器偏好$/u.test(statement)) return {
    action: 'forget', kind: 'project', key: 'project.packageManager', autoEligible: true,
  };
  if (/^忘记我的(?:回复语言|语言|中文回复)偏好$/u.test(statement)) return {
    action: 'forget', kind: 'personal', key: 'response.language', autoEligible: true,
  };
  match = /^(记住|更正)\s*[：:]\s*(.+)$/u.exec(statement);
  if (match && !/[\r\n]/u.test(match[2])) return {
    action: match[1] === '记住' ? 'remember' : 'correct', statement: match[2], autoEligible: false,
  };
  return undefined;
}

export function validateCandidate(candidate, evidence) {
  const admission = preflightEvidence(evidence);
  if (!admission.ok) return admission;
  if (!isPlainRecord(candidate) || !onlyKeys(candidate, ['kind', 'key', 'value', 'action', 'quote'])
    || !['personal', 'project'].includes(candidate.kind)
    || !['remember', 'correct', 'forget'].includes(candidate.action)
    || !boundedString(candidate.key, 128)
    || !/^[A-Za-z][A-Za-z0-9_-]*(?:\.[A-Za-z][A-Za-z0-9_-]*)*$/u.test(candidate.key)
    || candidate.key.split('.').some((part) => DANGEROUS.has(part))) {
    return { ok: false, reason: 'invalid_candidate' };
  }
  if (candidate.action !== 'forget' && !boundedString(candidate.value, 1024)) {
    return { ok: false, reason: 'invalid_candidate' };
  }
  if (candidate.action === 'forget' && candidate.value !== undefined) return { ok: false, reason: 'invalid_candidate' };
  if (candidate.quote !== undefined && (typeof candidate.quote !== 'string' || !candidate.quote.trim()
    || ENCODER.encode(candidate.quote).byteLength > 4096 || !evidence.text.includes(candidate.quote))) {
    return { ok: false, reason: 'fabricated_quote' };
  }
  if (sensitiveText([candidate.key, candidate.value ?? '', candidate.quote ?? ''].join('\n'))) {
    return { ok: false, reason: 'sensitive_candidate' };
  }
  const grounded = groundedStatement(evidence.text);
  if (!grounded || grounded.action !== candidate.action) return { ok: false, reason: 'ungrounded_action' };
  if (grounded.autoEligible) {
    if (candidate.kind !== grounded.kind || candidate.key !== grounded.key
      || candidate.value !== grounded.value) return { ok: false, reason: 'ungrounded_fact' };
    return { ok: true, autoEligible: true };
  }
  // A model cannot turn a supported-key contradiction into a human-looking proposal.
  if (SUPPORTED.has(candidate.key) || candidate.action === 'forget'
    || !grounded.statement.includes(candidate.value)
    || !/^(?:我|我的|这个项目|本项目)/u.test(grounded.statement)
    || !/(?:偏好|约定|要求|使用|工作时间|总是|默认|习惯)/u.test(grounded.statement)) {
    return { ok: false, reason: 'ungrounded_fact' };
  }
  const statementKind = /^(?:这个项目|本项目)/u.test(grounded.statement) ? 'project' : 'personal';
  if (candidate.kind !== statementKind) return { ok: false, reason: 'scope_mismatch' };
  return { ok: true, autoEligible: false };
}
