ALTER TABLE usage_ledger
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'committed';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'usage_ledger_status_check'
  ) THEN
    ALTER TABLE usage_ledger
      ADD CONSTRAINT usage_ledger_status_check
      CHECK (status IN ('reserved', 'committed', 'released'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_usage_ledger_user_status_created
  ON usage_ledger (user_id, status, created_at DESC);

ALTER TABLE runs
  ADD COLUMN IF NOT EXISTS pending_edit_json JSONB;
