ALTER TABLE users DROP CONSTRAINT users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (
  role IN ('farmer', 'customer', 'driver', 'input_seller', 'agronomist', 'government_agent', 'government', 'admin')
);

-- Farmers who join over USSD or SMS often have no email address.
ALTER TABLE users ALTER COLUMN email DROP NOT NULL;

ALTER TABLE users
  ADD COLUMN sector TEXT CHECK (sector IS NULL OR CHAR_LENGTH(sector) BETWEEN 1 AND 120),
  ADD COLUMN preferred_language TEXT NOT NULL DEFAULT 'rw' CHECK (preferred_language IN ('rw', 'en')),
  ADD COLUMN privacy_consent_at TIMESTAMPTZ;

CREATE INDEX users_role_district_idx ON users (role, district) WHERE is_active = TRUE;
