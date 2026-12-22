import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { start } from '../server.mjs';

test('three teammates assign or queue work for a fourth and GitHub evidence is synchronized by commit', async () => {
  const data = mkdtempSync(join(tmpdir(), 'aingroup-cloud-'));
  const profiles = ['owner', 'alex', 'sam', 'baystreetcoffeechat', 'visitor'].map((login, i) => ({ login, id: i + 11, type: 'User' }));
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
  const approval = preview => ({ previewRevision: preview.revision, discussionThrough: preview.discussionThrough });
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
    assert.ok([status].flat().includes(res.status), `${path} returned HTTP ${res.status}, expected ${status}`);
    return res.json();
  }
  try {
    const owner = await login('owner');
    for (const name of ['alex', 'sam']) await api(owner, 'members/invite', { login: name });
    await api(owner, 'members/invite', { login: 'visitor' }, 409);
    const queuedTask = (await api(owner, 'tasks', { title: 'Waiting for the first executor', draft: 'Initial' })).id;
    await api(owner, 'confirm', { taskId: queuedTask, version: 0, requirement: 'Implement the confirmed requirement' });
    const queuedVersion = { taskId: queuedTask, version: 1 };
    const queuedPreview = await api(owner, 'cloud/preview', queuedVersion);
    assert.equal(queuedPreview.executorLogin, undefined);
    const queuedId = (await api(owner, 'cloud/submit', { ...queuedVersion, ...approval(queuedPreview) })).id;
    assert.equal((await api(owner, 'workspace')).tasks.find(task => task.id === queuedTask).handoffs[0].claimedBy, undefined);
    await api(owner, 'members/invite', { login: 'baystreetcoffeechat', role: 'executor' });
    await api(owner, 'members/invite', { login: 'visitor', role: 'executor' }, 409);
    const executor = await login('baystreetcoffeechat');
    const backfilled = (await api(owner, 'workspace')).tasks.find(task => task.id === queuedTask).handoffs[0];
    assert.equal(backfilled.id, queuedId);
    assert.equal(backfilled.claimedBy, 'github-14');
    assert.equal((await api(executor, 'cloud/claim', queuedVersion)).prompt, queuedPreview.prompt);
    const teammates = [owner, await login('alex'), await login('sam')];
    for (const [index, member] of teammates.entries()) {
      const { id: taskId } = await api(member, 'tasks', { title: `App ${index}`, draft: 'Initial' });
      await api(member, 'messages', { taskId, text: 'Context from teammate' });
      const mention = { taskId, text: '请@BayStreetCoffeeChat，优先完成这个需求。' };
      if (!index) assert.equal((await api(member, 'messages', mention)).assignment, 'unconfirmed');
      await api(member, 'cloud/summary', { taskId, version: 0, revision: 0, text: 'Pinned app decision' });
      await api(member, 'confirm', { taskId, version: 0, requirement: 'Confirmed requirement' });
      const task = { taskId, version: 1 };
      await api(member, 'cloud/claim', task, 409);
      let id;
      let approved;
      if (index === 2) {
        approved = await api(member, 'cloud/preview', task);
        assert.equal(approved.executorLogin, 'baystreetcoffeechat');
        await api(teammates[0], 'messages', { taskId, text: 'Arrived while manual preview was open' });
        ({ id } = await api(member, 'cloud/submit', { ...task, ...approval(approved) }));
      }
      if (!index) {
        assert.deepEqual(await api(member, 'messages', { text: '@baystreetcoffeechat' }), {});
        assert.deepEqual(await api(member, 'messages', { taskId, text: 'a@baystreetcoffeechat.test 和 @baystreetcoffeechat-other' }), {});
        assert.deepEqual(await api(executor, 'messages', mention), {});
        await api(executor, 'cloud/claim', task, 409);
      }
      if (index < 2) {
        const { preview } = await api(member, 'messages', mention);
        approved = preview;
        await api(teammates[2], 'messages', { taskId, text: 'Arrived while mention preview was open' });
        const results = await Promise.all(teammates.slice(0, 2).map(session => api(session, 'messages', { ...mention, ...approval(preview) }, [200, 409])));
        assert.equal(results.filter(result => result.assignment === 'assigned').length, 1);
        assert.equal(results.filter(result => result.error).length, 1);
      }
      const saved = await api(member, 'workspace');
      const handoffs = saved.tasks.find(task => task.id === taskId).handoffs;
      assert.equal(handoffs.length, 1);
      assert.equal(handoffs[0].claimedBy, 'github-14');
      assert.ok(handoffs[0].claimedAt);
      assert.ok(handoffs[0].assignedBy);
      if (id) assert.equal(handoffs[0].id, id);
      id = handoffs[0].id;
      assert.equal(saved.messages.filter(entry => entry.taskId === taskId && entry.text.startsWith('需求 v1 已指派')).length, 1);
      assert.equal((await api(member, 'cloud/submit', task)).id, id);
      await api(member, 'cloud/claim', task, 403);
      const { prompt } = await api(executor, 'cloud/claim', task);
      assert.equal(prompt, approved.prompt);
      assert.doesNotMatch(prompt, /Arrived while .* preview was open/);
      assert.match(prompt, /Confirmed requirement/);
      assert.match(prompt, /Context from teammate/);
      assert.match(prompt, /Pinned app decision/);
      if (index < 2) assert.ok(prompt.includes(mention.text));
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

    const { id: taskId } = await api(owner, 'tasks', { title: 'Long context', draft: 'Initial' });
    const summary = { taskId, version: 0, revision: 0 };
    const largeText = Array.from({ length: 3_900 }, (_, i) => String.fromCodePoint(0x20000 + i)).join('');
    await api(executor, 'cloud/summary', { ...summary, text: 'Not authorized' }, 403);
    await api(owner, 'cloud/summary', { ...summary, text: largeText });
    await api(teammates[1], 'cloud/summary', { ...summary, text: 'Stale edit' }, 409);
    await api(owner, 'confirm', { taskId, version: 0, requirement: 'Keep this acceptance criterion verbatim' });
    const version = { taskId, version: 1 };
    const mention = { taskId, text: '@baystreetcoffeechat，请开始' };
    const blocked = await api(owner, 'cloud/preview', version);
    assert.equal(blocked.overBudget, true);
    assert.ok(blocked.coreTokens > blocked.budget);
    assert.equal((await api(owner, 'messages', mention)).preview.overBudget, true);
    assert.match((await api(owner, 'cloud/submit', version, 409)).error, /刷新 AInGroup 页面/);
    assert.match((await api(owner, 'cloud/submit', { ...version, ...approval(blocked), previewRevision: 'invalid' }, 409)).error, /拆成更小的任务/);
    const before = await api(owner, 'workspace');
    assert.equal(before.tasks.find(task => task.id === taskId).handoffs, undefined);
    assert.ok(!before.messages.some(entry => entry.text === mention.text));

    await api(owner, 'cloud/summary', { ...version, revision: 0, text: 'Keep the offline constraint' });
    await api(owner, 'messages', { taskId, text: 'Excluded old message ' + largeText.slice(0, 3_800) });
    await api(owner, 'messages', { taskId, text: 'Newer full message ' + largeText.slice(0, 3_800) });
    const { preview } = await api(owner, 'messages', mention);
    assert.ok(preview.tokenCount <= preview.budget);
    assert.equal(preview.omitted, 1);
    assert.match(preview.prompt, /Keep this acceptance criterion verbatim/);
    assert.match(preview.prompt, /Keep the offline constraint/);
    assert.match(preview.prompt, /Newer full message/);
    assert.ok(!preview.prompt.includes('Excluded old message'));
    await api(teammates[1], 'cloud/summary', { ...version, revision: 1, text: 'Updated offline constraint' });
    await api(owner, 'messages', { ...mention, ...approval(preview) }, 409);
    await api(owner, 'cloud/submit', { ...version, ...approval(preview) }, 409);
    const fresh = (await api(owner, 'messages', mention)).preview;
    await api(owner, 'messages', { ...mention, ...approval(fresh) });
    assert.equal((await api(executor, 'cloud/claim', version)).prompt, fresh.prompt);

    const emptyTask = (await api(owner, 'tasks', { title: 'Task with no discussion', draft: 'Initial' })).id;
    await api(owner, 'confirm', { taskId: emptyTask, version: 0, requirement: 'Only the acceptance criterion' });
    const emptyVersion = { taskId: emptyTask, version: 1 };
    const emptyPreview = await api(owner, 'cloud/preview', emptyVersion);
    assert.equal(emptyPreview.discussionThrough, null);
    await api(teammates[1], 'messages', { taskId: emptyTask, text: 'First discussion message' });
    await api(owner, 'cloud/submit', { ...emptyVersion, ...approval(emptyPreview) });
    assert.equal((await api(executor, 'cloud/claim', emptyVersion)).prompt, emptyPreview.prompt);

    await app.close();
    const requested = [];
    const secret = 'cloud-worker-test-secret'.repeat(2);
    app = await start({
      ...config,
      cloudConfig: { ...config.cloudConfig, automatic: true },
      actionsConfig: { repo: 'org/private-worker', token: 'test', secret, fetcher: async (url, options) => {
        if (url.endsWith('/private-worker')) return Response.json({ visibility: 'private', default_branch: 'main' });
        if (url.endsWith('/aingroup-cloud.yml/dispatches')) {
          requested.push(JSON.parse(options.body).inputs.job_id);
          return Response.json({ workflow_run_id: 404 });
        }
        return Response.json({ status: 'in_progress' });
      } }
    });
    const automatedId = (await api(owner, 'tasks', { title: 'Automatic cloud task', draft: 'Implement' })).id;
    await api(owner, 'confirm', { taskId: automatedId, version: 0, requirement: 'Add documentation' });
    const automated = { taskId: automatedId, version: 1 };
    const automatedPreview = await api(owner, 'cloud/preview', automated);
    const { id: jobId } = await api(owner, 'cloud/submit', { ...automated, ...approval(automatedPreview) });
    for (let n = 0; !requested.length && n < 30; n++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(requested, [jobId]);
    const callback = (step, body, token = secret) => fetch(app.url + '/api/worker/cloud-' + step, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jobId, runId: '404', ...body })
    });
    assert.equal((await callback('lease', {}, 'bad')).status, 401);
    const leased = await (await callback('lease', {})).json();
    assert.equal(leased.prompt, automatedPreview.prompt);
    assert.equal((await callback('lease', {})).status, 409);
    const authEnvelope = 'test_encrypted_auth'.repeat(6);
    assert.equal((await callback('result', { status: 'completed', auth: authEnvelope })).status, 200);
    const final = await api(owner, 'workspace');
    assert.equal(final.tasks.find(task => task.id === automatedId).handoffs[0].automation.status, 'completed');
    assert.doesNotMatch(JSON.stringify(final), new RegExp(authEnvelope));
  } finally {
    await app.close();
    rmSync(data, { recursive: true, force: true });
  }
});
