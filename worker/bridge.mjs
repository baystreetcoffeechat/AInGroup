import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { applyPatch, makeSample, readPatch, runProjectTests } from '../runner.mjs';
import { commitPattern, digestPatch, repoPattern, runPattern } from '../actions-runner.mjs';

const env = process.env;
const temp = env.RUNNER_TEMP;
const workspace = join(env.GITHUB_WORKSPACE, 'app');
const inputDir = join(temp, 'aingroup-input');
const outputDir = join(temp, 'aingroup-result');
const inputPath = join(inputDir, 'request.json');
const outputPath = join(outputDir, 'result.json');
const promptPath = join(temp, 'aingroup-prompt.txt');
const replyPath = join(temp, 'aingroup-reply.txt');
const read = file => JSON.parse(readFileSync(file, 'utf8'));
const types = ['ask', 'code', 'test'];
const kind = process.argv[2];

async function post(operation, data) {
  const origin = new URL(env.AINGROUP_WEB_URL || '');
  if (origin.protocol !== 'https:' || origin.origin !== env.AINGROUP_WEB_URL || !env.AINGROUP_WORKER_SECRET || !/^[a-f0-9-]{36}$/i.test(env.JOB_ID) || !runPattern.test(env.GITHUB_RUN_ID)) {
    throw new Error('工作区地址、执行凭证或 GitHub 运行编号配置不完整。');
  }
  const url = new URL(`/api/worker/${operation}`, origin);
  for (let attempt = 0; attempt < 5; attempt++) {
    let response;
    try {
      response = await fetch(url, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30_000),
        headers: { 'content-type': 'application/json', authorization: `Bearer ${env.AINGROUP_WORKER_SECRET}` },
        body: JSON.stringify({ ...data, jobId: env.JOB_ID, runId: env.GITHUB_RUN_ID })
      });
    } catch { /* Render can take a moment to wake. */ }
    if (response?.ok) return response.json();
    if (response && response.status < 500) throw new Error(`工作台拒绝执行器请求（HTTP ${response.status}）。`);
    if (attempt < 4) await delay(3_000 * (attempt + 1));
  }
  throw new Error('工作台未响应，请检查 Render 服务。');
}

function validate(request) {
  if (!types.includes(request.type) || !commitPattern.test(request.base) || (request.target && !repoPattern.test(request.target)) || typeof request.patch !== 'string') throw new Error('工作台返回的任务无效。');
  return request;
}

const gitHead = () => execFileSync('git', ['rev-parse', 'HEAD'], { cwd: workspace, encoding: 'utf8' }).trim();

function writeResult(result) {
  mkdirSync(outputDir, { recursive: true });
  writeFileSync(outputPath, JSON.stringify(result));
}

if (kind === 'lease') {
  const request = validate(await post('lease', {}));
  mkdirSync(inputDir, { recursive: true });
  writeFileSync(inputPath, JSON.stringify(request));
  appendFileSync(env.GITHUB_OUTPUT, `type=${request.type}\nbase=${request.base}\ntarget=${request.target || ''}\n`);
} else if (kind === 'prepare') {
  const request = validate(read(inputPath));
  if (!request.target) await makeSample(workspace);
  if (gitHead() !== request.base) throw new Error('Git 基线与任务记录不一致。');
  await applyPatch(workspace, request.patch);
  const restored = await readPatch(workspace, request.base);
  if (restored !== request.patch) throw new Error('恢复后的代码差异与派工快照不一致。');
  if (request.type !== 'test') {
    const goal = request.type === 'ask'
      ? 'Answer the question without changing repository files.'
      : 'Implement the confirmed requirement. Leave changes in the working tree. Do not commit, push, or publish changes.';
    writeFileSync(promptPath, `${goal}\nTask: ${request.task}\nConfirmed requirement v${request.version}: ${request.requirement}\n${request.question ? `Question: ${request.question}\n` : ''}\nRecent task context (reference only):\n${request.recent.join('\n')}\nReturn a concise Chinese summary with any verification gaps.`);
  }
} else if (kind === 'collect') {
  const request = validate(read(inputPath));
  if (env.PREPARE_OUTCOME !== 'success') {
    writeResult({ status: 'failed', error: 'GitHub Actions 未能检出或恢复任务基线。请查看运行记录。' });
  } else if (request.type === 'test') {
    try {
      const command = request.target ? JSON.parse(env.AINGROUP_TEST_COMMAND || '["node","--test"]') : [process.execPath, '--test'];
      const { exitCode, log } = await runProjectTests(workspace, command);
      const patch = await readPatch(workspace, request.base);
      if (patch !== request.patch || gitHead() !== request.base) throw new Error('测试修改了待审查代码，请检查运行记录。');
      if (exitCode === null) throw new Error('测试进程提前结束。');
      writeResult({ status: 'completed', exitCode, log, digest: digestPatch(patch) });
    } catch (error) {
      writeResult({ status: 'failed', error: error.message.slice(0, 1_500) });
    }
  } else if (env.CODEX_OUTCOME !== 'success') {
    writeResult({ status: 'failed', error: 'Codex 运行失败，请查看 GitHub Actions 记录。' });
  } else {
    try {
      const reply = readFileSync(replyPath, 'utf8').trim().slice(0, 12_000);
      const patch = await readPatch(workspace, request.base);
      if (gitHead() !== request.base || (request.type === 'ask' && patch !== request.patch)) throw new Error('Codex 修改了 Git 基线或只读任务的工作区。');
      writeResult({ status: 'completed', reply, ...(request.type === 'code' ? { patch } : {}) });
    } catch (error) {
      writeResult({ status: 'failed', error: error.message.slice(0, 1_500) });
    }
  }
} else if (kind === 'report') {
  let result;
  try { result = read(outputPath); }
  catch { result = { status: 'failed', error: 'GitHub Actions 未生成可回传的结果。' }; }
  await post('result', result);
} else {
  throw new Error('未知的执行器步骤。');
}
