-- Console role assignments (managed by ops admins in the console) and the users-seen list.
CREATE TABLE IF NOT EXISTS user_roles (
  email      TEXT PRIMARY KEY CHECK (email = lower(email)),
  role       TEXT NOT NULL CHECK (role IN ('salesperson','manager','ops_admin')),
  updated_by TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS users_seen (
  email        TEXT PRIMARY KEY CHECK (email = lower(email)),
  name         TEXT NOT NULL,
  last_seen_at TIMESTAMPTZ NOT NULL
);
