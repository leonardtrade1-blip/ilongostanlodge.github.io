-- Hardening migration: inbound bridge replay protection & email audit log indexing

CREATE TABLE IF NOT EXISTS bridge_nonces (
  nonce TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_bridge_nonces_exp
  ON bridge_nonces(expires_at);

CREATE INDEX IF NOT EXISTS idx_email_alerts_created
  ON email_alerts_log(created_at DESC);
