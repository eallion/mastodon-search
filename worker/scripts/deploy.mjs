import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const workerDir = path.resolve(__dirname, '..')

const REQUIRED_PLAIN = [
  'D1_DATABASE_ID',
  'TURNSTILE_SITE_KEY',
  'MASTODON_INSTANCE',
  'MASTODON_CLIENT_ID',
  'MASTODON_REDIRECT_URI',
]

const REQUIRED_SECRETS = [
  'TURNSTILE_SECRET_KEY',
  'SESSION_SECRET',
  'WEBHOOK_SECRET',
  'MASTODON_CLIENT_SECRET',
]

function fail(message) {
  console.error(`[deploy] ${message}`)
  process.exit(1)
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: workerDir,
    stdio: options.stdio || 'inherit',
    env: process.env,
    encoding: 'utf8',
  })
  if (result.error) fail(result.error.message)
  if (result.status !== 0) {
    if (options.capture && result.stderr) console.error(result.stderr)
    process.exit(result.status ?? 1)
  }
  return result.stdout || ''
}

const hasAccessTeamDomain = Boolean(process.env.ACCESS_TEAM_DOMAIN)
const hasAccessAud = Boolean(process.env.ACCESS_AUD)
if (hasAccessTeamDomain !== hasAccessAud) {
  fail('ACCESS_TEAM_DOMAIN 与 ACCESS_AUD 必须同时配置，或同时留空以禁用 Access')
}

const missingPlain = REQUIRED_PLAIN.filter((key) => !process.env[key])
const missingSecrets = REQUIRED_SECRETS.filter((key) => !process.env[key])
if (missingPlain.length || missingSecrets.length) {
  const parts = []
  if (missingPlain.length) parts.push(`缺少 Build variable: ${missingPlain.join(', ')}`)
  if (missingSecrets.length) parts.push(`缺少 Build secret: ${missingSecrets.join(', ')}`)
  fail(parts.join('；'))
}

const secrets = {}
for (const key of REQUIRED_SECRETS) {
  secrets[key] = process.env[key]
}
// Optional: only needed by the legacy example/vps-sync backup import.
if (process.env.BACKFILL_KEY) secrets.BACKFILL_KEY = process.env.BACKFILL_KEY

const prebuiltConfig = path.join(workerDir, '.cloudflare', 'output', 'v1', 'config.json')
if (!fs.existsSync(prebuiltConfig)) {
  console.log('[deploy] Build Output 不存在，先执行 cf build')
  run('npx', ['cf', 'build'])
}

const branch = process.env.WORKERS_CI_BRANCH || ''
const shouldMigrate = branch === 'main' || process.env.APPLY_MIGRATIONS === 'true'
if (shouldMigrate) {
  const databaseId = process.env.D1_DATABASE_ID
  console.log('[deploy] 检查并应用 D1 migrations')

  // Existing databases created by older versions may already contain tables
  // but no d1_migrations bookkeeping rows. Seed only the migrations whose
  // schema is actually present so their non-idempotent SQL is not replayed.
  run('npx', ['cf', 'd1', 'query', databaseId, '--sql',
    'CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)',
  ])
  for (const [name, condition] of [
    ['001_init.sql', "EXISTS (SELECT 1 FROM sqlite_master WHERE type='table' AND name='statuses')"],
    ['002_add_reply.sql', "EXISTS (SELECT 1 FROM pragma_table_info('statuses') WHERE name='in_reply_to_id')"],
    ['003_passkeys.sql', "EXISTS (SELECT 1 FROM sqlite_master WHERE type='table' AND name='passkeys')"],
  ]) {
    run('npx', ['cf', 'd1', 'query', databaseId, '--sql',
      `INSERT OR IGNORE INTO d1_migrations (name) SELECT '${name}' WHERE ${condition}`,
    ])
  }

  run('npx', ['cf', 'd1', 'migrations', 'apply', databaseId, '--dir', 'migrations'])
} else {
  console.log(`[deploy] 非 main 分支 (${branch || 'unknown'})，跳过 D1 migrations`)
}

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mastodon-search-secrets-'))
const secretsFile = path.join(tempDir, 'secrets.json')
try {
  fs.writeFileSync(secretsFile, JSON.stringify(secrets), { mode: 0o600 })
  console.log('[deploy] 部署 Worker 并上传运行时 secrets')
  const args = ['cf', 'deploy', '--prebuilt', '--secrets-file', secretsFile]
  // Workers Builds runs non-interactively; dashboard-managed settings from an
  // older deployment (placement, sampling, binding IDs) would otherwise make
  // cf abort on config conflicts. The repository config is the source of truth.
  if (process.env.CF_DEPLOY_FORCE !== 'false') args.push('--force')
  run('npx', args)
} finally {
  fs.rmSync(tempDir, { recursive: true, force: true })
}
