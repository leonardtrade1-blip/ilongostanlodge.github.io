-- Guest booking lifecycle & Google-account-owned history relay
-- D1 never stores permanent guest history. Terminal bookings are moved into a
-- short-lived relay that is purged as soon as the guest's own Google Drive vault
-- acknowledges receipt (or after 60 days at most).

ALTER TABLE bookings ADD COLUMN payment_state TEXT NOT NULL DEFAULT 'unpaid';
ALTER TABLE bookings ADD COLUMN cancel_source TEXT;
ALTER TABLE bookings ADD COLUMN cancel_note TEXT;
ALTER TABLE bookings ADD COLUMN checked_in_at TEXT;
ALTER TABLE bookings ADD COLUMN checked_out_at TEXT;

ALTER TABLE hotels ADD COLUMN unpaid_hold_until TEXT NOT NULL DEFAULT '21:00';
ALTER TABLE hotels ADD COLUMN check_out_time TEXT NOT NULL DEFAULT '10:00';

CREATE TABLE IF NOT EXISTS guest_history_relay (
  booking_ref TEXT PRIMARY KEY,
  guest_uid TEXT,
  guest_email_hash TEXT,
  final_phase TEXT NOT NULL,
  record_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_history_relay_uid ON guest_history_relay(guest_uid);
CREATE INDEX IF NOT EXISTS idx_history_relay_email ON guest_history_relay(guest_email_hash);
CREATE INDEX IF NOT EXISTS idx_history_relay_expires ON guest_history_relay(expires_at);
