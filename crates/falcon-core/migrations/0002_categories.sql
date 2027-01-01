-- Groups people make for their customers, and the face of both.
CREATE TABLE categories (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  icon        TEXT,
  hue         TEXT,
  created_at  INTEGER NOT NULL
) STRICT;

ALTER TABLE customers ADD COLUMN icon TEXT;
ALTER TABLE customers ADD COLUMN hue TEXT;
-- Deleting a category leaves its customers where they are, without one.
ALTER TABLE customers ADD COLUMN category_id TEXT REFERENCES categories(id) ON DELETE SET NULL;
CREATE INDEX customers_by_category ON customers(category_id);
