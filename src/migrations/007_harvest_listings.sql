ALTER TABLE crop_listings
  ADD COLUMN quality_grade TEXT CHECK (quality_grade IS NULL OR quality_grade IN ('A', 'B', 'C')),
  ADD COLUMN available_from DATE NOT NULL DEFAULT CURRENT_DATE,
  ADD COLUMN district TEXT REFERENCES districts(name),
  ADD COLUMN sector TEXT CHECK (sector IS NULL OR CHAR_LENGTH(sector) BETWEEN 1 AND 120),
  ADD COLUMN unit_weight_kg NUMERIC(10, 3) CHECK (unit_weight_kg IS NULL OR unit_weight_kg > 0),
  ADD COLUMN description TEXT CHECK (description IS NULL OR CHAR_LENGTH(description) <= 1000),
  ADD COLUMN is_perishable BOOLEAN NOT NULL DEFAULT FALSE;

-- Existing listings take the farmer's district when it is a known district name.
UPDATE crop_listings c
SET district = d.name
FROM users u
JOIN districts d ON LOWER(d.name) = LOWER(u.district)
WHERE u.id = c.farmer_id;

UPDATE crop_listings SET unit_weight_kg = 1 WHERE LOWER(unit) IN ('kg', 'kgs', 'kilogram', 'kilograms');

CREATE INDEX crop_listings_district_available_idx
ON crop_listings (district, available_from)
WHERE is_available = TRUE;

-- Prices observed at markets, recorded by government staff or administrators.
CREATE TABLE market_prices (
  id UUID PRIMARY KEY,
  crop_name TEXT NOT NULL CHECK (CHAR_LENGTH(crop_name) BETWEEN 1 AND 100),
  district TEXT NOT NULL REFERENCES districts(name),
  market_name TEXT CHECK (market_name IS NULL OR CHAR_LENGTH(market_name) BETWEEN 1 AND 120),
  price_per_kg_rwf NUMERIC(14, 2) NOT NULL CHECK (price_per_kg_rwf > 0),
  observed_on DATE NOT NULL,
  source TEXT CHECK (source IS NULL OR CHAR_LENGTH(source) <= 200),
  recorded_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX market_prices_crop_district_idx ON market_prices (LOWER(crop_name), district, observed_on DESC);

-- What buyers are looking for, so farmers can see nearby demand.
CREATE TABLE produce_requests (
  id UUID PRIMARY KEY,
  buyer_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  crop_name TEXT NOT NULL CHECK (CHAR_LENGTH(crop_name) BETWEEN 1 AND 100),
  quantity_kg NUMERIC(14, 3) NOT NULL CHECK (quantity_kg > 0),
  max_price_per_kg_rwf NUMERIC(14, 2) CHECK (max_price_per_kg_rwf IS NULL OR max_price_per_kg_rwf > 0),
  district TEXT NOT NULL REFERENCES districts(name),
  needed_by DATE,
  notes TEXT CHECK (notes IS NULL OR CHAR_LENGTH(notes) <= 500),
  is_open BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX produce_requests_open_idx ON produce_requests (LOWER(crop_name), district) WHERE is_open = TRUE;
