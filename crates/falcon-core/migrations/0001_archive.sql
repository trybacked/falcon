CREATE TABLE customers (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  created_at  INTEGER NOT NULL
) STRICT;

CREATE TABLE skills (
  id                  TEXT PRIMARY KEY,
  customer_id         TEXT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  name                TEXT NOT NULL,
  draft               TEXT NOT NULL,
  draft_revision      INTEGER NOT NULL DEFAULT 1,
  latest_version      INTEGER NOT NULL DEFAULT 0,
  published_revision  INTEGER,
  archived_at         INTEGER,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL
) STRICT;
CREATE INDEX skills_by_customer ON skills(customer_id, updated_at DESC);

-- Approved snapshots. Never updated.
CREATE TABLE skill_versions (
  skill_id      TEXT NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
  version       INTEGER NOT NULL,
  content       TEXT NOT NULL,
  content_hash  TEXT NOT NULL,
  approved_by   TEXT NOT NULL,
  approved_at   INTEGER NOT NULL,
  note          TEXT,
  PRIMARY KEY (skill_id, version)
) STRICT;

CREATE TRIGGER a_published_version_never_changes BEFORE UPDATE ON skill_versions
BEGIN
  SELECT RAISE(ABORT, 'a published version never changes');
END;

CREATE TABLE draft_revisions (
  skill_id    TEXT NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
  revision    INTEGER NOT NULL,
  content     TEXT NOT NULL,
  origin      TEXT NOT NULL,
  author      TEXT,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (skill_id, revision)
) STRICT;

CREATE TABLE sessions (
  id           TEXT PRIMARY KEY,
  skill_id     TEXT NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
  title        TEXT NOT NULL,
  mode         TEXT NOT NULL,
  kind         TEXT NOT NULL,
  locale       TEXT NOT NULL,
  person_name  TEXT NOT NULL DEFAULT '',
  person_role  TEXT NOT NULL DEFAULT '',
  -- The interviewer has no more questions that matter.
  finished     INTEGER NOT NULL DEFAULT 0,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
) STRICT;
CREATE INDEX sessions_by_skill ON sessions(skill_id, updated_at DESC);

CREATE TABLE messages (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  id          TEXT NOT NULL UNIQUE,
  session_id  TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  role        TEXT NOT NULL,
  content     TEXT NOT NULL,
  created_at  INTEGER NOT NULL
) STRICT;
CREATE INDEX messages_by_session ON messages(session_id, seq);

-- Files and recordings given as evidence.
CREATE TABLE sources (
  id            TEXT PRIMARY KEY,
  session_id    TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  kind          TEXT NOT NULL,
  name          TEXT NOT NULL,
  path          TEXT NOT NULL,
  size_bytes    INTEGER NOT NULL,
  duration_ms   INTEGER,
  status        TEXT NOT NULL,
  stage         TEXT,
  error         TEXT,
  heartbeat_at  INTEGER,
  created_at    INTEGER NOT NULL,
  processed_at  INTEGER
) STRICT;
CREATE INDEX sources_by_session ON sources(session_id, created_at);

-- What a claim can cite. Rows outlive their source: the text goes, the pointer stays.
CREATE TABLE evidence (
  seq           INTEGER PRIMARY KEY AUTOINCREMENT,
  id            TEXT NOT NULL UNIQUE,
  skill_id      TEXT NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
  session_id    TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  source_id     TEXT REFERENCES sources(id) ON DELETE SET NULL,
  message_id    TEXT REFERENCES messages(id) ON DELETE SET NULL,
  kind          TEXT NOT NULL,
  label         TEXT NOT NULL,
  person        TEXT NOT NULL DEFAULT '',
  excerpt       TEXT,
  frame         TEXT,
  timestamp_ms  INTEGER,
  available     INTEGER NOT NULL DEFAULT 1,
  created_at    INTEGER NOT NULL
) STRICT;
CREATE INDEX evidence_by_skill ON evidence(skill_id, seq);
CREATE INDEX evidence_by_source ON evidence(source_id);

CREATE TABLE conflicts (
  id           TEXT PRIMARY KEY,
  skill_id     TEXT NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
  session_id   TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  section      TEXT NOT NULL,
  item_id      TEXT NOT NULL,
  existing     TEXT NOT NULL,
  proposed     TEXT NOT NULL,
  resolution   TEXT,
  resolved_by  TEXT,
  resolved_at  INTEGER,
  created_at   INTEGER NOT NULL
) STRICT;
CREATE INDEX conflicts_by_skill ON conflicts(skill_id, resolved_at);

CREATE TABLE tests (
  id                 TEXT PRIMARY KEY,
  skill_id           TEXT NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
  version            INTEGER NOT NULL,
  batch_id           TEXT,
  inputs             TEXT NOT NULL,
  case_text          TEXT NOT NULL,
  expected_decision  TEXT,
  expected_note      TEXT,
  result             TEXT NOT NULL,
  outcome            TEXT NOT NULL,
  correction         TEXT,
  judged_by          TEXT,
  judged_at          INTEGER,
  created_at         INTEGER NOT NULL
) STRICT;
CREATE INDEX tests_by_skill ON tests(skill_id, created_at DESC);
