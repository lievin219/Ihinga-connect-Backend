-- Official list of licensed input sellers, imported from the agriculture authority.
CREATE TABLE registered_sellers (
  license_number TEXT PRIMARY KEY,
  business_name TEXT NOT NULL CHECK (CHAR_LENGTH(business_name) BETWEEN 2 AND 160),
  district TEXT REFERENCES districts(name),
  valid_until DATE,
  source TEXT CHECK (source IS NULL OR CHAR_LENGTH(source) <= 200),
  imported_by UUID REFERENCES users(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX registered_sellers_name_idx ON registered_sellers (LOWER(business_name));

-- Authenticity codes printed on packaging (QR code or typed code).
CREATE TABLE product_codes (
  code TEXT PRIMARY KEY CHECK (code ~ '^[A-Z0-9-]{6,40}$'),
  product_id UUID NOT NULL REFERENCES input_products(id) ON DELETE CASCADE,
  batch_number TEXT NOT NULL CHECK (CHAR_LENGTH(batch_number) BETWEEN 1 AND 64),
  expires_on DATE,
  status TEXT NOT NULL DEFAULT 'valid' CHECK (status IN ('valid', 'recalled')),
  registered_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX product_codes_batch_idx ON product_codes (product_id, batch_number);

CREATE TABLE verification_checks (
  id UUID PRIMARY KEY,
  code TEXT NOT NULL,
  result TEXT NOT NULL CHECK (result IN ('genuine', 'recalled', 'expired', 'unknown')),
  product_id UUID REFERENCES input_products(id) ON DELETE SET NULL,
  checked_by UUID REFERENCES users(id) ON DELETE SET NULL,
  channel TEXT NOT NULL DEFAULT 'web' CHECK (channel IN ('web', 'ussd', 'sms')),
  district TEXT REFERENCES districts(name),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX verification_checks_created_idx ON verification_checks (created_at DESC);

CREATE TABLE counterfeit_reports (
  id UUID PRIMARY KEY,
  reporter_id UUID NOT NULL REFERENCES users(id),
  seller_user_id UUID REFERENCES users(id),
  seller_name TEXT CHECK (seller_name IS NULL OR CHAR_LENGTH(seller_name) <= 160),
  product_code TEXT CHECK (product_code IS NULL OR CHAR_LENGTH(product_code) <= 40),
  product_name TEXT CHECK (product_name IS NULL OR CHAR_LENGTH(product_name) <= 160),
  description TEXT NOT NULL CHECK (CHAR_LENGTH(description) BETWEEN 10 AND 2000),
  district TEXT NOT NULL REFERENCES districts(name),
  photo_url TEXT CHECK (photo_url IS NULL OR CHAR_LENGTH(photo_url) <= 500),
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'investigating', 'confirmed', 'dismissed')),
  resolution_note TEXT CHECK (resolution_note IS NULL OR CHAR_LENGTH(resolution_note) <= 2000),
  handled_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (seller_user_id IS NOT NULL OR seller_name IS NOT NULL OR product_code IS NOT NULL OR product_name IS NOT NULL)
);

CREATE INDEX counterfeit_reports_status_idx ON counterfeit_reports (status, district, created_at);
