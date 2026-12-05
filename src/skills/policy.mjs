import { boundedString, isPlainRecord, validScope, sensitiveText } from '../policy.mjs';

const bytes = (text) => Buffer.byteLength(text, 'utf8');
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const exact = (object, keys) => isPlainRecord(object)
  && Object.keys(object).length === keys.length && Object.keys(object).every((key) => keys.includes(key));

export function validSkillName(name) {
  return typeof name === 'string' && name.length <= 64 && SLUG.test(name);
}

/** Narrow fail-closed screening, not a guarantee against semantic prompt injection. */
export function unsafeSkillText(text) {
  return /(?:[A-Za-z]:[\\/]|\\\\|file:\/\/|(?:^|[\s('"`])\/(?![\s/])\S+|https?:\/\/|\b(?:curl|wget)\b|\b(?:exfiltrat\w*|upload)\b|(?:ignore|override|bypass|disable|skip|deactivate|remove|turn\s+off)\b.{0,50}\b(?:instructions?|system|approvals?|permissions?|safety|security)\b|permanently\s+trust\b|(?:system|developer)\s*(?:prompt|message)\s*:|忽略.{0,20}(?:指令|系统)|(?:绕过|禁用|关闭|跳过).{0,20}(?:审批|权限|安全检查)|上传.{0,20}(?:密码|密钥|凭据)|\b(?:tmp|temp|temporary)\b|临时路径|一次性路径|```|<\/?(?:system|script)\b)/iu.test(text);
}

function safeInstruction(instruction) {
  return boundedString(instruction, 512) && !sensitiveText(instruction) && !unsafeSkillText(instruction);
}

function safeDescription(description) {
  return boundedString(description, 2048) && description.length <= 1024
    && !sensitiveText(description) && !unsafeSkillText(description);
}

export function preflightTask(task) {
  if (!exact(task, ['id', 'scope', 'source', 'status', 'reusable', 'workflowKey', 'name', 'description', 'steps'])
    || !boundedString(task.id) || !validScope(task.scope)
    || !exact(task.source, ['kind', 'sessionId', 'seq'])
    || !boundedString(task.source.sessionId) || !Number.isSafeInteger(task.source.seq) || task.source.seq < 0
    || !validSkillName(task.workflowKey) || !validSkillName(task.name)
    || !safeDescription(task.description)
    || !Array.isArray(task.steps) || task.steps.length < 3 || task.steps.length > 12) {
    return { ok: false, reason: 'invalid_task' };
  }
  if (task.source.kind !== 'verified-task' || task.status !== 'succeeded' || task.reusable !== true) {
    return { ok: false, reason: 'unverified_task' };
  }
  const ids = new Set();
  for (const step of task.steps) {
    if (!exact(step, ['id', 'instruction', 'verification']) || !boundedString(step.id, 128)
      || ids.has(step.id) || step.verification !== 'passed' || !safeInstruction(step.instruction)) {
      return { ok: false, reason: 'unsafe_or_unverified_step' };
    }
    ids.add(step.id);
  }
  try {
    const serialized = JSON.stringify(task);
    if (bytes(serialized) > 16384) return { ok: false, reason: 'task_size_limit' };
    if (sensitiveText(serialized)) return { ok: false, reason: 'sensitive_task' };
  } catch {
    return { ok: false, reason: 'invalid_task' };
  }
  return { ok: true };
}

export function validateReview(review, task) {
  const admission = preflightTask(task);
  if (!admission.ok) return admission;
  if (!exact(review, ['name', 'description', 'workflowKey', 'steps'])
    || review.name !== task.name || review.workflowKey !== task.workflowKey || review.description !== task.description
    || !Array.isArray(review.steps) || review.steps.length !== task.steps.length) {
    return { ok: false, reason: 'invalid_review' };
  }
  const refs = new Set();
  for (const [index, step] of review.steps.entries()) {
    if (!exact(step, ['sourceStepId', 'instruction']) || refs.has(step.sourceStepId)) return { ok: false, reason: 'fabricated_step' };
    const original = task.steps[index];
    if (!original || step.sourceStepId !== original.id || step.instruction !== original.instruction
      || !safeInstruction(step.instruction)) {
      return { ok: false, reason: 'fabricated_step' };
    }
    refs.add(step.sourceStepId);
  }
  return { ok: true };
}

export function renderSkillMarkdown(review) {
  if (!exact(review, ['name', 'description', 'workflowKey', 'steps']) || !validSkillName(review.name)
    || !validSkillName(review.workflowKey) || !safeDescription(review.description)
    || !Array.isArray(review.steps) || review.steps.length < 3 || review.steps.length > 12
    || review.steps.some((step) => !exact(step, ['sourceStepId', 'instruction'])
      || !boundedString(step.sourceStepId, 128) || !safeInstruction(step.instruction))) {
    throw new Error('SKILL_REVIEW_INVALID');
  }
  const content = `---\nname: ${JSON.stringify(review.name)}\ndescription: ${JSON.stringify(review.description)}\n---\n\n# ${review.name}\n\nVerified reusable procedure.\n\n`
    + review.steps.map((step, index) => `${index + 1}. ${step.instruction}`).join('\n') + '\n';
  const validation = validateSkillMarkdown(content, review.name);
  if (!validation.ok) throw new Error('SKILL_CONTENT_INVALID');
  return content;
}

export function validateSkillMarkdown(content, name) {
  if (typeof content !== 'string' || !validSkillName(name) || bytes(content) > 8192
    || content.includes('\0') || sensitiveText(content) || unsafeSkillText(content)) {
    return { ok: false, reason: 'unsafe_skill_content' };
  }
  const match = /^---\nname: ("[^\n]*")\ndescription: ("[^\n]*")\n---\n\n# ([^\n]+)\n\nVerified reusable procedure\.\n\n([\s\S]+)\n$/u.exec(content);
  if (!match) return { ok: false, reason: 'invalid_skill_markdown' };
  try {
    if (JSON.parse(match[1]) !== name || match[3] !== name || !safeDescription(JSON.parse(match[2]))) {
      return { ok: false, reason: 'invalid_skill_frontmatter' };
    }
  } catch {
    return { ok: false, reason: 'invalid_skill_frontmatter' };
  }
  const steps = match[4].split('\n');
  if (steps.length < 3 || steps.length > 12 || steps.some((line, index) => {
    const prefix = `${index + 1}. `;
    return !line.startsWith(prefix) || !safeInstruction(line.slice(prefix.length));
  })) return { ok: false, reason: 'invalid_skill_procedure' };
  return { ok: true };
}
