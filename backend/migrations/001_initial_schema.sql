CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'evaluator' CHECK (role IN ('evaluator', 'admin')),
  daily_live_limit INTEGER NOT NULL DEFAULT 15 CHECK (daily_live_limit >= 0),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS sessions (
  id UUID PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions (user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions (expires_at);

CREATE TABLE IF NOT EXISTS conversations (
  id UUID PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  mode TEXT NOT NULL DEFAULT 'live' CHECK (mode IN ('live', 'demo')),
  provider TEXT NOT NULL DEFAULT 'auto' CHECK (provider IN ('auto', 'cloudflare', 'fal')),
  fal_conversation_id TEXT,
  title TEXT NOT NULL,
  category_hint TEXT NOT NULL DEFAULT 'general' CHECK (category_hint IN ('image', 'video', 'general')),
  active_response_id TEXT,
  last_message_preview TEXT,
  message_count INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_conversations_user_updated
  ON conversations (user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  seq BIGSERIAL NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  text TEXT NOT NULL,
  aspect_ratio TEXT,
  attachments_json JSONB,
  response_id TEXT,
  snapshot_json JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_messages_conversation_seq
  ON messages (conversation_id, seq ASC);
CREATE INDEX IF NOT EXISTS idx_messages_user_id
  ON messages (user_id);
CREATE INDEX IF NOT EXISTS idx_messages_response_id
  ON messages (response_id)
  WHERE response_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS runs (
  response_id TEXT PRIMARY KEY,
  conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('fal', 'cloudflare', 'demo')),
  model_id TEXT,
  status TEXT NOT NULL,
  phase TEXT,
  error_code TEXT,
  error_message TEXT,
  assistant_message_id TEXT,
  snapshot_json JSONB NOT NULL,
  is_terminal BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_runs_conversation_id ON runs (conversation_id);
CREATE INDEX IF NOT EXISTS idx_runs_user_terminal ON runs (user_id, is_terminal, updated_at DESC);

CREATE TABLE IF NOT EXISTS media_uploads (
  id TEXT PRIMARY KEY,
  conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  media_type TEXT NOT NULL CHECK (media_type IN ('image', 'video')),
  mime_type TEXT NOT NULL,
  filename TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
  content_bytes BYTEA NOT NULL,
  preview_url TEXT NOT NULL,
  fal_storage_url TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_media_uploads_conv_user_created
  ON media_uploads (conversation_id, user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_media_uploads_user_id ON media_uploads (user_id);

CREATE TABLE IF NOT EXISTS artifacts (
  conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  media_type TEXT,
  produced_by TEXT,
  is_demo_sample BOOLEAN NOT NULL DEFAULT FALSE,
  is_demo_placeholder BOOLEAN NOT NULL DEFAULT FALSE,
  demo_category TEXT,
  demo_asset_key TEXT,
  artifact_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (conversation_id, id)
);

CREATE INDEX IF NOT EXISTS idx_artifacts_user_id ON artifacts (user_id);

CREATE TABLE IF NOT EXISTS generated_assets (
  conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  artifact_id TEXT NOT NULL,
  file_index INTEGER NOT NULL CHECK (file_index >= 0),
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
  content_bytes BYTEA NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (conversation_id, artifact_id, file_index)
);

CREATE INDEX IF NOT EXISTS idx_generated_assets_user_created
  ON generated_assets (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS usage_ledger (
  id UUID PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  conversation_id UUID REFERENCES conversations(id) ON DELETE SET NULL,
  response_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('fal', 'cloudflare')),
  model_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_usage_ledger_user_created
  ON usage_ledger (user_id, created_at DESC);
