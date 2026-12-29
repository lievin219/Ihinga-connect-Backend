-- "Text me when beans reach 800 RWF/kg": checked when an official market price is recorded
-- and, for falling prices, when a farmer lists the crop.
CREATE TABLE price_alerts (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  crop_name TEXT NOT NULL CHECK (CHAR_LENGTH(crop_name) BETWEEN 1 AND 100),
  district TEXT REFERENCES districts(name),
  direction TEXT NOT NULL CHECK (direction IN ('above', 'below')),
  target_price_per_kg_rwf NUMERIC(14, 2) NOT NULL CHECK (target_price_per_kg_rwf > 0),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  last_triggered_at TIMESTAMPTZ,
  last_triggered_price_rwf NUMERIC(14, 2),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX price_alerts_match_idx ON price_alerts (LOWER(crop_name)) WHERE is_active = TRUE;
CREATE INDEX price_alerts_user_idx ON price_alerts (user_id);
