-- Separate personal student workspaces and practice records from hiring data.
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS organization_type VARCHAR(20) NOT NULL DEFAULT 'hiring';

CREATE TABLE IF NOT EXISTS student_practice_interviews (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  job_title VARCHAR(255) NOT NULL,
  job_description TEXT NOT NULL,
  transcript JSONB NOT NULL DEFAULT '[]'::jsonb,
  report JSONB,
  revision INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_student_practice_user ON student_practice_interviews (user_id, created_at DESC);
