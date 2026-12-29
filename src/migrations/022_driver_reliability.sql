-- Drivers who miss a pickup day, or withdraw on it, so the job can go to a backup driver
-- and admins can see who is unreliable.
CREATE TABLE driver_no_shows (
  id UUID PRIMARY KEY,
  job_id UUID NOT NULL REFERENCES transport_jobs(id) ON DELETE CASCADE,
  driver_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('no_show', 'late_withdrawal')),
  scheduled_date DATE NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX driver_no_shows_driver_idx ON driver_no_shows (driver_id, created_at DESC);
