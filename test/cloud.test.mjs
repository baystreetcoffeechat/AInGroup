import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { start } from '../server.mjs';

test('three teammates submit, a fourth claims, and GitHub evidence is synchronized by commit', async () => {
  const data = mkdtempSync(join(tmpdir(), 'aingroup-cloud-'));
  const profiles = ['owner', 'alex', 'sam', 'executor', 'visitor'].map((login, i) => ({ login, id: i + 11, type: 'User' }));
  const oauth = async (url, options) => {
    if (url.endsWith('access_token')) return Response.json({ access_token: options.body.get('code') });
    const login = url.endsWith('/user') ? options.headers.authorization.slice(7) : url.split('/').at(-1);
    return Response.json(profiles.find(item => item.login === login));
  };
  const prs = new Map();
  const runs = new Map();
  const github = async (url, options) => {
    assert.equal(options.headers.authorization, 'Bearer readonly-test');
    const { pathname, searchParams } = new URL(url);
    if (pathname.endsWith('/pulls')) return Response.json([...prs.values()]);
    if (pathname.includes('/pulls/')) return Response.json(prs.get(Number(pathname.split('/').at(-1))));
    assert.ok(pathname.endsWith('/aingroup-pr-tests.yml/runs'));
    return Response.json({ workflow_runs: runs.get(searchParams.get('head_sha')) || [] });
  };
  const config = {
    data, databaseUrl: '', port: 0, actionsConfig: null,
    githubConfig: { clientId: 'test', clientSecret: 'test', ownerId: '11', fetcher: oauth },
    cloudConfig: { repo: 'org/application', token: 'readonly-test', fetcher: github },
    runnerFactory: async () => ({ authReady: false })
  };
  let app = await start(config);
  const cookie = response => response.headers.getSetCookie()[0].split(';')[0];
  async function login(login) {
    const auth = await fetch(app.url + '/auth/github', { redirect: 'manual' });
    const { searchParams } = new URL(auth.headers.get('location'));
    const back = await fetch(app.url + `/auth/github/callback?state=${searchParams.get('state')}&code=${login}`, { headers: { cookie: cookie(auth) }, redirect: 'manual' });
    assert.equal(back.headers.get('location'), '/');
    return cookie(back);
  }
  async function api(session, path, body, status = 200) {
    const res = await fetch(app.url + '/api/' + path, {
      headers: { cookie: session, ...(body && { 'content-type': 'application/json' }) },
      method: body ? 'POST' : 'GET',
      body: body && JSON.stringify(body)
    });
    assert.equal(res.status, status, path);
    return res.json();
  }
  try {
    const owner = await login('owner');
    for (const name of ['alex', 'sam']) await api(owner, 'members/invite', { login: name });
    await api(owner, 'members/invite', { login: 'visitor' }, 409);
    await api(owner, 'members/invite', { login: 'executor', role: 'executor' });
    await api(owner, 'members/invite', { login: 'visitor', role: 'executor' }, 409);
    const executor = await login('executor');
    const teammates = [owner, await login('alex'), await login('sam')];
    for (const [index, member] of teammates.entries()) {
      const { id: taskId } = await api(member, 'tasks', { title: `App ${index}`, draft: 'Initial' });
      await api(member, 'messages', { taskId, text: 'Context from teammate' });
      await api(member, 'confirm', { taskId, version: 0, requirement: 'Confirmed requirement' });
      const task = { taskId, version: 1 };
      await api(member, 'cloud/claim', task, 409);
      const { id } = await api(member, 'cloud/submit', task);
      assert.equal((await api(member, 'cloud/submit', task)).id, id);
      await api(member, 'cloud/claim', task, 403);
      const { prompt } = await api(executor, 'cloud/claim', task);
      assert.match(prompt, /Confirmed requirement/);
      assert.match(prompt, /Context from teammate/);
      assert.ok(prompt.includes(`AInGroup-Task: ${id}`));
      const workspace = await api(member, 'workspace');
      assert.equal(workspace.members.length, 4);
      assert.equal(workspace.tasks.find(task => task.id === taskId).handoffs[0].prompt, undefined);
      const number = index + 1;
      const sha = String(number).repeat(40);
      prs.set(number, { number, body: `Changes\r\nAInGroup-Task: ${id}\r\n`, created_at: new Date().toISOString(), state: 'open', head: { sha } });
      await api(member, 'cloud/sync', task);
      await api(member, 'reviews', { taskId, sha }, 409);
      runs.set(sha, [{ id: 100 + number, head_sha: sha, status: 'completed', conclusion: 'success', pull_requests: [{ number }] }]);
      if (!index) {
        await app.close();
        app = await start(config);
      }
      await api(member, 'cloud/sync', task);
      assert.equal((await api(member, 'workspace')).tasks.find(task => task.id === taskId).handoffs[0].test.status, 'passed');
      await api(executor, 'reviews', { taskId, sha }, 403);
      await api(member, 'reviews', { taskId, sha });
      await api(member, 'reviews', { taskId, sha }, 409);
      const replacement = String(number + 3).repeat(40);
      prs.get(number).head.sha = replacement;
      await api(member, 'reviews', { taskId, sha }, 409);
      await api(member, 'reviews', { taskId, sha: replacement }, 409);
      const current = (await api(owner, 'workspace')).tasks.find(task => task.id === taskId);
      assert.equal(current.handoffs[0].test.status, 'waiting');
      assert.equal(current.reviews[0].sha, sha);
    }
  } finally {
    await app.close();
    rmSync(data, { recursive: true, force: true });
  }
});
