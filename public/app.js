const $ = id => document.getElementById(id);
const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit' });
const parser = new URLSearchParams(location.hash.slice(1));
const jobNames = { ask: 'Codex 问答', code: 'Codex 实现', test: '测试' };
const jobStatuses = { queued: '排队中', running: '运行中', stopping: '停止中', completed: '已完成', failed: '失败', interrupted: '已中止' };
const busy = job => ['queued', 'running', 'stopping'].includes(job.status);
const cloudMode = () => state.executor === 'codex-cloud';
const isExecutor = () => state.members.find(member => member.id === me)?.role === 'executor';
const handoffFor = task => task.handoffs?.findLast(item => item.version === task.version);
const githubLink = (url, label) => `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${label} ↗</a>`;
const cloudTest = { waiting: '等待测试启动', pending: '测试中', passed: '后端测试通过', failed: '后端测试未通过' };
let selected = parser.get('task');
let state, me, source, dialogSubmit, toastTimer;
let lastChannel, lastMessage;

async function api(path, body) {
  const options = body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
  const response = await fetch(`/api/${path}`, options);
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error), { status: response.status });
  return result;
}

function notify(text) {
  $('toast').textContent = text;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 4500);
}

function displayName(id) {
  return state.members.find(member => member.id === id)?.name || (id === 'codex' ? 'Codex' : '工作台');
}

function avatar(id) {
  const name = displayName(id);
  const letter = id.startsWith('github-') ? Array.from(name)[0]?.toUpperCase() : name.slice(-1);
  return `<span class="avatar ${esc(id)}" title="${esc(name)}" aria-label="${esc(name)}">${esc(id === 'codex' ? '✦' : id === 'system' ? '◆' : letter)}</span>`;
}

function button(action, label, { id, primary, disabled, link } = {}) {
  return `<button type="button" data-action="${action}"${id ? ` data-id="${esc(id)}"` : ''}${primary ? ' class="primary"' : link ? ' class="link"' : ''}${disabled ? ' disabled' : ''}>${label}</button>`;
}

function activeTask() {
  return state.tasks.find(task => task.id === selected);
}

function taskStatus(task) {
  if (cloudMode()) {
    const item = handoffFor(task);
    if (item?.pr?.merged) return ['PR 已合并', 'good'];
    if (item?.pr?.state === 'closed') return ['PR 已关闭', ''];
    if (item?.pr && task.reviews.some(review => review.handoff === item.id && review.sha === item.pr.sha)) return ['待审查', 'good'];
    if (item?.test) return [cloudTest[item.test.status], item.test.status === 'passed' ? 'good' : item.test.status === 'failed' ? 'bad' : 'busy'];
    if (item?.automation?.status === 'failed') return ['Codex Cloud 执行失败', 'bad'];
    if (['queued', 'dispatching'].includes(item?.automation?.status)) return ['等待云端执行', 'busy'];
    if (item?.automation?.status === 'running') return ['Codex Cloud 执行中', 'busy'];
    if (item?.claimedBy && state.members.some(member => member.id === item.claimedBy && member.active)) return ['等待 Codex PR', 'busy'];
    if (item) return ['等待执行负责人', 'busy'];
    return task.version ? ['待提交', ''] : ['待确认', ''];
  }
  const jobs = state.jobs.filter(job => job.taskId === task.id);
  const test = jobs.find(job => job.id === task.test && job.version === task.version);
  if (jobs.some(busy)) return ['执行中', 'busy'];
  if (test && task.reviews.some(review => review.evidence === test.id)) return ['待审查', 'good'];
  if (test) return test.passed ? ['测试通过', 'good'] : ['测试失败', 'bad'];
  if (task.implementedVersion === task.version) return ['待测试', ''];
  return task.version ? ['待实现', ''] : ['待确认', ''];
}

function cloudDetails(task) {
  const item = handoffFor(task);
  const pr = item?.pr;
  const test = item?.test;
  const reviewExists = task.reviews.some(review => review.handoff === item?.id && review.sha === pr?.sha && pr);
  const reviewReady = pr?.state === 'open' && !pr.draft && test?.status === 'passed' && state.syncReady;
  return `<section><h3>Codex Cloud 执行</h3>
    ${!state.syncReady ? '<p class="small">GitHub 同步尚待配置。</p>' : ''}
    ${item?.submittedBy ? `<p class="small">${esc(displayName(item.submittedBy))} 提交了需求 v${item.version}</p>` : ''}
    ${item?.claimedBy ? `<p class="small">${item.assignedBy ? `已指派给 ${esc(displayName(item.claimedBy))}` : `${esc(displayName(item.claimedBy))} 已领取`}</p>` : ''}
    ${item?.automation?.error ? `<p>${esc(item.automation.error)}</p>` : ''}
    ${item?.automation?.runUrl ? `<p>${githubLink(item.automation.runUrl, '私有执行记录')}</p>` : ''}
    <div class="detail-actions">
      ${!item && !isExecutor() ? button('submit-cloud', '预览并提交', { primary: true, disabled: !task.version }) : ''}
      ${state.cloudAutomatic && item?.claimedBy === me && !pr && !item.automation && isExecutor() ? button('start-cloud', '启动 Codex Cloud', { primary: true }) : ''}
      ${item && !pr && isExecutor() ? button('claim-cloud', '查看 Codex 任务说明', { primary: !item.automation }) : ''}
      ${item?.claimedAt && state.syncReady ? button('sync-cloud', '刷新 GitHub 状态') : ''}
    </div>
    ${pr ? `<p>${githubLink(pr.url, `打开 PR #${pr.number}`)} · <code>${esc(pr.sha.slice(0, 8))}</code></p>` : ''}
    ${test ? `<p>${esc(cloudTest[test.status])}${test.url ? ` · ${githubLink(test.url, '测试日志')}` : ''}</p>` : ''}
    </section>
    <section><h3>审查</h3>
    ${!isExecutor() ? button('review-cloud', '发起审查', { disabled: !reviewReady || reviewExists }) : ''}
    ${[...task.reviews].reverse().map(review => `<div class="job"><strong>${esc(displayName(review.actor))}</strong> · v${review.version}
      <p class="small">${review.handoff && review.handoff === item?.id && review.sha === pr?.sha ? '等待同伴审查' : '历史审查记录'}${review.sha ? ` · ${esc(review.sha.slice(0, 8))}` : ''}</p>
      ${review.pr ? githubLink(review.pr, '打开关联 PR') : ''}
      ${review.run ? ` · ${githubLink(review.run, '测试日志')}` : ''}
      ${review.evidence ? button('log', '测试输出', { id: review.evidence, link: true }) + button('diff', '审查差异', { id: review.evidence, link: true }) : ''}</div>`).join('')}</section>`;
}

function jobCard(job, task) {
  const status = job.type === 'test' && job.passed ? '通过' : jobStatuses[job.status];
  const canStop = busy(job) && job.status !== 'stopping' && [job.actor, task.owner].includes(me);
  return `<article class="job"><strong>${jobNames[job.type]}</strong> <span class="tag ${busy(job) ? 'busy' : job.status === 'failed' ? 'bad' : job.status === 'completed' ? 'good' : ''}">${status}</span>
    <p class="small">${esc(displayName(job.actor))} · ${clock.format(new Date(job.created))} · v${job.version}</p>
    ${job.error || (busy(job) && job.progress) ? `<p>${esc(job.error || job.progress)}</p>` : ''}
    ${job.type === 'test' && job.log !== undefined ? button('log', '查看测试输出', { id: job.id, link: true }) : ''}
    ${job.runUrl ? `<p><a href="${esc(job.runUrl)}" target="_blank" rel="noopener noreferrer">GitHub Actions 执行记录 ↗</a></p>` : ''}
    ${canStop ? button('stop', '停止', { id: job.id, link: true }) : ''}</article>`;
}

function details(task) {
  if (!task) {
    return `<h2>项目任务</h2>${state.tasks.length ? [...state.tasks].reverse().map(item => {
      const [status] = taskStatus(item);
      return `<button class="task-card" data-action="task" data-id="${item.id}"><strong>${esc(item.title)}</strong><small>APP-${item.number} · ${status}</small></button>`;
    }).join('') : '<p class="empty">项目还没有任务。确认验收条件后，就可以派 Codex 实现。</p>'}`;
  }
  const [status, tone] = taskStatus(task);
  const jobs = state.jobs.filter(job => job.taskId === task.id).reverse();
  const test = jobs.find(job => job.id === task.test && job.version === task.version);
  const executing = jobs.some(busy);
  const locked = jobs.some(job => busy(job) && job.type !== 'ask');
  return `<h2>任务详情 <span class="tag ${tone}">${status}</span></h2>
    <dl><dt>负责人</dt><dd>${esc(displayName(task.owner))}</dd>${!cloudMode() && task.base ? `<dt>Git 基线</dt><dd><code>${esc(task.base.slice(0, 9))}</code></dd>` : ''}</dl>
    <section><h3>验收条件 ${task.version ? `<span class="tag">v${task.version}</span>` : ''}</h3>
    <p class="requirement">${esc(task.requirement || task.draft)}</p>
    ${task.confirmedBy ? `<p class="small">${esc(displayName(task.confirmedBy))} 已确认</p>` : ''}
    ${!cloudMode() || !isExecutor() ? button('confirm', task.version ? '更新需求' : '确认需求', { primary: !task.version }) : ''}</section>
    ${cloudMode() ? `<section><h3>任务摘要</h3>
      <p class="requirement${task.summary?.text ? '' : ' empty'}">${esc(task.summary?.text || '记录重要决定、约束和待解决的问题。')}</p>
      ${!isExecutor() ? button('edit-summary', '编辑摘要') : ''}</section>${cloudDetails(task)}` : `<section><h3>实现与验证</h3>${state.executor === 'github-actions' ? '<p class="small">在 GitHub Actions 上执行。</p>' : state.codexReady ? '' : '<p class="small">执行机尚未配置 Codex。</p>'}
    <div class="detail-actions">${button('code', '派 Codex 实现', { primary: true, disabled: !task.version || locked || !state.codexReady })}
    ${button('test', '运行测试', { disabled: task.implementedVersion !== task.version || !task.version || locked })}
    ${task.snapshot ? button('diff', '查看差异', { id: task.snapshot }) : ''}</div></section>
    <section><h3>审查</h3>${button('review', '发起审查', { disabled: !test?.passed || executing || task.reviews.some(review => review.evidence === test?.id) })}
    ${[...task.reviews].reverse().map(review => `<div class="job"><strong>${esc(displayName(review.actor))}</strong> · v${review.version}
      <p class="small">${task.test === review.evidence ? '等待同伴审查' : '历史审查记录'}</p>
      ${button('log', '测试输出', { id: review.evidence, link: true })} · ${button('diff', '审查差异', { id: review.evidence, link: true })}
      ${review.pr ? `<p><a href="${esc(review.pr)}" target="_blank" rel="noopener noreferrer">打开关联 PR ↗</a></p>` : ''}</div>`).join('')}</section>`}
    ${jobs.length ? `<section><h3>执行记录</h3>${jobs.map(job => jobCard(job, task)).join('')}</section>` : ''}`;
}

function render() {
  const task = activeTask();
  const timeline = $('timeline');
  const atEnd = timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight < 75;
  const messages = state.messages.filter(message => message.taskId === (task?.id || null));
  const latest = messages.at(-1)?.id;
  $('project-name').textContent = state.project;
  $('breadcrumb').textContent = task ? `${state.project} / APP-${task.number}` : state.project;
  $('title').textContent = task?.title || '项目群聊';
  $('group').setAttribute('aria-current', task ? 'false' : 'page');
  $('task-nav').innerHTML = state.tasks.map(item => `<button class="nav-item" data-action="task" data-id="${item.id}" aria-current="${item.id === task?.id ? 'page' : 'false'}"><span class="nav-num">${String(item.number).padStart(2, '0')}</span><span>${esc(item.title)}</span></button>`).join('');
  $('members').innerHTML = state.members.filter(member => member.active !== false).map(member => avatar(member.id)).join('');
  $('manage-members').hidden = state.managedBy !== me;
  document.querySelector('[data-action="new"]').hidden = cloudMode() && isExecutor();
  $('me').innerHTML = `${avatar(me)} <strong>${esc(displayName(me))}</strong>`;
  if (lastChannel !== selected || lastMessage !== latest || !timeline.innerHTML) {
    timeline.innerHTML = `${!task ? `<div class="intro"><span class="project-icon" aria-hidden="true">#</span><h2>项目群聊</h2><p>${cloudMode() ? '成员在群里确认需求、提交任务和发起审查。任务提交后会自动指派给执行负责人。' : '在这里讨论需求和查看任务进展。每位成员都可以创建任务、调用 Codex 并发起审查。'}</p></div>` : ''}
    ${messages.map(message => `<article class="message">${avatar(message.actor)}<div><header><strong>${esc(displayName(message.actor))}</strong><time datetime="${esc(message.at)}">${clock.format(new Date(message.at))}</time></header><p>${esc(message.text)}</p>${message.link ? button('task', '打开任务 →', { id: message.link, link: true }) : ''}</div></article>`).join('')}
    ${task && !messages.length ? '<p class="empty">任务讨论从这里开始。</p>' : ''}`;
    if (atEnd || lastChannel !== selected) timeline.scrollTop = timeline.scrollHeight;
    lastChannel = selected;
    lastMessage = latest;
  }
  $('details').innerHTML = details(task);
  const executor = task?.version && cloudMode() && !isExecutor() && !handoffFor(task)?.claimedBy
    ? state.members.find(member => member.active && member.role === 'executor') : null;
  $('message').placeholder = executor ? `回复任务讨论，或 @${executor.login} 指派` : task ? '回复任务讨论…' : '发给项目群…';
  $('composer-context').textContent = task ? `APP-${task.number} 任务讨论` : '群聊消息';
  $('ask').hidden = !task || cloudMode();
  $('ask').disabled = !state.codexReady;
}

function select(id) {
  if (selected !== id) $('message').value = '';
  selected = id;
  history.replaceState(null, '', id ? `#task=${encodeURIComponent(id)}` : location.pathname);
  render();
}

async function loginScreen() {
  source?.close();
  $('workspace').hidden = true;
  $('login').hidden = false;
  try {
    const { mode } = await api('auth-mode');
    $('login-form').hidden = mode !== 'code';
    $('github-login').hidden = mode !== 'github';
    $('login-description').textContent = mode === 'github' ? '使用已获邀请的 GitHub 账号进入项目群聊。' : '使用你的成员登录码进入项目群聊。';
    if (mode === 'code') $('code').focus();
    const login = new URLSearchParams(location.search).get('login');
    if (login) {
      $('login-error').textContent = login === 'not-invited' ? '这个 GitHub 账号尚未加入工作区，请联系管理员。' : 'GitHub 登录未完成，请重试。';
      history.replaceState(null, '', location.pathname + location.hash);
    }
  } catch (error) { $('login-error').textContent = error.message; }
}

function enter(workspace) {
  ({ me, ...state } = workspace);
  $('login').hidden = true;
  $('workspace').hidden = false;
  render();
  source?.close();
  source = new EventSource('/api/events');
  source.addEventListener('workspace', event => {
    $('connection').hidden = true;
    const update = JSON.parse(event.data);
    if (update.revision <= state.revision) return;
    state = update;
    render();
  });
  source.addEventListener('progress', event => {
    const update = JSON.parse(event.data);
    const job = state.jobs.find(job => job.id === update.id && busy(job));
    if (job && job.taskId === selected) {
      job.progress = update.progress;
      $('details').innerHTML = details(activeTask());
    }
  });
  source.onerror = async () => {
    $('connection').hidden = false;
    try { await api('workspace'); } catch (error) { if (error.status === 401) loginScreen(); }
  };
}

function openDialog(title, content, submit, confirmLabel = '确认') {
  $('dialog-title').textContent = title;
  $('dialog-content').innerHTML = content;
  $('dialog-error').textContent = '';
  $('dialog-actions').innerHTML = `${button('close', submit ? '取消' : '关闭')}${submit ? `<button class="primary" type="submit">${confirmLabel}</button>` : ''}`;
  dialogSubmit = submit;
  $('dialog').showModal();
}

function openContextPreview(preview, submit, mention = false) {
  const budget = preview.budget.toLocaleString('zh-CN');
  if (preview.overBudget) {
    openDialog('任务上下文超出预算', `<p>验收条件和摘要约占 ${preview.coreTokens.toLocaleString('zh-CN')} token，超过 ${budget} 的派工预算。请把需求拆成更小的任务后再派工。</p>${mention ? '<p class="small">消息还在输入框里。</p>' : ''}`);
    return;
  }
  openDialog('派工预览', `<p>预计 ${preview.tokenCount.toLocaleString('zh-CN')} / ${budget} token · 包含 ${preview.included} 条近期消息${preview.omitted ? `，另有 ${preview.omitted} 条未纳入` : ''}</p>
    ${mention ? '' : `<p class="small">${preview.executorLogin ? `提交后指派给 @${esc(preview.executorLogin)}` : '添加执行负责人后会自动指派。'}</p>`}
    <pre aria-label="Codex 任务说明">${esc(preview.prompt)}</pre>`, () => submit({
      previewRevision: preview.revision, discussionThrough: preview.discussionThrough
    }), mention ? '发送并指派' : preview.executorLogin ? '提交并指派' : '提交任务');
}

function jobRequest(task, type, extras = {}) {
  return api('jobs', { taskId: task.id, type, requestId: crypto.randomUUID(), ...extras });
}

$('login-form').addEventListener('submit', async event => {
  event.preventDefault();
  const submit = event.target.querySelector('button');
  submit.disabled = true;
  try {
    enter(await api('login', { code: $('code').value }));
    event.target.reset();
    $('login-error').textContent = '';
  } catch (error) { $('login-error').textContent = error.message; }
  finally { submit.disabled = false; }
});

$('composer').addEventListener('submit', async event => {
  event.preventDefault();
  const submit = event.target.querySelector('[type=submit]');
  const text = $('message').value;
  const taskId = activeTask()?.id;
  const sent = () => {
    if ((activeTask()?.id) === taskId && $('message').value === text) $('message').value = '';
  };
  submit.disabled = true;
  try {
    const fields = { text, taskId };
    const { assignment, preview } = await api('messages', fields);
    if (preview) {
      openContextPreview(preview, async approval => {
        await api('messages', { ...fields, ...approval });
        sent();
      }, true);
      return;
    }
    sent();
    $('message').focus();
    if (assignment === 'unconfirmed') notify('消息已发送。确认需求后，再 @ 执行负责人指派。');
  } catch (error) { notify(error.message); }
  finally { submit.disabled = false; }
});

$('dialog-form').addEventListener('submit', async event => {
  event.preventDefault();
  const submit = event.target.querySelector('[type=submit]');
  if (!submit || submit.disabled) return;
  submit.disabled = true;
  try {
    await dialogSubmit(Object.fromEntries(new FormData(event.target)));
    $('dialog').close();
  } catch (error) { $('dialog-error').textContent = error.message; }
  finally { submit.disabled = false; }
});

document.addEventListener('click', async event => {
  const control = event.target.closest('[data-action]');
  if (!control || control.disabled) return;
  const { action, id } = control.dataset;
  const task = activeTask();
  try {
    if (action === 'group' || action === 'task') select(id || null);
    if (action === 'close') $('dialog').close();
    if (action === 'logout') { await api('logout', {}); loginScreen(); }
    if (action === 'members') {
      const members = state.members.filter(member => member.active);
      const normalRoom = members.filter(member => member.role !== 'executor').length < 3;
      const executorRoom = cloudMode() && !members.some(member => member.role === 'executor');
      const hasRoom = normalRoom || executorRoom;
      const list = members.map(member => `<div class="member-row">${avatar(member.id)}<div><strong>${esc(member.name)}</strong><small>@${esc(member.login)}${member.role === 'executor' ? ' · 执行负责人' : ''}</small></div>${member.id === me ? '<span class="tag">管理员</span>' : button('remove-member', '撤销访问', { id: member.id })}</div>`).join('');
      const roles = cloudMode() ? `<label for="member-role">角色</label><select id="member-role" name="role">${normalRoom ? '<option value="member">项目成员</option>' : ''}${executorRoom ? '<option value="executor">执行负责人</option>' : ''}</select>` : '';
      const field = '<label for="github-username">GitHub 用户名</label><input id="github-username" name="login" required maxlength="40" placeholder="例如 octocat">' + roles;
      openDialog(`工作区成员 · ${members.length}/${cloudMode() ? 4 : 3}`, list + (hasRoom ? field : ''), hasRoom ? fields => api('members/invite', fields) : null, '添加成员');
    }
    if (action === 'remove-member') {
      control.disabled = true;
      try {
        await api('members/remove', { memberId: id });
        $('dialog').close();
        notify('已撤销该成员的访问权限。');
      } finally { control.disabled = false; }
    }
    if (action === 'new') openDialog('新建任务', '<label for="task-title">任务名称</label><input id="task-title" name="title" required maxlength="100" placeholder="例如，增加离线提示"><label for="task-draft">验收条件</label><textarea id="task-draft" name="draft" required rows="4" maxlength="4000"></textarea>', async fields => {
      const result = await api('tasks', fields);
      enter(await api('workspace'));
      select(result.id);
    }, '创建任务');
    if (action === 'confirm') openDialog(task.version ? '更新需求' : '确认需求', `<label for="requirement">验收条件</label><textarea id="requirement" name="requirement" required rows="5" maxlength="4000">${esc(task.requirement || task.draft)}</textarea>`, fields => api('confirm', { ...fields, taskId: task.id, version: task.version }), '确认需求');
    if (action === 'edit-summary') openDialog('编辑任务摘要', `<label for="task-summary">目标、已确认的决定、约束和待解决的问题</label><textarea id="task-summary" name="text" rows="9" maxlength="8000">${esc(task.summary?.text || '')}</textarea>`, fields => api('cloud/summary', { ...fields, taskId: task.id, version: task.version, revision: task.summary?.revision ?? 0 }), '保存摘要');
    if (action === 'submit-cloud') {
      control.disabled = true;
      try {
        const taskVersion = { taskId: task.id, version: task.version };
        const preview = await api('cloud/preview', taskVersion);
        openContextPreview(preview, approval => api('cloud/submit', { ...taskVersion, ...approval }));
      } finally { control.disabled = false; }
    }
    if (action === 'claim-cloud') {
      control.disabled = true;
      try {
        const { prompt } = await api('cloud/claim', { taskId: task.id, version: task.version });
        openDialog('Codex 任务说明', `<p>在 Codex Cloud 选择 App 仓库，粘贴任务说明并发起执行。创建 PR 时，把任务标识保留在 PR 正文里。</p>
          <textarea id="cloud-prompt" aria-label="Codex 任务说明" rows="12" readonly>${esc(prompt)}</textarea>
          <div class="detail-actions">${button('copy-cloud', '复制任务说明')} ${githubLink('https://chatgpt.com/codex', '打开 Codex Cloud')}</div>`);
      } finally { control.disabled = false; }
    }
    if (action === 'copy-cloud') {
      const prompt = $('cloud-prompt');
      prompt.select();
      await navigator.clipboard.writeText(prompt.value);
      notify('已复制任务说明。');
    }
    if (action === 'start-cloud') {
      control.disabled = true;
      try { await api('cloud/start', { taskId: task.id, version: task.version }); }
      finally { control.disabled = false; }
    }
    if (action === 'sync-cloud') {
      control.disabled = true;
      try { await api('cloud/sync', { taskId: task.id, version: task.version }); }
      finally { control.disabled = false; }
    }
    if (action === 'review-cloud') {
      const { pr } = handoffFor(task);
      openDialog('发起审查', `<p>${githubLink(pr.url, `PR #${pr.number}`)} · <code>${esc(pr.sha.slice(0, 8))}</code></p><p>审查通知会发回项目群。</p>`, () => api('reviews', { taskId: task.id, sha: pr.sha }), '发起审查');
    }
    if (action === 'ask') openDialog('问 Codex', `<label for="question">问题</label><textarea id="question" name="question" required rows="4" maxlength="4000">${esc($('message').value)}</textarea>`, fields => jobRequest(task, 'ask', fields), '发送问题');
    if (action === 'code') openDialog('派 Codex 实现', `<p class="requirement">${esc(task.requirement)}</p><p class="small">Codex 将在此任务的独立工作区处理需求 v${task.version}。</p>`, () => jobRequest(task, 'code'), '开始实现');
    if (action === 'test' || action === 'stop') {
      if (action === 'test') await jobRequest(task, 'test');
      else await api('stop', { jobId: id });
    }
    if (action === 'diff') {
      const { patch } = await api(`diff?job=${encodeURIComponent(id)}`);
      openDialog('代码差异', `<pre>${esc(patch || '当前工作区没有代码变更。')}</pre>`);
    }
    if (action === 'log') {
      const job = state.jobs.find(item => item.id === id);
      openDialog(job.passed ? '测试通过' : '测试失败', `<p>退出码 ${esc(job.exitCode ?? '未知')} · 需求 v${job.version}</p><pre>${esc(job.log || '测试命令没有输出。')}</pre>`);
    }
    if (action === 'review') openDialog('发起审查', '<p class="small">审查记录会保留当前测试和代码差异，消息会同步到项目群。</p><label for="pr">GitHub PR 链接（可选）</label><input id="pr" name="pr" type="url" maxlength="500">', fields => api('reviews', { ...fields, taskId: task.id }), '发起审查');
  } catch (error) { notify(error.message); }
});

try { enter(await api('workspace')); }
catch { loginScreen(); }
