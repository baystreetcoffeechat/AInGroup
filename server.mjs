import { createServer } from 'node:http';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeRunner } from './runner.mjs';
import { openStorage } from './storage.mjs';
import { cookieValue, createGitHubAuth, githubFromEnv, loginPattern } from './github-auth.mjs';
import { actionsFromEnv, digestPatch, makeActionsRunner, patchLimit, runPattern } from './actions-runner.mjs';
import { cloudFromEnv, makeCloudSync } from './cloud-sync.mjs';
import { packTaskContext, splitTaskMessage, summaryFor, summaryLimit } from './task-context.mjs';

const root = fileURLToPath(new URL('.', import.meta.url));
const defaultData = resolve(process.env.AINGROUP_DATA || join(root, '.aingroup'));
const token = () => randomBytes(24).toString('base64url');
const hash = value => createHash('sha256').update(value).digest();
const now = () => new Date().toISOString();
const active = job => ['queued', 'running', 'stopping'].includes(job.status);
const jobNames = { ask: '向 Codex 提问', code: '派 Codex 实现', test: '运行测试' };
const cookieAge = 7 * 24 * 60 * 60;
const mentions = /(?<![A-Za-z0-9_.@-])@([A-Za-z0-9][A-Za-z0-9-]*)(?![A-Za-z0-9_-]|\.[A-Za-z0-9])/g;

class RequestError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function membersFor(data) {
  if (process.env.AINGROUP_MEMBERS) {
    let members;
    try { members = JSON.parse(process.env.AINGROUP_MEMBERS); }
    catch { throw new Error('AINGROUP_MEMBERS 必须是有效的 JSON。'); }
    if (!Array.isArray(members) || members.length !== 3 || members.some(member =>
      typeof member?.name !== 'string' || !member.name.trim() || member.name.length > 60 ||
      typeof member.code !== 'string' || !/^[A-Za-z0-9_-]{24,120}$/.test(member.code)
    ) || new Set(members.map(member => member.code)).size !== 3) {
      throw new Error('AINGROUP_MEMBERS 必须提供三位成员的名称以及各自独立的随机登录码。');
    }
    return members.map(({ name, code }, index) => ({ name: name.trim(), code, id: `member-${index + 1}` }));
  }
  mkdirSync(data, { recursive: true });
  const path = join(data, 'members.json');
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const members = ['成员 A', '成员 B', '成员 C'].map((name, index) => ({ id: `member-${index + 1}`, name, code: token() }));
    writeFileSync(path, JSON.stringify(members, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    return members;
  }
}

function required(value, max, label) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new RequestError(400, `${label}须填写，最多 ${max} 字符。`);
  return value.trim();
}

async function readBody(req, limit = 32_000) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw new RequestError(415, '请使用 JSON 请求。');
  const chunks = [];
  let size = 0;
  for await (const bytes of req) {
    size += bytes.length;
    if (size > limit) throw new RequestError(413, '请求太长。');
    chunks.push(bytes);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch { throw new RequestError(400, '请求格式错误。'); }
}

export async function start({ data = defaultData, host = '127.0.0.1', port = 4310, publicOrigin = process.env.AINGROUP_ORIGIN, databaseUrl = process.env.DATABASE_URL, githubConfig = githubFromEnv(), actionsConfig = actionsFromEnv(), cloudConfig = cloudFromEnv(), runnerOptions, runnerFactory = makeRunner } = {}) {
  const loopback = ['127.0.0.1', '::1', 'localhost'].includes(host);
  if (publicOrigin) {
    const parsed = new URL(publicOrigin);
    if (parsed.protocol !== 'https:' || parsed.origin !== publicOrigin) throw new Error('AINGROUP_ORIGIN 必须是 HTTPS origin，且不含路径或末尾斜线。');
  } else if (!loopback) {
    throw new Error('云端监听需要配置 AINGROUP_ORIGIN。');
  }
  const github = githubConfig && createGitHubAuth(githubConfig);
  const cloud = cloudConfig && makeCloudSync(cloudConfig);
  if (cloud && !github) throw new Error('Codex Cloud 模式需要 GitHub 登录。');
  const privateRunner = (!cloud || cloudConfig.automatic) && actionsConfig && makeActionsRunner(actionsConfig);
  const actions = !cloud && privateRunner;
  const cloudRunner = cloud && privateRunner;
  if (cloudConfig?.automatic && !cloudRunner) throw new Error('Codex Cloud 自动派工需要配置私有执行仓库。');
  if (databaseUrl && !loopback && !github && !process.env.AINGROUP_MEMBERS) throw new Error('请为云端部署配置 GitHub 登录。');
  const protectedCookies = Boolean(github && publicOrigin);
  const sessionCookie = protectedCookies ? '__Host-aingroup' : 'aingroup';
  const handshakeCookie = protectedCookies ? '__Host-aingroup_oauth' : 'aingroup_oauth';
  mkdirSync(data, { recursive: true });
  const localMembers = github ? [] : membersFor(data);
  const runner = await runnerFactory(data, runnerOptions);
  const store = await openStorage(data, databaseUrl);
  let state;
  try { state = await store.load(); }
  catch (error) { await store.close(); throw error; }
  if (!github && state.githubOwner) {
    await store.close();
    throw new Error('此工作区已启用 GitHub 登录，请恢复 GitHub 配置。');
  }
  if (github) {
    if (state.githubOwner && state.githubOwner !== github.owner) {
      await store.close();
      throw new Error('当前 GitHub 管理员与数据库中已绑定的管理员不一致。');
    }
    state.githubOwner = github.owner;
    state.githubMembers ??= [];
  }
  const members = github ? state.githubMembers : localMembers;
  const subscribers = new Map();
  const controllers = new Map();
  const inflight = new Set();
  const executor = cloud ? 'codex-cloud' : actions ? 'github-actions' : runner.authReady ? 'local' : 'unconfigured';
  let closing = false;
  let storeError;
  let writes = Promise.resolve();
  let committedView;

  function message(actor, text, taskId = null, link = null, event = false) {
    state.messages.push({ id: randomUUID(), actor, text, taskId, link, at: now(), event: event || undefined });
  }

  function currentHandoff(task) {
    return task.handoffs?.findLast(item => item.version === task.version);
  }

  function activeExecutor() {
    return members.find(member => member.active && member.role === 'executor');
  }

  function assignHandoff(task, item, executor, actor) {
    if (cloudRunner) item.automation = { status: 'queued' };
    item.claimedBy = executor.id;
    item.claimedAt ??= now();
    item.assignedBy = actor;
    message('system', `需求 v${task.version} 已指派给 @${executor.login}，${cloudRunner ? '正在等待云端执行器。' : '等待在 Codex Cloud 执行。'}`, task.id);
    message('system', `「${task.title}」已指派给 @${executor.login}。`, null, task.id);
  }

  function assignWaitingHandoffs() {
    const executor = cloud && activeExecutor();
    if (!executor) return;
    for (const task of state.tasks) {
      const item = currentHandoff(task);
      if (item && !item.claimedBy && !item.pr) assignHandoff(task, item, executor, item.submittedBy);
    }
  }

  function view() {
    return {
      revision: state.revision,
      project: cloud?.repo || actions?.target || runner.label,
      codexReady: Boolean(actions || runner.authReady),
      executor,
      syncReady: cloud?.ready,
      cloudAutomatic: cloud ? Boolean(cloudRunner) : undefined,
      members: members.map(({ id, name, login, active, role }) => ({ id, name, login, active, role })),
      managedBy: github?.owner,
      messages: state.messages,
      tasks: state.tasks.map(({ thread, askThread, handoffs, summaries, ...task }) => ({
        ...task, summary: summaryFor({ ...task, summaries }), handoffs: handoffs?.map(({ prompt, ...handoff }) => handoff)
      })),
      jobs: state.jobs.map(({ requestId, requirement, question, patch, ...job }) => job)
    };
  }

  function publish(event) {
    for (const [stream, info] of subscribers) {
      if (stream.writableEnded || stream.destroyed || stream.writableLength > 512_000 || info.expires <= Date.now()) endStream(stream);
      else stream.write(event);
    }
  }

  function endStream(stream) {
    subscribers.delete(stream);
    if (!stream.writableEnded && !stream.destroyed) stream.end();
  }

  function save() {
    const revision = ++state.revision;
    const content = JSON.stringify(state);
    const visible = JSON.stringify(view());
    const write = writes.then(async () => {
      if (storeError) throw storeError;
      await store.save(content, revision);
      committedView = visible;
      publish(`id: ${revision}\nevent: workspace\ndata: ${visible}\n\n`);
    });
    writes = write.catch(error => {
      if (storeError) return;
      storeError = error;
      console.error('AInGroup workspace save failed.', error.code || error.message);
      for (const [stream] of subscribers) endStream(stream);
    });
    return write;
  }

  const checkpointFor = task => state.jobs.find(job => job.id === task.snapshot);

  for (const job of state.jobs.filter(job => (job.execution === 'github-actions' ? !actions && active(job) : ['running', 'stopping'].includes(job.status) || cloud && job.status === 'queued'))) {
    job.status = 'interrupted';
    job.finished = now();
    job.error = '执行服务已重启，工作区已保留。请检查后重试。';
  }
  assignWaitingHandoffs();
  try { await save(); }
  catch (error) { await store.close(); throw error; }

  function finish(job, task, result) {
    Object.assign(job, result);
    job.finished = now();
    if (job.type === 'ask') {
      message('codex', result.reply || 'Codex 已完成分析。', task.id);
    } else if (job.type === 'code') {
      task.snapshot = job.id;
      task.implementedVersion = job.version;
      task.test = null;
      message('codex', result.reply || '实现完成，可以查看差异。', task.id);
      message('system', `「${task.title}」实现完成，可以运行测试。`, null, task.id);
    } else {
      task.snapshot = job.id;
      task.test = job.id;
      message('system', result.passed ? '测试通过，可以发起审查。' : `测试失败（退出码 ${result.exitCode ?? '未知'}），请查看输出。`, task.id);
    }
  }

  function failJob(job, error) {
    job.status = 'failed';
    job.finished = now();
    job.error = String(error).slice(0, 1_500);
    message('system', `${jobNames[job.type]}失败。`, job.taskId);
  }

  function bindRun(job, id) {
    if (!runPattern.test(id) || (job.runId && job.runId !== id)) throw new RequestError(409, '执行编号不匹配。');
    job.runId = id;
    job.runUrl = actions.url(id);
  }

  async function dispatch(job) {
    try {
      const run = await actions.dispatch(job.id);
      if (run && job.status === 'interrupted') {
        await actions.cancel(run).catch(() => {});
        return;
      }
      if (job.status !== 'running') return;
      if (run) bindRun(job, run);
      if (!job.leasedAt) job.progress = 'GitHub Actions 正在排队';
    } catch (error) {
      if (job.status !== 'running') return;
      if (error.uncertain || job.leasedAt) job.progress = '等待 GitHub Actions 确认派工';
      else failJob(job, error.message);
    }
    await save();
    pump();
  }

  let checkingRuns = false;
  async function reconcileRuns() {
    if (!actions || checkingRuns || closing || storeError) return;
    checkingRuns = true;
    try {
      for (const job of state.jobs.filter(job => job.execution === 'github-actions' && job.status === 'running')) {
        const expired = Date.now() - Date.parse(job.started) > 45 * 60_000;
        if (job.runId && !expired) {
          const run = await actions.status(job.runId).catch(() => null);
          if (job.status !== 'running' || run?.status !== 'completed') continue;
          failJob(job, `GitHub Actions 已结束（${run.conclusion || '未知状态'}），未收到结果。请查看执行记录。`);
        } else if (expired) {
          failJob(job, '等待 GitHub Actions 回传超时。');
        } else continue;
        await save();
        pump();
      }
    } finally { checkingRuns = false; }
  }

  async function workerAction(path, body) {
    const job = state.jobs.find(job => job.id === body.jobId && job.execution === 'github-actions');
    if (!job) throw new RequestError(404, '执行不存在。');
    const runId = typeof body.runId === 'string' ? body.runId : '';
    if (!runPattern.test(runId) || (job.runId && job.runId !== runId)) throw new RequestError(409, '执行编号不匹配。');
    if (path.endsWith('/result') && job.status !== 'running' && job.runId === runId) return { accepted: true };
    if (job.status !== 'running') throw new RequestError(409, '执行已停止或结束。');
    const task = taskFor(job.taskId);
    const patch = state.jobs.find(item => item.id === job.checkpoint)?.patch || '';
    if (path.endsWith('/lease')) {
      bindRun(job, runId);
      job.leasedAt = now();
      job.progress = 'GitHub Actions 正在执行';
      await save();
      const recent = state.messages.filter(message => message.taskId === task.id).slice(-12).map(message => message.text.slice(0, 700));
      return { type: job.type, task: task.title, requirement: job.requirement || task.draft, version: job.version, question: job.question, recent, target: task.target || null, base: task.base, patch };
    }
    if (!job.leasedAt || job.runId !== runId) throw new RequestError(409, '执行尚未领取。');
    if (body.status === 'failed') {
      failJob(job, required(body.error, 1_500, '执行错误'));
    } else if (body.status === 'completed') {
      const reply = typeof body.reply === 'string' ? body.reply.slice(0, 12_000) : '';
      let result;
      if (job.type === 'code') {
        if (typeof body.patch !== 'string' || body.patch.length > patchLimit) throw new RequestError(400, '返回的 Git 差异无效或太大。');
        if (body.patch === patch) failJob(job, reply || 'Codex 未产生代码变更。');
        else result = { patch: body.patch, digest: digestPatch(body.patch), reply };
      } else if (job.type === 'test') {
        if (!Number.isInteger(body.exitCode) || body.exitCode < 0 || body.exitCode > 255 || typeof body.log !== 'string') throw new RequestError(400, '测试结果无效。');
        if (body.digest !== digestPatch(patch)) failJob(job, '测试的代码差异和派工版本不一致。');
        else result = { patch, digest: body.digest, passed: body.exitCode === 0, exitCode: body.exitCode, log: body.log.slice(0, 20_000) };
      } else result = { reply };
      if (result) {
        job.status = job.type === 'test' && !result.passed ? 'failed' : 'completed';
        finish(job, task, result);
      }
    } else throw new RequestError(400, '执行结果状态无效。');
    await save();
    pump();
    return { accepted: true };
  }

  async function execute(job, task, controller) {
    try {
      const result = await runner.run(task, job, update => {
        if (update.resetThreads) {
          task.thread = null;
          task.askThread = null;
        }
        if (update.thread) task[job.type === 'ask' ? 'askThread' : 'thread'] = update.thread;
        if (update.progress) {
          job.progress = update.progress;
          publish(`event: progress\ndata: ${JSON.stringify({ id: job.id, progress: job.progress })}\n\n`);
        }
      }, controller.signal, checkpointFor(task));
      job.status = job.type === 'test' && !result.passed ? 'failed' : 'completed';
      finish(job, task, result);
    } catch (error) {
      job.status = controller.signal.aborted ? 'interrupted' : 'failed';
      job.finished = now();
      job.error = String(error.message).slice(0, 1_500);
      message('system', `${jobNames[job.type]}${job.status === 'failed' ? '失败' : '已停止'}。`, job.taskId);
    } finally {
      controllers.delete(job.id);
      await save();
      pump();
    }
  }

  function pump() {
    if (cloud || closing || storeError) return;
    for (const job of state.jobs) {
      if (state.jobs.filter(other => ['running', 'stopping'].includes(other.status)).length >= 3) break;
      if (job.status !== 'queued' || state.jobs.some(other => other.taskId === job.taskId && ['running', 'stopping'].includes(other.status))) continue;
      const task = state.tasks.find(task => task.id === job.taskId);
      job.status = 'running';
      job.started = now();
      if (job.type !== 'ask') task.test = null;
      let handle;
      if (job.execution === 'github-actions') {
        job.checkpoint = task.snapshot;
        job.progress = '正在向 GitHub Actions 派工';
        handle = () => dispatch(job);
      } else {
        const controller = new AbortController();
        controllers.set(job.id, controller);
        handle = () => execute(job, task, controller);
      }
      const run = save().then(handle).catch(() => controllers.delete(job.id));
      inflight.add(run);
      run.finally(() => inflight.delete(run));
    }
  }

  const files = new Map([['/', ['index.html', 'text/html']], ['/app.js', ['app.js', 'text/javascript']], ['/styles.css', ['styles.css', 'text/css']]]);
  const headers = {
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
  };
  const json = (res, status, value, extra) => {
    res.writeHead(status, { ...headers, 'content-type': 'application/json; charset=utf-8', ...extra });
    res.end(JSON.stringify(value));
  };

  function session(req) {
    const raw = cookieValue(req, sessionCookie);
    return raw && /^[\w-]{32}$/.test(raw) ? sessionHash(raw) : null;
  }

  const sessionHash = raw => hash(github ? `github:${raw}` : raw).toString('hex');

  async function createSession(res, user, prior, cookies, location) {
    const raw = token();
    await store.createSession(sessionHash(raw), user.id, Date.now() + cookieAge * 1000, prior);
    const fresh = `${sessionCookie}=${raw}; Max-Age=${cookieAge}; ${cookies}; SameSite=Strict`;
    if (location) {
      res.writeHead(303, { ...headers, location, 'set-cookie': [fresh, clearHandshake(cookies)] });
      return res.end();
    }
    return json(res, 200, { me: user.id, ...JSON.parse(committedView) }, { 'set-cookie': fresh });
  }

  const clearHandshake = cookies => `${handshakeCookie}=; Max-Age=0; ${cookies}; SameSite=Lax`;

  async function allowGitHubUser(profile) {
    let member = members.find(user => user.id === profile.id);
    if (!member) {
      if (profile.id !== github.owner) return null;
      member = { ...profile, active: true };
      members.push(member);
      await save();
    } else if (!member.active) {
      return null;
    } else if (member.name !== profile.name || member.login !== profile.login) {
      Object.assign(member, profile);
      await save();
    }
    return member;
  }

  function taskFor(id) {
    const task = state.tasks.find(task => task.id === id);
    if (!task) throw new RequestError(404, '找不到任务。');
    return task;
  }

  function latestTest(task) {
    return state.jobs.find(job => job.id === task.test && job.version === task.version && job.passed);
  }

  const reviewsInProgress = new Set();
  const canReviewPR = item => item?.pr?.state === 'open' && !item.pr.draft && item.test?.status === 'passed';
  let cloudSync;

  function contextPreview(task, id, { executor, pendingText, through } = {}) {
    const entries = state.messages.filter(entry => entry.taskId === task.id && !entry.event && entry.actor.startsWith('github-'));
    let end = entries.length;
    if (through === null) end = 0;
    else if (through !== undefined) {
      end = entries.findIndex(entry => entry.id === through) + 1;
      if (!end) throw new RequestError(409, '这份讨论预览已失效，请重新预览。');
    }
    const discussion = entries.slice(0, end).map(entry => entry.text);
    if (pendingText) discussion.push(pendingText);
    return {
      ...packTaskContext({ task, repo: cloud.repo, id, discussion, executorId: executor?.id }),
      discussionThrough: entries[end - 1]?.id ?? null
    };
  }

  function previewThrough(body) {
    if (typeof body.previewRevision !== 'string' || !Object.hasOwn(body, 'discussionThrough')) {
      throw new RequestError(409, '提交需要新版派工预览。请刷新 AInGroup 页面，再打开任务预览。');
    }
    return body.discussionThrough;
  }

  function requirePreview(preview, revision) {
    if (preview.overBudget) throw new RequestError(409, splitTaskMessage);
    if (preview.revision !== revision) throw new RequestError(409, '验收条件、摘要或执行人已变化，请重新预览后再派工。');
  }

  function createHandoff(task, user, id, prompt) {
    const item = { id, version: task.version, submittedBy: user.id, submittedAt: now(), prompt };
    (task.handoffs ??= []).push(item);
    return item;
  }

  function applySnapshot(task, item, result) {
    if (currentHandoff(task) !== item) return false;
    const prChanged = JSON.stringify(item.pr) !== JSON.stringify(result.pr);
    const testChanged = JSON.stringify(item.test) !== JSON.stringify(result.test) || item.pr?.sha !== result.pr.sha;
    if (!prChanged && !testChanged) return false;
    if (prChanged) message('system', `GitHub PR #${result.pr.number} · ${result.pr.merged ? '已合并' : result.pr.state === 'closed' ? '已关闭' : result.pr.draft ? '草稿' : '已同步'} · ${result.pr.sha.slice(0, 8)}`, task.id);
    if (testChanged && ['passed', 'failed'].includes(result.test.status)) {
      message('system', `PR #${result.pr.number} · ${result.pr.sha.slice(0, 8)} · 后端测试${result.test.status === 'passed' ? '通过' : '未通过'}。`, task.id);
      message('system', `「${task.title}」后端测试${result.test.status === 'passed' ? '通过' : '未通过'}。`, null, task.id);
    }
    Object.assign(item, result);
    return true;
  }

  function syncCloud() {
    if (!cloud?.ready || closing || storeError) return;
    cloudSync ??= (async () => {
      const candidates = state.tasks.map(task => ({ task, item: currentHandoff(task) }))
        .filter(({ item }) => item?.claimedAt && !item.pr?.merged);
      const unlinked = candidates.filter(({ item }) => !item.pr).map(({ item }) => item);
      const found = unlinked.length ? await cloud.discover(unlinked) : new Map();
      for (const { task, item } of candidates) {
        const matches = found.get(item.id);
        const number = item.pr?.number || (matches?.length === 1 ? matches[0] : null);
        if (number && applySnapshot(task, item, await cloud.snapshot(number))) await save();
      }
    })().finally(() => { cloudSync = null; });
    return cloudSync;
  }

  const automatedHandoffs = () => state.tasks.flatMap(task => (task.handoffs || []).filter(item => item.automation).map(item => ({ task, item })));
  let checkingCloudRuns = false;

  function finishCloudRun(task, item, status, detail) {
    item.automation.status = status;
    item.automation.finished = now();
    if (detail) item.automation.error = detail;
    message('system', status === 'completed' ? 'Codex Cloud 已完成，正在同步 GitHub PR。' : detail, task.id);
  }

  const cloudFailure = {
    not_configured: '私有执行器尚未配置 Codex 登录。',
    usage_limit: 'Codex Plus 当前达到用量上限。请等待额度恢复。',
    needs_input: 'Codex Cloud 正在等待账户持有人补充信息或批准。',
    execution_failed: 'Codex Cloud 执行失败，请查看执行记录。'
  };

  async function pumpCloud() {
    if (!cloudRunner || checkingCloudRuns || closing || storeError) return;
    checkingCloudRuns = true;
    try {
      const jobs = automatedHandoffs();
      const current = jobs.find(({ item }) => ['dispatching', 'running'].includes(item.automation.status));
      if (current) {
        const { task, item } = current;
        const execution = item.automation;
        const expired = Date.now() - Date.parse(execution.started) > 35 * 60_000;
        const run = execution.runId && await cloudRunner.status(execution.runId).catch(() => null);
        if (!['dispatching', 'running'].includes(execution.status) || (!expired && run?.status !== 'completed')) return;
        finishCloudRun(task, item, 'failed', '私有执行器未回传结果，请查看运行记录。');
        await save();
      }
      const next = jobs.find(({ task, item }) => currentHandoff(task) === item && item.automation.status === 'queued');
      if (!next) return;
      const { task, item } = next;
      const execution = item.automation;
      Object.assign(execution, { status: 'dispatching', started: now() });
      await save();
      try {
        const runId = await cloudRunner.dispatch(item.id, 'aingroup-cloud.yml');
        if (runId && !execution.runId && execution.status === 'dispatching') {
          execution.runId = runId;
          execution.runUrl = cloudRunner.url(runId);
          await save();
        }
      } catch (error) {
        if (!error.uncertain && execution.status === 'dispatching') {
          finishCloudRun(task, item, 'failed', error.message);
          await save();
        }
      }
    } finally {
      checkingCloudRuns = false;
    }
  }

  async function cloudWorkerAction(path, body) {
    const match = automatedHandoffs().find(({ item }) => item.id === body.jobId);
    if (!match || !runPattern.test(body.runId || '')) throw new RequestError(404, '找不到此次 Codex Cloud 执行。');
    const { task, item } = match;
    const execution = item.automation;
    if (path.endsWith('/cloud-lease')) {
      if (execution.status !== 'dispatching' || (execution.runId && execution.runId !== body.runId)) throw new RequestError(409, '该执行已处理。');
      Object.assign(execution, { status: 'running', runId: body.runId, runUrl: cloudRunner.url(body.runId) });
      message('system', '私有执行器已接单，正在启动 Codex Cloud。', task.id);
      await save();
      return { prompt: item.prompt, repo: cloud.repo, auth: state.cloudAuth };
    }
    if (execution.runId !== body.runId || execution.status !== 'running') throw new RequestError(409, '执行编号或状态不匹配。');
    if (body.status !== 'completed' && !Object.hasOwn(cloudFailure, body.reason)) throw new RequestError(400, '执行结果无效。');
    if (body.auth !== undefined) {
      if (typeof body.auth !== 'string' || body.auth.length > 64_000 || !/^[\w-]{48,}$/.test(body.auth)) throw new RequestError(400, '登录缓存格式无效。');
      state.cloudAuth = body.auth;
    }
    if (typeof body.threadId === 'string' && /^[0-9a-f-]{36}$/i.test(body.threadId)) execution.threadId = body.threadId;
    finishCloudRun(task, item, body.status === 'completed' ? 'completed' : 'failed', body.status === 'completed' ? undefined : cloudFailure[body.reason]);
    await save();
    syncCloud()?.catch(error => console.error('Codex Cloud GitHub sync failed.', error.message));
    return { ok: true };
  }

  async function action(path, body, user) {
    if (path === '/api/members/invite' || path === '/api/members/remove') {
      if (!github || user.id !== github.owner) throw new RequestError(403, '此操作仅限工作区管理员。');
      if (path.endsWith('/remove')) {
        const member = members.find(member => member.id === body.memberId && member.active && member.id !== github.owner);
        if (!member) throw new RequestError(404, '找不到可移除的成员。');
        member.active = false;
        for (const [stream, info] of subscribers) if (info.memberId === member.id) endStream(stream);
        await save();
        await store.deleteMemberSessions(member.id);
        return {};
      }
      const login = required(body.login, 40, 'GitHub 用户名').replace(/^@/, '');
      if (!loginPattern.test(login)) throw new RequestError(400, '请输入有效的 GitHub 用户名。');
      const profile = await github.lookup(login);
      if (!profile) throw new RequestError(404, '找不到这个 GitHub 用户。');
      const existing = members.find(member => member.id === profile.id);
      if (existing?.active) throw new RequestError(409, '这个账号已经在工作区。');
      const role = cloud && body.role === 'executor' ? 'executor' : 'member';
      const hasRoom = () => members.filter(member => member.active && (member.role || 'member') === role).length < (role === 'executor' ? 1 : 3);
      if (!hasRoom()) throw new RequestError(409, role === 'executor' ? '此工作区已有执行负责人。' : '此工作区已有三位成员。');
      if (existing) {
        await store.deleteMemberSessions(profile.id);
        if (existing.active || !hasRoom()) throw new RequestError(409, '名单已更新，请查看后重试。');
        Object.assign(existing, profile, { active: true, role });
      } else {
        members.push({ ...profile, active: true, role });
      }
      if (role === 'executor') assignWaitingHandoffs();
      return {};
    }
    if (path === '/api/messages') {
      const task = body.taskId ? taskFor(body.taskId) : null;
      const text = required(body.text, 4_000, '消息');
      let executor;
      if (cloud && task && user.role !== 'executor') {
        const handles = new Set(Array.from(text.matchAll(mentions), match => match[1].toLowerCase()));
        const candidate = activeExecutor();
        if (candidate && handles.has(candidate.login.toLowerCase())) executor = candidate;
      }
      const prior = task && currentHandoff(task);
      const alreadyAssigned = prior?.pr || (prior?.claimedBy && members.some(member => member.id === prior.claimedBy && member.active));
      if (!executor || !task.version || alreadyAssigned) {
        if (body.previewRevision) throw new RequestError(409, '此任务的指派状态已更新，请关闭预览后重试。');
        message(user.id, text, task?.id || null);
        return executor ? { assignment: alreadyAssigned ? 'already-assigned' : 'unconfirmed' } : {};
      }
      const id = prior?.id ?? `${task.id}-v${task.version}`;
      const through = body.previewRevision ? previewThrough(body) : undefined;
      const preview = contextPreview(task, id, { executor, pendingText: text, through });
      if (!body.previewRevision) return { preview };
      requirePreview(preview, body.previewRevision);

      message(user.id, text, task.id);
      const item = prior || createHandoff(task, user, id, preview.prompt);
      item.prompt = preview.prompt;
      assignHandoff(task, item, executor, user.id);
      return { assignment: 'assigned' };
    }
    if (path === '/api/tasks') {
      if (cloud && user.role === 'executor') throw new RequestError(403, '由项目成员创建任务。');
      const id = randomUUID();
      const task = { id, number: state.tasks.length + 1, title: required(body.title, 100, '任务名称'), draft: required(body.draft, 4_000, '验收条件'), owner: user.id, created: now(), branch: `aingroup/${id}`, base: actions?.base || runner.base, target: actions?.target, version: 0, reviews: [] };
      state.tasks.push(task);
      message(user.id, `创建任务「${task.title}」。`, null, id);
      return { id };
    }
    if (path === '/api/confirm') {
      if (cloud && user.role === 'executor') throw new RequestError(403, '由项目成员确认需求。');
      const task = taskFor(body.taskId);
      if (body.version !== task.version) throw new RequestError(409, '需求已更新，请查看最新版本后确认。');
      task.requirement = required(body.requirement, 4_000, '验收条件');
      const previousSummary = summaryFor(task);
      task.version++;
      if (previousSummary) task.summaries[task.version] = { ...previousSummary, revision: 0 };
      task.confirmedBy = user.id;
      task.test = null;
      message(user.id, `已确认需求 v${task.version}\n${task.requirement}`, task.id, null, true);
      return {};
    }
    if (cloud && path.startsWith('/api/cloud/')) {
      const task = taskFor(body.taskId);
      const item = currentHandoff(task);
      if (path === '/api/cloud/summary') {
        if (user.role === 'executor') throw new RequestError(403, '由项目成员编辑任务摘要。');
        const revision = summaryFor(task)?.revision ?? 0;
        if (body.version !== task.version || body.revision !== revision) throw new RequestError(409, '需求或摘要已更新，请关闭窗口后查看最新版。');
        if (typeof body.text !== 'string' || body.text.length > summaryLimit) throw new RequestError(400, `任务摘要最多 ${summaryLimit} 字符。`);
        (task.summaries ??= {})[task.version] = { text: body.text.trim(), revision: revision + 1, updatedBy: user.id };
        return {};
      }
      if (body.version !== task.version || !task.version) throw new RequestError(409, '请查看当前版本并确认需求。');
      if (path === '/api/cloud/preview') {
        if (user.role === 'executor') throw new RequestError(403, '由项目成员提交需求。');
        if (item) throw new RequestError(409, '此版本已提交执行。');
        const executor = activeExecutor();
        return { ...contextPreview(task, `${task.id}-v${task.version}`, { executor }), executorLogin: executor?.login };
      }
      if (path === '/api/cloud/submit') {
        if (user.role === 'executor') throw new RequestError(403, '由项目成员提交需求。');
        if (item) return { id: item.id };
        const id = `${task.id}-v${task.version}`;
        const executor = activeExecutor();
        const preview = contextPreview(task, id, { executor, through: previewThrough(body) });
        requirePreview(preview, body.previewRevision);
        const submitted = createHandoff(task, user, id, preview.prompt);
        if (executor) assignHandoff(task, submitted, executor, user.id);
        else {
          message(user.id, `已提交需求 v${task.version}，添加执行负责人后会自动指派。`, task.id, null, true);
          message(user.id, `「${task.title}」等待添加执行负责人。`, null, task.id);
        }
        return { id };
      }
      if (!item) throw new RequestError(409, '请先把此版本提交到执行队列。');
      if (path === '/api/cloud/start') {
        if (!cloudRunner || item.pr || item.automation) throw new RequestError(409, '此版本已交给 Codex Cloud 或已有 PR。');
        if (user.role !== 'executor' || item.claimedBy !== user.id) throw new RequestError(403, '请由此任务的执行负责人启动已提交的旧任务。');
        item.automation = { status: 'queued' };
        message('system', '任务已提交给云端执行器。', task.id);
        return {};
      }
      if (path === '/api/cloud/claim') {
        if (user.role !== 'executor') throw new RequestError(403, '只有执行负责人可以领取。');
        if (item.claimedBy === user.id) return { prompt: item.prompt };
        if (item.pr || members.some(member => member.id === item.claimedBy && member.active)) throw new RequestError(409, '该任务已被领取。');
        item.claimedBy = user.id;
        item.claimedAt ??= now();
        message(user.id, `已领取需求 v${task.version}，将在 Codex Cloud 执行。`, task.id, null, true);
        return { prompt: item.prompt };
      }
      if (path === '/api/cloud/sync') {
        if (!cloud.ready) throw new RequestError(409, 'GitHub 同步凭证尚未配置。');
        try { await syncCloud(); }
        catch { throw new RequestError(502, '暂时无法读取 GitHub PR 或测试状态，请稍后重试。'); }
        return {};
      }
    }
    if (path === '/api/jobs') {
      if (cloud) throw new RequestError(409, '请提交任务，由执行负责人使用 Codex Cloud。');
      const task = taskFor(body.taskId);
      if (!Object.hasOwn(jobNames, body.type)) throw new RequestError(400, '不支持的操作。');
      const requestId = required(body.requestId, 80, '请求 ID');
      const prior = state.jobs.find(job => job.requestId === requestId && job.actor === user.id);
      if (prior) return { id: prior.id };
      if (body.type !== 'test' && !actions && !runner.authReady) throw new RequestError(409, '执行机未配置 Codex 凭证。');
      if (body.type !== 'ask' && !task.version) throw new RequestError(409, '请先确认需求。');
      if (body.type === 'test' && task.implementedVersion !== task.version) throw new RequestError(409, '请先实现当前确认的需求版本。');
      if (reviewsInProgress.has(task.id)) throw new RequestError(409, '正在保存审查记录，请稍后重试。');
      if (body.type !== 'ask' && state.jobs.some(job => active(job) && job.taskId === task.id && job.type !== 'ask')) throw new RequestError(409, '此任务已有实现或测试正在执行。');
      const job = { id: randomUUID(), requestId, taskId: task.id, type: body.type, actor: user.id, status: 'queued', created: now(), version: task.version, requirement: task.requirement, execution: actions ? 'github-actions' : undefined, question: body.type === 'ask' ? required(body.question, 4_000, '问题') : undefined };
      state.jobs.push(job);
      message(user.id, `${jobNames[job.type]}${job.question ? `\n${job.question}` : ` · 需求 v${job.version}`}`, task.id);
      return { id: job.id };
    }
    if (path === '/api/stop') {
      const job = state.jobs.find(job => job.id === body.jobId);
      if (!job || !active(job)) throw new RequestError(409, '执行已结束。');
      if (job.actor !== user.id && taskFor(job.taskId).owner !== user.id) throw new RequestError(403, '由发起人或任务负责人停止执行。');
      job.status = controllers.has(job.id) ? 'stopping' : 'interrupted';
      if (job.status === 'interrupted') job.finished = now();
      controllers.get(job.id)?.abort();
      if (job.execution === 'github-actions' && job.runId) {
        const cancellation = actions.cancel(job.runId).catch(() => {
          job.error = '已停止接收结果。GitHub Actions 尚未确认取消。';
        });
        await cancellation;
      }
      return {};
    }
    if (path === '/api/reviews') {
      const task = taskFor(body.taskId);
      if (cloud) {
        if (user.role === 'executor') throw new RequestError(403, '由项目成员发起审查。');
        const item = currentHandoff(task);
        if (!cloud.ready || !item?.pr || body.sha !== item.pr.sha) throw new RequestError(409, '请同步当前版本的 PR 和测试状态。');
        try { await syncCloud(); }
        catch { throw new RequestError(502, '暂时无法核对 GitHub 测试状态，请稍后重试。'); }
        if (currentHandoff(task) !== item || body.sha !== item.pr.sha || !canReviewPR(item)) throw new RequestError(409, '请确认当前 PR 可审查且最新版后端测试已通过。');
        if (task.reviews.some(review => review.handoff === item.id && review.sha === item.pr.sha)) throw new RequestError(409, '该提交已经发起审查。');
        const review = { id: randomUUID(), actor: user.id, handoff: item.id, sha: item.pr.sha, pr: item.pr.url, run: item.test.url, at: now(), version: task.version };
        task.reviews.push(review);
        message(user.id, `已发起「${task.title}」审查（PR #${item.pr.number}）。`, null, task.id);
        message(user.id, `已发起审查 · 需求 v${task.version} · ${item.pr.sha.slice(0, 8)}`, task.id);
        return { id: review.id };
      }
      const test = latestTest(task);
      if (!test || reviewsInProgress.has(task.id) || state.jobs.some(job => job.taskId === task.id && active(job))) throw new RequestError(409, '请等当前执行结束，并确认最新版测试通过。');
      if (task.reviews.some(review => review.evidence === test.id)) throw new RequestError(409, '该版本已经发起审查。');
      reviewsInProgress.add(task.id);
      try {
        const current = test.execution === 'github-actions' ? test : await runner.snapshot(task, test);
        if (current.restored) {
          task.thread = null;
          task.askThread = null;
        }
        if (current.digest !== test.digest || latestTest(task)?.id !== test.id || state.jobs.some(job => job.taskId === task.id && active(job))) throw new RequestError(409, '工作区或需求已更新，请重新测试。');
        const pr = body.pr ? required(body.pr, 500, 'PR 链接') : '';
        if (pr && !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+\/?$/.test(pr)) throw new RequestError(400, '请输入 GitHub PR 的 HTTPS 链接。');
        const review = { id: randomUUID(), actor: user.id, evidence: test.id, pr, at: now(), version: task.version };
        task.reviews.push(review);
        message(user.id, `已发起「${task.title}」审查，测试通过。`, null, task.id);
        message(user.id, `已发起审查 · 需求 v${task.version}`, task.id);
        return { id: review.id };
      } finally { reviewsInProgress.delete(task.id); }
    }
    throw new RequestError(404, '找不到该操作。');
  }

  const server = createServer(async (req, res) => {
    try {
      const requestUrl = new URL(req.url, 'http://localhost');
      const path = requestUrl.pathname;
      const origin = publicOrigin || `http://${req.headers.host}`;
      const cookies = `Path=/; HttpOnly${origin.startsWith('https:') ? '; Secure' : ''}`;
      if (req.method === 'GET' && path === '/healthz') return json(res, storeError ? 503 : 200, { ok: !storeError, executor, syncReady: cloud?.ready, cloudAutomatic: cloud ? Boolean(cloudRunner) : undefined });
      if (req.method === 'GET' && files.has(path)) {
        const [file, type] = files.get(path);
        res.writeHead(200, { ...headers, 'content-type': `${type}; charset=utf-8` });
        return res.end(readFileSync(join(root, 'public', file)));
      }
      if (req.method === 'POST' && ((req.headers.origin && req.headers.origin !== origin) || req.headers['sec-fetch-site'] === 'cross-site')) throw new RequestError(403, '请求来源无效。');
      if (storeError) throw new RequestError(503, '工作区存储暂不可用，请稍后重试。');
      if (req.method === 'POST' && ['/api/worker/lease', '/api/worker/result'].includes(path)) {
        if (!actions?.authorize(req.headers.authorization)) throw new RequestError(401, '执行器凭证无效。');
        return json(res, 200, await workerAction(path, await readBody(req, 2_000_000)));
      }
      if (req.method === 'POST' && ['/api/worker/cloud-lease', '/api/worker/cloud-result'].includes(path)) {
        if (!cloudRunner?.authorize(req.headers.authorization)) throw new RequestError(401, '执行器凭证无效。');
        return json(res, 200, await cloudWorkerAction(path, await readBody(req, 72_000)));
      }
      const sessionId = session(req);
      if (req.method === 'GET' && path === '/api/auth-mode') return json(res, 200, { mode: github ? 'github' : 'code' });
      if (github && req.method === 'GET' && path === '/auth/github') {
        const { url, handshake } = github.start(origin);
        res.writeHead(302, { ...headers, location: url, 'set-cookie': `${handshakeCookie}=${handshake}; Max-Age=600; ${cookies}; SameSite=Lax` });
        return res.end();
      }
      if (github && req.method === 'GET' && path === '/auth/github/callback') {
        let result = 'github-failed';
        try {
          const profile = await github.finish(origin, requestUrl.searchParams, cookieValue(req, handshakeCookie));
          if (profile) {
            const user = await allowGitHubUser(profile);
            if (user) return await createSession(res, user, sessionId, cookies, '/');
            result = 'not-invited';
          }
        } catch (error) {
          console.error('GitHub login could not complete.', error.cause?.code || error.code || error.name);
        }
        res.writeHead(303, { ...headers, location: `/?login=${result}`, 'set-cookie': clearHandshake(cookies) });
        return res.end();
      }
      if (req.method === 'POST' && path === '/api/login') {
        if (github) throw new RequestError(404, '请通过 GitHub 登录。');
        const { code } = await readBody(req);
        const candidate = hash(required(code, 120, '登录码'));
        const user = members.find(member => timingSafeEqual(candidate, hash(member.code)));
        if (!user) throw new RequestError(401, '登录码无效。');
        return await createSession(res, user, sessionId, cookies);
      }
      const logged = sessionId && await store.getSession(sessionId);
      const user = logged && members.find(member => member.id === logged.member && member.active !== false);
      if (!user) throw new RequestError(401, '请先使用成员登录码登录。');
      if (req.method === 'POST' && path === '/api/logout') {
        await store.deleteSession(sessionId);
        for (const [stream, info] of subscribers) if (info.sessionId === sessionId) endStream(stream);
        return json(res, 200, {}, { 'set-cookie': `${sessionCookie}=; Max-Age=0; ${cookies}; SameSite=Strict` });
      }
      if (req.method === 'GET' && path === '/api/workspace') return json(res, 200, { me: user.id, ...JSON.parse(committedView) });
      if (req.method === 'GET' && path === '/api/events') {
        res.writeHead(200, { ...headers, 'content-type': 'text/event-stream; charset=utf-8', 'x-accel-buffering': 'no' });
        subscribers.set(res, { sessionId, expires: logged.expires, memberId: user.id });
        res.on('close', () => subscribers.delete(res));
        res.on('error', () => endStream(res));
        return res.write(`event: workspace\ndata: ${committedView}\n\n`);
      }
      if (req.method === 'GET' && path === '/api/diff') {
        const id = new URL(req.url, 'http://localhost').searchParams.get('job');
        const job = state.jobs.find(job => job.id === id && typeof job.patch === 'string');
        if (!job) throw new RequestError(404, '没有可查看的差异。');
        return json(res, 200, { patch: job.patch });
      }
      if (req.method === 'POST') {
        const result = await action(path, await readBody(req), user);
        if (path !== '/api/cloud/preview' && !(path === '/api/messages' && result.preview)) await save();
        pump();
        checkCloudRuns();
        return json(res, 200, result);
      }
      throw new RequestError(404, '找不到页面。');
    } catch (error) {
      if (!res.headersSent && !res.destroyed) {
        if (!error.status) console.error(error);
        json(res, error.status || 500, { error: error.status ? error.message : '执行服务暂时出错。' });
      }
    }
  });

  const heartbeat = setInterval(() => publish(': ping\n\n'), 15_000).unref();
  const reconciler = actions && setInterval(() => {
    const check = reconcileRuns().catch(error => console.error('GitHub Actions status check failed.', error.code || error.name));
    inflight.add(check);
    check.finally(() => inflight.delete(check));
  }, 30_000).unref();
  const cloudPoll = cloud?.ready && setInterval(() => {
    syncCloud()?.catch(error => console.error('Codex Cloud GitHub sync failed.', error.message));
  }, 45_000).unref();
  function checkCloudRuns() {
    if (!cloudRunner || checkingCloudRuns || closing) return;
    const check = pumpCloud().catch(error => console.error('Codex Cloud dispatch failed.', error.message));
    inflight.add(check);
    check.finally(() => inflight.delete(check));
  }
  const cloudQueue = cloudRunner && setInterval(checkCloudRuns, 15_000).unref();
  try {
    await new Promise((ready, reject) => { server.once('error', reject); server.listen(port, host, ready); });
  } catch (error) {
    clearInterval(heartbeat);
    clearInterval(reconciler);
    clearInterval(cloudPoll);
    clearInterval(cloudQueue);
    await store.close();
    throw error;
  }
  pump();
  checkCloudRuns();
  syncCloud()?.catch(error => console.error('Codex Cloud GitHub sync failed.', error.message));
  return {
    url: `http://${host}:${server.address().port}`,
    async close() {
      closing = true;
      clearInterval(heartbeat);
      clearInterval(reconciler);
      clearInterval(cloudPoll);
      clearInterval(cloudQueue);
      for (const [stream] of subscribers) endStream(stream);
      for (const controller of controllers.values()) controller.abort();
      await Promise.all([new Promise((ready, reject) => server.close(err => err ? reject(err) : ready())), ...inflight, cloudSync?.catch(() => {})]);
      await writes;
      await store.close();
    }
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--invites')) {
    for (const member of membersFor(defaultData)) console.log(`${member.name}\t${member.code}`);
  } else {
    const app = await start({
      host: process.env.AINGROUP_HOST || (process.env.RENDER === 'true' ? '0.0.0.0' : '127.0.0.1'),
      port: Number(process.env.PORT || process.env.AINGROUP_PORT || '4310'),
      publicOrigin: process.env.AINGROUP_ORIGIN || process.env.RENDER_EXTERNAL_URL
    });
    console.log(`AInGroup · ${app.url} · 获取成员登录码：npm run invite`);
    for (const name of ['SIGINT', 'SIGTERM']) process.once(name, () => app.close().catch(console.error));
  }
}
