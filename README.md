<p align="center">
  <strong>轻量 · 自托管 · 可审计 · AGPL-3.0-only</strong>
</p>

<h1 align="center">XVSVT Telegram Private Relay</h1>

<p align="center">
  用 Telegram 私聊接待访客，管理员在 Web App 或回复键盘中切换沟通对象。
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/github/license/XVSVTsama/XVSVT-Telegram-Private-Relay?style=flat-square&label=License" alt="License"></a>
  <a href="https://github.com/XVSVTsama/XVSVT-Telegram-Private-Relay/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/XVSVTsama/XVSVT-Telegram-Private-Relay/ci.yml?branch=main&style=flat-square&label=CI" alt="CI"></a>
  <a href="https://github.com/XVSVTsama"><img src="https://img.shields.io/badge/XVSVTsama-Homepage-informational?style=flat-square" alt="Homepage"></a>
  <a href="README_EN.md">English</a>
</p>

**这是一个可运行在你自己的 Linux 设备或 Cloudflare Workers 上的双向私聊机器人。** 访客私聊 Bot；Workers 版管理员在 Web App 伪聊天界面查看与回复访客消息，Node 版管理员在一对一管理聊天里引用来信回复，或用回复键盘选择访客后直接发送。

两个运行时共用同一套路由核心，运行时没有 npm 依赖。Node 版状态保存在本机 SQLite，Workers 版保存在 Cloudflare D1。GitHub Actions 使用模拟 Bot API 的测试，不连接 Telegram。

## 能做什么

- 收发文字、Emoji、照片、视频、GIF、语音、音频、文件、贴纸、视频留言、位置、联系人、骰子和投票；支持 Telegram Bot API 允许复制的消息类型。
- Workers 版访客消息进入管理员 Web App 伪聊天界面（发送 /webapp 打开）：自定义分组、未读角标、同步删除、三级选择导出、全部管理员操作；管理员聊天只保留一条自动刷新的未读汇总通知，全部已读后自动删除。
- Node 版访客下一次来信时更新回复键盘；最多列出 8 位近 30 天活跃且未屏蔽的访客。点击“沟通：姓名（ID）”后，可直接向该访客发送消息和媒体；每条消息都会引用该访客最近一条聊天消息。
- 访客引用之前的消息时，Bot 会尽可能保留原生的双向引用关系。
- 管理员可用 /allow、/block 等命令按 ID 或 @用户名管理黑白名单，Node 版也可引用来信发送 /block、/unblock。
- Node 版由第一个打开限时一次性绑定链接的账号成为唯一管理员；Workers 版在部署配置中直接指定管理员 ID，未配置时拒绝处理消息。
- Node 版长轮询有单实例锁和限流退避；Workers 版用带密钥校验的 Webhook，并记录已处理更新以抵御重试重复转发。

Telegram 官方 Bot API 的 [copyMessage](https://core.telegram.org/bots/api#copymessage) 支持回复键盘和原生回复参数。

## 回复键盘（Node 版）

1. 访客给 Bot 发消息后，你会在管理聊天里看到内容和回复键盘。
2. 点“沟通：姓名（ID）”选择当前访客，然后直接发送消息。要切换到其他人时，点另一位访客的按钮。
3. 回复键盘会保留当前选择。点“取消当前用户”后，不带引用的内容不会发出；引用访客来信仍可直接回复。
4. “刷新用户列表”会按最近活动重新整理最多 8 位访客。

管理员明确引用了某条消息时，只按该引用路由；引用过期或无法识别时会拒绝发送，请取消引用后重新选择访客，或引用有效来信。失效、已屏蔽或格式错误的访客选择按钮也只返回提示，不会作为聊天内容转发。

回复键盘只出现在管理员的 Bot 私聊中，不会发给访客。管理员直接发送 /block 或 /unblock 可管理当前已选访客；也可以引用特定来信后发送这两个命令。

## 文件布局

~~~text
.
├── .github/workflows/ci.yml     Node.js 22 / 24 CI、测试及安全扫描
├── docs/ARCHITECTURE.md         路由、存储、失败边界
├── migrations/                 Workers 版 D1 表结构与迁移
├── scripts/audit-source.cjs     凭据及运行数据扫描
├── scripts/set-webhook.mjs      注册或删除 Telegram Webhook
├── src/core.cjs                 两个运行时共用的双向路由核心
├── src/captcha.cjs              Node 版算术验证题目
├── src/turnstile.cjs            Workers 版 Turnstile 验证页与核验
├── src/webapp.cjs               管理员 Web App 界面与接口
├── src/storage-node.cjs         Node 版 SQLite 存储
├── src/storage-d1.cjs           Workers 版 D1 存储
├── src/relay.cjs                Node 版入口与邀请/状态命令
├── src/service.cjs              长轮询、启动检查和进程管理
├── src/worker.mjs               Workers Webhook 与定时清理入口
├── src/telegram.cjs              最小 Telegram Bot API 客户端
├── wrangler.jsonc               Workers 与 D1 绑定配置
├── test/relay.test.cjs           离线路由与边界测试
├── test/worker.test.cjs         Workers Webhook 与 D1 离线测试
├── test/webapp.test.cjs         Web App 鉴权与接口离线测试
├── test/audit.test.cjs           私钥历史扫描回归测试
├── var/                          本地令牌、SQLite、运行状态（Git 忽略）
├── .env.example                  空的环境变量模板
├── Dockerfile / compose.yaml     固定基础镜像的可选容器部署
├── LICENSE                       GNU AGPL v3.0 only 全文
└── package.json                  npm 命令，无运行时依赖
~~~

## 本机运行

### 要求

- Linux 和 Node.js **22.13.0 或更高版本**（推荐使用仓库中的 .node-version，即 24.22.1）。
- util-linux 的 flock；Ubuntu、Debian、常见 Linux 发行版都可通过系统软件包安装。
- 一个在 [@BotFather](https://t.me/BotFather) 创建的 Telegram Bot。

### 安装和配置

~~~sh
git clone https://github.com/XVSVTsama/XVSVT-Telegram-Private-Relay.git
cd XVSVT-Telegram-Private-Relay
cp .env.example .env
chmod 600 .env
~~~

编辑 .env，填入你自己的值；不要把完整的 BotFather Token 发到聊天、issue、PR、截图或提交里。

~~~dotenv
BOT_TOKEN=<token issued by BotFather>
BOT_USERNAME=你的Bot用户名，不带@
~~~

运行检查和测试，再启动：

~~~sh
npm ci --ignore-scripts --no-audit --no-fund
npm run check
npm test
npm run audit
npm start
~~~

生成管理绑定链接，并只在你自己的 Telegram 账号上打开：

~~~sh
npm run invite
~~~

该链接 60 分钟后过期，使用一次后作废。完成绑定后，其他用户才能开始与 Bot 通信。用 npm run status 查看状态，用 npm run stop 停止服务。

### Docker Compose

Dockerfile 使用固定 digest 的 Node.js 24.22.1 Bookworm slim 多架构镜像。启动时需要访问 Debian 软件源安装 util-linux；运行镜像不下载 npm 依赖。Compose 将 `RELAY_DATA_DIR` 设为 `/app/var`，与只读挂载中的持久化目录和实例锁路径一致。

~~~sh
cp .env.example .env
chmod 600 .env
install -d -m 700 var
RELAY_UID="$(id -u)" RELAY_GID="$(id -g)" docker compose up -d --build
docker compose exec relay node src/service.cjs status
docker compose exec relay node src/service.cjs invite
~~~

容器以映射的本机 UID/GID 运行，数据持久化在 var/。停止容器使用 docker compose down，数据库和凭据目录仍留在本机。

## Cloudflare Workers 部署

Workers 版不需要常驻进程：Telegram 通过 Webhook 推送更新，状态存入 D1，每天由 Cron Trigger 清理 30 天前的路由、访客和已处理更新记录（Web App 消息记录、分组与黑白名单不自动清理）。管理员不再用邀请链接绑定，而是在配置中直接填写你的 Telegram 数字 ID。新访客默认先完成 Cloudflare Turnstile 人机验证（`CAPTCHA_MODE=turnstile`）后才能发送消息联系管理员；Node 版默认是算术验证（`CAPTCHA_MODE=local`），两边都可设为 `off` 关闭。

1. 登录 Cloudflare 并创建 D1 数据库：`npx --yes wrangler@4 login`，然后 `npx --yes wrangler@4 d1 create xvsvt-telegram-private-relay`。
2. 把命令输出的数据库 ID 填入 `wrangler.jsonc` 的 `database_id`，并把 `BOT_USERNAME`、`OWNER_ID` 改成你的 Bot 用户名和 Telegram 数字 ID。在 Cloudflare 创建 Turnstile 小部件（主机名填 Worker 的域名，自定义域名或 workers.dev 均可），把站点密钥和该域名填入 `TURNSTILE_SITE_KEY`、`TURNSTILE_HOSTNAME`；验证页与管理员 Web App 都在该域名下提供。这些不是密钥。
3. 用 `npx --yes wrangler@4 secret put` 分别设置 `BOT_TOKEN`、`WEBHOOK_SECRET` 和 `TURNSTILE_SECRET` 三个密钥。Webhook 密钥自己生成一段至少 16 位的随机字符串，只保存在 Cloudflare 和你自己的密码管理器里。
4. 执行 `npm run cf:d1:migrate` 建表，再执行 `npm run cf:deploy` 部署。
5. 在当前终端环境中设置 `BOT_TOKEN`、`WEBHOOK_SECRET` 和指向 `https://<你的 Worker 域名>/telegram/webhook` 的 `WEBHOOK_URL`，然后运行 `npm run cf:webhook` 注册 Webhook。脚本以单连接、只接收 `message` 更新的方式注册，并要求 Telegram 在每次推送时带上密钥请求头，Worker 会校验它。

同一个 Bot 不能同时用长轮询和 Webhook。切换到 Workers 前先停掉 Node 版；切回时先运行带 `--delete` 参数的 `scripts/set-webhook.mjs` 删除 Webhook，再启动长轮询。部署后访问 Worker 的 `/health` 应返回 `ok`。Workers 免费额度足够个人联系入口使用，但超出免费请求或 D1 行数额度后服务会受限，公开链接前请留意 Cloudflare 用量。

## 检查和审计

~~~sh
npm ci --ignore-scripts --no-audit --no-fund
npm run check
npm test
npm run audit
~~~

45 项测试包括使用模拟 Telegram API 与临时 SQLite 的路由测试、使用临时 SQLite 模拟 D1 的 Workers 测试，以及使用临时 Git 仓库的审计测试。测试不发送消息、不调用 BotFather、不读取部署环境变量。源码扫描当前工作区、Git 暂存区和所有本地 refs 可达的历史 blob，检测常见 Bot/GitHub Token、私钥头和运行时私密路径；被 Git 忽略且未强制暂存的本机 `.env` 不会被读取；被强制暂存的私密路径会被拒绝。首次公开提交前要运行审计，之后的审计会覆盖已提交历史。

CI 在 Node.js 22 和 24 上重跑同样的语法检查、45 项离线测试和源码扫描，并采用只读仓库权限。CI 还会构建容器，并在断网、只读根文件系统与可写私有卷下检查状态和一次性邀请持久化。Node 包锁文件内没有第三方运行时包。

## 隐私与存储

Workers 版访客消息记录在 D1 中供 Web App 显示，Node 版复制到你的 Telegram 管理聊天。SQLite / D1 保存消息正文/说明文字与媒体 file_id 引用（不保存媒体文件本身），以及：

- Telegram 用户 ID、姓名、用户名、最近活动时间，以及该访客聊天中用于引用的最近消息 ID；未屏蔽访客记录在最后活动 30 天后清除。
- 管理员聊天和访客聊天间的消息 ID 对应关系，30 天后清除。
- 被屏蔽与白名单用户的 Telegram ID；解除屏蔽或移出白名单时删除。
- Web App 消息记录、自定义分组与已读标记；保留到你在 Web App 删除或执行 /resetdb 全库清理为止，不自动过期。
- 管理员 ID、当前访客选择、验证有效期与未读通知消息 ID，以及 Node 版的长轮询 offset、一次性邀请摘要和本机进程状态，或 Workers 版的已处理更新 ID。
- 验证状态：访客是否已通过人机验证及时间；未完成的验证挑战只保存令牌的 SHA-256 摘要（Turnstile）或算术题答案，过期即清除。

Bot 管理员聊天和访客聊天内容仍由 Telegram 本身保留。Node 版 SQLite 文件未加密，请保护 .env、var/ 和备份，不要将它们放入公开同步目录；Workers 版的消息记录与路由数据保存在你的 Cloudflare D1 中，Bot Token、Webhook 密钥与 Turnstile 密钥保存在 Workers Secret 中。Bot API Token 是最高权限的凭据，能控制整个 Bot。

如果 Token 已经被公开发到聊天或仓库，**立即在 BotFather 撤销它并换发新 Token**；仅从 Git 删除旧提交不能撤销凭据。

## 消息和失败边界

- 只接收 Bot 的私聊消息；群聊、频道及其它聊天不会被转发。
- 不再连接的账号、被对方屏蔽的 Bot 和 Telegram 不支持复制的特殊服务消息无法送达。
- Node 版服务发现已有 Webhook 时会停止启动，不会自行删除或覆盖它；Workers 版只接受带正确密钥请求头的 Webhook 推送。
- Bot Token、用户名与 API 响应不进入日志；网络失败只提示双方核对，不会盲目重发一条结果不确定的消息。
- SQLite 事务会一并保存更新 offset 和消息路由；Workers 版在投递前先在 D1 占位已处理更新 ID，投递失败才释放占位供 Telegram 重试，路由与访客状态在投递后一批提交。Telegram API 与任一数据库之间没有跨系统事务保证。

详见 [架构及存储说明](docs/ARCHITECTURE.md)、[安全政策](SECURITY.md)、[贡献说明](CONTRIBUTING.md) 和 [变更记录](CHANGELOG.md)。
