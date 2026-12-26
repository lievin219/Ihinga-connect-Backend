CREATE TABLE cooperatives (
  id UUID PRIMARY KEY,
  name TEXT NOT NULL CHECK (CHAR_LENGTH(name) BETWEEN 2 AND 160),
  district TEXT NOT NULL REFERENCES districts(name),
  registration_number TEXT CHECK (registration_number IS NULL OR CHAR_LENGTH(registration_number) <= 64),
  description TEXT CHECK (description IS NULL OR CHAR_LENGTH(description) <= 1000),
  is_verified BOOLEAN NOT NULL DEFAULT FALSE,
  created_by UUID NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX cooperatives_name_district_unique ON cooperatives (LOWER(name), district);

CREATE TABLE cooperative_members (
  cooperative_id UUID NOT NULL REFERENCES cooperatives(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('manager', 'member')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'removed', 'left')),
  joined_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (cooperative_id, user_id)
);

CREATE INDEX cooperative_members_user_idx ON cooperative_members (user_id) WHERE status = 'active';

-- A shared sale listing belongs to a cooperative and combines several members' harvests.
ALTER TABLE crop_listings ADD COLUMN cooperative_id UUID REFERENCES cooperatives(id);

CREATE TABLE listing_contributions (
  listing_id UUID NOT NULL REFERENCES crop_listings(id) ON DELETE CASCADE,
  farmer_id UUID NOT NULL REFERENCES users(id),
  quantity NUMERIC(14, 3) NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (listing_id, farmer_id)
);

-- Messages inside an automatically formed group: a group order, an input group order or a cooperative.
CREATE TABLE group_messages (
  id UUID PRIMARY KEY,
  context_type TEXT NOT NULL CHECK (context_type IN ('group_order', 'input_group_order', 'cooperative')),
  context_id UUID NOT NULL,
  author_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body TEXT NOT NULL CHECK (CHAR_LENGTH(body) BETWEEN 1 AND 1000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX group_messages_context_idx ON group_messages (context_type, context_id, created_at DESC);
