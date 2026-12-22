import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const { AINGROUP_WEB_URL, AINGROUP_WORKER_SECRET, AINGROUP_CLOUD_AUTH_KEY, AINGROUP_CLOUD_AUTH_SEED, AINGROUP_CODEX_CLOUD_ENV, CODEX_BIN, RUNNER_TEMP, JOB_ID, GITHUB_RUN_ID } = process.env;
const control = new URL(AINGROUP_WEB_URL);
if (control.protocol !== 'https:' || control.origin !== AINGROUP_WEB_URL || !AINGROUP_WORKER_SECRET) throw new Error('Private worker is missing its HTTPS callback configuration.');

async function callback(endpoint, fields = {}) {
  const response = await fetch(`${control.origin}/api/worker/cloud-${endpoint}`, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
    headers: { authorization: `Bearer ${AINGROUP_WORKER_SECRET}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jobId: JOB_ID, runId: GITHUB_RUN_ID, ...fields })
  });
  if (!response.ok) throw new Error(`Cloud worker ${endpoint} returned HTTP ${response.status}.`);
  return response.json();
}

function openAuth(ciphertext, key) {
  const bytes = Buffer.from(ciphertext, 'base64url');
  const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
  cipher.setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]);
}

function sealAuth(value, key) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  const encrypted = Buffer.concat([cipher.update(value), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString('base64url');
}

const task = await callback('lease');
let status = 'failed';
let reason = 'not_configured';
let threadId;
let savedAuth;
try {
  const key = Buffer.from(AINGROUP_CLOUD_AUTH_KEY || '', 'base64url');
  if (key.length !== 32 || !AINGROUP_CODEX_CLOUD_ENV || !CODEX_BIN || !RUNNER_TEMP) throw new Error();
  if (!/^[\w.-]+\/[\w.-]+$/.test(task.repo) || typeof task.prompt !== 'string' || task.prompt.length > 64_000) throw new Error();
  const credential = openAuth(task.auth || AINGROUP_CLOUD_AUTH_SEED || '', key);
  if (JSON.parse(credential).auth_mode !== 'chatgpt') throw new Error();

  const home = join(RUNNER_TEMP, 'aingroup-codex-auth');
  const cwd = join(RUNNER_TEMP, 'aingroup-cloud-origin');
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(cwd, { mode: 0o700 });
  const authFile = join(home, 'auth.json');
  writeFileSync(authFile, credential, { mode: 0o600 });
  reason = 'execution_failed';
  try {
    execFileSync('git', ['init', '--initial-branch=main', '--quiet'], { cwd, stdio: 'ignore' });
    execFileSync('git', ['remote', 'add', 'origin', `https://github.com/${task.repo}.git`], { cwd, stdio: 'ignore' });
    const env = { ...process.env, CODEX_HOME: home };
    for (const key of ['AINGROUP_WORKER_SECRET', 'AINGROUP_CLOUD_AUTH_KEY', 'AINGROUP_CLOUD_AUTH_SEED', 'OPENAI_API_KEY', 'CODEX_API_KEY']) delete env[key];
    const child = spawn(CODEX_BIN, ['exec', '--cloud', '--env', AINGROUP_CODEX_CLOUD_ENV, '--model', 'gpt-6.1-terra', '--json', '-'], {
      cwd, env, stdio: ['pipe', 'pipe', 'ignore']
    });
    const finished = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(task.prompt + '\n\n请仅修改满足已确认需求所需的文件，不要读取或披露凭证。请在单独的分支上提交，创建 PR 后停下。不要推送到默认分支或合并 PR。');
    let completed = false;
    const reading = (async () => {
      for await (const line of createInterface({ input: child.stdout })) {
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        if (event.type === 'thread.started') threadId = event.thread_id;
        if (event.type === 'turn.completed') completed = true;
        if (/usage limit|rate limit/i.test(event.error?.message || '')) reason = 'usage_limit';
        if (/needs approval|requires approval|needs user input|requires user input/i.test(event.error?.message || '')) reason = 'needs_input';
      }
    })();
    const [exitCode] = await Promise.all([finished, reading]);
    if (exitCode === 0 && completed) status = 'completed';
  } finally {
    savedAuth = sealAuth(readFileSync(authFile), key);
  }
} catch {
  // The worker reports a fixed category only. Auth and task text stay out of logs.
}
await callback('result', { status, reason, threadId, auth: savedAuth });
console.log(`Codex Cloud ${status === 'completed' ? status : reason}.`);
if (status !== 'completed') process.exitCode = 1;
