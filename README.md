# AInGroup MVP

三位项目成员通过浏览器进入同一个开发群，各自确认需求、提交任务并发起审查。第四位执行负责人用自己的 ChatGPT 账号在 Codex Cloud 执行，PR 和 GitHub Actions 测试状态同步到群聊。

## Codex Cloud 与群聊

1. 管理员用 GitHub 登录，在「成员」里添加另外两位「项目成员」和一位「执行负责人」。执行负责人用有 App 仓库访问权限的 GitHub 账号连接自己的 Codex Cloud 环境。
2. 在任务详情编辑摘要，将关键决定、约束和待解决的问题留下。确认新需求版本时会带入当前摘要。确认需求后，点「预览并提交」并确认指派，也可在任务讨论里 @ 执行负责人后点「发送并指派」。两种入口都会自动指派，执行负责人可直接打开任务说明。
3. 派工说明保留完整验收条件和摘要，再用剩余预算加入近期讨论。AInGroup 在服务内估算 token，预算为 8,192。验收条件和摘要装不下时，请拆任务。确认派工后，私有 Actions 工作流使用账号持有人的 Plus 启动 [Codex Cloud](https://chatgpt.com/codex)。创建 PR 时，在正文保留完整的 `AInGroup-Task: …` 独立一行。
4. PR 和后端测试自动同步。Render Free 休眠时，服务会在唤醒后补同步。成员可查看 PR、测试日志，并在当前提交测试通过后点击「发起审查」，在群里生成一条审查通知。

Render Blueprint 设置 `AINGROUP_EXECUTOR=codex-cloud` 和目标仓库 `AINGROUP_TARGET_REPO`。在 Render 的 **Environment** 添加 `AINGROUP_PR_READ_TOKEN`。使用仅限 App 仓库的 GitHub fine-grained token，权限为 **Pull requests → Read** 和 **Actions → Read**。App 默认分支安装 `.github/workflows/aingroup-pr-tests.yml`，由 PR 事件触发，针对 PR 的当前提交运行 `backend_js` 测试。Render 上的 `/healthz` 显示 `executor: codex-cloud` 和 `syncReady: true` 时，代表应用已载入同步凭证。

自动派工使用 `AINGROUP_CLOUD_AUTOMATION=true`。把 `worker/aingroup-cloud.yml` 和 `worker/cloud-bridge.mjs` 分别放入私有执行仓库的 `.github/workflows/` 和 `.aingroup-worker/worker/`，并设置 Actions 变量 `AINGROUP_CODEX_CLOUD_ENV` 为已发布的私有环境 ID。工作流使用 `AINGROUP_CLOUD_AUTH_KEY` 解密 `AINGROUP_CLOUD_AUTH_SEED`，并只向 AInGroup 回传加密后的刷新缓存。初始化使用专用 Codex 登录会话。Render 的 `/healthz` 中 `cloudAutomatic: true` 表示自动派工已启用。

## 本机试用

需要 Node.js 24 或以上、Git 和已安装的 Codex CLI。默认会在 `.aingroup` 内创建一个带真实测试命令的示例 App，以及三份独立的成员登录码。

```powershell
# 本机试用，使用这台电脑上已登录的 Codex CLI
codex login status
$env:AINGROUP_CODEX_AUTH = 'local'
npm ci
npm start
```

在另一个终端运行 `npm run invite` 查看三份登录码。打开 [本机工作台](http://127.0.0.1:4310)，用三个不同的浏览器配置文件登录，各用自己的码。请私下分发登录码；持有登录码即可登录对应成员。

1. 在项目群发一条消息，确认另外两个会话能看到。
2. 每位成员各建一个任务，填写并确认验收条件。试用示例 App 时，可以分别要求修改 `app.mjs` 的 `greeting`、`offline` 和 `settings` 文本。
3. 点击「派 Codex 实现」。完成后查看差异，再点击「运行测试」。示例 App 使用 `node --test`，结果和退出码来自实际进程。
4. 测试通过后点击「发起审查」。其他人可以在群消息中打开任务，看当时的差异和测试输出，并在任务串里留下意见。已存在的 GitHub PR 可以附上链接。

## 接入团队仓库

在受信团队执行机安装 Node.js、Git、Codex 和项目测试依赖。将团队 API 项目的密钥放进执行服务的 `CODEX_API_KEY` 环境变量，取消本机试用的 `AINGROUP_CODEX_AUTH=local`。以持有三位成员登录码的团队为使用范围。

```powershell
$env:AINGROUP_DATA = 'C:\AInGroup\my-app'
$env:AINGROUP_REPO = 'C:\Projects\MyApp'
$env:AINGROUP_TEST_COMMAND = '["node","--test"]'
npm start
```

使用团队可信的本地 Git 仓库路径。首次启动会复制该仓库当时的 `HEAD`，并为每张任务卡创建独立分支和 worktree。原仓库的未提交文件不会复制。为另一个项目或另一批 Git 基线使用新的 `AINGROUP_DATA` 目录。自定义测试命令必须是直接可执行程序及参数的 JSON 数组。Windows 上需要运行 npm 脚本时，可用 `node` 加 `npm-cli.js` 的绝对路径作为前两个参数。

服务默认监听 `127.0.0.1:4310`。给队友使用时，通过团队网络上的 HTTPS 反向代理转发到该地址，关闭代理的 SSE 响应缓冲，并将 `AINGROUP_ORIGIN` 设为对外的 HTTPS origin，例如 `https://aingroup.example.com`。端口可用 `AINGROUP_PORT` 调整。备份应用数据目录时，请把成员登录码、数据库及 SQLite 的配套文件一起作为受限数据保管。

### Render Free + Neon

在 Render 选择 **New → Blueprint**，连接本仓库并选择 `cloud-entry` 分支。`render.yaml` 定义一个 Free Web Service。Render 会提供 HTTPS 地址，应用自动使用该地址和平台端口。

用 Render 的 GitHub 集成连接仓库。Blueprint 将 `aingroup` 服务绑定到 `cloud-entry`，推送到这个分支会触发部署。可在 Render 的 **Deploys** 页面核对触发方式与部署结果。

在 GitHub 的 [Developer settings → OAuth Apps](https://github.com/settings/developers) 创建应用。Homepage URL 填 Render 的 HTTPS 首页，Authorization callback URL 填同一地址加 `/auth/github/callback`。如果 Render 网址还未确定，可以先用占位地址注册 OAuth App，部署后再编辑这两个网址。配置以下环境变量。

| 环境变量 | 值 |
| --- | --- |
| `DATABASE_URL` | Neon 面板为 AInGroup 数据库提供的连接字符串。应用在首次启动时创建工作区与会话表，原有本地 SQLite 数据仍保存在本机。 |
| `GITHUB_CLIENT_ID` | GitHub OAuth App 的 Client ID。 |
| `GITHUB_CLIENT_SECRET` | GitHub OAuth App 新生成的 Client Secret。 |
| `AINGROUP_OWNER_GITHUB_ID` | 第一位管理员的 GitHub 数字 ID。浏览 `https://api.github.com/users/你的用户名` 可查看 `id`。 |

管理员用 GitHub 登录后，点击页面上方的「成员」，添加另外两位成员的 GitHub 用户名，然后把工作台的网址给他们。应用向 GitHub 读取账号标识与公开资料，成员名单保存在 Postgres。添加成员不会向 GitHub 用户发送消息。三人的开发操作权限一致，管理员额外可以管理成员。

如果 Render 服务已存在，在服务的 **Environment** 页面添加三个 GitHub 变量后重新部署。登录码模式建立的会话需要重新登录。新启用的 GitHub 账号会以各自的 GitHub 用户 ID 记录新的操作。

Postgres 保存聊天、会话、需求、测试输出、已完成改动的补丁和审查记录。Render 休眠仍会带来冷启动。配置下方的 GitHub Actions 执行器后，正在运行的云端任务可在 Render 重启后继续回传结果。

### GitHub Actions API 执行器

部署使用 API 直接执行时，将 `AINGROUP_EXECUTOR` 从 Blueprint 中移除，配置下列执行器。

1. 创建一个团队私有执行仓库，并将下列文件放在其默认分支。AInGroup 的公开仓库继续用于部署 Web 界面。

   | AInGroup 中的文件 | 私有执行仓库中的路径 |
   | --- | --- |
   | `worker/aingroup-worker.yml` | `.github/workflows/aingroup-worker.yml` |
   | `worker/bridge.mjs` | `.aingroup-worker/worker/bridge.mjs` |
   | `runner.mjs` | `.aingroup-worker/runner.mjs` |
   | `actions-runner.mjs` | `.aingroup-worker/actions-runner.mjs` |

2. 在私有仓库的 **Settings → Secrets and variables → Actions** 添加变量 `AINGROUP_WEB_URL`（Render 网址，末尾不加斜杠）和两个 secret。`OPENAI_API_KEY` 使用团队 OpenAI API 项目的密钥。`AINGROUP_WORKER_SECRET` 使用新生成的随机字符串，例如用 `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"` 生成。任务和结果 artifacts 在私有仓库保留一天。
3. 在 Render 服务的 **Environment** 中一次性添加以下三个变量，然后部署。凭证直接填入对应的秘密配置。

   | 环境变量 | 值 |
   | --- | --- |
   | `AINGROUP_ACTIONS_REPO` | 私有执行仓库的 `owner/repo`。 |
   | `AINGROUP_ACTIONS_TOKEN` | 此私有仓库专用的 GitHub fine-grained token，Repository permissions 中启用 **Actions → Read and write**。 |
   | `AINGROUP_WORKER_SECRET` | 与私有仓库 Actions secret 里的值相同。 |

4. Render 的 `/healthz` 会显示 `executor: github-actions`。在项目群新建示例 App 任务，确认需求、派 Codex 实现、运行测试并发起审查。执行记录会在任务详情显示 GitHub Actions 链接，差异和测试输出留在 AInGroup 中。审查使用已验证的补丁，成员可以附上已有的 PR。

接入实际 App 时，在 Render 另设 `AINGROUP_TARGET_REPO` 和 `AINGROUP_TARGET_COMMIT`，分别填写目标仓库 `owner/repo` 和完整的 40 字符基线 SHA。新任务使用该基线。目标仓库与执行仓库相同时，GitHub 的默认令牌可读取代码。另一个私有目标仓库需要 `AINGROUP_TARGET_READ_TOKEN`，只授予目标仓库的 **Contents → Read** 权限。可用 Actions 仓库变量 `AINGROUP_TEST_COMMAND` 定义测试命令的 JSON 数组，例如 `["node","--test"]`，以及用 `AINGROUP_TEST_SUBDIR` 指定在临时副本中测试的子目录。

准备任务从真实 Git 基线导出已过滤的源码快照。Codex 和测试任务在另一台执行机用快照与已保存的补丁重建工作区。快照排除原仓库历史、`.env` 文件、常见私钥文件、`node_modules` 与执行器文件。Codex 问答可以引用任务上下文，审查记录指向通过测试的差异。推送和合并由成员在仓库中操作。

当前 MVP 采用单进程部署。本机试用可以使用 SQLite 和本地生成的登录码。Render Blueprint 使用 GitHub 登录与 Postgres。支持三个任务并行、同一任务内 Codex 问答续接、真实测试输出、共享审查记录和可选 PR 链接。推送和合并仍由成员在仓库流程中完成。

## 验证

`npm test` 用三个独立会话验证实时群聊、并行派工、需求版本冲突、测试输出和审查记录。默认使用可重复的 Codex、GitHub OAuth 和 GitHub Actions 替身，Git 工作区与测试命令实际运行。设置 `AINGROUP_TEST_DATABASE_URL` 或 `AINGROUP_TEST_ACTIONS_DATABASE_URL` 指向各自独立的空 Postgres 数据库，可验证两条测试路径重启后的恢复。使用本机已登录的 Codex 跑原本的本地执行流程时，设置 `$env:AINGROUP_TEST_REAL = '1'`。
