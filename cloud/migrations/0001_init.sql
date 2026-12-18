-- agent-ws cloud, schema v1. Times are epoch milliseconds.
-- No column holds a raw password, API key or provider credential:
-- passwords are PBKDF2 hashes, session and device keys are SHA-256 hashes,
-- provider credentials are referenced by Worker secret name (secret_ref).

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  pw_hash TEXT NOT NULL,
  pw_salt TEXT NOT NULL,
  pw_iter INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

-- Sign-in attempts per key ("email:<addr>" or "ip:<addr>") in a 15-minute window.
CREATE TABLE login_attempts (
  key TEXT PRIMARY KEY,
  failures INTEGER NOT NULL,
  window_start INTEGER NOT NULL
);

CREATE TABLE devices (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  key_prefix TEXT NOT NULL,
  scopes TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked_at INTEGER
);

CREATE TABLE accounts (
  id TEXT PRIMARY KEY,
  provider_id TEXT NOT NULL,
  name TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 100,
  enabled INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'unverified',
  status_detail TEXT NOT NULL DEFAULT '',
  secret_ref TEXT,
  config TEXT NOT NULL DEFAULT '{}',
  max_concurrency INTEGER NOT NULL DEFAULT 1,
  daily_job_limit INTEGER,
  cost_cap_cents INTEGER,
  spent_cents INTEGER,
  balance_cents INTEGER,
  repo_allowlist TEXT NOT NULL DEFAULT '[]',
  verified_at INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE (provider_id, name)
);

CREATE TABLE workspaces (
  id TEXT PRIMARY KEY,
  repo TEXT NOT NULL,
  name TEXT NOT NULL,
  device_id TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (repo, name, device_id)
);

CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  device_id TEXT,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  provider_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  command TEXT NOT NULL,
  state TEXT NOT NULL,
  runner TEXT NOT NULL,
  exit_code INTEGER,
  output_tail TEXT NOT NULL DEFAULT '',
  error TEXT,
  cost_cents INTEGER,
  created_at INTEGER NOT NULL,
  finished_at INTEGER
);

-- A reservation of one concurrency slot on an account. Taken with one
-- conditional INSERT so concurrent requests cannot overbook.
CREATE TABLE resources (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  task_id TEXT NOT NULL,
  state TEXT NOT NULL,
  external_id TEXT,
  lease_expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  released_at INTEGER
);

CREATE INDEX resources_active ON resources (account_id, state, lease_expires_at);
CREATE INDEX resources_created ON resources (account_id, created_at);
CREATE INDEX tasks_created ON tasks (created_at);
