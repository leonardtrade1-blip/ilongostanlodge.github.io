CREATE TABLE IF NOT EXISTS site_settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_by TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS admin_roles (
  id TEXT PRIMARY KEY,
  username TEXT UNIQUE NOT NULL,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL,
  permissions_json TEXT NOT NULL,
  pin_hash TEXT NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1,
  last_login_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS admin_audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor TEXT NOT NULL,
  role TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT,
  detail_json TEXT,
  ip_address TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_admin_audit_created ON admin_audit_logs(created_at DESC);

INSERT OR IGNORE INTO site_settings(key, value_json, updated_by, updated_at) VALUES
('future_mode', '{"enabled":false,"branches":{"dodoma":false,"mbeya":false,"dar":false},"notice":"Advance reservations open — same-day bookings are paused; reservations are available starting tomorrow."}', 'system', '2026-12-08T00:00:00Z'),
('booking_controls', '{"maintenanceMode":false,"maintenanceMessage":"ILONGOSTAN LODGE is undergoing brief scheduled upgrades. For urgent reservations call Dodoma 0744 306 626, Mbeya 0767 306 626, or Dar 0759 306 656.","onlineBookingEnabled":true,"branchBookingEnabled":{"dodoma":true,"mbeya":true,"dar":true},"guestPortalEnabled":true,"expressPreCheckinEnabled":true,"emailDispatchEnabled":true}', 'system', '2026-12-08T00:00:00Z'),
('security_policy', '{"bookingRateLimitPerMin":15,"lookupRateLimitPerMin":25,"adminLoginRateLimitPerMin":12}', 'system', '2026-12-08T00:00:00Z'),
('admin_meta', '{"tokenVersion":1}', 'system', '2026-12-08T00:00:00Z');
