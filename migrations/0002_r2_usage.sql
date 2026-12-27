-- R2 operations per UTC day, so the site can stop before anything costs money.
CREATE TABLE r2_usage (
  day TEXT PRIMARY KEY,
  writes INTEGER NOT NULL,
  reads INTEGER NOT NULL
);
