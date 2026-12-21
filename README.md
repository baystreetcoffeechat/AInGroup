# AInGroup MVP

三位成员通过浏览器进入同一个开发群。每个人都可以确认需求、派 Codex 实现、运行测试并发起审查。聊天和执行状态会同步到其他成员的浏览器。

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

Postgres 保存聊天、会话、需求、测试输出、已完成改动的补丁和审查记录。服务可以从原 Git 基线和已保存的补丁恢复工作区。Render 休眠仍会带来冷启动，正在运行的执行可能中断，本地 Codex 线程丢失后会建立新线程。此 Blueprint 可验证三人登录、群聊和需求记录；完整的云端 Codex 派工还需要有凭证且支持沙箱的执行环境，GitHub Actions 连接尚未接入。

当前 MVP 采用单进程部署。本机试用可以使用 SQLite 和本地生成的登录码。Render Blueprint 使用 GitHub 登录与 Postgres。支持三个任务并行、同一任务内 Codex 问答续接、真实测试输出、共享审查记录和可选 PR 链接。推送和合并仍由成员在仓库流程中完成。

## 验证

`npm test` 用三个独立会话验证实时群聊、并行派工、需求版本冲突、测试输出和审查记录。默认使用可重复的 Codex 子进程替身，Git 工作区和测试命令实际运行。设置 `AINGROUP_TEST_DATABASE_URL` 指向一个干净的测试 Postgres 数据库，可再验证重建服务和工作区后的恢复。使用本机已登录的 Codex 跑同一套流程时，设置 `$env:AINGROUP_TEST_REAL = '1'`。
