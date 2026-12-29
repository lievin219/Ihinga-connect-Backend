-- Buyers talk to farmers about a listing inside the app. The farmer's phone number is only
-- shared after the buyer has paid for an order, so deals and payments stay in the app.
CREATE TABLE listing_inquiries (
  id UUID PRIMARY KEY,
  listing_id UUID NOT NULL REFERENCES crop_listings(id) ON DELETE CASCADE,
  buyer_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  farmer_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  last_message_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_author_id UUID REFERENCES users(id) ON DELETE SET NULL,
  buyer_read_at TIMESTAMPTZ,
  farmer_read_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (listing_id, buyer_id)
);

CREATE INDEX listing_inquiries_buyer_idx ON listing_inquiries (buyer_id, last_message_at DESC);
CREATE INDEX listing_inquiries_farmer_idx ON listing_inquiries (farmer_id, last_message_at DESC);

CREATE TABLE inquiry_messages (
  id UUID PRIMARY KEY,
  inquiry_id UUID NOT NULL REFERENCES listing_inquiries(id) ON DELETE CASCADE,
  author_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body TEXT NOT NULL CHECK (CHAR_LENGTH(body) BETWEEN 1 AND 1000),
  had_hidden_contact BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX inquiry_messages_inquiry_idx ON inquiry_messages (inquiry_id, created_at);
