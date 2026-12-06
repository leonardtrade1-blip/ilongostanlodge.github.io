-- Checkout Master Folio snapshot & strictly-once post-checkout thank-you invoice email ledger

ALTER TABLE bookings ADD COLUMN folio_json TEXT;

CREATE TABLE IF NOT EXISTS booking_checkout_emails (
  booking_ref TEXT PRIMARY KEY,
  recipient TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'sending',
  provider TEXT NOT NULL DEFAULT 'pending',
  claimed_at TEXT NOT NULL,
  sent_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_booking_checkout_emails_status
  ON booking_checkout_emails(status, claimed_at);
