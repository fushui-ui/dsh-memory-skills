(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const token = document.querySelector('meta[name="workbench-token"]')?.content ?? '';
  const validToken = /^[a-f0-9]{32,128}$/i.test(token);
  const allowedScopes = new Set(['alpha', 'beta']);
  const statuses = { completed: '流程完成', created: '已保存', corrected: '已更正', forgotten: '已遗忘', deduplicated: '已去重', replayed: '已重放（未重复执行）', proposed: '已产生候选，等待审批', published: '已发布', rejected: '已拒绝', failed: '执行失败', budget_exhausted: '预算已耗尽', conflict: '存在冲突，需审阅', suppressed: '已阻止写入', stale: '候选基线已过期', pending: '等待审批' };
  const errorStatuses = new Set(['rejected', 'failed', 'budget_exhausted', 'error']);
  const warningStatuses = new Set(['conflict', 'suppressed', 'stale', 'proposed', 'pending']);
  const state = { scopeKey: 'alpha', epoch: 0, busy: false, ready: false, data: null, candidate: null, forget: null, proposal: null, restore: null, activity: [] };
  function element(tag, className, text) { const node = document.createElement(tag); if (className) node.className = className; if (text !== undefined) node.textContent = String(text); return node; }
  function pretty(value) { return JSON.stringify(value, null, 2); }
  function identifier() { return typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : Array.from(crypto.getRandomValues(new Uint8Array(16)), value => value.toString(16).padStart(2, '0')).join(''); }
  function empty(container, text) { container.replaceChildren(element('p', 'empty', text)); }
  function status(message, tone = 'info') { $('status').className = `status ${tone}`; $('status').setAttribute('role', tone === 'error' ? 'alert' : 'status'); $('status-text').textContent = message; }
  function summarize(result) {
    const records = []; const visit = (value, depth = 0) => { if (!value || typeof value !== 'object' || depth > 6) return; if (typeof value.status === 'string') records.push(value); if (Array.isArray(value.results)) value.results.forEach(item => visit(item, depth + 1)); if (value.result) visit(value.result, depth + 1); };
    visit(result);
    const bad = records.find(item => errorStatuses.has(item.status));
    const warning = records.find(item => warningStatuses.has(item.status));
    if (bad) return { tone: 'error', text: `${statuses[bad.status] ?? bad.status}${bad.reason ? ` · ${bad.reason}` : ''}` };
    if (result?.error) return { tone: 'error', text: `请求未完成 · ${typeof result.error === 'string' ? result.error : 'server_error'}` };
    if (!records.length) return { tone: 'error', text: '返回数据没有可确认的业务状态，未标记成功。' };
    const chosen = warning ?? records[0];
    return { tone: warning ? 'warning' : 'success', text: `${statuses[chosen.status] ?? chosen.status}${chosen.reason ? ` · ${chosen.reason}` : ''}` };
  }
  function activity(label, result, tone) {
    state.activity.unshift({ label, result, tone, scopeKey: state.scopeKey, at: new Date().toLocaleTimeString('zh-CN', { hour12: false }) });
    state.activity = state.activity.slice(0, 30); renderActivity();
  }
  function renderActivity() {
    const target = $('activity-list'); target.replaceChildren();
    if (!state.activity.length) return empty(target, '操作后会显示真实业务状态和返回数据。');
    for (const item of state.activity) { const entry = element('article', `activity-entry ${item.tone}`); const title = element('div', 'activity-title'); title.append(element('strong', '', item.label), element('span', 'activity-time', `${item.scopeKey.toUpperCase()} · ${item.at}`)); entry.append(title, element('pre', 'metadata', pretty(item.result))); target.append(entry); }
  }
  function requestFailure(error, label) {
    const code = typeof error?.code === 'string' ? error.code : 'request_failed';
    const detail = code === 'network_error' ? '未收到可确认的响应，执行结果未知；请先刷新状态核对，不要直接重复审批。' : code === 'http_401' ? '会话凭据已失效，请重新载入页面。' : code === 'http_403' ? '请求来源被拒绝，请从本地启动 URL 打开页面。' : `请求失败 · ${code}`;
    status(`${label}：${detail}`, 'error'); activity(label, { status: 'failed', reason: code }, 'error');
  }
  async function api(pathname, body) {
    if (!validToken) throw { code: 'missing_session_token' };
    let response;
    try { response = await fetch(pathname, { method: body === undefined ? 'GET' : 'POST', headers: { 'X-Workbench-Token': token, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), credentials: 'same-origin', cache: 'no-store', redirect: 'error' }); }
    catch { throw { code: 'network_error' }; }
    if (!response.ok) throw { code: `http_${response.status}` };
    let value; try { value = await response.json(); } catch { throw { code: 'invalid_json_response' }; }
    if (!value || typeof value !== 'object') throw { code: 'invalid_response_shape' };
    return value;
  }
  function syncControls() {
    for (const control of document.querySelectorAll('[data-lock]')) control.disabled = state.busy || !state.ready;
    $('refresh').disabled = state.busy || !validToken;
    $('skill-approve').disabled = state.busy || !state.ready || !canApproveCandidate() || !$('skill-approval-check').checked;
    $('confirm-memory-approval').disabled = state.busy || !state.proposal || !$('memory-approval-check').checked;
    $('confirm-restore').disabled = state.busy || !state.restore || !$('restore-check').checked;
    $('main').setAttribute('aria-busy', String(state.busy));
  }
  function setBusy(value) { state.busy = value; syncControls(); }
  function clearCandidate() { state.candidate = null; $('skill-approval-check').checked = false; $('review-empty').hidden = false; $('review-content').hidden = true; $('review-warning').hidden = true; for (const id of ['review-before', 'review-after', 'approval-hash', 'review-summary', 'review-metadata', 'review-warning']) $(id).textContent = ''; syncControls(); }
  function closeDialog(id) { const dialog = $(id); if (dialog.open) dialog.close(); if (id === 'forget-dialog') { state.forget = null; $('forget-summary').textContent = ''; } if (id === 'memory-approval-dialog') { state.proposal = null; $('memory-approval-check').checked = false; $('memory-approval-detail').textContent = ''; } if (id === 'restore-dialog') { state.restore = null; $('restore-check').checked = false; $('restore-detail').textContent = ''; } syncControls(); }
  function resetSelections() { clearCandidate(); for (const id of ['forget-dialog', 'memory-approval-dialog', 'restore-dialog']) closeDialog(id); }
  function showDialog(id) { $(id).showModal(); syncControls(); }
  async function loadState(scopeKey = state.scopeKey, epoch = state.epoch) {
    const value = await api(`/api/state?scope=${encodeURIComponent(scopeKey)}`);
    if (scopeKey !== state.scopeKey || epoch !== state.epoch) return false;
    if (value.mode !== 'mock-only' || value.nativeDshVerified !== false || value.scopeKey !== scopeKey || !Array.isArray(value.memory?.facts) || !Array.isArray(value.memory?.proposals) || !Array.isArray(value.skills?.candidates) || !Array.isArray(value.skills?.managed)) throw { code: 'invalid_state_response' };
    state.data = value; clearCandidate(); renderState(); return true;
  }
  async function action(label, pathname, body, after) {
    if (state.busy || !state.ready) return;
    const snapshot = structuredClone(body); const scopeKey = state.scopeKey; const epoch = state.epoch;
    setBusy(true); status(`${label}：正在处理，请稍候…`);
    try {
      const result = await api(pathname, snapshot);
      if (scopeKey !== state.scopeKey || epoch !== state.epoch) return;
      let refreshError = null;
      try { await loadState(scopeKey, epoch); } catch (error) { refreshError = error; }
      const outcome = summarize(result); activity(label, result, outcome.tone);
      status(`${label}：${outcome.text}${refreshError ? '；状态刷新失败，请手动刷新。' : ''}`, refreshError && outcome.tone !== 'error' ? 'warning' : outcome.tone);
      if (after) after(result);
    } catch (error) { for (const id of ['forget-dialog', 'memory-approval-dialog', 'restore-dialog']) closeDialog(id); requestFailure(error, label); }
    finally { $('skill-approval-check').checked = false; $('memory-approval-check').checked = false; $('restore-check').checked = false; setBusy(false); }
  }
  function sources(refs) {
    const details = element('details', 'source-details'); details.append(element('summary', '', '查看来源引用（合成 Session / 步骤）'));
    const list = element('ul');
    if (!Array.isArray(refs) || !refs.length) list.append(element('li', '', '未返回来源引用。'));
    else for (const ref of refs.slice(0, 32)) list.append(element('li', '', pretty(ref)));
    details.append(list); return details;
  }
  function kindTag(kind) { return element('span', `kind ${kind === 'personal' ? 'personal' : ''}`, kind === 'personal' ? '个人偏好 · 跨项目共享' : '项目事实 · 当前项目'); }
  function mini(text, handler, danger = false) { const button = element('button', `mini-button${danger ? ' danger' : ''}`, text); button.type = 'button'; button.setAttribute('data-lock', ''); button.addEventListener('click', handler); return button; }
  function renderFacts() {
    const target = $('facts'); target.replaceChildren(); const all = state.data?.memory.facts ?? [];
    const query = $('memory-query').value.normalize('NFKC').toLocaleLowerCase();
    const facts = all.filter(fact => `${fact.key ?? ''} ${fact.value ?? ''}`.normalize('NFKC').toLocaleLowerCase().includes(query));
    $('fact-count').textContent = String(all.length);
    if (!facts.length) return empty(target, all.length ? '当前过滤没有匹配项；不是服务端语义检索。' : '此作用域暂无活动记忆。先提交一条合成示例。');
    for (const fact of facts) {
      const item = element('article', 'item'); const heading = element('div', 'item-heading'); heading.append(element('h4', '', fact.key), kindTag(fact.kind));
      const bottom = element('div', 'item-bottom'); bottom.append(element('span', 'item-meta', `活动版本 ${fact.revision ?? '—'}`), mini('遗忘此条', () => {
        if (state.busy) return; state.forget = { scopeKey: state.scopeKey, kind: fact.kind, key: fact.key, requestId: identifier() };
        $('forget-summary').textContent = `作用域 ${state.scopeKey.toUpperCase()} · ${fact.key} · ${fact.kind === 'personal' ? '个人偏好（将影响其他项目的该偏好）' : '项目事实'}：${fact.value}`; showDialog('forget-dialog');
      }, true));
      item.append(heading, element('p', 'item-value', fact.value), bottom, sources(fact.sourceRefs)); target.append(item);
    }
  }
  function renderProposals() {
    const target = $('memory-proposals'); target.replaceChildren(); const proposals = state.data?.memory.proposals ?? []; $('proposal-count').textContent = String(proposals.length);
    if (!proposals.length) return empty(target, '暂无待审批记忆。未获批准的候选不会作为活动事实召回。');
    for (const proposal of proposals) {
      const item = element('article', 'item'); const top = element('div', 'item-heading'); top.append(element('h4', '', proposal.key ?? '记忆候选'), kindTag(proposal.kind));
      item.append(top, element('p', 'item-value', proposal.value ?? '未返回候选正文'), element('p', 'item-meta', `状态 ${proposal.status ?? 'pending'} · 基线 revision ${proposal.baseRevision ?? '—'}`), sources(proposal.sourceRefs), mini('审阅并批准', () => {
        if (state.busy) return; state.proposal = { scopeKey: state.scopeKey, proposalId: proposal.proposalId };
        $('memory-approval-detail').textContent = pretty({ scopeKey: state.scopeKey, proposalId: proposal.proposalId, kind: proposal.kind, key: proposal.key, value: proposal.value, status: proposal.status, baseRevision: proposal.baseRevision, sourceRefs: proposal.sourceRefs });
        $('memory-approval-check').checked = false; showDialog('memory-approval-dialog');
      })); target.append(item);
    }
  }
  function renderCandidates() {
    const target = $('skill-candidates'); target.replaceChildren(); const candidates = state.data?.skills.candidates ?? []; $('candidate-count').textContent = String(candidates.length);
    if (!candidates.length) return empty(target, '暂无待审技能。先学习合成 v1，审阅后再决定是否发布。');
    for (const candidate of candidates) {
      const selected = state.candidate?.candidateId === candidate.candidateId; const item = element('article', `item candidate-item${selected ? ' selected' : ''}`);
      item.append(element('h4', '', candidate.name), element('p', 'item-meta', `${statuses[candidate.status] ?? candidate.status} · ${candidate.workflowKey ?? ''}`), element('p', 'item-meta', `候选 ${candidate.candidateId}`), mini('审阅这个候选', () => selectCandidate(candidate.candidateId))); target.append(item);
    }
  }
  function canApproveCandidate() { const candidate = state.candidate; return !!candidate && candidate.scopeKey === state.scopeKey && candidate.status === 'pending' && candidate.baseChanged === false && candidate.currentState !== 'unavailable' && typeof candidate.content === 'string' && /^[a-f0-9]{64}$/i.test(candidate.approvalHash ?? '') && /^[a-f0-9]{64}$/i.test(candidate.contentHash ?? ''); }
  async function selectCandidate(id) {
    if (state.busy || !state.ready) return; const scopeKey = state.scopeKey; const epoch = state.epoch; clearCandidate(); setBusy(true); status('正在读取候选正文、当前基线与来源…');
    try {
      const candidate = await api(`/api/candidate?scope=${encodeURIComponent(scopeKey)}&id=${encodeURIComponent(id)}`);
      if (scopeKey !== state.scopeKey || epoch !== state.epoch) return;
      if (errorStatuses.has(candidate.status)) { const outcome = summarize(candidate); status(`审阅候选：${outcome.text}`, 'error'); activity('审阅候选', candidate, 'error'); return; }
      if (candidate.candidateId !== id || typeof candidate.content !== 'string' || typeof candidate.approvalHash !== 'string') throw { code: 'invalid_candidate_response' };
      state.candidate = { ...candidate, scopeKey }; $('review-empty').hidden = true; $('review-content').hidden = false;
      $('review-summary').textContent = `${candidate.name} · ${candidate.workflowKey} · ${statuses[candidate.status] ?? candidate.status}`;
      $('review-before').textContent = candidate.currentContent ?? candidate.baseContent ?? '（当前没有已发布正文：这是新建候选）'; $('review-after').textContent = candidate.content;
      $('review-metadata').textContent = pretty({ scopeKey, candidateId: id, baseHash: candidate.baseHash, currentHash: candidate.currentHash ?? null, contentHash: candidate.contentHash, approvalHash: candidate.approvalHash, baseChanged: candidate.baseChanged, sourceRefs: candidate.sourceRefs });
      $('approval-hash').textContent = candidate.approvalHash; $('skill-approval-check').checked = false;
      const blocked = !canApproveCandidate(); $('review-warning').hidden = !blocked;
      $('review-warning').textContent = blocked ? '不能批准：候选已过期、当前文件不可用或基线已变化。请刷新状态并重新学习候选；不会跳过基线检查。' : '';
      status(blocked ? '候选可查看，但当前不满足发布条件。' : '候选已载入。请比较正文和来源，再勾选精确哈希确认；尚未发布。', blocked ? 'warning' : 'info'); renderCandidates();
    } catch (error) { requestFailure(error, '审阅候选'); }
    finally { setBusy(false); }
  }
  function renderManaged() {
    const target = $('managed-skills'); target.replaceChildren(); const managed = state.data?.skills.managed ?? []; $('managed-count').textContent = String(managed.length);
    if (!managed.length) return empty(target, '此项目暂无经审批发布的技能；候选不会提前进入活动目录。');
    for (const skill of managed) {
      const item = element('article', 'item managed-item'); const current = skill.current;
      item.append(element('h4', '', skill.name));
      if (!current || typeof current.hash !== 'string') { item.append(element('p', 'inline-warning', '当前受管文件不可用，不能恢复。请查看操作错误或检查文件漂移。')); target.append(item); continue; }
      item.append(element('p', 'item-meta', `活动版本 ${current.version} · SHA256 ${current.hash}`));
      const details = element('details', 'source-details'); details.append(element('summary', '', '查看当前已发布 SKILL.md 正文'), element('pre', 'code-block', current.content ?? '正文未返回')); item.append(details);
      const history = Array.isArray(skill.history) ? skill.history : []; const row = element('div', 'history-row'); const field = element('div', 'history-field'); const selectId = `history-${identifier()}`; const label = element('label', '', '选择要恢复的历史版本（最新在前）'); label.htmlFor = selectId;
      const select = element('select'); select.id = selectId; select.setAttribute('data-lock', '');
      for (const version of history) { const option = element('option', '', `${version.version}${version.version === current.version ? ' · 当前版本' : ''} · ${String(version.hash ?? '').slice(0, 12)}`); option.value = version.version; select.append(option); }
      field.append(label, select); const button = mini('审阅恢复操作', () => {
        if (state.busy) return; const chosen = history.find(version => version.version === select.value); if (!chosen) { status('没有可恢复的历史版本。', 'warning'); return; }
        state.restore = { scopeKey: state.scopeKey, name: skill.name, version: chosen.version, expectedHash: current.hash, requestId: identifier() };
        $('restore-detail').textContent = pretty({ scopeKey: state.scopeKey, name: skill.name, selectedVersion: chosen.version, selectedContentHash: chosen.hash, currentVersion: current.version, expectedCurrentHash: current.hash, effect: '创建一个新的发布版本；保留历史，不执行技能。' });
        $('restore-check').checked = false; showDialog('restore-dialog');
      }); button.disabled = !history.length; row.append(field, button); item.append(row, element('p', 'history-note', '恢复绑定此页面显示的当前完整哈希。若文件在等待期间变化，后端必须拒绝，而不是覆盖。')); target.append(item);
    }
  }
  function renderState() {
    $('budget-calls').textContent = String(state.data?.budget?.calls ?? '—'); $('budget-bytes').textContent = String(state.data?.budget?.inputBytes ?? '—');
    $('memory-count').textContent = String(state.data.memory.facts.length); $('skills-count').textContent = String(state.data.skills.candidates.length + state.data.skills.managed.length);
    $('scope-details').textContent = pretty({ scopeKey: state.scopeKey, scope: state.data.scope, mode: state.data.mode, nativeDshVerified: false });
    renderFacts(); renderProposals(); renderCandidates(); renderManaged(); syncControls();
  }
  async function initialize() {
    if (state.busy) return; setBusy(true);
    try {
      const bootstrap = await api('/api/bootstrap');
      if (bootstrap.mode !== 'mock-only' || bootstrap.nativeDshVerified !== false || !Array.isArray(bootstrap.scopes)) throw { code: 'unsupported_bootstrap_mode' };
      for (const button of document.querySelectorAll('[data-scope]')) { const item = bootstrap.scopes.find(scope => scope.key === button.dataset.scope); if (item && typeof item.label === 'string') button.querySelector('span').textContent = item.label; }
      await loadState(); state.ready = true; $('connection-state').textContent = '已连接本地 Mock 工作台 · 未连接 DSH'; status('已连接。你可以输入合成记忆，或在技能区运行 v1 / v2 示例；尚未连接真实 DSH。', 'info');
    } catch (error) { state.ready = false; $('connection-state').textContent = '未连接或会话已失效'; requestFailure(error, '连接工作台'); }
    finally { setBusy(false); }
  }
  for (const button of document.querySelectorAll('[data-tab]')) button.addEventListener('click', () => {
    for (const tab of document.querySelectorAll('[data-tab]')) { const active = tab === button; tab.classList.toggle('active', active); tab.setAttribute('aria-selected', String(active)); tab.tabIndex = active ? 0 : -1; $(tab.getAttribute('aria-controls')).hidden = !active; }
  });
  const tabs = [...document.querySelectorAll('[data-tab]')];
  for (const tab of tabs) tab.addEventListener('keydown', event => { const index = tabs.indexOf(tab); const target = event.key === 'ArrowRight' ? tabs[(index + 1) % tabs.length] : event.key === 'ArrowLeft' ? tabs[(index + tabs.length - 1) % tabs.length] : event.key === 'Home' ? tabs[0] : event.key === 'End' ? tabs.at(-1) : null; if (target) { event.preventDefault(); target.click(); target.focus(); } });
  for (const button of document.querySelectorAll('[data-scope]')) button.addEventListener('click', async () => {
    const scopeKey = button.dataset.scope; if (state.busy || !state.ready || !allowedScopes.has(scopeKey) || scopeKey === state.scopeKey) return;
    state.scopeKey = scopeKey; state.epoch++; state.data = null; resetSelections(); $('memory-query').value = ''; $('memory-request-id').value = identifier();
    for (const choice of document.querySelectorAll('[data-scope]')) { const active = choice.dataset.scope === scopeKey; choice.classList.toggle('active', active); choice.setAttribute('aria-pressed', String(active)); }
    for (const id of ['memory-count', 'skills-count', 'fact-count', 'proposal-count', 'candidate-count', 'managed-count']) $(id).textContent = '0';
    $('budget-calls').textContent = '—'; $('budget-bytes').textContent = '—'; $('scope-details').textContent = '正在读取所选项目的作用域。';
    empty($('facts'), '正在读取此项目的记忆…'); empty($('memory-proposals'), '正在读取此项目的候选…'); empty($('skill-candidates'), '正在读取此项目的技能候选…'); empty($('managed-skills'), '正在读取此项目的已发布技能…');
    setBusy(true); status(`正在切换到 ${scopeKey.toUpperCase()}；未共享项目事实或 Skills。`);
    try { await loadState(scopeKey, state.epoch); status(`已切换到 ${scopeKey.toUpperCase()}。个人偏好可共享，项目事实与 Skills 按项目隔离。`); } catch (error) { requestFailure(error, '切换项目'); } finally { setBusy(false); }
  });
  $('refresh').addEventListener('click', async () => { if (!state.ready) return initialize(); if (state.busy) return; setBusy(true); resetSelections(); try { await loadState(); status('已刷新真实存储状态，旧的候选勾选已清空。'); } catch (error) { requestFailure(error, '刷新状态'); } finally { setBusy(false); } });
  for (const button of document.querySelectorAll('[data-example]')) button.addEventListener('click', () => { $('memory-text').value = button.dataset.example; $('memory-request-id').value = identifier(); $('memory-text').focus(); });
  $('new-request').addEventListener('click', () => { $('memory-request-id').value = identifier(); });
  $('memory-form').addEventListener('submit', event => { event.preventDefault(); const text = $('memory-text').value.trim(); const requestId = $('memory-request-id').value.trim(); if (!text || !requestId) return status('请填写合成用户文本与操作编号。', 'warning'); action('记忆提取', '/api/memory/ingest', { scopeKey: state.scopeKey, text, requestId }); });
  $('memory-query').addEventListener('input', () => { renderFacts(); syncControls(); });
  for (const button of document.querySelectorAll('[data-fixture]')) button.addEventListener('click', () => action(`合成技能学习 ${button.dataset.fixture}`, '/api/skills/learn', { scopeKey: state.scopeKey, fixture: button.dataset.fixture }));
  $('skill-approval-check').addEventListener('change', syncControls); $('memory-approval-check').addEventListener('change', syncControls); $('restore-check').addEventListener('change', syncControls);
  $('skill-approve').addEventListener('click', () => { if (!canApproveCandidate() || !$('skill-approval-check').checked) return status('请先审阅候选并勾选精确哈希确认。', 'warning'); const candidate = state.candidate; $('skill-approval-check').checked = false; action('技能候选审批', '/api/skills/approve', { scopeKey: candidate.scopeKey, candidateId: candidate.candidateId, approvalHash: candidate.approvalHash, requestId: identifier() }); });
  $('confirm-forget').addEventListener('click', () => { const selected = state.forget; if (!selected || selected.scopeKey !== state.scopeKey) return; action('遗忘记忆', '/api/memory/forget', selected, () => closeDialog('forget-dialog')); });
  $('confirm-memory-approval').addEventListener('click', () => { const selected = state.proposal; if (!selected || selected.scopeKey !== state.scopeKey || !$('memory-approval-check').checked) return; action('记忆候选审批', '/api/memory/approve', selected, () => closeDialog('memory-approval-dialog')); });
  $('confirm-restore').addEventListener('click', () => { const selected = state.restore; if (!selected || selected.scopeKey !== state.scopeKey || !$('restore-check').checked) return; action('恢复技能版本', '/api/skills/restore', selected, () => closeDialog('restore-dialog')); });
  for (const button of document.querySelectorAll('[data-dialog-close]')) button.addEventListener('click', () => { if (!state.busy) closeDialog(button.dataset.dialogClose); });
  for (const id of ['forget-dialog', 'memory-approval-dialog', 'restore-dialog']) $(id).addEventListener('cancel', event => { if (state.busy) event.preventDefault(); else closeDialog(id); });
  $('clear-activity').addEventListener('click', () => { state.activity = []; renderActivity(); });
  $('memory-request-id').value = identifier(); syncControls();
  if (!validToken) { state.busy = false; status('此页面没有有效的本地会话凭据。请先启动工作台，再用控制台提供的 URL 打开；不要直接双击 HTML 文件。', 'error'); $('connection-state').textContent = '缺少会话凭据 · 未连接'; }
  else initialize();
})();
