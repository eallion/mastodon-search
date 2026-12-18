# Mastodon Search

> **项目定位**：这是一个面向小实例管理员的**公开嘟文独立全文搜索站**，使用 Cloudflare D1 FTS5 替代 Elasticsearch 的公开嘟文全文搜索需求。它索引实例本地账号中开启 `indexable`（Mastodon 全文搜索 opt-in）的 `public` 嘟文，提供独立搜索页面；它不是 Mastodon 内置 `/api/v2/search` 的代理，也不提供个人收藏/书签/私有嘟文的用户级搜索。

使用 **Cloudflare Workers + D1 FTS5 + Mastodon OAuth + Cloudflare Access**，在 Mastodon 实例未启用 Elasticsearch 时提供独立的公开嘟文搜索站点。

- 匿名用户无需登录即可搜索公开嘟文。
- 搜索使用双 FTS5 索引：3 字及以上走 trigram 子串索引，1-2 字短词（含中文）走字符级 token + 短语索引，不再用 LIKE 全表扫描。
- 历史嘟文：绑定 Mastodon 账号后，在账号面板点击“同步历史嘟文”按钮，通过 Mastodon API 导入当前账号的公开嘟文。
- 新嘟文和编辑：实例配置 Mastodon Webhook 时实时写入 D1。
- 支持本地账号（账号名 + 密码）、PassKey 与 Mastodon OAuth 登录；一个本地账号可绑定多个 PassKey 和 Mastodon 身份。
- Mastodon 登录本身不自动同步；只有点击“同步历史嘟文”按钮才触发同步，避免后台任务长期停留在“同步中”。
- 支持 Cloudflare Access 保护管理接口；同一套 Access 配置也可保护可选的备用 `/api/sync/*`。
- 生产部署全程通过 Cloudflare Dashboard 连接 GitHub（Workers Builds）完成，不需要本地部署命令。
- 原 VPS PostgreSQL 同步脚本已移出主流程，保留在 `example/vps-sync/` 作为备用示例和文档。

## 架构

```
GitHub push
  └── Cloudflare Workers Builds
        ├── Build command:  npx cf build
        └── Deploy command: npm run deploy
              └── worker/scripts/deploy.mjs
                    ├── 自动应用 D1 migrations
                    ├── 从 Build variables/secrets 读取运行时配置
                    ├── 生成临时 secrets JSON
                    └── npx cf deploy --prebuilt --secrets-file

Cloudflare Worker
  ├── Static Assets: public/index.html, app.js, styles.css
  ├── /api/search      公开搜索（D1 FTS5）
  ├── /api/auth        密码、PassKey、Mastodon OAuth
  ├── /api/passkeys*   登录账号（每个用户管理自己的 PassKey）
  ├── /api/auth/identities/:id/sync  账号面板“同步历史嘟文”按钮（Mastodon API）
  ├── /api/sync/*      可选的备用 PostgreSQL 同步接口（BACKFILL_KEY + Access）
  └── /api/webhook     Mastodon HMAC 验签

账号面板“同步历史嘟文” ──> Mastodon API ──> D1
Mastodon Webhook ──> /api/webhook ──> D1
（备用）example/vps-sync ──> /api/sync/* ──> D1
```

## 数据来源与同步机制

### 1. 历史嘟文导入（主方式：账号面板手动同步）

1. 在 Mastodon 应用授权时包含 `read:statuses` scope，且该 Mastodon 账号开启 Mastodon 的公开嘟文搜索索引（`accounts.indexable = true`）。
2. 登录/绑定 Mastodon 账号后，账号面板会显示该身份的“同步历史嘟文”按钮。
3. 点击按钮调用 `POST /api/auth/identities/:id/sync`：
   - 服务端解密已保存的 Mastodon OAuth token。
   - 通过 Mastodon API `GET /api/v1/accounts/:id/statuses?limit=40` 拉取当前账号嘟文。
   - `每日安全额度` 模式按 D1 每日写入预算分批导入，游标保存在 `sync_import_jobs`，额度用完自动暂停，第二天继续上次进度。
   - `完整历史` 模式每次最多 2 页（80 条），游标保存在 `user_identities.history_cursor`；使用 `max_id` 向更早历史翻页，历史完成后只抓取比 `latest_status_id` 更新的嘟文。
4. 只保存 public、非 reblog（除非开启 `SYNC_REBLOGS`）且账号 `indexable = true` 的嘟文；D1 触发器自动同步 FTS5 索引。
5. 已存在嘟文按 `edited_at` 判断是否更新，未变化则跳过；不需要在页面输入 Mastodon API 地址或 access token。

> Mastodon 登录本身不会触发同步；不会启动后台任务，也不会长期显示“同步中”。按钮仅在请求期间显示“同步中…”，完成后显示“已同步 / 同步完成 / 待同步”等状态。

### 2. 新嘟文和编辑（Mastodon Webhook）

如果实例管理员配置了 Mastodon Webhook：

- URL：`https://<你的 Worker 域名>/api/webhook`
- 事件：`status.created`、`status.updated`
- Payload template：留空

Worker 收到 Webhook 后：

1. 使用 `WEBHOOK_SECRET` 验证 `X-Hub-Signature` 的 HMAC-SHA256（常量时间比较）。
2. 校验本地账号、账号搜索 opt-in（`account.indexable === true`）、账号范围、公开可见性和 reblog。
3. `status.created`：插入或更新到 `statuses`。
4. `status.updated`：幂等更新；更新后变成非公开或 reblog 时删除已有索引记录。
5. D1 触发器同步 FTS5 索引。

注意：

- Mastodon 官方当前 Admin Webhook 事件文档列出 `status.created` 和 `status.updated`，未列出 `status.deleted`。
- 不配置 Webhook 时，账号面板“同步历史嘟文”仍可导入/更新绑定账号自己的嘟文。
- 如果需要基于实例 PostgreSQL 的定时增量/全量对账与删除清理，可使用以下备用方案。

### 3. 备用 PostgreSQL 同步（`example/vps-sync/`）

原 VPS PostgreSQL 同步脚本不再属于主部署流程，已移动并保留为备用示例：

```text
example/vps-sync/
├── sync.mjs
├── package.json
├── package-lock.json
└── README.md
```

当需要从实例 PostgreSQL 直连导入全部本地公开嘟文、增量同步或全量对账清理已删除嘟文时，参考：

```text
example/vps-sync/README.md
```

Worker 的 `/api/sync/*` 接口仍保留，可用 `BACKFILL_KEY`（以及可选 Cloudflare Access Service Auth）保护。普通只使用账号面板“同步历史嘟文”的部署不需要配置 `BACKFILL_KEY`、VPS 或 VPS cron。

## 搜索索引与中文处理

搜索使用两套 FTS5 索引：

- `statuses_fts`：`content` / `tags` 的 trigram 子串索引，用于 3 个 Unicode 字符及以上的关键词和短语。
- `statuses_tokens_fts`：对 `content_tokens` / `tag_tokens` 使用 `unicode61` tokenizer 的字符级索引，用于 1-2 个字符的短词（尤其是中文短词）和多短词 AND 查询。

中文处理方式：

- 写入时由 `tokenizeForSearch()` 将正文、内容警告、投票选项、媒体描述和标签切成字符级 token（每个 Unicode 字母/数字一个 token，空格分隔）。
- 查询 1-2 字中文时拼成 FTS5 短语查询，例如 `公园` → `"公 园"`，走 `statuses_tokens_fts` 索引，支持任意位置子串匹配。
- 3 字及以上查询继续走 `statuses_fts` trigram 索引。
- 混合长短词查询：长词走 trigram 缩小结果，短词在结果中做 LIKE 过滤。
- 纯标点/无法 tokenized 的短词回退 LIKE。
- 该方案是字符级切分 + 短语匹配，不是 jieba 词典分词；优点是召回稳定、不依赖词典，缺点是没有词性/同义词/拼音/繁简归一。

迁移 `008_search_tokens.sql` 会为已有 `statuses` 记录回填字符级 token 并重建 `statuses_tokens_fts`，由 Workers Builds 的 Deploy command 自动执行。

## 面板部署

> 生产部署不需要本地执行 `cf deploy`、`wrangler deploy` 或 `cf migrate`。仓库已包含 `worker/cloudflare.config.ts` 和 `worker/wrangler.config.ts`，全部生产配置在 Cloudflare Dashboard 和 Mastodon 管理后台完成。

### 1. 创建 D1 数据库

Cloudflare Dashboard → **Workers & Pages → D1 → Create Database**。

创建后复制数据库 ID，下一步填入 `D1_DATABASE_ID`。

数据库迁移不需要手工执行：Workers Builds 的 Deploy command 会在 `main` 分支自动应用 `worker/migrations/` 中的迁移；已有数据库会自动识别 001-003 并将只应用新增迁移。

> 版本要求：Mastodon 4.3+（使用 `accounts.indexable` 搜索许可字段）。如果实例不支持 `indexable` 字段，同步 SQL 会失败，请先升级 Mastodon。

### 2. 连接 GitHub 仓库

Dashboard → **Workers & Pages → Create Worker 或选择 Worker → Settings → Build**：

| 设置 | 值 |
|---|---|
| Git repository | 本仓库 |
| Production branch | `main` |
| Root directory | `worker` |
| Build command | `npx cf build` |
| Deploy command | `npm run deploy` |
| Preview | 默认关闭；如需 Preview，请在 Preview 配置中单独添加相同 Build variables/secrets |

项目使用 `cf` 配置；不要重新添加 `wrangler.toml`，同时存在 Wrangler 配置时 Cloudflare 会按 Wrangler 项目处理。

### 3. 配置 Build variables and secrets

Dashboard → **Worker → Settings → Build → Build variables and secrets**。

所有 Worker 运行时配置都通过这里传入，仓库中不包含固定实例、账号、域名或数据库 ID。

**普通 Variables（不勾选 Secret）：**

| 变量 | 必填 | 说明 |
|---|---|---|
| `D1_DATABASE_ID` | 是 | 第 1 步创建的 D1 数据库 ID |
| `D1_DATABASE_NAME` | 否 | 默认 `mastodon-search` |
| `TURNSTILE_SITE_KEY` | 是 | Cloudflare Turnstile Site Key |
| `MASTODON_INSTANCE` | 是 | Mastodon 实例域名，例如 `your-instance.example` |
| `MASTODON_ACCOUNT` | 否 | 索引范围账号；留空则索引所有本地公开嘟文 |
| `MASTODON_CLIENT_ID` | 是 | Mastodon OAuth 应用 Client ID |
| `MASTODON_REDIRECT_URI` | 是 | 例如 `https://<Worker 域名>/api/auth/mastodon/callback` |
| `MASTODON_OAUTH_SCOPE` | 否 | 默认 `profile read:statuses`；用于登录并同步自己的嘟文。Mastodon 4.3 以下可设为 `read:accounts read:statuses` |
| `PUBLIC_SEARCH` | 否 | 默认 `true`；设为 `false` 时匿名用户不能搜索，需登录后才能搜索 |
| `REGISTRATION_ENABLED` | 否 | 默认 `true`；设为 `false` 时关闭本地账号注册，同时禁止 Mastodon 登录自动创建新账号（已有账号和已绑定身份仍可登录） |
| `SYNC_REBLOGS` | 否 | 默认 `false`；是否同步转嘟（Mastodon reblog）。作为 Webhook、手动同步和新绑定账号的默认值；账号面板可按绑定账号覆盖 |
| `SYNC_REPLIES` | 否 | 默认 `true`；是否同步回复（reply）。作为 Webhook、手动同步和新绑定账号的默认值；账号面板可按绑定账号覆盖 |
| `SYNC_DAILY_WRITE_BUDGET` | 否 | 默认 `60000`；每日 D1 写入预算（行数）。免费版上限 100000 行/天，预算用完后历史导入自动暂停，UTC 00:00（北京时间 08:00）重置 |
| `ACCESS_TEAM_DOMAIN` | 否 | 启用 Cloudflare Access 时必填，例如 `https://<team>.cloudflareaccess.com` |
| `ACCESS_AUD` | 否 | 启用 Access 时必填，Access Application 的 AUD Tag，多个用英文逗号分隔 |

**Secrets（标记为 Secret）：**

| 变量 | 说明 |
|---|---|
| `TURNSTILE_SECRET_KEY` | Turnstile 服务端验证 |
| `SESSION_SECRET` | 会话/state Cookie HMAC 密钥，至少 32 字符 |
| `WEBHOOK_SECRET` | Mastodon Webhook 签名密钥 |
| `MASTODON_CLIENT_SECRET` | Mastodon OAuth 应用 Client Secret |
| `BACKFILL_KEY` | 可选 Secret：仅使用 `example/vps-sync` 备用 PostgreSQL 同步时需要；普通面板同步无需配置 |

注册开关：

- `REGISTRATION_ENABLED` 省略或设为 `true`：允许注册本地账号；未绑定的 Mastodon 账号首次登录时自动创建本地账号。
- `REGISTRATION_ENABLED=false`：当本地还没有任何账号时，允许创建第一个账号（第一个账号为 `admin`）；已有账号后 `POST /api/auth/register` 返回 403 `REGISTRATION_DISABLED`，前端隐藏注册入口；未绑定的 Mastodon 账号登录会被拒绝，不会自动创建本地账号。
- 关闭注册后，已有本地账号登录、已有 Mastodon 绑定登录、以及已登录用户在账号面板绑定新的 Mastodon 身份仍然可用。
- 关闭注册后仍可完成首次初始化：第一个注册账号或第一个 Mastodon 登录会自动成为 `admin`；也可以先开启注册创建管理员并完成绑定，再关闭注册。

公开搜索开关：

- `PUBLIC_SEARCH` 省略或设为 `true`：允许匿名访问 `/api/search`。
- `PUBLIC_SEARCH=false`：匿名请求 `/api/search` 返回 401 `LOGIN_REQUIRED`；前端会自动显示登录流程，登录任意已注册本地账号或通过 Mastodon 自动创建的账号后可搜索。
- Access 仍只负责管理员路径和同步接口，不参与普通搜索登录判断。

工作原理：

- `cloudflare.config.ts` 读取普通 Build variables 并通过 `bindings.text()` 写入 Worker 运行时环境。
- `deploy.mjs` 读取 Secret Build variables，生成权限 `0600` 的临时 JSON，通过 `cf deploy --prebuilt --secrets-file` 上传为运行时 Secret。
- Secret 不会写入仓库、配置变量或构建日志。

### 4. 配置自定义域名

Dashboard → **Worker → Settings → Domains & Routes** 添加自定义域名。仓库中不写死域名。

### 5. 配置 Cloudflare Access

Access 只保护管理接口和同步接口；公开搜索、Webhook、OAuth 回调不能被 Access 拦截。

在 Zero Trust → **Access controls → Applications** 创建两个应用：

| 应用路径 | 策略 | 用途 |
|---|---|---|
| `https://<Worker 域名>/api/sync*` | Service Auth，绑定 Service Token（可选） | 仅保留的备用 PostgreSQL 同步脚本使用 |

`/api/passkeys*` 现在由本地账号会话保护，每个登录用户管理自己的 PassKey，**不要**再把它放进 Cloudflare Access，否则普通登录用户无法管理自己的 PassKey。

把应用的 **AUD Tag** 填入 Build variable `ACCESS_AUD`，并填写 `ACCESS_TEAM_DOMAIN`。

如果不需要 Cloudflare Access，可以把 `ACCESS_TEAM_DOMAIN` 和 `ACCESS_AUD` 同时留空（或不配置）；此时 Worker 会跳过 Access JWT 校验，`/api/sync/*` 仍由 `BACKFILL_KEY` 保护，Webhook 仍由 `WEBHOOK_SECRET` 保护，PassKey 管理仍由登录账号会话保护。**两者必须成对配置或成对留空**，只填一个会拒绝部署，避免误以为 Access 已生效。

如果启用备用 `/api/sync/*`，创建 Service Token 后将 Client ID / Client Secret 保存到 `example/vps-sync` 环境变量；普通面板同步不需要此配置。

注意事项：

- 不要为 `/`、`/api/search`、`/api/auth*`、`/api/auth/mastodon/callback`、`/api/webhook`、`/health` 创建 Access Allow 应用，否则匿名搜索、Mastodon OAuth 回调或 Webhook 会被重定向到 Access 登录页。
- 如果账号级 Access 保护了所有 Worker，需要为上述公开路径配置 Bypass 策略。
- 启用 Access 时，Worker 使用 `jose` 验证 `Cf-Access-Jwt-Assertion` 的签名、issuer、audience 和过期时间，不是只检查 Header。
- 建议在 Zero Trust → Access settings 开启严格 Service Token 认证。

### 6. 配置 Mastodon OAuth 登录

在浏览器登录 Mastodon 实例，进入用户设置：

**Preferences → Development → Applications → New application**（中文界面为“首选项 → 开发 → 应用 → 新建应用”）

填写：

- Name：`Mastodon Search`
- Redirect URI：`https://<Worker 域名>/api/auth/mastodon/callback`
- Scopes：勾选 `profile` 和 `read:statuses`（Mastodon 4.3 以下使用 `read:accounts` 和 `read:statuses`）
- Website：可选

保存后复制：

- **应用 ID**（Client key / UID）→ Build variable `MASTODON_CLIENT_ID`
- **应用密钥**（Client secret）→ Build secret `MASTODON_CLIENT_SECRET`
- **你的访问令牌**（App access token）不用于 OAuth 登录流程，不要填到 `MASTODON_CLIENT_SECRET`

Mastodon 应用表单中的 **重定向 URI** 必须与 `MASTODON_REDIRECT_URI` 完全一致，例如：

```
https://<Worker 域名>/api/auth/mastodon/callback
```

注意：

- 每行一个 URL；不要带多余空格、引号或末尾斜杠。
- 域名、协议（必须是 HTTPS）、路径大小写都要一致。
- 修改应用后保存即可；修改 Build variable 后需要重新部署 Worker。

如果 Mastodon 页面提示 **“登录回调地址无效”**（Doorkeeper `invalid_redirect_uri`），说明 Mastodon 拒绝了 `redirect_uri`，不是 `你的访问令牌` 问题。请检查 Mastodon 应用的重定向 URI 与 `MASTODON_REDIRECT_URI` 是否完全相同；必要时在 Mastodon 中删除并重新创建应用。

行为说明：

- 固定使用 `MASTODON_INSTANCE` 实例，该实例上的任意账号都可以登录。
- `MASTODON_ACCOUNT` 只控制索引范围，不限制登录账号。
- OAuth 使用授权码 + PKCE S256 + 签名 state Cookie；登录成功后创建 `role=user` 会话，并尽力撤销临时 Mastodon access token。
- 登录入口：`GET /api/auth/mastodon/start`，回调：`GET /api/auth/mastodon/callback`。

### 7. 配置 Mastodon Webhook

Mastodon 管理后台 → **Administration → Webhooks → Add endpoint**：

- Endpoint URL：`https://<Worker 域名>/api/webhook`
- Events：勾选 `status.created`、`status.updated`
- Payload template：留空

保存后获取签名密钥，将其填入 Build secret `WEBHOOK_SECRET`，然后在 Cloudflare 重新触发一次部署。

### 7.1 账号体系与 Mastodon 绑定

- 本地账号：`POST /api/auth/register` 注册，账号名 + 密码登录。
- 第一个注册的本地账号自动成为 `admin`；之后注册的账号为 `user`。
- 可通过 Build variable `REGISTRATION_ENABLED=false` 禁止新注册和 Mastodon 自动创建账号。
- 已有旧版 PassKey：第一个本地账号创建时会自动认领旧 PassKey（`user_id` 迁移到新账号的 WebAuthn handle）。
- 每个登录账号都可以在“账号”面板中：
  - 修改本地账号名（`PUT /api/auth/username`；有密码的账号需要验证当前密码）
  - 设置/修改密码（`PUT /api/auth/password`）
  - 启用/关闭 TOTP 两步验证（`/api/auth/2fa/setup|enable|disable`）
  - 管理自己的 PassKey（`/api/passkeys*`）
  - 绑定 Mastodon 登录账号并查看同步状态（`/api/auth/identities`）
  - 绑定 Mastodon 账号后，账号面板顶部头像优先使用已绑定 Mastodon 账号的头像
  - 对已绑定且可同步的 Mastodon 账号点击“同步历史嘟文”，立即导入当前账号的嘟文（`POST /api/auth/identities/:id/sync`）
- 两步验证：
  - 使用标准 TOTP（SHA-1、6 位、30 秒），启用时页面会生成二维码（本地 vendored `qrcode-generator`，不请求外部二维码服务），也可手动复制密钥或 `otpauth://` URI。
  - 启用后密码登录会要求输入 6 位验证码或一次性恢复码。
  - 启用时生成 10 个恢复码，只显示一次；数据库只保存恢复码的 HMAC 摘要。
  - 防止同一时间步的验证码重放；关闭 2FA 需要当前密码（如果已设置）和有效验证码/恢复码。
  - PassKey 登录和 Mastodon OAuth 登录视为独立认证方式，不会额外要求 TOTP；如需修改密码，已启用 2FA 的账号仍通过当前密码校验。
- Mastodon 登录：
  - 未登录本地账号时，Mastodon OAuth 自动创建本地账号（优先使用 Mastodon username，冲突时加后缀）。
  - 已有本地账号会话时发起 Mastodon OAuth，则绑定到当前本地账号，不新建用户。
  - 同一 Mastodon 身份唯一绑定一个本地账号。
- Mastodon 绑定的同步前提：
  - Mastodon 应用 scope 包含 `read:statuses`，且 `MASTODON_OAUTH_SCOPE` 默认 `profile read:statuses`。
  - 该 Mastodon 账号开启 Mastodon 的公开嘟文搜索索引（`account.indexable = true`）。
  - 登录不会自动同步历史嘟文，也不会启动后台任务；只有点击账号面板中的“同步历史嘟文”按钮才会触发一次同步。
  - 同步 token 使用 AES-GCM 加密后存在 D1 `user_identities.access_token_encrypted`，不保存明文。
  - 只保存 public、非 reblog 且开启 `indexable` 的嘟文；如果设置了 `MASTODON_ACCOUNT`，全局仍只允许该账号的嘟文进入索引。
  - 历史同步使用 Mastodon API `max_id` 向前翻页；历史完成后只抓取比 `latest_status_id` 更新的嘟文。
  - 如果 Mastodon 应用没有 `read:statuses` scope 或账号未开启 `indexable`，登录仍成功，但不会保存 token，绑定卡片会提示需要重新授权。

### 7.1.1 同步 reblog / reply 选项

Cloudflare Build variables：

- `SYNC_REBLOGS`：默认 `false`
- `SYNC_REPLIES`：默认 `true`

行为：

- Webhook 推送使用 Cloudflare 默认值。
- 账号面板的每个 Mastodon 绑定账号卡片下方都有同名两个复选框：
  - `同步 reblog`
  - `同步 reply`
- 面板勾选状态默认显示 Cloudflare Build variable 的默认值；用户修改后保存到 `user_identities.sync_reblogs` / `sync_replies`（`PUT /api/auth/identities/:id/sync-options`），只覆盖该绑定账号。
- 手动“同步历史嘟文”时：
  - 关闭 `同步 reblog` 会向 Mastodon API 传 `exclude_reblogs=true` 并在服务端过滤 reblog。
  - 关闭 `同步 reply` 会过滤带 `in_reply_to_id` 的嘟文。
  - 开启 reblog 时使用被转嘟原嘟文的内容/标签，但账号归属仍为绑定账号。
- 面板会显示 Cloudflare 当前默认值，并标注是否已覆盖默认。

### 7.2 Mastodon 嘟文导入按钮与安全最佳实践

- 已绑定 Mastodon 账号的卡片会显示“同步历史嘟文”按钮（仅在已保存 `read:statuses` token 且账号开启 `indexable` 时显示），并提供“同步 reblog / 同步 reply”两个选项。
- 点击“同步历史嘟文”后先展开同步面板和醒目的风险提示：“嘟文较多时可能影响搜索等其他功能的正常使用，请确认后再继续”，需要再点击“确认同步历史嘟文”才会发起请求。
- 同步面板支持：
  - 导入策略：`每日安全额度（推荐）`、`只按条数`、`完整历史（按历史游标）`
  - 开始日期 / 结束日期（可选，按 UTC 自然日，包含起止日期）
  - 本次同步条数（可选；`每日安全额度` 模式 1-2000，留空则按当日剩余写入额度；`只按条数` 模式 1-500）
- `每日安全额度` 模式：
  - 按 D1 实际返回的 `meta.rows_written` 累计每日写入量，默认预算 `SYNC_DAILY_WRITE_BUDGET=60000`，留出余量给 Webhook、登录和编辑。
  - 每批最多 20 条，写入后立即保存游标到 `sync_import_jobs`，并按 UTC 日期累计到 `sync_daily_usage`。
  - 当天额度用完自动暂停，任务状态变为 `paused`；第二天 UTC 00:00 后点击“继续上次进度”，从保存的 `max_id` 游标继续，不从头重新扫描。
  - 日期范围、导入模式保存在任务中；任务完成或没有更多数据后状态变为 `completed`。用户重新选择范围时以 `restart=true` 新建任务。
  - 面板显示今日已用/剩余写入行数和预计还可导入条数；额度用完时禁用确认按钮并提示 UTC 00:00（北京时间 08:00）重置。
- 已存在嘟文按 `edited_at` 处理：不存在则插入；`edited_at` 变化则更新；未变化则跳过，不产生 D1 写入。Webhook 仍保持实时更新逻辑。
- 同步请求调用 `POST /api/auth/identities/:id/sync`，请求体可传 `mode`（`budget` / `count` / `history`）、`from_date` / `to_date` / `limit`、`resume` / `restart`；返回 `inserted` / `updated` / `skipped` / `rowsWritten` / `budgetRemaining` / `jobStatus` / `activeJob` 等字段。
- `GET /api/auth/identities` 返回每个绑定账号的 `activeJob` 摘要，以及全局 `syncUsage`（日期、预算、已用、剩余、预计可导入条数、重置时间）。
- 不填日期和条数并选择“完整历史”时按正常历史游标继续同步；指定日期或条数时从最新嘟文开始拉取并过滤，不修改正常历史游标。
- 同步过程中只有确认按钮显示“同步中…”，不会长期停留在“同步中”。
- 同步失败会尽可能返回明确原因（授权失效、API 限流、超时等），而不是只返回通用失败信息。
- 卡片状态使用“待同步 / 已同步 / 同步完成 / 导入暂停 / 未开启索引 / 需重新授权”，不会长期停留在“同步中”。
- **不需要在页面输入 Mastodon API 地址、access token 或账号密码**：
  - 实例地址固定为 `MASTODON_INSTANCE`，避免任意地址导致 SSRF/凭据泄露。
  - token 仅保存在服务端 D1 的 AES-GCM 加密字段中，不发送给浏览器。
  - 绑定流程使用 OAuth `profile read:statuses` scope，用户授权一次即可。
- 其他最佳实践：2 秒最短同步间隔防重复点击、游标增量与幂等 upsert、仅 public 且 `indexable` 的嘟文进入公共索引；如果 token 被撤销或 scope 不足，同步失败时重新绑定 Mastodon 账号即可。若将来需要导入个人私有/关注者可见嘟文，应建立按用户隔离的私有搜索索引，而不是放入公共搜索表。

### 8. 备用 VPS PostgreSQL 同步

**普通部署不需要此步骤。** 当前主流程是账号面板“同步历史嘟文”按钮。只有在需要直连实例 PostgreSQL 的全量导入、增量同步或对账清理时，才参考 `example/vps-sync/README.md`：

- 依赖：`example/vps-sync/package.json`、`sync.mjs`。
- Worker 端可配置可选 Build secret `BACKFILL_KEY`（只有使用 `/api/sync/*` 时需要）。
- 如使用 Cloudflare Access Service Auth，再将 Service Token Client ID/Secret 写入 `example/vps-sync` 运行环境。
- 详细环境变量、命令和 cron 示例见 `example/vps-sync/README.md`。

### 9. 部署验证

- [ ] 当 `PUBLIC_SEARCH=true`（或未设置）时，未登录能打开首页并搜索，公开搜索接口返回 200。
- [ ] 当 `PUBLIC_SEARCH=false` 时，匿名搜索返回 401；登录 Mastodon 或管理员账号后可搜索。
- [ ] 中文 1 字、2 字短词（如 `园`、`公园`）、多短词（`公园 散步`）、3 字以上关键词、英文关键词、`#标签` 均正常。
- [ ] 中文 2 字查询走 `statuses_tokens_fts` 索引，不再依赖 `LIKE` 全表扫描。
- [ ] Mastodon OAuth 登录成功，`GET /api/auth` 返回本地账号 `username`、`method=mastodon`；首次登录自动创建本地账号，已登录状态下发起 OAuth 则绑定到当前账号。
- [ ] 第一个注册的本地账号自动为 `admin`，后续注册账号为 `user`。
- [ ] 账号名 + 密码登录成功；账号面板可以修改账号名，修改后旧账号名不能登录。
- [ ] 每个账号可以绑定多个 PassKey，且只能管理自己的 PassKey。
- [ ] 启用 TOTP 2FA 后，密码登录会要求输入验证码；恢复码可使用一次；可正常关闭 2FA。
- [ ] Mastodon 登录/绑定后不会自动同步；点击账号面板“同步历史嘟文”按钮，确认后才会导入公开历史嘟文，按钮不会长期停留在“同步中”。
- [ ] “同步历史嘟文”面板可选择导入策略、日期范围和同步条数，且遵循该账号的 reblog / reply 选项。
- [ ] 每日安全额度模式达到 `SYNC_DAILY_WRITE_BUDGET` 后任务暂停，次日点击“继续上次进度”从保存游标继续，不重复写入未变化嘟文。
- [ ] 编辑过的嘟文（`edited_at` 变化）会更新，未变化嘟文被跳过且不产生写入。
- [ ] 账号面板两个同步选项初始值与 Cloudflare `SYNC_REBLOGS` / `SYNC_REPLIES` 默认值一致，修改后按绑定账号持久化并在下次同步生效。
- [ ] 默认关闭 reblog 时 Webhook 和手动同步都忽略转嘟；关闭 reply 时忽略回复。
- [ ] 未登录或普通用户访问 `/api/passkeys` 只能看到/操作自己的 PassKey（未登录返回 401）。
- [ ] 启用 Access 时，未携带 Service Token 访问 `/api/sync/*` 被拦截。
- [ ] 可选：如使用 `example/vps-sync` 备用同步，配置 Access Service Token 和 `BACKFILL_KEY` 后可写入数据。
- [ ] Webhook 合法签名可以写入/更新；错误签名返回 401；更新为 private 后记录被删除。
- [ ] 未开启 `indexable` 的账号嘟文不会进入索引（Webhook 忽略，同步 SQL 过滤）。
- [ ] 备用同步（如启用）导入后 D1 记录数与 PostgreSQL 中本地、public、indexable 的嘟文数一致；`reconcile` 能清理已删除嘟文。

### 10. 常见问题

**部署提示 remote configuration differs / Aborting the upload operation because of conflicts**

`worker/scripts/deploy.mjs` 默认会给 `cf deploy` 传入 `--force`（如需关闭可设置 `CF_DEPLOY_FORCE=false`），因此首次切换到仓库配置时会覆盖旧部署在 Dashboard 里的 placement、observability、D1 绑定和静态资源配置。部署前请确认 Build variable `D1_DATABASE_ID` 指向的是你真正要使用的数据库，避免切换到空数据库。

**部署报缺少 Build variable / Build secret**

检查 Settings → Build → Build variables and secrets 是否配置了第 3 节的全部必填项。普通变量和 Secret 必须分类型填写。

**部署后 Worker 运行时读不到配置**

确认 Deploy command 是 `npm run deploy`；它会通过 `--secrets-file` 上传 Secret，并把 Build variables 写入 `cloudflare.config.ts` 生成的绑定。修改变量后需要重新触发一次部署。

**Workers Builds 没按 cf 项目构建**

确认项目目录存在 `cloudflare.config.ts`、`package.json` 含 `cf` 依赖，且没有残留 `wrangler.toml`。

**Access 导致公开搜索 302/403**

不要给 `/`、`/api/search`、`/api/auth*`、`/api/webhook` 配置 Access Allow 应用；如果账号级 Access 已启用，为这些路径增加 Bypass。

**Mastodon OAuth 登录失败 / 提示“登录回调地址无效”**

- `invalid_redirect_uri` 是 Mastodon 对重定向地址的校验错误，不是访问令牌错误。
- 检查 Mastodon 应用的重定向 URI 与 Build variable `MASTODON_REDIRECT_URI` 是否**逐字符一致**：HTTPS、域名、`/api/auth/mastodon/callback` 路径、无末尾斜杠和空格。
- 确认 `MASTODON_CLIENT_ID` 填的是应用页的 **应用 ID**，`MASTODON_CLIENT_SECRET` 填的是 **应用密钥**；**你的访问令牌** 不参与 OAuth 登录。
- 确认 OAuth 回调路径未被 Cloudflare Access 拦截。
- 可以浏览器打开 `https://<Worker 域名>/api/auth/mastodon/start`，查看跳转 URL 中的 `redirect_uri` 参数是否与 Mastodon 应用里登记的完全一致。

**启用两步验证后无法登录**

- 确认手机/身份验证器时间与标准时间同步；验证码有效期 30 秒，允许前后 1 个时间窗口。
- 同一验证码不能重复使用，请等待下一个 30 秒窗口或使用恢复码。
- 恢复码只能使用一次；如果全部丢失且没有其他登录方式，只能通过 D1 手动重置 `users.totp_enabled = 0`。

**点击“同步历史嘟文”后没有导入嘟文**

检查：

- Mastodon 应用是否勾选 `read:statuses` scope。
- Build variable `MASTODON_OAUTH_SCOPE` 是否包含 `read:statuses`（默认已包含），修改后需重新部署。
- 该 Mastodon 账号是否在隐私设置开启“公开嘟文可被搜索/索引（indexable）”；未开启时不会同步。
- 是否设置了 `MASTODON_ACCOUNT` 且与当前登录账号不同；该变量会限制进入索引的账号范围。
- 查看 `user_identities` 表中 `history_complete`、`latest_status_id`、`last_sync_at` 以及账号面板的错误提示。

**Webhook 验签失败**

确认 Mastodon Webhook 签名密钥与 `WEBHOOK_SECRET` 一致，Payload template 留空。

## 本地开发（可选）

日常修改代码时可在本地运行：

```sh
cd worker
npm install
npm run dev
```

本地配置放在 `worker/.dev.vars`（不提交），包含 Build variables/secrets 的本地测试值；本地 D1 迁移可用：

```sh
npx cf d1 migrations apply <DATABASE_ID> --dir migrations --local
```

生产部署不需要以上本地命令。

## 测试

```sh
cd worker
npm test
```

## License

MIT
