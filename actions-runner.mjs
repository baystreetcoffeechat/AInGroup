import { createHash, timingSafeEqual } from 'node:crypto';

export const repoPattern = /^[\w.-]+\/[\w.-]+$/;
export const commitPattern = /^[a-f0-9]{40}$/i;
export const runPattern = /^[1-9]\d{0,15}$/;
export const patchLimit = 256_000;
export const digestPatch = patch => createHash('sha256').update(patch).digest('hex');

export function actionsFromEnv() {
  const repo = process.env.AINGROUP_ACTIONS_REPO;
  const token = process.env.AINGROUP_ACTIONS_TOKEN;
  const secret = process.env.AINGROUP_WORKER_SECRET;
  if (!repo && !token && !secret) return null;
  return { repo, token, secret, target: process.env.AINGROUP_TARGET_REPO, base: process.env.AINGROUP_TARGET_COMMIT };
}

export function makeActionsRunner({ repo, token, secret, target, base, fetcher = fetch }) {
  if (!repoPattern.test(repo || '') || !token || !secret || secret.length < 32) throw new Error('请配置私有 Actions 仓库、派工令牌和至少 32 字符的回传密钥。');
  if ((target || base) && (!repoPattern.test(target || '') || !commitPattern.test(base || ''))) throw new Error('实际 App 需要仓库全名与完整 Git 提交 SHA。');
  const endpoint = `https://api.github.com/repos/${repo}`;
  const digest = value => createHash('sha256').update(value).digest();
  const workerDigest = digest(`Bearer ${secret}`);

  async function request(path, method = 'GET', body) {
    let response;
    try {
      response = await fetcher(endpoint + path, {
        method, redirect: 'error', signal: AbortSignal.timeout(12_000),
        headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'x-github-api-version': '2026-03-10', 'user-agent': 'AInGroup', ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body && JSON.stringify(body)
      });
    } catch {
      throw Object.assign(new Error('GitHub 请求结果暂未确认。'), { uncertain: true });
    }
    if (!response.ok) throw Object.assign(new Error(`GitHub 请求失败（HTTP ${response.status}）。`), { uncertain: response.status >= 500 });
    return response.status === 204 || response.status === 202 ? null : response.json();
  }

  return {
    target: target || null,
    base,
    authorize(header) { return typeof header === 'string' && timingSafeEqual(workerDigest, digest(header)); },
    url(id) { return `https://github.com/${repo}/actions/runs/${id}`; },
    async dispatch(jobId, workflow = 'aingroup-worker.yml') {
      const repository = await request('').catch(error => { throw new Error(error.message); });
      if (repository.visibility !== 'private') throw new Error('GitHub Actions 执行仓库必须为私有仓库。');
      const result = await request(`/actions/workflows/${encodeURIComponent(workflow)}/dispatches`, 'POST', { ref: repository.default_branch, inputs: { job_id: jobId } });
      const id = String(result?.workflow_run_id || '');
      return runPattern.test(id) ? id : null;
    },
    status(id) { return request(`/actions/runs/${id}`); },
    cancel(id) { return request(`/actions/runs/${id}/cancel`, 'POST'); }
  };
}
