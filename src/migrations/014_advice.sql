-- What a farmer planted and when; drives timed tips and the season profile.
CREATE TABLE plantings (
  id UUID PRIMARY KEY,
  farmer_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  crop_name TEXT NOT NULL CHECK (CHAR_LENGTH(crop_name) BETWEEN 1 AND 100),
  planted_on DATE NOT NULL,
  area_hectares NUMERIC(8, 3) CHECK (area_hectares IS NULL OR area_hectares > 0),
  district TEXT REFERENCES districts(name),
  inputs_used TEXT CHECK (inputs_used IS NULL OR CHAR_LENGTH(inputs_used) <= 500),
  notes TEXT CHECK (notes IS NULL OR CHAR_LENGTH(notes) <= 1000),
  status TEXT NOT NULL DEFAULT 'growing' CHECK (status IN ('growing', 'harvested', 'failed')),
  harvested_on DATE,
  harvest_quantity_kg NUMERIC(14, 3) CHECK (harvest_quantity_kg IS NULL OR harvest_quantity_kg >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX plantings_farmer_idx ON plantings (farmer_id, planted_on DESC);
CREATE INDEX plantings_growing_idx ON plantings (planted_on) WHERE status = 'growing';

-- array_to_string is only STABLE, so generated columns need an IMMUTABLE wrapper.
CREATE FUNCTION immutable_words(words TEXT[]) RETURNS TEXT
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$ SELECT array_to_string(words, ' ') $$;

CREATE TABLE advice_articles (
  id UUID PRIMARY KEY,
  title TEXT NOT NULL CHECK (CHAR_LENGTH(title) BETWEEN 3 AND 200),
  body TEXT NOT NULL CHECK (CHAR_LENGTH(body) BETWEEN 10 AND 10000),
  crop TEXT CHECK (crop IS NULL OR CHAR_LENGTH(crop) <= 100),
  topic TEXT NOT NULL CHECK (
    topic IN ('planting', 'fertilizer', 'pests', 'disease', 'harvest', 'storage', 'marketing', 'other')
  ),
  language TEXT NOT NULL DEFAULT 'rw' CHECK (language IN ('rw', 'en')),
  keywords TEXT[] NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'archived')),
  author_id UUID REFERENCES users(id) ON DELETE SET NULL,
  reviewed_by UUID REFERENCES users(id) ON DELETE SET NULL,
  published_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  search_vector TSVECTOR GENERATED ALWAYS AS (
    setweight(to_tsvector('simple', COALESCE(title, '')), 'A')
    || setweight(to_tsvector('simple', immutable_words(keywords)), 'A')
    || setweight(to_tsvector('simple', COALESCE(crop, '')), 'B')
    || setweight(to_tsvector('simple', COALESCE(body, '')), 'C')
  ) STORED
);

CREATE INDEX advice_articles_search_idx ON advice_articles USING GIN (search_vector);
CREATE INDEX advice_articles_published_idx ON advice_articles (topic, crop) WHERE status = 'published';

-- Crop-calendar tips sent a number of days after planting.
CREATE TABLE crop_tips (
  id UUID PRIMARY KEY,
  crop_name TEXT NOT NULL CHECK (CHAR_LENGTH(crop_name) BETWEEN 1 AND 100),
  days_after_planting INTEGER NOT NULL CHECK (days_after_planting BETWEEN 0 AND 365),
  message_rw TEXT NOT NULL CHECK (CHAR_LENGTH(message_rw) BETWEEN 5 AND 300),
  message_en TEXT NOT NULL CHECK (CHAR_LENGTH(message_en) BETWEEN 5 AND 300),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX crop_tips_crop_idx ON crop_tips (LOWER(crop_name), days_after_planting) WHERE is_active = TRUE;

CREATE TABLE tip_deliveries (
  planting_id UUID NOT NULL REFERENCES plantings(id) ON DELETE CASCADE,
  tip_id UUID NOT NULL REFERENCES crop_tips(id) ON DELETE CASCADE,
  delivered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (planting_id, tip_id)
);

CREATE TABLE questions (
  id UUID PRIMARY KEY,
  farmer_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  crop_name TEXT CHECK (crop_name IS NULL OR CHAR_LENGTH(crop_name) <= 100),
  body TEXT NOT NULL CHECK (CHAR_LENGTH(body) BETWEEN 5 AND 2000),
  channel TEXT NOT NULL DEFAULT 'web' CHECK (channel IN ('web', 'sms', 'ussd', 'voice')),
  language TEXT NOT NULL DEFAULT 'rw' CHECK (language IN ('rw', 'en')),
  district TEXT REFERENCES districts(name),
  status TEXT NOT NULL DEFAULT 'escalated'
    CHECK (status IN ('suggested', 'escalated', 'answered', 'resolved', 'closed')),
  suggested_article_ids UUID[] NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  escalated_at TIMESTAMPTZ,
  answered_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX questions_farmer_idx ON questions (farmer_id, created_at DESC);
CREATE INDEX questions_queue_idx ON questions (escalated_at) WHERE status = 'escalated';

CREATE TABLE question_answers (
  id UUID PRIMARY KEY,
  question_id UUID NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
  author_id UUID NOT NULL REFERENCES users(id),
  body TEXT NOT NULL CHECK (CHAR_LENGTH(body) BETWEEN 2 AND 4000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX question_answers_question_idx ON question_answers (question_id, created_at);
