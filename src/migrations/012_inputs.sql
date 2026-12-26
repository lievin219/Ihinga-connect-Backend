CREATE TABLE seller_profiles (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  business_name TEXT NOT NULL CHECK (CHAR_LENGTH(business_name) BETWEEN 2 AND 160),
  license_number TEXT NOT NULL CHECK (CHAR_LENGTH(license_number) BETWEEN 3 AND 64),
  district TEXT NOT NULL REFERENCES districts(name),
  sector TEXT CHECK (sector IS NULL OR CHAR_LENGTH(sector) BETWEEN 1 AND 120),
  address TEXT CHECK (address IS NULL OR CHAR_LENGTH(address) <= 300),
  verification_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (verification_status IN ('pending', 'approved', 'rejected', 'suspended')),
  verification_note TEXT,
  reviewed_by UUID REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX seller_profiles_license_unique ON seller_profiles (UPPER(license_number));
CREATE INDEX seller_profiles_district_idx ON seller_profiles (verification_status, district);

CREATE TABLE input_products (
  id UUID PRIMARY KEY,
  name TEXT NOT NULL CHECK (CHAR_LENGTH(name) BETWEEN 2 AND 160),
  category TEXT NOT NULL CHECK (category IN ('seed', 'fertilizer', 'pesticide', 'herbicide', 'other')),
  crop TEXT CHECK (crop IS NULL OR CHAR_LENGTH(crop) <= 100),
  manufacturer TEXT CHECK (manufacturer IS NULL OR CHAR_LENGTH(manufacturer) <= 160),
  unit TEXT NOT NULL CHECK (CHAR_LENGTH(unit) BETWEEN 1 AND 32),
  registration_number TEXT CHECK (registration_number IS NULL OR CHAR_LENGTH(registration_number) <= 64),
  description TEXT CHECK (description IS NULL OR CHAR_LENGTH(description) <= 1000),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX input_products_category_idx ON input_products (category, LOWER(name)) WHERE is_active = TRUE;

-- Official subsidized prices. A NULL district is the national price.
CREATE TABLE subsidized_prices (
  id UUID PRIMARY KEY,
  product_id UUID NOT NULL REFERENCES input_products(id) ON DELETE CASCADE,
  district TEXT REFERENCES districts(name),
  season TEXT NOT NULL CHECK (CHAR_LENGTH(season) BETWEEN 1 AND 32),
  price_rwf NUMERIC(14, 2) NOT NULL CHECK (price_rwf >= 0),
  valid_from DATE NOT NULL,
  valid_to DATE,
  source TEXT CHECK (source IS NULL OR CHAR_LENGTH(source) <= 200),
  recorded_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (valid_to IS NULL OR valid_to >= valid_from)
);

CREATE INDEX subsidized_prices_lookup_idx ON subsidized_prices (product_id, district, valid_from DESC);

CREATE TABLE seller_offers (
  id UUID PRIMARY KEY,
  seller_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  product_id UUID NOT NULL REFERENCES input_products(id) ON DELETE CASCADE,
  price_rwf NUMERIC(14, 2) NOT NULL CHECK (price_rwf > 0),
  stock_quantity NUMERIC(14, 3) NOT NULL CHECK (stock_quantity >= 0),
  bulk_min_quantity NUMERIC(14, 3) CHECK (bulk_min_quantity IS NULL OR bulk_min_quantity > 0),
  bulk_price_rwf NUMERIC(14, 2) CHECK (bulk_price_rwf IS NULL OR bulk_price_rwf > 0),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (seller_id, product_id),
  CHECK ((bulk_min_quantity IS NULL) = (bulk_price_rwf IS NULL))
);

-- Neighbours pooling an input purchase for a better price. Paid at collection for now.
CREATE TABLE input_group_orders (
  id UUID PRIMARY KEY,
  offer_id UUID NOT NULL REFERENCES seller_offers(id) ON DELETE RESTRICT,
  seller_id UUID NOT NULL REFERENCES users(id),
  product_id UUID NOT NULL REFERENCES input_products(id),
  created_by UUID NOT NULL REFERENCES users(id),
  district TEXT NOT NULL REFERENCES districts(name),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'confirmed', 'ready', 'fulfilled', 'cancelled')),
  closes_at TIMESTAMPTZ,
  unit_price_rwf NUMERIC(14, 2),
  cancel_reason TEXT,
  confirmed_at TIMESTAMPTZ,
  ready_at TIMESTAMPTZ,
  fulfilled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX input_group_orders_open_idx ON input_group_orders (district, created_at DESC) WHERE status = 'open';
CREATE INDEX input_group_orders_seller_idx ON input_group_orders (seller_id, created_at DESC);

CREATE TABLE input_group_order_members (
  id UUID PRIMARY KEY,
  order_id UUID NOT NULL REFERENCES input_group_orders(id) ON DELETE CASCADE,
  farmer_id UUID NOT NULL REFERENCES users(id),
  quantity NUMERIC(14, 3) NOT NULL CHECK (quantity > 0),
  status TEXT NOT NULL DEFAULT 'joined' CHECK (status IN ('joined', 'left', 'collected')),
  joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  collected_at TIMESTAMPTZ
);

CREATE UNIQUE INDEX input_group_order_members_active_unique
ON input_group_order_members (order_id, farmer_id) WHERE status IN ('joined', 'collected');
CREATE INDEX input_group_order_members_farmer_idx ON input_group_order_members (farmer_id, joined_at DESC);
