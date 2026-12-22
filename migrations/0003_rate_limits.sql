-- 0003_rate_limits.sql: fixed-window counters for auth throttling (per identifier / IP / purpose). No seed data.
CREATE TABLE rate_limits (
  key TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL DEFAULT 0 CHECK (count >= 0),
  PRIMARY KEY (key, window_start)
);
