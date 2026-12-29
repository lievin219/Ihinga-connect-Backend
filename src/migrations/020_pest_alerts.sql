-- Farmers report pests and diseases they see; an agronomist confirms and the warning goes to
-- farmers growing the same crop in the district.
CREATE TABLE pest_reports (
  id UUID PRIMARY KEY,
  reporter_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  crop_name TEXT NOT NULL CHECK (CHAR_LENGTH(crop_name) BETWEEN 1 AND 100),
  kind TEXT NOT NULL CHECK (kind IN ('pest', 'disease', 'other')),
  description TEXT NOT NULL CHECK (CHAR_LENGTH(description) BETWEEN 5 AND 1000),
  district TEXT NOT NULL REFERENCES districts(name),
  sector TEXT CHECK (sector IS NULL OR CHAR_LENGTH(sector) <= 100),
  channel TEXT NOT NULL DEFAULT 'web' CHECK (channel IN ('web', 'sms')),
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'confirmed', 'dismissed')),
  alert_id UUID,
  review_note TEXT CHECK (review_note IS NULL OR CHAR_LENGTH(review_note) <= 500),
  reviewed_by UUID REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX pest_reports_queue_idx ON pest_reports (status, district, LOWER(crop_name), created_at DESC);
CREATE INDEX pest_reports_reporter_idx ON pest_reports (reporter_id, created_at DESC);

CREATE TABLE pest_alerts (
  id UUID PRIMARY KEY,
  crop_name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('pest', 'disease', 'other')),
  district TEXT NOT NULL REFERENCES districts(name),
  advice TEXT NOT NULL CHECK (CHAR_LENGTH(advice) BETWEEN 5 AND 300),
  confirmed_by UUID REFERENCES users(id) ON DELETE SET NULL,
  farmers_alerted INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX pest_alerts_district_idx ON pest_alerts (district, created_at DESC);

ALTER TABLE pest_reports ADD CONSTRAINT pest_reports_alert_fk FOREIGN KEY (alert_id) REFERENCES pest_alerts(id) ON DELETE SET NULL;
