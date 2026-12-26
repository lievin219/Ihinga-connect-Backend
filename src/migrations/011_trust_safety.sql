CREATE TABLE ratings (
  id UUID PRIMARY KEY,
  group_order_id UUID NOT NULL REFERENCES group_orders(id) ON DELETE CASCADE,
  rater_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  ratee_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  ratee_role TEXT NOT NULL CHECK (ratee_role IN ('farmer', 'buyer', 'driver')),
  score SMALLINT NOT NULL CHECK (score BETWEEN 1 AND 5),
  comment TEXT CHECK (comment IS NULL OR CHAR_LENGTH(comment) <= 500),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (group_order_id, rater_id, ratee_id),
  CHECK (rater_id <> ratee_id)
);

CREATE INDEX ratings_ratee_idx ON ratings (ratee_id, created_at DESC);

CREATE TABLE disputes (
  id UUID PRIMARY KEY,
  group_order_id UUID NOT NULL REFERENCES group_orders(id) ON DELETE CASCADE,
  opened_by UUID NOT NULL REFERENCES users(id),
  against_user_id UUID REFERENCES users(id),
  category TEXT NOT NULL CHECK (
    category IN ('quality', 'missing_quantity', 'damage', 'delay', 'loss', 'payment', 'other')
  ),
  description TEXT NOT NULL CHECK (CHAR_LENGTH(description) BETWEEN 10 AND 2000),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'under_review', 'resolved', 'rejected')),
  resolution_note TEXT CHECK (resolution_note IS NULL OR CHAR_LENGTH(resolution_note) <= 2000),
  refund_user_id UUID REFERENCES users(id),
  refund_amount_rwf NUMERIC(14, 2) CHECK (refund_amount_rwf IS NULL OR refund_amount_rwf > 0),
  resolved_by UUID REFERENCES users(id),
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX disputes_status_idx ON disputes (status, created_at);
CREATE INDEX disputes_order_idx ON disputes (group_order_id);
CREATE INDEX disputes_against_idx ON disputes (against_user_id);
