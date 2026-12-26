-- Money paid in by users (mobile money collections). Funds stay in escrow until
-- payouts are created for the same purpose and reference.
CREATE TABLE payments (
  id UUID PRIMARY KEY,
  payer_id UUID NOT NULL REFERENCES users(id),
  amount_rwf NUMERIC(14, 2) NOT NULL CHECK (amount_rwf > 0),
  phone TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (CHAR_LENGTH(purpose) BETWEEN 1 AND 64),
  reference_id UUID NOT NULL,
  provider TEXT NOT NULL,
  provider_reference TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'succeeded', 'failed')),
  failure_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);

CREATE INDEX payments_reference_idx ON payments (purpose, reference_id);
CREATE INDEX payments_payer_idx ON payments (payer_id, created_at DESC);
CREATE INDEX payments_pending_idx ON payments (created_at) WHERE status = 'pending';
CREATE UNIQUE INDEX payments_provider_reference_unique ON payments (provider, provider_reference)
WHERE provider_reference IS NOT NULL;

-- Money paid out of escrow: sale proceeds to farmers, transport fees to drivers, refunds to buyers.
CREATE TABLE payouts (
  id UUID PRIMARY KEY,
  payee_id UUID NOT NULL REFERENCES users(id),
  amount_rwf NUMERIC(14, 2) NOT NULL CHECK (amount_rwf > 0),
  phone TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('sale_proceeds', 'transport_fee', 'refund')),
  purpose TEXT NOT NULL CHECK (CHAR_LENGTH(purpose) BETWEEN 1 AND 64),
  reference_id UUID NOT NULL,
  provider TEXT NOT NULL,
  provider_reference TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'succeeded', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  failure_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);

CREATE INDEX payouts_reference_idx ON payouts (purpose, reference_id);
CREATE INDEX payouts_payee_idx ON payouts (payee_id, created_at DESC);
CREATE INDEX payouts_pending_idx ON payouts (created_at) WHERE status = 'pending';
