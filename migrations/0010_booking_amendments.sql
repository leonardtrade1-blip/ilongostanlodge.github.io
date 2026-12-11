-- In-place booking revisions, deposit tracking, structured amendment history,
-- and RFC 5322 Message-ID email threading ledger.

ALTER TABLE bookings ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;
ALTER TABLE bookings ADD COLUMN deposit_amount_tzs INTEGER NOT NULL DEFAULT 0;
ALTER TABLE bookings ADD COLUMN amendment_history_json TEXT;
ALTER TABLE bookings ADD COLUMN last_amended_at TEXT;

ALTER TABLE booking_guest_emails ADD COLUMN rfc_message_id TEXT;

CREATE TABLE IF NOT EXISTS booking_amendment_emails (
  booking_ref TEXT NOT NULL,
  revision INTEGER NOT NULL,
  recipient TEXT NOT NULL,
  rfc_message_id TEXT,
  status TEXT NOT NULL DEFAULT 'sending',
  provider TEXT NOT NULL DEFAULT 'pending',
  claimed_at TEXT NOT NULL,
  sent_at TEXT,
  PRIMARY KEY (booking_ref, revision)
);

CREATE INDEX IF NOT EXISTS idx_booking_amendment_emails_status
  ON booking_amendment_emails(status, claimed_at);
