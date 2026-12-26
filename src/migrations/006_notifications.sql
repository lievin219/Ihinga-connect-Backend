CREATE TABLE notifications (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK (CHAR_LENGTH(type) BETWEEN 1 AND 64),
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  read_at TIMESTAMPTZ,
  sms_status TEXT NOT NULL DEFAULT 'not_requested'
    CHECK (sms_status IN ('not_requested', 'queued', 'sent', 'failed')),
  sms_attempts INTEGER NOT NULL DEFAULT 0,
  sms_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX notifications_user_created_idx ON notifications (user_id, created_at DESC);
CREATE INDEX notifications_sms_queue_idx ON notifications (created_at) WHERE sms_status = 'queued';
