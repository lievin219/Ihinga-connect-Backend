-- Photos uploaded by users (listings, pest reports, fake product reports, pickup and delivery).
CREATE TABLE uploads (
  id UUID PRIMARY KEY,
  owner_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  file_name TEXT NOT NULL UNIQUE,
  content_type TEXT NOT NULL CHECK (content_type IN ('image/jpeg', 'image/png', 'image/webp')),
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX uploads_owner_idx ON uploads (owner_id, created_at DESC);

ALTER TABLE crop_listings ADD COLUMN photo_url TEXT CHECK (photo_url IS NULL OR CHAR_LENGTH(photo_url) <= 500);
ALTER TABLE pest_reports ADD COLUMN photo_url TEXT CHECK (photo_url IS NULL OR CHAR_LENGTH(photo_url) <= 500);
