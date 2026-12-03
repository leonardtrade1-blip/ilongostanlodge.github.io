-- Strictly-once atomic guest confirmation email ledger + audit lookup index

CREATE TABLE IF NOT EXISTS booking_guest_emails (
  booking_ref TEXT PRIMARY KEY,
  recipient TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'sending',
  provider TEXT NOT NULL DEFAULT 'pending',
  claimed_at TEXT NOT NULL,
  sent_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_booking_guest_emails_status
  ON booking_guest_emails(status, claimed_at);

CREATE INDEX IF NOT EXISTS idx_email_alerts_booking_dir
  ON email_alerts_log(booking_ref, direction, status);
