CREATE TABLE driver_profiles (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  national_id TEXT NOT NULL CHECK (CHAR_LENGTH(national_id) BETWEEN 5 AND 32),
  license_number TEXT NOT NULL CHECK (CHAR_LENGTH(license_number) BETWEEN 3 AND 32),
  license_expires_on DATE NOT NULL,
  vehicle_plate TEXT NOT NULL CHECK (CHAR_LENGTH(vehicle_plate) BETWEEN 3 AND 16),
  vehicle_type TEXT NOT NULL CHECK (vehicle_type IN ('motorcycle', 'pickup', 'van', 'truck')),
  capacity_kg NUMERIC(10, 1) NOT NULL CHECK (capacity_kg > 0),
  is_covered BOOLEAN NOT NULL DEFAULT FALSE,
  is_refrigerated BOOLEAN NOT NULL DEFAULT FALSE,
  insurance_policy_number TEXT NOT NULL CHECK (CHAR_LENGTH(insurance_policy_number) BETWEEN 3 AND 64),
  insurance_expires_on DATE NOT NULL,
  transport_permit_number TEXT CHECK (transport_permit_number IS NULL OR CHAR_LENGTH(transport_permit_number) <= 64),
  home_district TEXT NOT NULL REFERENCES districts(name),
  verification_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (verification_status IN ('pending', 'approved', 'rejected', 'suspended')),
  verification_note TEXT,
  reviewed_by UUID REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX driver_profiles_plate_unique ON driver_profiles (UPPER(vehicle_plate));
CREATE INDEX driver_profiles_status_idx ON driver_profiles (verification_status, home_district);

CREATE TABLE transport_jobs (
  id UUID PRIMARY KEY,
  group_order_id UUID NOT NULL UNIQUE REFERENCES group_orders(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'assigned', 'picked_up', 'delivered', 'cancelled')),
  pickup_district TEXT NOT NULL REFERENCES districts(name),
  pickup_sector TEXT,
  hub_id UUID NOT NULL REFERENCES delivery_hubs(id),
  scheduled_date DATE NOT NULL,
  weight_kg NUMERIC(14, 3) NOT NULL CHECK (weight_kg > 0),
  distance_km NUMERIC(8, 1) NOT NULL,
  fee_rwf NUMERIC(14, 2) NOT NULL CHECK (fee_rwf >= 0),
  requires_covered BOOLEAN NOT NULL DEFAULT FALSE,
  driver_id UUID REFERENCES users(id),
  pickup_code CHAR(6) NOT NULL,
  pickup_code_attempts INTEGER NOT NULL DEFAULT 0,
  delivery_code_attempts INTEGER NOT NULL DEFAULT 0,
  pickup_photo_url TEXT,
  delivery_photo_url TEXT,
  assigned_at TIMESTAMPTZ,
  picked_up_at TIMESTAMPTZ,
  delivered_at TIMESTAMPTZ,
  cancelled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX transport_jobs_open_idx ON transport_jobs (scheduled_date, pickup_district) WHERE status = 'open';
CREATE INDEX transport_jobs_driver_idx ON transport_jobs (driver_id, status);
