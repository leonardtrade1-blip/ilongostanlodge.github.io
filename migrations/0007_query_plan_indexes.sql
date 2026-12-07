-- Query-plan indexes eliminating full table scans in guest email lookup & 5-minute cron pruning

CREATE INDEX IF NOT EXISTS idx_bookings_lower_email
  ON bookings(LOWER(guest_email), created_at DESC);

CREATE INDEX IF NOT EXISTS idx_bookings_status_updated
  ON bookings(status, updated_at);

CREATE INDEX IF NOT EXISTS idx_bookings_checkout
  ON bookings(check_out_date);
