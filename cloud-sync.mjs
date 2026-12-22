import { commitPattern, repoPattern, runPattern } from './actions-runner.mjs';

export const markerFor = id => `AInGroup-Task: ${id}`;

export function cloudFromEnv() {
  if (process.env.AINGROUP_EXECUTOR !== 'codex-cloud') return null;
  return {
    repo: process.env.AINGROUP_TARGET_REPO,
    token: process.env.AINGROUP_PR_READ_TOKEN,
    automatic: process.env.AINGROUP_CLOUD_AUTOMATION === 'true'
  };
}

export function makeCloudSync({ repo, token, fetcher = fetch }) {
  if (!repoPattern.test(repo || '')) throw new Error('Codex Cloud 需要配置 App 仓库 AINGROUP_TARGET_REPO。');
  const endpoint = `https://api.github.com/repos/${repo}`;
  const web = `https://github.com/${repo}`;

  async function request(path) {
    const response = await fetcher(endpoint + path, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2026-03-10', 'user-agent': 'AInGroup' },
      redirect: 'error', signal: AbortSignal.timeout(10_000)
    });
    if (!response.ok) throw new Error(`GitHub 同步请求失败（HTTP ${response.status}）。`);
    return response.json();
  }

  function pull(value) {
    const { number, head, state, draft, merged_at: mergedAt } = value;
    if (!Number.isSafeInteger(number) || number < 1 || !commitPattern.test(head?.sha || '')) throw new Error('GitHub 返回了无效的 PR。');
    return { number, url: `${web}/pull/${number}`, sha: head.sha, state, draft: Boolean(draft), merged: Boolean(mergedAt) };
  }

  return {
    repo,
    ready: Boolean(token),
    async discover(jobs) {
      const oldest = jobs.map(job => job.claimedAt).sort()[0];
      const matches = new Map(jobs.map(job => [job.id, []]));
      const markers = new Map(jobs.map(job => [markerFor(job.id), job]));
      for (let page = 1; ; page++) {
        const items = await request(`/pulls?state=all&sort=updated&direction=desc&per_page=100&page=${page}`);
        for (const item of items) {
          const lines = new Set(String(item.body || '').split(/\r?\n/).map(line => line.trim()));
          const ids = [...markers].filter(([marker]) => lines.has(marker));
          if (ids.length === 1) {
            const job = ids[0][1];
            if (item.created_at?.slice(0, 19) >= job.claimedAt.slice(0, 19)) matches.get(job.id).push(item.number);
          }
        }
        if (items.length < 100 || items.at(-1).updated_at?.slice(0, 19) < oldest.slice(0, 19)) return matches;
      }
    },
    async snapshot(number) {
      const pr = pull(await request(`/pulls/${number}`));
      const query = new URLSearchParams({ head_sha: pr.sha, event: 'pull_request', per_page: '30' });
      const { workflow_runs: runs } = await request(`/actions/workflows/aingroup-pr-tests.yml/runs?${query}`);
      const sameCommit = (runs || []).filter(run => run.head_sha === pr.sha && runPattern.test(String(run.id)));
      const run = sameCommit.find(item => item.pull_requests?.some(pr => pr.number === number))
        || sameCommit.find(item => !item.pull_requests?.length);
      if (!run) return { pr, test: { status: 'waiting' } };
      return { pr, test: {
        status: run.status !== 'completed' ? 'pending' : run.conclusion === 'success' ? 'passed' : 'failed',
        conclusion: run.conclusion,
        url: `${web}/actions/runs/${run.id}`,
        id: `${run.id}:${run.run_attempt || 1}`
      } };
    }
  };
}
