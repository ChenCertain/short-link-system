# 短链接管理系统

[![License: AGPL--3.0--or--later](https://img.shields.io/badge/License-AGPL--3.0--or--later-blue.svg)](./LICENSE)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![React](https://img.shields.io/badge/React-18-61DAFB?logo=react&logoColor=white)](https://react.dev/)

基于 **Cloudflare Workers（前端静态资源 + API + 短链跳转）+ D1 + KV** 的短链管理系统。
单个 Worker 即可承载整站，仓库中只有代码，不含任何用户与短链数据，每个实例使用独立的 D1 / KV。

**无需服务器、无需运维**：部署到 Cloudflare 边缘网络，短链解析、管理接口和网页由同一个 Worker 提供。

![首页](docs/screenshots/home.jpg)

## 界面预览

> 截图取自本地演示实例，数据均为 `example.com` 示例内容。

**概览** — 核心指标与访问趋势

![概览](docs/screenshots/dashboard.jpg)

**短链管理** — 筛选、状态与快捷操作

![短链管理](docs/screenshots/links.jpg)

**指标统计** — 地区分布与排行

![指标统计](docs/screenshots/stats.jpg)

**项目组** — 成员与组内短链

![项目组](docs/screenshots/groups.jpg)

**成员管理** — 组内身份与权限摘要

![成员管理](docs/screenshots/members.jpg)

**成员权限配置** — 逐项自定义覆盖默认权限

![成员权限配置](docs/screenshots/members-perm.jpg)

**用户管理** — 全局用户与角色

![用户管理](docs/screenshots/users.jpg)

**用户详情** — 登录 IP 属地、所在组与操作记录

![用户详情](docs/screenshots/users-detail.jpg)

**短链审核** — 待审列表与审批

![短链审核](docs/screenshots/review.jpg)

**域名管理** — 多域名与 DNS 验证

![域名管理](docs/screenshots/domains.jpg)

**操作审计** — 操作留痕与 IP

![操作审计](docs/screenshots/audit.jpg)

**系统设置** — 站点信息与跳转策略

![系统设置](docs/screenshots/settings.jpg)

## 特性

- **三级权限模型**：超级管理员 / 项目组管理员 / 普通用户
- **项目组与子组**：组内成员管理、子组继承、组域名绑定（组内短链只能使用本组可用域名）
- **短链管理**：自定义别名、密码保护、定时过期或长期有效、301/302 跳转、二维码
- **批量管理**。勾选当前页最多 100 条，批量启停、修改有效期、打标签、导出 CSV 或移入回收站。
- **个人整理**。收藏、置顶、彩色标签和最近使用按账号保存。复制短链、打开二维码或查看详情会更新最近使用时间。
- **搜索与筛选**。在后台按 Ctrl / ⌘ + K 搜索短码、名称、网址、标签或创建人。可组合筛选、排序，详情返回时保留列表条件。手机上以卡片展示。
- **回收站**。删除后停止跳转，保留短码、审核状态及访问记录 30 天。可在到期前恢复或彻底删除。删除用户仍按原规则处理其名下数据。
- **短链审核**：按用户开启审核，审核归属支持「组内管理员（逐级向上）/ 父组管理员 / 超级管理员」三种方式；未配置或配置范围内无具备审核权限的管理员时，会自动向更上层寻找，最终由超级管理员兜底，支持邮件通知
- **域名管理**：多域名添加 / 启停 / 设默认 / DNS 验证
- **访问统计**：全局与单短链指标，明细含访问 IP、地区、来源与设备
- **操作审计**：登录与关键操作留痕，记录操作 IP
- **安全登录**：邮箱验证码 + Cloudflare Turnstile 人机验证
- **落地首页**：功能介绍与使用流程，支持移动端
- **主题跟随系统**：默认随操作系统浅色 / 深色自动切换，也可在「个人设置 → 外观」固定为浅色或深色
- 批量导入、响应式布局与 404 页面

## 技术栈

| 层 | 技术 |
|----|------|
| 前端 | React 18 + Vite + TypeScript + TailwindCSS |
| 后端 | Cloudflare Workers + Hono |
| 数据库 | Cloudflare D1 |
| 缓存 | Cloudflare KV |
| 人机验证 | Cloudflare Turnstile |
| 邮件 | 任意 SMTP 服务商（推荐 SSL 465） |

## 权限模型

默认角色能力如下，所有条目都可以在同一角色内**按人单独覆盖**（见「细粒度权限」）。

| 角色 | 默认能力 |
|------|------|
| 超级管理员 | 全局管理：用户、域名、项目组、系统设置、审计日志、指标统计、审批；在「用户管理 → 权限」中为任意用户配置全局权限。**最高权限账户**（站点初始化时创建的超级管理员，`users.is_root = 1`）是唯一的最高权限角色，可编辑 / 降级 / 删除其他超级管理员，其他超级管理员无法修改或移除它，且它不能被降级或禁用 |
| 项目组管理员 | 组内全部权限：创建 / 删除子组、绑定 / 解绑组域名、创建用户（同级组仅普通成员、子组可设组管理员）、添加 / 移除成员、设置子组管理员、配置成员权限与审核方式、审核组内短链、编辑与删除组内任意短链；权限沿父组向下继承 |
| 普通用户 | 创建短链、查看组内短链、编辑 / 删除自己的短链；**组内他人短链的访问数据默认不可见**，需由组管理员单独开启「查看短链数据」 |

删除规则：超级管理员可删除任意项目组；组管理员可删除自己管理组下的**子组**（需具备「删除子组」权限），但不能删除自己直接管理的组。组内仍有子组或短链时必须先处理，避免产生孤儿数据。

### 细粒度权限

权限目录（`worker/src/permissions.ts` 与 `frontend/src/lib/permissions.ts` 保持同步）：

- 用户：在「成员管理」中创建用户（同级组只能创建普通成员，子组可创建组管理员）、配置成员短链审核方式
- 短链：创建短链、查看组内短链、查看短链数据（`link.view.data`，查看点击趋势 / 来源 / 地区与访问明细，默认仅组管理员拥有）、编辑 / 删除自己的短链、编辑 / 删除组内任意短链、审核组内短链
- 项目组管理：创建子组、删除子组（`group.delete`）、管理组域名
- 成员管理：创建用户（`group.user.create`）、添加成员、移除成员、设置成员身份、配置成员权限与审核方式
- 全局管理：用户管理（`user.manage`）、操作审计（`audit.view`）

生效规则：

- 覆盖项以 JSON 存在 `user_group_relations.permissions`（组内）与 `users.permissions`（全局），仅保存与默认值不同的项；
- 组内权限沿父组链解析：最近的一条关联记录决定覆盖项，链上任意一层是管理员即按管理员默认权限生效，因此父组管理员天然管理子组（即使同时是子组普通成员）；
- 组管理员可设置子组管理员、为组内 / 子组成员逐项开关权限；同级组管理员之间不能互相修改身份 / 权限 / 移除，需由上级管理员或超级管理员处理；
- 超级管理员之间：只有「最高权限账户」能编辑 / 降级 / 删除其他超级管理员，其他超级管理员不能修改它；
- 后端的每个接口都会做权限校验，前端菜单与按钮仅作为可见性提示；
- 普通成员在项目组详情中看不到其他成员的**最后登录 IP** 与**已开启权限数量**，该信息仅对超管与具备「配置成员权限」的管理员开放。

超级管理员在「用户管理」中点击用户可查看其**最后登录 IP、操作 IP 列表（含归属地）、所在项目组（含组内身份）、创建的短链以及分页操作记录**，用户列表支持按项目组 / 组内身份 / 角色 / 状态筛选，并可直接在用户详情中编辑或删除其短链；组管理员在「成员管理」中可查看并管理自己项目组的全部成员：添加 / 移出成员、设置子组管理员、逐项配置组内权限，并可直接管理成员短链（改目标链接、归属项目组、状态等）。

## 项目结构

```
.
├── frontend/            # React 前端（Vite 构建到 frontend/dist）
│   ├── .env.example     # 前端可选变量模板（VITE_API_BASE）
│   ├── public/          # 静态资源（favicon.svg）
│   └── src/
│       ├── components/  # Layout、Logo、UI 组件、守卫、Toast 等
│       ├── pages/       # 首页、登录、404、控制台各模块
│       ├── contexts/    # 认证上下文
│       └── lib/         # API 封装、类型、工具函数
├── worker/              # Cloudflare Worker 后端
│   ├── src/routes/      # auth / users / profile / groups / members / domains / links / stats / config / audit / redirect
│   ├── src/services/    # 邮件发送（SMTP over TCP Sockets）
│   ├── src/permissions.ts
│   └── wrangler.toml    # 模板配置（仅含占位符，不含密钥）
├── migrations/          # D1 数据库迁移（0001 ~ 0011）
├── scripts/             # 构建配置、Worker 回归测试和浏览器联调
├── docs/screenshots/    # README 界面预览图
├── .env.example         # 环境变量键名清单（三处归属：构建期 / Worker 运行时 / 前端 VITE_）
└── DEPLOY.md            # 完整部署指南
```

## 快速开始

### 1. 安装依赖

```bash
npm install
```

### 2. 配置

配置分两类，**位置不同，不要混用**：

**① 构建期配置（会写进部署配置）**

必填只有 D1 数据库 ID 与 KV 命名空间 ID；另有 `WORKER_NAME`（Worker 名）与 `D1_DATABASE_NAME`（数据库名，默认 `short-link-db`）两个可选变量。
使用 Git 自动构建时，在 Cloudflare 项目的**构建变量**里配置 `D1_DATABASE_ID`、`KV_NAMESPACE_ID`（必填），
构建时由 `npm run build:config` 生成本实例专属配置；本地手动部署则直接编辑 `worker/wrangler.toml`。

**② 运行时配置（不写入仓库）**

`TURNSTILE_SITE_KEY`、`TURNSTILE_SECRET_KEY`、`SMTP_HOST`、`SMTP_PORT`、`SMTP_USER`、`SMTP_FROM`、
`SMTP_PASS`、`JWT_SECRET`、`PAGES_DOMAIN`、`WORKER_HOST` 等，统一在
**Worker → 设置 → 变量和密钥（Variables and Secrets）** 中维护，敏感项选「密钥」类型。

> ⚠️ **不要把这些变量写进 `wrangler.toml` 的 `[vars]`**。
> `wrangler deploy` 默认用配置文件里的 `[vars]` 整体替换线上变量表：写成空值会清空、不写该段则会删除线上明文变量。
> 因此本仓库的 `wrangler.toml` 不含 `[vars]` 段，并设置 `keep_vars = true`，让部署保留控制台已配置的变量；
> `gen-wrangler.mjs` 检测到 `[vars]` 段会直接让构建失败。

本地开发时把变量写在 `worker/.dev.vars`（已被 `.gitignore` 忽略）。详见 [部署指南](./DEPLOY.md)。

### 3. 数据库迁移

```bash
# 本地开发
npm run db:migrate

# 远程（生产）
npm run db:migrate:remote
```

> `npm run db:migrate:remote` 读取的是 `worker/wrangler.build.toml`——该文件被 `.gitignore` 忽略，只由
> `npm run build:config` 生成。所以远程迁移前要先设置 `D1_DATABASE_ID`、`KV_NAMESPACE_ID` 并跑一次
> `npm run build:config`，完整顺序见 [部署指南](./DEPLOY.md) 第 6 步。

本地环境文件（含 `.env.production`、`.env.staging` 和 `.dev.vars.*`）均应留在本机。`.env.example` 仅放示例。首次启动后访问 `/api/health` 检查安全字段，缺少必要迁移时后台暂停服务并返回 503。补齐迁移后直接重试。

### 4. 本地开发

```bash
npm run dev:worker     # 终端 1：Worker（http://localhost:8787）
npm run dev:frontend   # 终端 2：前端（http://localhost:5173，已代理 /api）
```

### 5. 构建与部署

```bash
npm run build    # 构建前端（vite build）+ 检查 Worker 类型（tsc --noEmit）
npm test         # 运行 Worker 与安全回归测试，使用临时 D1 和 KV，并在 Git 工作区验证忽略规则
npm run check    # 只做 worker 与 frontend 的 TypeScript 类型检查
npm run test:browser  # 先跑 npm run build，再使用本机浏览器联调
```

浏览器测试使用 `playwright-core`。Windows 默认使用 Edge，其他系统默认使用 Chrome，可用 `BROWSER_CHANNEL` 指定已安装的浏览器通道。测试仅使用本地会话和临时数据库。推送、拉取请求和手动触发都会运行 [项目检查](./.github/workflows/checks.yml)，该工作流不部署。

**升级前先迁移每个实例的 D1 到 0014**，再发布 Worker 和前端。自动构建的站点请在推送前完成迁移，详见 [部署指南](./DEPLOY.md)。

> `npm run build:worker` 只是 `tsc --noEmit`，**不产出 Worker 打包文件**；真正的 Worker 打包发生在 `wrangler deploy` 时。

部署方式二选一：**Git 自动构建**（push 后由 Cloudflare 构建并部署，见 [部署指南](./DEPLOY.md)），
或本地手动部署：`npm run deploy:ci`（等价于 `npm run build:config` + `cd worker && npx wrangler deploy --config wrangler.build.toml`）。
手动部署前记得先把运行时变量配置到 Worker，详见下方「环境变量」。

## 环境变量

以下运行时变量统一在 **Cloudflare：Worker → 设置 → 变量和密钥** 中配置（本地开发写 `worker/.dev.vars`），
**不要写进 `wrangler.toml`**，否则部署时会覆盖线上配置。

| 变量 | 说明 |
|------|------|
| `DB` | D1 数据库绑定 |
| `KV` | KV 命名空间绑定 |
| `JWT_SECRET` | JWT 签名密钥（密钥类型，必填） |
| `INIT_TOKEN` | 可选、**生产建议必配**：首次初始化令牌（Secret）。配置后 `/api/auth/init` 与 `send-code(purpose=init_admin)` 必须携带一致的令牌（请求体 `init_token` 字段或 `X-Init-Token` 头），否则返回 403 `INIT_TOKEN_REQUIRED`；**配置后初始化页需携带令牌，可用 curl 或页面扩展（注入请求头）完成**；留空＝不校验（与旧版行为一致）。生成方式：`openssl rand -hex 32` |
| `TURNSTILE_SITE_KEY` | Turnstile 站点密钥（公开值；与 Secret Key 需**成对配置**，只配 Secret 会导致后端要求验证而前端不渲染） |
| `TURNSTILE_SECRET_KEY` | Turnstile 密钥（Secret，启用时必填） |
| `SMTP_HOST` / `SMTP_PORT` | SMTP 地址与端口（推荐 465 SSL 直连，587 走 STARTTLS 兼容性较差） |
| `SMTP_USER` / `SMTP_PASS` | SMTP 账号与密码（`SMTP_PASS` 为 Secret；仓库中账号默认留空） |
| `SMTP_FROM` | 发件人地址，留空时回退为 `SMTP_USER` |
| `PAGES_DOMAIN` | 本实例访问域名（用于短链地址展示与 DNS 指引） |
| `WORKER_HOST` | 本 Worker 的 `workers.dev` 域名（留空时自动从请求推断） |
| `CORS_ALLOWED_ORIGINS` | 可选：允许跨域调用的来源白名单（逗号分隔、精确匹配，如 `https://a.example.com,https://b.example.com`）。默认留空＝只允许同源；前后端同域部署无需配置 |
| `RATE_LIMIT_LOGIN_FAIL_MAX` / `RATE_LIMIT_LOGIN_FAIL_WINDOW` | 可选：同一 IP 在窗口（秒）内、**同一入口**允许的失败次数，**按入口独立计数**（登录 / 发码时的口令校验 / 首次设置密码 / 首次初始化各一个桶，互不影响），默认 `10` 次 / `900` 秒，超限返回 429 |
| `RATE_LIMIT_SEND_IP_MAX` / `RATE_LIMIT_SEND_IP_WINDOW` | 可选：同一 IP 在窗口（秒）内允许发送验证码的次数，默认 `20` 次 / `600` 秒，超限返回 429 |

> 本地开发可把敏感变量写入 `worker/.dev.vars`（键名与本表一致，该文件已被 `.gitignore` 忽略）。

#### 初始化令牌（`INIT_TOKEN`）

数据库迁移跑完、但站长还没做首次初始化之前，`/init` 是开放的：不配令牌，任何能访问站点的人都可以用自己的邮箱抢先初始化，成为最高权限账户（`users.is_root = 1`）。生产环境建议配置 `INIT_TOKEN` 把这段窗口关掉。

- 生效范围：`POST /api/auth/init` 与 `POST /api/auth/send-code`（`purpose=init_admin`）两个接口；
- 传递方式：请求体 `init_token` 字段，或 `X-Init-Token` 请求头（两者都写时以请求体为准），服务端用定时安全比较；
- 失败响应：`403 {"error":"初始化令牌无效或缺失","code":"INIT_TOKEN_REQUIRED"}`，并写入审计日志（`init_failed / init_token_invalid`）；
- 留空、或值以 `REPLACE_WITH` 开头 → 视为未配置，行为与旧版本一致（不校验）；
- 生成建议：`openssl rand -hex 32`，在 Cloudflare 里选「密钥 / Secret」类型。

**配置后初始化页需携带令牌**，而 `/init` 页面目前没有令牌输入框，两种做法：

1. 用 curl 直接调接口完成首次初始化（推荐，先做第 1 步发码、再第 2 步提交）：

```bash
export HOST='https://你的域名'
export INIT_TOKEN='你配置的令牌'

# 1) 发送初始化验证码
curl -sS "$HOST/api/auth/send-code" \
  -H 'Content-Type: application/json' \
  -H "X-Init-Token: $INIT_TOKEN" \
  -d '{"email":"admin@example.com","purpose":"init_admin","turnstile_token":""}'

# 2) 用邮件里的 6 位验证码提交初始化（密码至少 8 位）
curl -sS "$HOST/api/auth/init" \
  -H 'Content-Type: application/json' \
  -H "X-Init-Token: $INIT_TOKEN" \
  -d '{"email":"admin@example.com","password":"换成你的密码","name":"管理员","verify_code":"123456","turnstile_token":""}'
```

2. 或在浏览器里用扩展（如 ModHeader）给 `/api/auth/*` 请求追加 `X-Init-Token: <令牌>` 头，再照常点页面上的按钮。

> 若同时启用了 Turnstile，`turnstile_token` 必须是真实 token，curl 无法凭空生成：可先临时留空 `TURNSTILE_SITE_KEY` / `TURNSTILE_SECRET_KEY` 完成初始化，再配回 Turnstile。

### 构建期变量（Cloudflare Build variables）

| 变量 | 必填 | 说明 |
|------|------|------|
| `D1_DATABASE_ID` | ✅ | D1 数据库 ID，写入生成配置的 `database_id` |
| `KV_NAMESPACE_ID` | ✅ | KV 命名空间 ID，写入生成配置的 `id` |
| `WORKER_NAME` | 可选 | Worker 名称，不填则沿用 `wrangler.toml` 里的 `short-link-system` |
| `D1_DATABASE_NAME` | 可选 | D1 数据库名，不填则沿用 `short-link-db` |

### 前端变量（`VITE_`，可选）

| 变量 | 说明 |
|------|------|
| `VITE_API_BASE` | 接口基地址前缀。留空（默认）走同源 `/api`；仅在前后端分离部署时填写，如 `https://api.example.com`（末尾斜杠会自动去掉）。**填写后必须把该源追加进 CSP 的 `connect-src`**（见 `worker/src/assets.ts` 的 `SPA_CSP`），否则浏览器会把所有接口请求当作 CSP 违规拦掉 |

前端变量写在 `frontend/.env`（Vite 只读前端目录下的 `.env*` 文件），变量名模板见 `frontend/.env.example`；
`frontend/.env` 已被 `.gitignore` 忽略，`frontend/.env.example` 会提交到仓库且不含任何真实值。

> 三处变量（构建期 / Worker 运行时 / 前端 `VITE_`）的键名清单另见仓库根目录的 [`.env.example`](./.env.example)；
> 该文件只是清单与归属说明，Worker 的运行时变量并不从 `.env` 读取（线上在 Cloudflare 控制台、本地在 `worker/.dev.vars`）。

## 安全提示

- 本仓库只包含代码，**不含任何数据库、日志、邮箱或密钥**；`worker/.dev.vars`、`worker/wrangler.build.toml`、`.wrangler/`、`frontend/dist/` 均已被 `.gitignore` 忽略，请勿提交。
- `JWT_SECRET`、`SMTP_PASS`、`TURNSTILE_SECRET_KEY`、`INIT_TOKEN` 通过 Cloudflare Secret 配置，不要写进 `wrangler.toml` 或源码。
- 未配置 SMTP 时接口不会返回验证码（只有 `localhost` 本地调试会自动填充），线上请先配好邮箱，否则无法登录或初始化管理员。
- **上线到首次初始化之间是最危险的空窗**：不配 `INIT_TOKEN` 时，任何人都能先用自己的邮箱把最高权限账户抢注掉。生产环境请先配 `INIT_TOKEN` 再公开访问域名。
- 登录相关接口内置 **IP 维度限流**：失败次数**按入口独立计数**（登录 / 发码时的口令校验 / 首次设置密码 / 首次初始化各自一个桶），同一 IP 在某个入口的窗口期内失败超限即返回 429；成功登录只清空「登录」这一个入口的计数，不会顺带重置发码额度。每个入口另有一条按失败上限 × 4 推导的请求量上限用于压并发洪水。阈值见上表 `RATE_LIMIT_*` 变量。限流按 IP 计数，不会因他人恶意尝试而锁死某个账户。
- **短链跳转**。按域名和短码从 D1 查询当前记录，跳过回收站并检查有效期、审核和启停状态。KV 不再缓存跳转结果。响应使用 `Cache-Control: no-store`，HEAD 不计点击。浏览器此前保存的永久重定向可能仍然生效。高频链接请关注 D1 读取量和实际跳转延迟。
- **CSP 按页面类型分策略**（统一在 `worker/src/assets.ts` 导出，路由层不得手写）：SPA 为 `script-src 'self' https://challenges.cloudflare.com`（**不含** `'unsafe-inline'` / `'unsafe-eval'`，首屏主题脚本已挪到根路径 `/theme-init.js` 外链加载），跳转提示页为 `default-src 'none'` 最严集合，访问密码页每次请求生成 nonce 只放行那段内联脚本；前端若新增第三方脚本、iframe、字体或接口源，必须同步改这几处策略常量，否则会被浏览器拦掉。
- 发现安全问题请通过 Issue 反馈，避免直接公开可复现的利用细节。

## 参与贡献

1. Fork 本仓库并新建分支（如 `feat/xxx`）；
2. 改完先跑 `npm run check`（worker 与 frontend 的 `tsc --noEmit`）和 `npm run build` 自检；
3. 提交 PR 说明改动点与验证方式。数据库结构调整请新增 `migrations/00xx_*.sql`，不要修改已发布的迁移文件。

## License

本项目采用 [GNU Affero General Public License v3.0 或更高版本（AGPL-3.0-or-later）](./LICENSE) 许可。

允许商业使用、修改与分发；分发修改版本时必须保留许可证、版权和原始项目署名。若将修改版作为网络服务提供，也必须向该服务的用户提供对应源代码。详细署名要求见 [NOTICE](./NOTICE)，补充条款见 [ADDITIONAL_TERMS.md](./ADDITIONAL_TERMS.md)。

项目名称与 Logo 不随本许可证授权，详见 [TRADEMARKS.md](./TRADEMARKS.md)。
