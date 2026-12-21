# AInGroup MVP

三位成员通过浏览器进入同一个开发群。每个人都可以确认需求、派 Codex 实现、运行测试并发起审查。聊天和执行状态会同步到其他成员的浏览器。

## 本机试用

需要 Node.js 24 或以上、Git 和已安装的 Codex CLI。项目本身无需安装 npm 依赖。默认会在 `.aingroup` 内创建一个带真实测试命令的示例 App，以及三份独立的成员登录码。

```powershell
# 本机试用，使用这台电脑上已登录的 Codex CLI
codex login status
$env:AINGROUP_CODEX_AUTH = 'local'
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

### 云端 Web 入口

云端平台可使用 `npm start` 启动进程，设置 `AINGROUP_HOST=0.0.0.0`，平台提供 `PORT` 和 HTTPS 入口。将 `AINGROUP_ORIGIN` 设置为对外 HTTPS 地址，健康检查使用 `/healthz`。Render 环境会默认使用平台提供的主机绑定和 `RENDER_EXTERNAL_URL`。将 `AINGROUP_DATA` 指向持久卷中的目录，避免重新部署时丢失聊天、任务和登录会话。

也可以在托管平台的 secrets 中设置 `AINGROUP_MEMBERS`，内容为三个不同的 `{"name":"成员名","code":"随机登录码"}` 对象组成的 JSON 数组。每个码可通过 `node -e "console.log(require('node:crypto').randomBytes(24).toString('base64url'))"` 独立生成。把各自的码私下交给成员。

Web 和 Codex 执行使用同一进程的当前版本，需要托管环境能够启动 Codex CLI 并启用其沙箱。托管 Web 入口配置可以独立验证。把执行迁到托管 GitHub Actions 需要单独连接执行工作流。若研发任务含私有内容，使用仅团队可访问的执行仓库保存运行信息。

当前 MVP 用本地成员登录码、SQLite 和单进程部署。支持三个任务并行、同一任务内 Codex 问答续接、真实测试输出、共享审查记录和可选 PR 链接。推送和合并仍由成员在仓库流程中完成。

## 验证

`npm test` 用三个独立会话验证实时群聊、并行派工、需求版本冲突、测试输出和审查记录。默认使用可重复的 Codex 子进程替身，Git 工作区和测试命令实际运行。使用本机已登录的 Codex 跑同一套流程时，先设 `$env:AINGROUP_TEST_REAL = '1'`，再运行 `npm test`。
