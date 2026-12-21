import { createServer } from 'node:http';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeRunner } from './runner.mjs';
import { openStorage } from './storage.mjs';
import { cookieValue, createGitHubAuth, githubFromEnv, loginPattern } from './github-auth.mjs';

const root = fileURLToPath(new URL('.', import.meta.url));
const defaultData = resolve(process.env.AINGROUP_DATA || join(root, '.aingroup'));
const token = () => randomBytes(24).toString('base64url');
const hash = value => createHash('sha256').update(value).digest();
const now = () => new Date().toISOString();
const active = job => ['queued', 'running', 'stopping'].includes(job.status);
const jobNames = { ask: '向 Codex 提问', code: '派 Codex 实现', test: '运行测试' };
const cookieAge = 7 * 24 * 60 * 60;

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

async function readBody(req) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw new RequestError(415, '请使用 JSON 请求。');
  let body = '';
  for await (const bytes of req) {
    body += bytes;
    if (body.length > 32_000) throw new RequestError(413, '请求太长。');
  }
  try {
    const value = JSON.parse(body);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch { throw new RequestError(400, '请求格式错误。'); }
}

export async function start({ data = defaultData, host = '127.0.0.1', port = 4310, publicOrigin = process.env.AINGROUP_ORIGIN, databaseUrl = process.env.DATABASE_URL, githubConfig = githubFromEnv(), runnerOptions, runnerFactory = makeRunner } = {}) {
  const loopback = ['127.0.0.1', '::1', 'localhost'].includes(host);
  if (publicOrigin) {
    const parsed = new URL(publicOrigin);
    if (parsed.protocol !== 'https:' || parsed.origin !== publicOrigin) throw new Error('AINGROUP_ORIGIN 必须是 HTTPS origin，且不含路径或末尾斜线。');
  } else if (!loopback) {
    throw new Error('云端监听需要配置 AINGROUP_ORIGIN。');
  }
  const github = githubConfig && createGitHubAuth(githubConfig);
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
  let closing = false;
  let storeError;
  let writes = Promise.resolve();
  let committedView;

  function message(actor, text, taskId = null, link = null) {
    state.messages.push({ id: randomUUID(), actor, text, taskId, link, at: now() });
  }

  function view() {
    return {
      revision: state.revision,
      project: runner.label,
      codexReady: runner.authReady,
      members: members.map(({ id, name, login, active }) => ({ id, name, login, active })),
      managedBy: github?.owner,
      messages: state.messages,
      tasks: state.tasks.map(({ thread, askThread, ...task }) => task),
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

  for (const job of state.jobs.filter(job => ['running', 'stopping'].includes(job.status))) {
    job.status = 'interrupted';
    job.finished = now();
    job.error = '执行服务已重启，工作区已保留。请检查后重试。';
  }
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
    if (closing || storeError) return;
    for (const job of state.jobs) {
      if (controllers.size >= 3) break;
      if (job.status !== 'queued' || state.jobs.some(other => other.taskId === job.taskId && ['running', 'stopping'].includes(other.status))) continue;
      const task = state.tasks.find(task => task.id === job.taskId);
      const controller = new AbortController();
      controllers.set(job.id, controller);
      job.status = 'running';
      job.started = now();
      if (job.type !== 'ask') task.test = null;
      const run = save().then(() => execute(job, task, controller)).catch(() => controllers.delete(job.id));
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
      if (members.filter(member => member.active).length >= 3) throw new RequestError(409, '此工作区已有三位成员。');
      if (existing) {
        await store.deleteMemberSessions(profile.id);
        if (existing.active || members.filter(member => member.active).length >= 3) throw new RequestError(409, '名单已更新，请查看后重试。');
        Object.assign(existing, profile, { active: true });
      } else {
        members.push({ ...profile, active: true });
      }
      return {};
    }
    if (path === '/api/messages') {
      if (body.taskId) taskFor(body.taskId);
      message(user.id, required(body.text, 4_000, '消息'), body.taskId || null);
      return {};
    }
    if (path === '/api/tasks') {
      const id = randomUUID();
      const task = { id, number: state.tasks.length + 1, title: required(body.title, 100, '任务名称'), draft: required(body.draft, 4_000, '验收条件'), owner: user.id, created: now(), branch: `aingroup/${id}`, base: runner.base, version: 0, reviews: [] };
      state.tasks.push(task);
      message(user.id, `创建任务「${task.title}」。`, null, id);
      return { id };
    }
    if (path === '/api/confirm') {
      const task = taskFor(body.taskId);
      if (body.version !== task.version) throw new RequestError(409, '需求已更新，请查看最新版本后确认。');
      task.requirement = required(body.requirement, 4_000, '验收条件');
      task.version++;
      task.confirmedBy = user.id;
      task.test = null;
      message(user.id, `已确认需求 v${task.version}\n${task.requirement}`, task.id);
      return {};
    }
    if (path === '/api/jobs') {
      const task = taskFor(body.taskId);
      if (!Object.hasOwn(jobNames, body.type)) throw new RequestError(400, '不支持的操作。');
      const requestId = required(body.requestId, 80, '请求 ID');
      const prior = state.jobs.find(job => job.requestId === requestId && job.actor === user.id);
      if (prior) return { id: prior.id };
      if (body.type !== 'test' && !runner.authReady) throw new RequestError(409, '执行机未配置 Codex 凭证。');
      if (body.type !== 'ask' && !task.version) throw new RequestError(409, '请先确认需求。');
      if (body.type === 'test' && task.implementedVersion !== task.version) throw new RequestError(409, '请先实现当前确认的需求版本。');
      if (reviewsInProgress.has(task.id)) throw new RequestError(409, '正在保存审查记录，请稍后重试。');
      if (body.type !== 'ask' && state.jobs.some(job => active(job) && job.taskId === task.id && job.type !== 'ask')) throw new RequestError(409, '此任务已有实现或测试正在执行。');
      const job = { id: randomUUID(), requestId, taskId: task.id, type: body.type, actor: user.id, status: 'queued', created: now(), version: task.version, requirement: task.requirement, question: body.type === 'ask' ? required(body.question, 4_000, '问题') : undefined };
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
      return {};
    }
    if (path === '/api/reviews') {
      const task = taskFor(body.taskId);
      const test = latestTest(task);
      if (!test || reviewsInProgress.has(task.id) || state.jobs.some(job => job.taskId === task.id && active(job))) throw new RequestError(409, '请等当前执行结束，并确认最新版测试通过。');
      if (task.reviews.some(review => review.evidence === test.id)) throw new RequestError(409, '该版本已经发起审查。');
      reviewsInProgress.add(task.id);
      try {
        const current = await runner.snapshot(task, test);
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
      if (req.method === 'GET' && path === '/healthz') return json(res, storeError ? 503 : 200, { ok: !storeError });
      if (req.method === 'GET' && files.has(path)) {
        const [file, type] = files.get(path);
        res.writeHead(200, { ...headers, 'content-type': `${type}; charset=utf-8` });
        return res.end(readFileSync(join(root, 'public', file)));
      }
      if (req.method === 'POST' && ((req.headers.origin && req.headers.origin !== origin) || req.headers['sec-fetch-site'] === 'cross-site')) throw new RequestError(403, '请求来源无效。');
      if (storeError) throw new RequestError(503, '工作区存储暂不可用，请稍后重试。');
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
        await save();
        pump();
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
  try {
    await new Promise((ready, reject) => { server.once('error', reject); server.listen(port, host, ready); });
  } catch (error) {
    clearInterval(heartbeat);
    await store.close();
    throw error;
  }
  pump();
  return {
    url: `http://${host}:${server.address().port}`,
    async close() {
      closing = true;
      clearInterval(heartbeat);
      for (const [stream] of subscribers) endStream(stream);
      for (const controller of controllers.values()) controller.abort();
      await Promise.all([new Promise((ready, reject) => server.close(err => err ? reject(err) : ready())), ...inflight]);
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
