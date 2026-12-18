import fs from 'node:fs'
import { parseEnv } from 'node:util'
import { bindings, defineConfig } from 'cf/config'

function readLocalEnv(name) {
  try {
    return parseEnv(fs.readFileSync(new URL(name, import.meta.url), 'utf8'))
  } catch {
    return {}
  }
}

// Workers Builds exposes Build variables and secrets via process.env.
// For local development, fall back to .dev.vars / .env files.
const env = {
  ...readLocalEnv('.dev.vars'),
  ...readLocalEnv('.env'),
  ...process.env,
}

function requireEnv(name) {
  const value = env[name]
  if (!value) throw new Error(`Missing Cloudflare Build variable: ${name}`)
  return value
}

function text(name, fallback = '') {
  return bindings.text(String(env[name] ?? fallback).trim())
}

if (Boolean(env.ACCESS_TEAM_DOMAIN) !== Boolean(env.ACCESS_AUD)) {
  throw new Error('ACCESS_TEAM_DOMAIN and ACCESS_AUD must both be set or both be empty')
}

export default defineConfig({
  worker: {
    name: env.WORKER_NAME || 'mastodon-search',
    compatibilityDate: '2026-12-16',
    entrypoint: './src/index.js',
    assets: {
      notFoundHandling: 'none',
    },
    placement: {
      mode: 'smart',
    },
    observability: {
      enabled: true,
      headSamplingRate: 0.2,
      logs: {
        enabled: true,
        headSamplingRate: 0.2,
        persist: true,
        invocationLogs: true,
      },
      traces: {
        enabled: true,
        persist: true,
        headSamplingRate: 0.2,
      },
    },
    env: {
      DB: bindings.d1({
        name: env.D1_DATABASE_NAME || 'mastodon-search',
        id: requireEnv('D1_DATABASE_ID'),
      }),
      TURNSTILE_SITE_KEY: text('TURNSTILE_SITE_KEY'),
      MASTODON_INSTANCE: text('MASTODON_INSTANCE'),
      MASTODON_ACCOUNT: text('MASTODON_ACCOUNT'),
      MASTODON_CLIENT_ID: text('MASTODON_CLIENT_ID'),
      MASTODON_REDIRECT_URI: text('MASTODON_REDIRECT_URI'),
      MASTODON_OAUTH_SCOPE: text('MASTODON_OAUTH_SCOPE', 'profile read:statuses'),
      PUBLIC_SEARCH: text('PUBLIC_SEARCH', 'true'),
      REGISTRATION_ENABLED: text('REGISTRATION_ENABLED', 'true'),
      SYNC_REBLOGS: text('SYNC_REBLOGS', 'false'),
      SYNC_REPLIES: text('SYNC_REPLIES', 'true'),
      SYNC_DAILY_WRITE_BUDGET: text('SYNC_DAILY_WRITE_BUDGET', '60000'),
      ACCESS_TEAM_DOMAIN: text('ACCESS_TEAM_DOMAIN'),
      ACCESS_AUD: text('ACCESS_AUD'),
      TURNSTILE_SECRET_KEY: bindings.secret(),
      SESSION_SECRET: bindings.secret(),
      WEBHOOK_SECRET: bindings.secret(),
      MASTODON_CLIENT_SECRET: bindings.secret(),
      BACKFILL_KEY: env.BACKFILL_KEY ? bindings.secret() : undefined,
    },
  },
})
