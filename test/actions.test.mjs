import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { start } from '../server.mjs';
import { makeActionsRunner } from '../actions-runner.mjs';

const runNode = promisify(execFile);
const secret = 'test-only-shared-worker-secret-dont-deploy';
const repo = 'example/aingroup-private-worker';

test('GitHub Actions worker reports three independent implementations and tests after a web restart', { timeout: 60_000 }, async () => {
  const data = mkdtempSync(join(tmpdir(), 'aingroup-actions-'));
  const dispatched = new Map();
  let sequence = 200;
  const options = {
    data, port: 0, databaseUrl: process.env.AINGROUP_TEST_ACTIONS_DATABASE_URL || '', githubConfig: null,
    actionsConfig: { repo, token: 'test-token', secret, fetcher: async (url, params) => {
      assert.equal(params.headers.authorization, 'Bearer test-token');
      if (url.endsWith('/' + repo)) return Response.json({ visibility: 'private', default_branch: 'main' });
      assert.ok(url.endsWith('/actions/workflows/aingroup-worker.yml/dispatches'), url);
      const { inputs, ref } = JSON.parse(params.body);
      assert.equal(ref, 'main');
      assert.deepEqual(Object.keys(inputs), ['job_id']);
      assert.ok(!dispatched.has(inputs.job_id));
      dispatched.set(inputs.job_id, String(++sequence));
      return Response.json({ workflow_run_id: sequence });
    } }
  };
  let app = await start(options);

  async function call(path, { cookie, worker, body, expected = 200 } = {}) {
    const headers = { ...(cookie ? { cookie } : {}), ...(worker ? { authorization: `Bearer ${worker}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) };
    const response = await fetch(app.url + '/api/' + path, { method: body ? 'POST' : 'GET', headers, body: body && JSON.stringify(body) });
    const result = await response.json();
    assert.equal(response.status, expected, `${path}: ${JSON.stringify(result)}`);
    return { result, cookie: response.headers.get('set-cookie')?.split(';')[0] };
  }

  async function workerStep(step, id, request, edit) {
    const directory = join(data, id);
    const temp = join(directory, 'tmp');
    const work = join(directory, 'work');
    mkdirSync(join(temp, 'aingroup-input'), { recursive: true });
    mkdirSync(work, { recursive: true });
    writeFileSync(join(temp, 'aingroup-input', 'request.json'), JSON.stringify(request));
    const env = { ...process.env, RUNNER_TEMP: temp, GITHUB_WORKSPACE: work, PREPARE_OUTCOME: 'success', CODEX_OUTCOME: 'success' };
    await runNode(process.execPath, ['worker/bridge.mjs', 'prepare'], { env });
    if (edit) {
      const file = join(work, 'app', 'app.mjs');
      writeFileSync(file, `${readFileSync(file, 'utf8')}// Change ${step}\n`);
      writeFileSync(join(temp, 'aingroup-reply.txt'), '示例 App 已更新。');
    }
    await runNode(process.execPath, ['worker/bridge.mjs', 'collect'], { env });
    return JSON.parse(readFileSync(join(temp, 'aingroup-result', 'result.json'), 'utf8'));
  }

  const waitDispatch = async jobs => {
    const expires = Date.now() + 6_000;
    while (!jobs.every(id => dispatched.has(id))) {
      if (Date.now() > expires) throw new Error('Timed out waiting for workflow dispatch');
      await delay(25);
    }
  };
  const startJob = async (cookie, taskId, type, requestId = randomUUID()) => (await call('jobs', { cookie, body: { taskId, type, requestId } })).result.id;
  const workerCall = (path, id, body = {}, expected) => call(`worker/${path}`, { worker: secret, body: { jobId: id, runId: dispatched.get(id), ...body }, expected });

  try {
    const members = JSON.parse(readFileSync(join(data, 'members.json'), 'utf8'));
    const sessions = await Promise.all(members.map(async ({ code }, index) => {
      const { cookie } = await call('login', { body: { code } });
      const { result: { id } } = await call('tasks', { cookie, body: { title: `Cloud task ${index}`, draft: 'Update example' } });
      await call('confirm', { cookie, body: { taskId: id, requirement: 'Confirmed work', version: 0 } });
      return { cookie, id };
    }));
    const requestIds = sessions.map(() => randomUUID());
    const jobs = await Promise.all(sessions.map(({ cookie, id }, index) => startJob(cookie, id, 'code', requestIds[index])));
    await waitDispatch(jobs);
    assert.equal(await startJob(sessions[0].cookie, sessions[0].id, 'code', requestIds[0]), jobs[0]);
    await call('worker/lease', { worker: 'wrong', body: { jobId: jobs[0] }, expected: 401 });
    await workerCall('result', jobs[0], { status: 'completed', patch: 'unleased' }, 409);
    const leases = await Promise.all(jobs.map(id => workerCall('lease', id)));
    await workerCall('lease', jobs[0], { runId: '9999' }, 409);
    await app.close();
    app = null;
    app = await start(options);
    const live = await call('workspace', { cookie: sessions[0].cookie });
    assert.equal(live.result.executor, 'github-actions');
    assert.ok(live.result.jobs.every(job => job.status === 'running'));

    await Promise.all(jobs.map(async (id, index) => {
      const result = await workerStep(index, id, leases[index].result, true);
      assert.equal(result.status, 'completed', result.error);
      assert.ok(result.patch.includes(`Change ${index}`));
      await workerCall('result', id, result);
      await workerCall('result', id, result);
    }));
    const tests = await Promise.all(sessions.map(({ cookie, id }) => startJob(cookie, id, 'test')));
    await waitDispatch(tests);
    await Promise.all(tests.map(async (id, index) => {
      const { result: lease } = await workerCall('lease', id);
      assert.ok(lease.patch.includes(`Change ${index}`));
      const result = await workerStep(index, id, lease, false);
      assert.equal(result.exitCode, 0, result.error);
      assert.match(result.log, /App text/);
      await workerCall('result', id, result);
      const { cookie, id: taskId } = sessions[index];
      await call('reviews', { cookie, body: { taskId } });
    }));
    const { result } = await call('workspace', { cookie: sessions[0].cookie });
    assert.equal(dispatched.size, 6);
    assert.equal(result.tasks.filter(task => task.reviews.length === 1).length, 3);
    assert.equal(result.messages.filter(message => message.text.includes('已发起') && !message.taskId).length, 3);
    assert.ok(result.jobs.every(job => job.status === 'completed'));
  } finally {
    await app?.close();
    rmSync(data, { recursive: true, force: true });
  }
});

test('dispatch rejects a public worker repository before sending the job', async () => {
  let requests = 0;
  const actions = makeActionsRunner({ repo, token: 'test-token', secret, fetcher: async () => {
    requests++;
    return Response.json({ visibility: 'public', default_branch: 'main' });
  } });
  await assert.rejects(actions.dispatch(randomUUID()), /私有/);
  assert.equal(requests, 1);
});

test('the real-source worker snapshot carries no tracked dotenv file, vendored dependencies or Git history', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'aingroup-source-'));
  try {
    const source = join(folder, 'source');
    const runnerTemp = join(folder, 'temp');
    const input = join(runnerTemp, 'aingroup-input');
    mkdirSync(join(source, 'backend', 'node_modules'), { recursive: true });
    mkdirSync(input, { recursive: true });
    writeFileSync(join(source, 'backend', '.env.local'), 'MARKER=fixture-only\n');
    writeFileSync(join(source, 'backend', 'node_modules', 'fixture.js'), 'export default null;\n');
    writeFileSync(join(source, 'backend', 'app.js'), 'export const count = 1;\n');
    const git = (...args) => runNode('git', ['-C', source, ...args]);
    await git('init', '-b', 'main');
    await git('add', '-f', '.');
    await git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '-m', 'Original repository');
    const base = (await git('rev-parse', 'HEAD')).stdout.trim();
    writeFileSync(join(input, 'request.json'), JSON.stringify({ target: repo, base, type: 'test', patch: '' }));
    const env = { ...process.env, RUNNER_TEMP: runnerTemp, GITHUB_WORKSPACE: folder };
    await runNode(process.execPath, ['worker/bridge.mjs', 'bundle'], { env });
    await runNode(process.execPath, ['worker/bridge.mjs', 'prepare'], { env });
    const workspace = join(folder, 'app');
    assert.match(readFileSync(join(workspace, 'backend', 'app.js'), 'utf8'), /count = 1/);
    assert.equal(existsSync(join(workspace, 'backend', '.env.local')), false);
    assert.equal(existsSync(join(workspace, 'backend', 'node_modules', 'fixture.js')), false);
    await assert.rejects(runNode('git', ['-C', workspace, 'cat-file', '-e', `${base}^{commit}`]));
  } finally { rmSync(folder, { recursive: true, force: true }); }
});
