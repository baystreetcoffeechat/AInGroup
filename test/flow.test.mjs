import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { start } from '../server.mjs';

const real = process.env.AINGROUP_TEST_REAL === '1';
const databaseUrl = process.env.AINGROUP_TEST_DATABASE_URL || '';
const labels = ['欢迎回到示例 App', '离线时仍可浏览', '设置中心'];
const functions = ['greeting', 'offline', 'settings'];

test(`three independent members complete the shared workflow (${real ? 'real Codex' : 'subprocess fixture'}, ${databaseUrl ? 'Postgres restart' : 'SQLite'})`, { timeout: real ? 420_000 : 60_000 }, async () => {
  const data = mkdtempSync(join(tmpdir(), 'aingroup-flow-'));
  const fixture = join(data, 'fixture.mjs');
  writeFileSync(fixture, `import { readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
const prompt = readFileSync(0, 'utf8');
const match = prompt.match(/Change (greeting|offline|settings) to return "([^\"]+)"/);
if (!match) process.exit(2);
const [_, name, label] = match;
const source = readFileSync('app.mjs', 'utf8');
const lf = String.fromCharCode(10);
const lines = source.split(lf);
writeFileSync('app.mjs', lines.map(line => line.startsWith('export const ' + name + ' =') ? 'export const ' + name + ' = () => ' + JSON.stringify(label) + ';' : line).join(lf));
console.log(JSON.stringify({type:'thread.started',thread_id: randomUUID()}));
console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'更新完成。'}}));
console.log(JSON.stringify({type:'turn.completed'}));`);
  const options = { data, databaseUrl, port: 0, runnerOptions: real ? { auth: 'local' } : { auth: 'local', codexBin: process.execPath, codexPrefix: [fixture] } };
  let app = await start(options);
  let stream;
  try {
    async function call(path, { cookie, body, expected = 200 } = {}) {
      const headers = cookie ? { cookie } : {};
      const response = await fetch(`${app.url}/api/${path}`, {
        method: body ? 'POST' : 'GET',
        headers: body ? { ...headers, 'content-type': 'application/json' } : headers,
        body: body ? JSON.stringify(body) : undefined
      });
      const result = await response.json();
      assert.equal(response.status, expected, `${path}: ${JSON.stringify(result)}`);
      return { result, cookie: response.headers.get('set-cookie')?.split(';')[0] };
    }
    await call('workspace', { expected: 401 });
    await call('login', { body: { code: 'not-a-member' }, expected: 401 });
    const members = JSON.parse(readFileSync(join(data, 'members.json'), 'utf8'));
    const logins = await Promise.all(members.map(({ code }) => call('login', { body: { code } })));
    const cookies = logins.map(login => login.cookie);
    assert.equal(new Set(cookies).size, 3);
    assert.deepEqual(logins.map(login => login.result.me), members.map(member => member.id));
    const [first] = cookies;
    const events = await fetch(`${app.url}/api/events`, { headers: { cookie: first } });
    stream = events.body.getReader();
    assert.match(new TextDecoder().decode((await stream.read()).value), /event: workspace/);
    await Promise.all(cookies.map((cookie, index) => call('messages', { cookie, body: { text: `Hello from member ${index}` } })));
    assert.match(new TextDecoder().decode((await stream.read()).value), /Hello from member/);
    for (const cookie of cookies) assert.equal((await call('workspace', { cookie })).result.messages.length, 3);

    const result = await Promise.all(cookies.map((cookie, index) => {
      const draft = `In app.mjs only: Change ${functions[index]} to return "${labels[index]}". Leave all other functions unchanged. Do not commit.`;
      return call('tasks', { cookie, body: { title: `更新 ${functions[index]}`, draft } }).then(({ result }) => ({ id: result.id, draft, cookie }));
    }));
    await Promise.all(result.map(({ id, draft, cookie }) => call('confirm', { cookie, body: { taskId: id, requirement: draft, version: 0 } })));
    await call('confirm', { cookie: first, body: { taskId: result[0].id, requirement: 'stale', version: 0 }, expected: 409 });

    async function waitFor(ids) {
      const deadline = Date.now() + (real ? 370_000 : 15_000);
      while (Date.now() < deadline) {
        const { result: workspace } = await call('workspace', { cookie: first });
        const jobs = ids.map(id => workspace.jobs.find(job => job.id === id));
        if (jobs.every(job => ['completed', 'failed', 'interrupted'].includes(job?.status))) return jobs;
        await delay(real ? 1000 : 60);
      }
      throw new Error('Timed out waiting for jobs');
    }

    const requestIds = result.map(() => randomUUID());
    const code = await Promise.all(result.map(({ id, cookie }, index) => call('jobs', { cookie, body: { taskId: id, type: 'code', requestId: requestIds[index] } })));
    const duplicate = await call('jobs', { cookie: first, body: { taskId: result[0].id, type: 'code', requestId: requestIds[0] } });
    assert.equal(duplicate.result.id, code[0].result.id);
    const codes = await waitFor(code.map(item => item.result.id));
    for (const [index, job] of codes.entries()) {
      assert.equal(job.status, 'completed', JSON.stringify(job));
      const { result: { patch } } = await call(`diff?job=${job.id}`, { cookie: cookies[(index + 1) % 3] });
      assert.ok(patch.includes(labels[index]), JSON.stringify({ index, patch, job }));
      for (const label of labels.filter(label => label !== labels[index])) assert.ok(!patch.includes(label));
      await call('reviews', { cookie: cookies[index], body: { taskId: result[index].id }, expected: 409 });
    }

    const tests = await Promise.all(result.map(({ id, cookie }) => call('jobs', { cookie, body: { taskId: id, type: 'test', requestId: randomUUID() } })));
    for (const [index, job] of (await waitFor(tests.map(item => item.result.id))).entries()) {
      assert.equal(job.status, 'completed', JSON.stringify(job));
      assert.equal(job.actor, members[index].id);
      assert.equal(job.exitCode, 0);
      assert.match(job.log, /App text/);
    }
    if (databaseUrl) {
      const fresh = join(data, 'fresh-filesystem');
      mkdirSync(fresh);
      writeFileSync(join(fresh, 'members.json'), JSON.stringify(members));
      await stream.cancel();
      stream = null;
      await app.close();
      app = null;
      app = await start({ ...options, data: fresh });
      const session = await call('workspace', { cookie: first });
      assert.equal(session.result.me, members[0].id);
      assert.ok(session.result.messages.some(message => message.text === 'Hello from member 0'));
    }
    await Promise.all(result.map(({ id, cookie }) => call('reviews', { cookie, body: { taskId: id } })));
    const { result: workspace } = await call('workspace', { cookie: cookies[2] });
    for (const [index, item] of result.entries()) {
      const task = workspace.tasks.find(task => task.id === item.id);
      assert.equal(task.confirmedBy, members[index].id);
      assert.equal(task.reviews[0].actor, members[index].id);
      assert.equal(task.reviews[0].evidence, tests[index].result.id);
    }
    assert.equal(workspace.messages.filter(message => !message.taskId && message.text.includes('已发起')).length, 3);
    await call('confirm', { cookie: cookies[1], body: { taskId: result[0].id, requirement: 'New acceptance criteria', version: 1 } });
    await call('reviews', { cookie: first, body: { taskId: result[0].id }, expected: 409 });
    await call('jobs', { cookie: first, body: { taskId: result[0].id, type: 'test', requestId: randomUUID() }, expected: 409 });
    await call('logout', { cookie: first, body: {} });
    await call('workspace', { cookie: first, expected: 401 });
  } finally {
    await stream?.cancel();
    await app?.close();
    rmSync(data, { recursive: true, force: true });
  }
});
