-- How the lender presents the business: name, logo, colour, contact details and how to pay. Every save adds a version and none is
-- ever changed, so it is always possible to see what borrowers were told to pay into, and when. The highest version is in use.
CREATE TABLE business_logos (
  id TEXT PRIMARY KEY CHECK (length(id) = 64), -- SHA-256 of the image
  png_base64 TEXT NOT NULL CHECK (length(png_base64) BETWEEN 60 AND 204800),
  created_at TEXT NOT NULL
);
CREATE TRIGGER business_logos_immutable_u BEFORE UPDATE ON business_logos BEGIN SELECT RAISE(ABORT, 'logos are immutable'); END;
CREATE TRIGGER business_logos_immutable_d BEFORE DELETE ON business_logos BEGIN SELECT RAISE(ABORT, 'logos are immutable'); END;

CREATE TABLE business_profiles (
  version INTEGER PRIMARY KEY CHECK (version > 0),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 2 AND 40),
  colour TEXT NOT NULL CHECK (length(colour) = 7 AND substr(colour, 1, 1) = '#' AND substr(colour, 2) NOT GLOB '*[^0-9a-f]*'),
  logo_id TEXT REFERENCES business_logos(id),
  phone TEXT,
  address TEXT,
  hours TEXT,
  pay_how TEXT,
  pay_how_since TEXT, -- when the current payment instructions first appeared
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  CHECK ((pay_how IS NULL) = (pay_how_since IS NULL))
);
CREATE TRIGGER business_profiles_immutable_u BEFORE UPDATE ON business_profiles BEGIN SELECT RAISE(ABORT, 'business details are immutable; save a new version'); END;
CREATE TRIGGER business_profiles_immutable_d BEFORE DELETE ON business_profiles BEGIN SELECT RAISE(ABORT, 'business details are immutable; save a new version'); END;
