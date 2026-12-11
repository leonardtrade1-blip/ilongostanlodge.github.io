-- Ephemeral same-day staging buffer for the Daily Archive Vault.
-- Collects ended bookings (completed, cancelled, expired) atomically as they are wiped
-- from live `bookings`, then flushes & clears into Cloudflare KV (`ARCHIVE_KV`) at 23:59 EAT.

CREATE TABLE IF NOT EXISTS archive_day_buffer (
  log_date TEXT NOT NULL,
  booking_ref TEXT NOT NULL,
  record_type TEXT NOT NULL,
  hotel_id TEXT NOT NULL,
  hotel_slug TEXT NOT NULL,
  record_json TEXT NOT NULL,
  staged_at TEXT NOT NULL,
  PRIMARY KEY (log_date, booking_ref)
);

CREATE INDEX IF NOT EXISTS idx_archive_buffer_date_type
  ON archive_day_buffer(log_date, record_type, staged_at DESC);

CREATE INDEX IF NOT EXISTS idx_archive_buffer_ref
  ON archive_day_buffer(booking_ref);

CREATE INDEX IF NOT EXISTS idx_retry_created
  ON sync_retry_queue(created_at DESC);
