# VPS PostgreSQL 同步（备用示例）

> **已不是主部署流程所需。** 当前主流程使用账号面板中已绑定 Mastodon 账号的“同步嘟文”按钮，通过 OAuth `read:statuses` token 直接从 Mastodon API 导入嘟文。本目录代码仅作为需要直连 Mastodon PostgreSQL 时的备用方案保留。

适用场景：

- 需要从实例 PostgreSQL 一次性导入全部本地公开嘟文，或执行全量对账。
- 需要清理 PG 中已删除的嘟文（Cloudflare Access 保护的 `/api/sync/*` 对账接口仍保留在 Worker 中，作为备用）。
- 不适用于普通“绑定 Mastodon 账号后手动同步自己嘟文”的需求。

## 依赖

- 能访问 Mastodon PostgreSQL 的 VPS。
- Worker 的 `/api/sync/*` 仍使用 `BACKFILL_KEY` 校验；如果配置了 Cloudflare Access，再生效 Service Token。
- VPS 安装 Node.js 和依赖：

```sh
cd example/vps-sync
npm install
```

创建本目录 `.env`（不要提交），参考根目录 `.env.example` 的 VPS 片段：

```sh
PGHOST=postgres
PGPORT=5432
PGDATABASE=mastodon
PGUSER=mastodon
PGPASSWORD=...
MASTODON_INSTANCE=your-instance.example
MASTODON_ACCOUNT=
WORKER_URL=https://<Worker 域名>
BACKFILL_KEY=...
# 可选：如果 Worker 的 /api/sync/* 启用了 Cloudflare Access Service Auth
# CF_ACCESS_CLIENT_ID=...
# CF_ACCESS_CLIENT_SECRET=...
```

## 命令

```sh
node sync.mjs full
node sync.mjs incremental
node sync.mjs reconcile
```

- `full`：全量导入并生成 `.sync-state.json`。
- `incremental`：按状态文件增量导入新增和编辑过的嘟文。
- `reconcile`：全量对账，通过 `sync_run_id` 清理 PG 中已删除的嘟文。
- 该备用脚本直接读 PostgreSQL，不读取账号面板中按绑定账号保存的 `sync_reblogs` / `sync_replies` 覆盖值；主流程请使用账号面板“同步嘟文”。

定时任务示例：

```cron
*/5 * * * * cd /path/to/mastodon-search/example/vps-sync && node sync.mjs incremental >> /var/log/mastodon-sync.log 2>&1
0 4 * * * cd /path/to/mastodon-search/example/vps-sync && node sync.mjs reconcile >> /var/log/mastodon-sync.log 2>&1
```

脚本会使用 `.sync.lock` 防止并发运行；`.sync-state.json` 保存增量游标，两者都不应提交 Git。
