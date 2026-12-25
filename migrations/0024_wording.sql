-- The lender's own words for a few friendly messages, in English and Kiribati. Every save adds a version and none is ever changed,
-- so it is always possible to see what borrowers were told, and when. The highest version is in use. Which messages exist is
-- decided in apps/api/src/wording.ts.
CREATE TABLE wordings (
  version INTEGER PRIMARY KEY CHECK (version > 0),
  words_json TEXT NOT NULL CHECK (json_valid(words_json) AND length(words_json) <= 8192),
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL
);
CREATE TRIGGER wordings_immutable_u BEFORE UPDATE ON wordings BEGIN SELECT RAISE(ABORT, 'wording is immutable; save a new version'); END;
CREATE TRIGGER wordings_immutable_d BEFORE DELETE ON wordings BEGIN SELECT RAISE(ABORT, 'wording is immutable; save a new version'); END;
