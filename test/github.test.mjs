import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { start } from '../server.mjs';

test('GitHub sign-in and an administrator-managed three-member workspace', async () => {
  const data = mkdtempSync(join(tmpdir(), 'aingroup-auth-'));
  const users = ['owner', 'alex', 'sam', 'visitor'].map((login, index) => ({ login, id: index + 11, name: login.toUpperCase(), type: 'User' }));
  const challenges = new Map();
  let exchanges = 0;
  const fetcher = async (url, options) => {
    if (url === 'https://github.com/login/oauth/access_token') {
      exchanges++;
      const { code, code_verifier: verifier, client_secret: secret } = Object.fromEntries(options.body);
      assert.equal(secret, 'oauth-test-secret');
      assert.equal(createHash('sha256').update(verifier).digest('base64url'), challenges.get(code));
      return Response.json({ access_token: code });
    }
    assert.ok(url.startsWith('https://api.github.com/'));
    const login = url.endsWith('/user') ? options.headers.authorization.slice('Bearer '.length) : decodeURIComponent(url.split('/').at(-1));
    const user = users.find(user => user.login === login);
    return user ? Response.json(user) : Response.json({}, { status: 404 });
  };
  const config = {
    data, databaseUrl: '', port: 0,
    githubConfig: { clientId: 'oauth-test-id', clientSecret: 'oauth-test-secret', ownerId: '11', fetcher },
    runnerFactory: async () => ({ label: '测试项目', base: 'fixture', authReady: false })
  };
  let app = await start(config);
  const cookie = (response, name) => response.headers.getSetCookie().find(value => value.startsWith(`${name}=`))?.split(';')[0];

  async function request(path, { session, body, status = 200 } = {}) {
    const headers = session ? { cookie: session } : {};
    const response = await fetch(app.url + path, {
      redirect: 'manual', headers: body ? { ...headers, 'content-type': 'application/json' } : headers,
      method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined
    });
    assert.equal(response.status, status, path);
    return response;
  }

  async function login(username, useInvalidState = false) {
    const response = await request('/auth/github', { status: 302 });
    const { searchParams: params } = new URL(response.headers.get('location'));
    assert.equal(params.get('redirect_uri'), `${app.url}/auth/github/callback`);
    assert.equal(params.get('code_challenge_method'), 'S256');
    assert.equal(params.has('scope'), false);
    challenges.set(username, params.get('code_challenge'));
    const callback = await request(`/auth/github/callback?code=${username}&state=${useInvalidState ? 'wrong' : params.get('state')}`, { session: cookie(response, 'aingroup_oauth'), status: 303 });
    return { session: cookie(callback, 'aingroup'), location: callback.headers.get('location') };
  }

  try {
    assert.deepEqual(await (await request('/api/auth-mode')).json(), { mode: 'github' });
    await request('/api/login', { body: { code: 'old-login-path' }, status: 404 });
    assert.equal((await login('owner', true)).location, '/?login=github-failed');
    assert.equal(exchanges, 0);
    assert.equal((await login('visitor')).location, '/?login=not-invited');
    const { session: owner } = await login('owner');
    assert.ok(owner);
    for (const login of ['alex', 'sam']) await request('/api/members/invite', { session: owner, body: { login } });
    await request('/api/members/invite', { session: owner, body: { login: 'visitor' }, status: 409 });
    const { session: alex } = await login('alex');
    const { session: sam } = await login('sam');
    assert.ok(alex && sam);
    await request('/api/members/invite', { session: alex, body: { login: 'visitor' }, status: 403 });
    await request('/api/messages', { session: sam, body: { text: '同一个群' } });
    const workspace = await (await request('/api/workspace', { session: alex })).json();
    assert.deepEqual(workspace.members.map(person => person.name), ['OWNER', 'ALEX', 'SAM']);
    assert.equal(workspace.messages[0].actor, 'github-13');

    await app.close();
    app = null;
    app = await start(config);
    const { members } = await (await request('/api/workspace', { session: owner })).json();
    assert.equal(members.filter(member => member.active).length, 3);
    const live = (await request('/api/events', { session: alex })).body.getReader();
    assert.equal((await live.read()).done, false);
    await request('/api/members/remove', { session: owner, body: { memberId: 'github-12' } });
    assert.equal((await live.read()).done, true);
    await request('/api/workspace', { session: alex, status: 401 });
    assert.equal((await login('alex')).location, '/?login=not-invited');
    await request('/api/members/invite', { session: owner, body: { login: 'visitor' } });
    assert.ok((await login('visitor')).session);
  } finally {
    await app?.close();
    rmSync(data, { recursive: true, force: true });
  }
});
