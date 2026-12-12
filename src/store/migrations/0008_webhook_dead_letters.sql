-- 0008_webhook_dead_letters: persisted webhook dead letters (v0.58.0).
--
-- A webhook delivery that exhausts its retries is stored here instead of
-- vanishing, so an operator can replay it once the endpoint recovers
-- (POST /v1/webhooks/dead-letters/:id/replay). The payload is the exact
-- event body as first sent (public intent facts only, never a secret —
-- a replay is signed with the endpoint's current secret). A letter is
-- pending until a replay lands and sets resolved_at_ms; resolved rows
-- stay for operator confirmation. attempts accumulates across the
-- original delivery and every replay.
CREATE TABLE IF NOT EXISTS webhook_dead_letters (
  id TEXT PRIMARY KEY,
  event TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  payload JSONB NOT NULL,
  attempts INTEGER NOT NULL,
  last_error TEXT NOT NULL,
  created_at_ms BIGINT NOT NULL,
  updated_at_ms BIGINT NOT NULL,
  replay_count INTEGER NOT NULL DEFAULT 0,
  last_replay_at_ms BIGINT,
  resolved_at_ms BIGINT
);

CREATE INDEX IF NOT EXISTS webhook_dead_letters_pending
  ON webhook_dead_letters (created_at_ms)
  WHERE resolved_at_ms IS NULL;
