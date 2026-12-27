CREATE TABLE requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  notes TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('requested', 'ready', 'changes_requested', 'approved')),
  last_event TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE versions (
  id TEXT PRIMARY KEY,
  request_id INTEGER NOT NULL REFERENCES requests (id),
  number INTEGER NOT NULL,
  note TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (request_id, number)
);

-- An upload starts with no request_id. It is attached when a request or version uses it:
--   request_id only              reference
--   request_id + version_id      part of a version
--   request_id + still_of        still frame of a reference video
CREATE TABLE media (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('video', 'photo')),
  type TEXT NOT NULL,
  size INTEGER NOT NULL,
  request_id INTEGER REFERENCES requests (id),
  version_id TEXT REFERENCES versions (id),
  still_of TEXT REFERENCES media (id),
  still_time REAL,
  position INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX media_request ON media (request_id, position);
CREATE INDEX media_unused ON media (created_at) WHERE request_id IS NULL;

CREATE TABLE comments (
  id TEXT PRIMARY KEY,
  request_id INTEGER NOT NULL REFERENCES requests (id),
  version_id TEXT NOT NULL REFERENCES versions (id),
  author TEXT NOT NULL CHECK (author IN ('reviewer', 'agent')),
  text TEXT NOT NULL,
  media_id TEXT REFERENCES media (id),
  time REAL,
  created_at TEXT NOT NULL
);
CREATE INDEX comments_request ON comments (request_id, created_at);

CREATE TABLE login_failures (
  ip TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  locked_until INTEGER NOT NULL,
  last_at INTEGER NOT NULL
);
