import { createHash } from 'node:crypto';
import { Tiktoken } from 'js-tiktoken/lite';
import ranks from 'js-tiktoken/ranks/o200k_base';
import { markerFor } from './cloud-sync.mjs';

export const contextBudget = 8_192;
export const summaryLimit = 8_000;
export const summaryFor = task => task.summaries?.[task.version];
export const splitTaskMessage = '验收条件和摘要已超过任务说明的 token 预算。请把需求拆成更小的任务后再派工。';

let tokenizer;
function tokens(text) {
  tokenizer ??= new Tiktoken(ranks);
  return tokenizer.encode(text, [], []).length;
}

export function packTaskContext({ task, repo, id, discussion, executorId }) {
  const summary = summaryFor(task)?.text;
  const core = [
    `仓库：${repo}`,
    `任务：APP-${task.number} ${task.title} · 需求 v${task.version}`,
    `已确认的验收条件（以此为准）：\n${task.requirement}`,
    summary && `任务摘要：\n${summary}`
  ].filter(Boolean).join('\n\n');
  const ending = '请实现需求并提交一个面向默认分支的 GitHub PR。在 PR 正文中保留下面这行，并确认 PR 已创建。\n\n' + markerFor(id);
  const pinned = `${core}\n\n${ending}`;
  const coreTokens = tokens(pinned);
  const budget = contextBudget;
  if (coreTokens > budget) return { budget, coreTokens, overBudget: true };

  const heading = '\n\n近期任务讨论：';
  let available = budget - coreTokens - tokens(heading);
  const selected = [];
  for (let i = discussion.length - 1; i >= 0; i--) {
    const entry = '\n\n' + discussion[i];
    available -= tokens(entry);
    if (available < 0) break;
    selected.push(entry);
  }
  const compose = () => selected.length ? core + heading + selected.toReversed().join('') + '\n\n' + ending : pinned;
  let prompt = compose();
  let tokenCount = tokens(prompt);
  while (tokenCount > budget) {
    selected.pop();
    prompt = compose();
    tokenCount = tokens(prompt);
  }
  const revision = createHash('sha256').update(JSON.stringify([prompt, executorId || null])).digest('hex');
  return { prompt, budget, coreTokens, tokenCount, included: selected.length, omitted: discussion.length - selected.length, revision };
}
