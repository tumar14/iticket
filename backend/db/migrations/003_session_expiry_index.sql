BEGIN;

CREATE INDEX sessions_expires_idx ON sessions (expires_at);

COMMIT;
