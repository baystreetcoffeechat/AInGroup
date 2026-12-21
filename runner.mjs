import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';

const envNames = /^(PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|TEMP|TMP|TMPDIR|USERPROFILE|HOME|LOCALAPPDATA|APPDATA|LANG|LC_ALL)$/i;
const shellEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => envNames.test(key)));
const gitEnv = { ...shellEnv, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_TERMINAL_PROMPT: '0' };
const maxOutput = 256_000;

function command(bin, args, { cwd, env = shellEnv, input, onLine, signal, timeout = 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    const deadline = AbortSignal.timeout(timeout);
    const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const child = spawn(bin, args, { cwd, env, signal: combined, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', truncated = false, error;
    child.stdout.setEncoding('utf8').on('data', chunk => {
      truncated ||= stdout.length + chunk.length > maxOutput;
      stdout = (stdout + chunk).slice(0, maxOutput);
    });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-32_000); });
    const lines = onLine && createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines?.on('line', onLine);
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    child.on('error', err => { error = err; });
    child.on('close', code => {
      if (deadline.aborted) return reject(new Error('执行超时，请检查工作区后重试。'));
      if (signal?.aborted) return reject(new Error('执行已停止。'));
      if (error) return reject(error);
      resolve({ code, stdout, stderr, truncated });
    });
  });
}

async function gitCommand(cwd, args, input, env = gitEnv) {
  const result = await command('git', ['-c', 'core.hooksPath=' + (process.platform === 'win32' ? 'NUL' : '/dev/null'), ...args], { cwd, env, input });
  if (result.code || result.truncated) throw new Error(result.truncated ? 'Git 输出超出 MVP 支持的大小。' : result.stderr.trim() || 'Git 命令执行失败。');
  return result.stdout;
}

const git = (cwd, ...args) => gitCommand(cwd, args);

export async function makeSample(path) {
  mkdirSync(path, { recursive: true });
  await git(path, 'init', '-b', 'main');
  writeFileSync(join(path, '.gitattributes'), '* text=auto eol=lf\n');
  writeFileSync(join(path, 'app.mjs'), `export const greeting = () => '你好';\nexport const offline = () => '网络不可用';\nexport const settings = () => '设置';\n`);
  writeFileSync(join(path, 'app.test.mjs'), `import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { greeting, offline, settings } from './app.mjs';\n\ntest('App text', () => {\n  for (const label of [greeting(), offline(), settings()]) assert.ok(label.length > 0);\n});\n`);
  await git(path, 'add', '.');
  await commitBaseline(path, 'Add sample app');
}

async function commitBaseline(path, message) {
  const date = '2026-01-01T00:00:00Z';
  await gitCommand(path, ['-c', 'user.name=AInGroup', '-c', 'user.email=sample@localhost', 'commit', '-m', message], undefined, {
    ...gitEnv, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date
  });
}

export async function initializeSource(path, sourceCommit) {
  await git(path, 'init', '-b', 'main');
  await git(path, 'add', '-f', '--', '.');
  await commitBaseline(path, `AInGroup source snapshot ${sourceCommit}`);
  return (await git(path, 'rev-parse', 'HEAD')).trim();
}

export async function readPatch(cwd, base) {
  await git(cwd, 'add', '-N', '-A', '--', '.');
  return git(cwd, 'diff', '--no-ext-diff', '--no-textconv', '--binary', base, '--', '.');
}

export function applyPatch(cwd, patch) {
  if (patch) return gitCommand(cwd, ['apply', '--binary', '--whitespace=nowarn', '-'], patch);
}

export async function runProjectTests(cwd, args, signal) {
  if (!Array.isArray(args) || !args.length || args.some(arg => typeof arg !== 'string' || !arg)) throw new Error('测试命令须为非空的 JSON 字符串数组。');
  const [bin, ...parameters] = args;
  const result = await command(bin, parameters, { cwd, signal, timeout: 240_000, env: { ...shellEnv, CI: 'true', NO_COLOR: '1' } });
  return { exitCode: result.code, log: [result.stdout, result.stderr].join('\n').trim().slice(0, 20_000) };
}

export async function makeRunner(data, { codexBin = process.env.AINGROUP_CODEX_BIN || 'codex', auth = process.env.AINGROUP_CODEX_AUTH || 'key', codexPrefix = [] } = {}) {
  const sample = !process.env.AINGROUP_REPO;
  const source = sample ? join(data, 'sample') : resolve(process.env.AINGROUP_REPO);
  const testCommand = sample ? [process.execPath, '--test'] : JSON.parse(process.env.AINGROUP_TEST_COMMAND || 'null');
  if (!Array.isArray(testCommand) || !testCommand.length || testCommand.some(arg => typeof arg !== 'string' || !arg)) {
    throw new Error('为 AINGROUP_TEST_COMMAND 设置测试程序及参数的 JSON 数组，例如 ["node","--test"]。');
  }
  const bare = join(data, 'repository.git');
  const worktrees = join(data, 'worktrees');
  const key = process.env.CODEX_API_KEY || process.env.OPENAI_API_KEY;
  mkdirSync(worktrees, { recursive: true });
  if (sample && !existsSync(join(source, '.git'))) await makeSample(source);
  if (!existsSync(join(bare, 'HEAD'))) await git(data, 'clone', '--no-local', '--bare', '--', source, bare);
  const base = (await git(bare, 'rev-parse', 'HEAD')).trim();
  const location = task => join(worktrees, task.id);

  async function prepare(task, checkpoint) {
    const cwd = location(task);
    if (existsSync(join(cwd, '.git'))) return { cwd, restored: false };
    const branchExists = (await git(bare, 'branch', '--list', task.branch)).trim();
    if (branchExists) await git(bare, 'worktree', 'add', cwd, task.branch);
    else await git(bare, 'worktree', 'add', '-b', task.branch, cwd, task.base);
    try {
      await applyPatch(cwd, checkpoint?.patch);
    } catch (error) {
      await git(bare, 'worktree', 'remove', '--force', cwd);
      throw new Error(`无法从已保存的差异恢复工作区。${error.message}`);
    }
    return { cwd, restored: true };
  }

  async function snapshot(task, checkpoint) {
    const { cwd, restored } = await prepare(task, checkpoint);
    const patch = await readPatch(cwd, task.base);
    return { patch, digest: createHash('sha256').update(patch).digest('hex'), restored };
  }

  async function run(task, job, emit, signal, checkpoint) {
    const { cwd, restored } = await prepare(task, checkpoint);
    if (job.type === 'test') {
      const before = await snapshot(task);
      const result = await runProjectTests(cwd, testCommand, signal);
      const after = await snapshot(task);
      if (before.digest !== after.digest) throw new Error('测试期间工作区发生变更，请检查差异后重跑。');
      return { ...after, ...result, passed: result.exitCode === 0 };
    }

    if (auth !== 'local' && !key) throw new Error('执行机未配置 CODEX_API_KEY，请管理员配置后重试。');
    const sandbox = job.type === 'ask' ? 'read-only' : 'workspace-write';
    // Runtime threads are local to the prior worktree, whereas checkpoints are durable.
    const threadId = restored ? null : job.type === 'ask' ? task.askThread : task.thread;
    if (restored) emit({ resetThreads: true });
    const platformOptions = process.platform === 'win32' ? ['-c', 'features.prefer_mxc=true'] : [];
    const before = job.type === 'code' ? await snapshot(task) : null;
    const args = [...codexPrefix, ...platformOptions, '-s', sandbox, '-a', 'never', 'exec', '--ignore-user-config', '--ignore-rules', '--json'];
    if (threadId) args.push('resume', threadId);
    args.push('-');
    const prompt = `${job.type === 'ask' ? 'Analyze this question without changing repository files' : 'Implement only the confirmed requirement in this repository. Leave changes in the working tree. Do not commit, push, publish, or edit the test harness to hide a failure'}.\n\nTask: ${task.title}\nConfirmed requirement (v${job.version}): ${job.requirement || task.draft}\n${job.question ? `Question: ${job.question}\n` : ''}\nReply with a concise Chinese summary and note any verification gaps.`;
    let reply = '', completed = false, failure = '';
    const env = { ...shellEnv, ...(auth === 'local' && process.env.CODEX_HOME ? { CODEX_HOME: process.env.CODEX_HOME } : {}), ...(auth !== 'local' ? { CODEX_API_KEY: key } : {}) };
    const result = await command(codexBin, args, {
      cwd, env, signal, input: prompt, timeout: 360_000,
      onLine(line) {
        let event;
        try { event = JSON.parse(line); } catch { return; }
        if (event.type === 'thread.started' && /^[a-f0-9-]{36}$/i.test(event.thread_id)) emit({ thread: event.thread_id });
        if (event.type === 'turn.completed') completed = true;
        if (event.type === 'turn.failed') failure = event.error?.message || 'Codex 执行失败。';
        if (event.type === 'item.started' && event.item.type === 'command_execution') emit({ progress: 'Codex 正在检查项目或运行命令' });
        if (event.type === 'item.completed' && event.item.type === 'agent_message') {
          reply = String(event.item.text || '').slice(0, 12_000);
          emit({ progress: reply.slice(0, 200) });
        }
      }
    });
    if (result.code || !completed) throw new Error(failure || result.stderr.trim().split('\n').slice(-3).join('\n') || 'Codex 未返回完成事件。');
    if (job.type === 'ask') return { reply };
    const after = await snapshot(task);
    if (before.digest === after.digest) throw new Error(`Codex 未产生代码变更。${reply ? `\n${reply}` : ''}`);
    return { ...after, reply };
  }

  return { base, run, snapshot, label: sample ? '示例 App' : '团队仓库', authReady: auth === 'local' || Boolean(key) };
}
