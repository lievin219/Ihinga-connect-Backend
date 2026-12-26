-- Reserving stock can bring a listing to zero; a sold-out listing is marked unavailable.
ALTER TABLE crop_listings DROP CONSTRAINT crop_listings_quantity_available_check;
ALTER TABLE crop_listings ADD CONSTRAINT crop_listings_quantity_available_check CHECK (quantity_available >= 0);

-- Collection points close to groups of buyers.
CREATE TABLE delivery_hubs (
  id UUID PRIMARY KEY,
  name TEXT NOT NULL CHECK (CHAR_LENGTH(name) BETWEEN 1 AND 120),
  district TEXT NOT NULL REFERENCES districts(name),
  sector TEXT CHECK (sector IS NULL OR CHAR_LENGTH(sector) BETWEEN 1 AND 120),
  address TEXT CHECK (address IS NULL OR CHAR_LENGTH(address) <= 300),
  latitude NUMERIC(8, 5),
  longitude NUMERIC(8, 5),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK ((latitude IS NULL) = (longitude IS NULL))
);

CREATE TABLE group_orders (
  id UUID PRIMARY KEY,
  listing_id UUID NOT NULL REFERENCES crop_listings(id) ON DELETE RESTRICT,
  farmer_id UUID NOT NULL REFERENCES users(id),
  created_by UUID NOT NULL REFERENCES users(id),
  hub_id UUID NOT NULL REFERENCES delivery_hubs(id),
  crop_name TEXT NOT NULL,
  unit TEXT NOT NULL,
  unit_weight_kg NUMERIC(10, 3) NOT NULL CHECK (unit_weight_kg > 0),
  price_per_unit_rwf NUMERIC(14, 2) NOT NULL CHECK (price_per_unit_rwf > 0),
  status TEXT NOT NULL DEFAULT 'open' CHECK (
    status IN ('open', 'awaiting_payment', 'ready_for_pickup', 'in_transit', 'delivered', 'cancelled')
  ),
  closes_at TIMESTAMPTZ,
  distance_km NUMERIC(8, 1),
  transport_cost_rwf NUMERIC(14, 2),
  payment_due_at TIMESTAMPTZ,
  delivery_code CHAR(6),
  cancel_reason TEXT,
  confirmed_at TIMESTAMPTZ,
  ready_at TIMESTAMPTZ,
  delivered_at TIMESTAMPTZ,
  cancelled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX group_orders_status_idx ON group_orders (status, created_at DESC);
CREATE INDEX group_orders_farmer_idx ON group_orders (farmer_id, created_at DESC);
CREATE INDEX group_orders_listing_idx ON group_orders (listing_id);

CREATE TABLE group_order_participants (
  id UUID PRIMARY KEY,
  group_order_id UUID NOT NULL REFERENCES group_orders(id) ON DELETE CASCADE,
  buyer_id UUID NOT NULL REFERENCES users(id),
  quantity NUMERIC(14, 3) NOT NULL CHECK (quantity > 0),
  goods_amount_rwf NUMERIC(14, 2) NOT NULL CHECK (goods_amount_rwf >= 0),
  transport_share_rwf NUMERIC(14, 2),
  status TEXT NOT NULL DEFAULT 'joined' CHECK (status IN ('joined', 'paid', 'left', 'refunded')),
  payment_id UUID REFERENCES payments(id),
  joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  paid_at TIMESTAMPTZ
);

CREATE UNIQUE INDEX group_order_participants_active_unique
ON group_order_participants (group_order_id, buyer_id)
WHERE status IN ('joined', 'paid');
CREATE INDEX group_order_participants_buyer_idx ON group_order_participants (buyer_id, joined_at DESC);
