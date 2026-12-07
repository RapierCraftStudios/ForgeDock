CREATE TABLE hands_tasks (
  id BIGSERIAL PRIMARY KEY,
  mode TEXT NOT NULL,
  execution TEXT NOT NULL DEFAULT 'remote'
);
ALTER TABLE hands_tasks ADD CONSTRAINT hands_tasks_execution_check CHECK (execution IN ('remote','local'));
