-- 0011_booking_modes_and_membership.sql
-- Booking acceptance modes (free_for_all | members | paid), permanent 7-stay membership ledger,
-- and booking mode/payment/no-refund acknowledgement metadata.

INSERT OR IGNORE INTO site_settings(key, value_json, updated_by, updated_at) VALUES
  ('booking_mode', '{"mode":"free_for_all","branches":{"dodoma":null,"mbeya":null,"dar":null},"membershipThresholdDays":7,"paymentGatewayEnabled":false}', 'system', '2026-04-01T00:00:00Z');

ALTER TABLE bookings ADD COLUMN booking_mode TEXT NOT NULL DEFAULT 'free_for_all';
ALTER TABLE bookings ADD COLUMN payment_option TEXT NOT NULL DEFAULT 'unpaid';
ALTER TABLE bookings ADD COLUMN no_refund_ack INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS guest_completed_stays (
  booking_ref TEXT PRIMARY KEY,
  guest_uid TEXT,
  guest_email_hash TEXT,
  guest_phone_hash TEXT,
  hotel_id TEXT NOT NULL,
  nights INTEGER NOT NULL DEFAULT 1,
  check_in_date TEXT NOT NULL,
  check_out_date TEXT NOT NULL,
  completed_at TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'pms_checkout'
);

CREATE INDEX IF NOT EXISTS idx_gcs_uid ON guest_completed_stays(guest_uid);
CREATE INDEX IF NOT EXISTS idx_gcs_email_hash ON guest_completed_stays(guest_email_hash);
CREATE INDEX IF NOT EXISTS idx_gcs_phone_hash ON guest_completed_stays(guest_phone_hash);
