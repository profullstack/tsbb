-- Community features in the XenForo mould: thread prefixes, featured topics and
-- bookmarks. Reactions, polls, reports and conversations already had tables
-- (0002-0004); this adds only what they lacked.
--
-- A prefix with a null forum_id is offered in every forum, so a board that wants
-- one "Solved / Question / Guide" set does not repeat it per forum. featured_at
-- is a timestamp rather than a flag so the featured list orders itself by when a
-- moderator picked each topic.
CREATE TABLE topic_prefixes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  forum_id   INTEGER REFERENCES forums (id) ON DELETE CASCADE,
  label      TEXT NOT NULL,
  tone       TEXT NOT NULL DEFAULT 'secondary',
  position   INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE INDEX topic_prefixes_forum ON topic_prefixes (forum_id, position);

ALTER TABLE topics ADD COLUMN prefix_id INTEGER REFERENCES topic_prefixes (id) ON DELETE SET NULL;
ALTER TABLE topics ADD COLUMN featured_at INTEGER;

CREATE INDEX topics_featured ON topics (featured_at) WHERE featured_at IS NOT NULL;
CREATE INDEX topics_prefix ON topics (forum_id, prefix_id);

CREATE TABLE bookmarks (
  user_id    INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  post_id    INTEGER NOT NULL REFERENCES posts (id) ON DELETE CASCADE,
  note       TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, post_id)
);

CREATE INDEX bookmarks_recent ON bookmarks (user_id, created_at);
