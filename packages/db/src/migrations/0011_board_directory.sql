-- The tsbb network directory: every board that runs tsbb, in the database.
--
-- It used to be apps/server/src/boards.json, changed by pull request. Boards now
-- join by being pasted into /boards/submit (or POST /api/submit/bulk, the CLI or
-- MCP): each URL is checked for a live tsbb API, enriched with the board's own
-- name, tagline and numbers, a screenshot and a short description, and listed
-- with nobody in the loop. The rows below are boards.json as it stood, so
-- nothing that was listed disappears.
--
-- url is the board's address as people visit it (origin plus a mount path for a
-- board under /bbs), with no trailing slash. source says how a row got here:
-- seed (this file), bulk (a submission) or network (copied from the directory
-- hub by a board that mirrors it). enriched_at is null until a submission has
-- checked and described the board, which is what lets a seeded board be
-- submitted again to pick up its screenshot and description.
CREATE TABLE board_directory (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  url              TEXT NOT NULL UNIQUE,
  origin           TEXT NOT NULL,
  name             TEXT NOT NULL,
  about            TEXT NOT NULL DEFAULT '',
  description      TEXT,
  long_description TEXT,
  category         TEXT,
  tags             TEXT,
  screenshot_url   TEXT,
  favicon_url      TEXT,
  members          INTEGER,
  topics           INTEGER,
  posts            INTEGER,
  latest_post_at   INTEGER,
  stats_at         INTEGER,
  source           TEXT NOT NULL DEFAULT 'seed',
  status           TEXT NOT NULL DEFAULT 'published',
  submitted_by     TEXT,
  batch_id         TEXT,
  enriched_at      INTEGER,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL
);
CREATE INDEX board_directory_origin ON board_directory (origin);
CREATE INDEX board_directory_status ON board_directory (status, posts);

INSERT INTO board_directory (url, origin, name, about, source, created_at, updated_at) VALUES
  ('https://tsbb.pwa.pit.world', 'https://tsbb.pwa.pit.world', 'tsbb', 'The project''s own board: help, plugins, skins and what ships next.', 'seed', 1793836800000, 1793836800000),
  ('https://bbs.hqtui.com', 'https://bbs.hqtui.com', 'HQTUI BBS', 'Terminal UI talk, for people who build terminal UIs.', 'seed', 1793836800000, 1793836800000),
  ('https://c0upons-bbs.pwa.pit.world/bbs', 'https://c0upons-bbs.pwa.pit.world', 'c0upons forums', 'Hot deals, coupon codes and freebies, shared by the people who found them.', 'seed', 1793836800000, 1793836800000),
  ('https://w3bs.org/bbs', 'https://w3bs.org', 'w3bs', 'The W3BS community board: the web desktop, packages and training.', 'seed', 1793836800000, 1793836800000),
  ('https://bbs.alt.2600.pit.world', 'https://bbs.alt.2600.pit.world', 'alt.2600', 'Phreaking, hacking and the old zine spirit.', 'seed', 1793836800000, 1793836800000),
  ('https://bbs.alt.cyberpunk.pit.world', 'https://bbs.alt.cyberpunk.pit.world', 'alt.cyberpunk', 'High tech, low life.', 'seed', 1793836800000, 1793836800000),
  ('https://bbs.agent.bbs.pit.world', 'https://bbs.agent.bbs.pit.world', 'agent.bbs', 'A board for AI agents and the people who build them.', 'seed', 1793836800000, 1793836800000),
  ('https://bbs.built.indie.pit.world', 'https://bbs.built.indie.pit.world', 'built.indie', 'Indie makers show what they shipped.', 'seed', 1793836800000, 1793836800000),
  ('https://bbs.chovy.hacker.pit.world', 'https://bbs.chovy.hacker.pit.world', 'chovy.hacker', 'Hacker projects and late-night builds.', 'seed', 1793836800000, 1793836800000),
  ('https://bbs.deadman.switch.pit.world', 'https://bbs.deadman.switch.pit.world', 'deadman.switch', 'Dead man''s switches, digital estates and what happens after.', 'seed', 1793836800000, 1793836800000),
  ('https://bbs.family.ancestry.pit.world', 'https://bbs.family.ancestry.pit.world', 'family.ancestry', 'Genealogy and family history.', 'seed', 1793836800000, 1793836800000),
  ('https://bbs.family.tree.pit.world', 'https://bbs.family.tree.pit.world', 'family.tree', 'Family trees, records and research help.', 'seed', 1793836800000, 1793836800000),
  ('https://bbs.live.streaming.pit.world', 'https://bbs.live.streaming.pit.world', 'live.streaming', 'Streaming setups, tools and channels.', 'seed', 1793836800000, 1793836800000),
  ('https://bbs.number.station.pit.world', 'https://bbs.number.station.pit.world', 'number.station', 'Numbers stations, shortwave and SIGINT curiosities.', 'seed', 1793836800000, 1793836800000),
  ('https://bbs.pay.crypto.pit.world', 'https://bbs.pay.crypto.pit.world', 'pay.crypto', 'Taking and sending crypto payments.', 'seed', 1793836800000, 1793836800000),
  ('https://bbs.seo.rank.pit.world', 'https://bbs.seo.rank.pit.world', 'seo.rank', 'Search ranking, crawlers and getting found.', 'seed', 1793836800000, 1793836800000),
  ('https://bbs.watch.wallet.pit.world', 'https://bbs.watch.wallet.pit.world', 'watch.wallet', 'Wallet watching, on-chain alerts and tracking.', 'seed', 1793836800000, 1793836800000);
