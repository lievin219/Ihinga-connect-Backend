-- Listings hidden by moderators keep a reason so the farmer can be told why.
ALTER TABLE crop_listings
  ADD COLUMN moderation_note TEXT CHECK (moderation_note IS NULL OR CHAR_LENGTH(moderation_note) <= 500),
  ADD COLUMN moderated_by UUID REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN moderated_at TIMESTAMPTZ;

-- Record of sensitive administrator actions.
CREATE TABLE admin_actions (
  id UUID PRIMARY KEY,
  admin_id UUID NOT NULL REFERENCES users(id),
  action TEXT NOT NULL CHECK (CHAR_LENGTH(action) BETWEEN 1 AND 64),
  target_type TEXT NOT NULL,
  target_id UUID NOT NULL,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX admin_actions_target_idx ON admin_actions (target_type, target_id, created_at DESC);
