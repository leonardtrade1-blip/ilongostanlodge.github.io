-- Ilongostan Lodge Cloudflare D1 Schema
-- Guardrail #1: All availability queries MUST use composite SQL indexes to stay well below 5M reads/day.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS hotels (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  city TEXT NOT NULL,
  address TEXT NOT NULL,
  phone TEXT NOT NULL,
  whatsapp TEXT NOT NULL,
  email TEXT NOT NULL,
  tagline TEXT NOT NULL,
  description TEXT NOT NULL,
  map_embed_url TEXT NOT NULL,
  hero_image TEXT NOT NULL,
  room_count INTEGER NOT NULL DEFAULT 0,
  min_price_tzs INTEGER NOT NULL DEFAULT 0,
  max_price_tzs INTEGER NOT NULL DEFAULT 0,
  badge_label TEXT NOT NULL DEFAULT 'Now Open',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS room_types (
  id TEXT PRIMARY KEY,
  hotel_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  category_label TEXT NOT NULL,
  description TEXT NOT NULL,
  price_tzs INTEGER NOT NULL,
  max_guests INTEGER NOT NULL DEFAULT 2,
  youtube_id TEXT,
  features_json TEXT NOT NULL,
  photos_json TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (hotel_id) REFERENCES hotels(id) ON DELETE CASCADE,
  UNIQUE(hotel_id, slug)
);

CREATE TABLE IF NOT EXISTS rooms (
  id TEXT PRIMARY KEY,
  hotel_id TEXT NOT NULL,
  room_type_id TEXT NOT NULL,
  name TEXT NOT NULL,
  floor TEXT NOT NULL DEFAULT '',
  price_tzs INTEGER NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1,
  is_ooo INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (hotel_id) REFERENCES hotels(id) ON DELETE CASCADE,
  FOREIGN KEY (room_type_id) REFERENCES room_types(id) ON DELETE CASCADE
);

-- Guardrail #1 index on rooms
CREATE INDEX IF NOT EXISTS idx_rooms_hotel_type
  ON rooms(hotel_id, room_type_id, is_active, is_ooo);

CREATE TABLE IF NOT EXISTS availability_calendar (
  hotel_id TEXT NOT NULL,
  room_type_id TEXT NOT NULL,
  room_id TEXT NOT NULL,
  date TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'booked',
  source_kind TEXT NOT NULL DEFAULT 'pms_sync',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (hotel_id, room_id, date),
  FOREIGN KEY (hotel_id) REFERENCES hotels(id) ON DELETE CASCADE,
  FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE
);

-- Guardrail #1 mandatory composite indexes for D1 date-range availability queries
CREATE INDEX IF NOT EXISTS idx_avail_hotel_type_date
  ON availability_calendar(hotel_id, room_type_id, date, status);

CREATE INDEX IF NOT EXISTS idx_avail_hotel_date
  ON availability_calendar(hotel_id, date, status);

CREATE TABLE IF NOT EXISTS bookings (
  id TEXT PRIMARY KEY,
  booking_ref TEXT NOT NULL UNIQUE,
  idempotency_key TEXT NOT NULL UNIQUE,
  hotel_id TEXT NOT NULL,
  room_type_id TEXT NOT NULL,
  room_id TEXT NOT NULL,
  room_name TEXT NOT NULL,
  guest_uid TEXT,
  guest_name TEXT NOT NULL,
  guest_phone TEXT NOT NULL,
  guest_email TEXT,
  guests_count INTEGER NOT NULL DEFAULT 1,
  check_in_date TEXT NOT NULL,
  check_out_date TEXT NOT NULL,
  nights INTEGER NOT NULL,
  price_per_night_tzs INTEGER NOT NULL,
  total_tzs INTEGER NOT NULL,
  expected_arrival_time TEXT,
  special_requests TEXT,
  status TEXT NOT NULL DEFAULT 'confirmed_unpaid',
  pms_booking_id TEXT,
  pms_sync_status TEXT NOT NULL DEFAULT 'LOCKED',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  cancelled_at TEXT,
  FOREIGN KEY (hotel_id) REFERENCES hotels(id)
);

CREATE INDEX IF NOT EXISTS idx_bookings_hotel_checkin
  ON bookings(hotel_id, check_in_date, status);

CREATE INDEX IF NOT EXISTS idx_bookings_guest_uid
  ON bookings(guest_uid, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_bookings_email
  ON bookings(guest_email, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_bookings_phone
  ON bookings(guest_phone, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_bookings_pms_id
  ON bookings(pms_booking_id);

CREATE TABLE IF NOT EXISTS guest_accounts (
  uid TEXT PRIMARY KEY,
  auth_provider TEXT NOT NULL DEFAULT 'edge_password',
  email TEXT UNIQUE,
  phone TEXT,
  display_name TEXT NOT NULL,
  password_hash TEXT,
  password_salt TEXT,
  created_at TEXT NOT NULL,
  last_login_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sync_retry_queue (
  id TEXT PRIMARY KEY,
  job_type TEXT NOT NULL,
  hotel_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 8,
  next_retry_at INTEGER NOT NULL,
  last_error TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_retry_due
  ON sync_retry_queue(status, next_retry_at);

CREATE TABLE IF NOT EXISTS sync_state (
  hotel_id TEXT PRIMARY KEY,
  pms_epoch INTEGER NOT NULL DEFAULT 0,
  pms_seq INTEGER NOT NULL DEFAULT 0,
  business_day TEXT,
  last_synced_at TEXT,
  last_status TEXT NOT NULL DEFAULT 'never',
  last_error TEXT
);

CREATE TABLE IF NOT EXISTS email_alerts_log (
  id TEXT PRIMARY KEY,
  direction TEXT NOT NULL,
  recipient TEXT NOT NULL,
  sender TEXT NOT NULL,
  subject TEXT NOT NULL,
  booking_ref TEXT,
  provider TEXT NOT NULL,
  status TEXT NOT NULL,
  detail TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_rate_limits_window
  ON rate_limits(window_start);
