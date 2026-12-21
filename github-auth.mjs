import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

const callbackPath = '/auth/github/callback';
const random = () => randomBytes(32).toString('base64url');
const idPattern = /^[1-9]\d{0,15}$/;
export const loginPattern = /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/i;

export function cookieValue(req, name) {
  const field = (req.headers.cookie || '').split(/;\s*/).find(part => part.startsWith(`${name}=`));
  return field?.slice(name.length + 1);
}

async function profile(fetcher, path, accessToken) {
  const response = await fetcher(`https://api.github.com${path}`, {
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'AInGroup', ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}) },
    redirect: 'error', signal: AbortSignal.timeout(10_000)
  });
  if (response.status === 404 && !accessToken) return null;
  if (!response.ok) throw new Error('GitHub 身份查询失败。');
  const user = await response.json();
  if (user.type !== 'User' || !Number.isSafeInteger(user.id) || !idPattern.test(String(user.id)) || typeof user.login !== 'string' || !loginPattern.test(user.login)) return null;
  return {
    id: `github-${user.id}`,
    login: user.login,
    name: typeof user.name === 'string' && user.name.trim() ? user.name.trim().slice(0, 60) : user.login
  };
}

export function githubFromEnv() {
  const clientId = process.env.GITHUB_CLIENT_ID;
  const clientSecret = process.env.GITHUB_CLIENT_SECRET;
  const ownerId = process.env.AINGROUP_OWNER_GITHUB_ID;
  if (!clientId && !clientSecret && !ownerId) return null;
  if (!clientId || !clientSecret || !idPattern.test(ownerId || '')) {
    throw new Error('GitHub 登录需要 GITHUB_CLIENT_ID、GITHUB_CLIENT_SECRET 和数字格式的 AINGROUP_OWNER_GITHUB_ID。');
  }
  return { clientId, clientSecret, ownerId };
}

export function createGitHubAuth({ clientId, clientSecret, ownerId, fetcher = fetch }) {
  return {
    owner: `github-${ownerId}`,
    start(origin) {
      const state = random();
      const verifier = random();
      const query = new URLSearchParams({
        client_id: clientId, redirect_uri: origin + callbackPath, state,
        code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
        allow_signup: 'false'
      });
      return { url: `https://github.com/login/oauth/authorize?${query}`, handshake: `${state}.${verifier}` };
    },
    async finish(origin, params, handshake) {
      const pair = /^(?<state>[\w-]{43})\.(?<verifier>[\w-]{43})$/.exec(handshake || '')?.groups;
      const state = params.get('state');
      const code = params.get('code');
      if (!pair || !state || !/^[\w-]{43}$/.test(state) || !timingSafeEqual(Buffer.from(state), Buffer.from(pair.state)) || !code || code.length > 300) return null;
      const response = await fetcher('https://github.com/login/oauth/access_token', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
        headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, code, redirect_uri: origin + callbackPath, code_verifier: pair.verifier })
      });
      if (!response.ok) throw new Error('GitHub 授权交换失败。');
      const token = await response.json();
      if (typeof token.access_token !== 'string' || !token.access_token || token.error) return null;
      return profile(fetcher, '/user', token.access_token);
    },
    lookup(login) { return profile(fetcher, `/users/${encodeURIComponent(login)}`); }
  };
}
