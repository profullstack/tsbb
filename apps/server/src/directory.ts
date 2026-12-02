import { all, now, one, run } from '@tsbb/db';

/**
 * The tsbb network directory: the boards that run tsbb, in the database.
 *
 * One board is the directory hub (tsbb.pwa.pit.world unless TSBB_DIRECTORY_URL
 * says otherwise). It takes submissions and enriches them. Every other board
 * is a mirror: it shows the same list from its own table, which it refreshes
 * from the hub's /api/v1/boards, so a self-hosted board still lists the whole
 * network without a pull request or a redeploy.
 */

export const DEFAULT_DIRECTORY_URL = 'https://tsbb.pwa.pit.world';
const UA = 'tsbb-network/2 (+https://tsbb.pwa.pit.world/boards)';
const API_TIMEOUT_MS = 8000;

export interface DirectoryBoard {
  id: number;
  url: string;
  origin: string;
  name: string;
  about: string;
  description: string | null;
  longDescription: string | null;
  category: string | null;
  tags: string[];
  screenshotUrl: string | null;
  faviconUrl: string | null;
  members: number | null;
  topics: number | null;
  posts: number | null;
  latestPostAt: number | null;
  statsAt: number | null;
  source: string;
  enrichedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface BoardStats {
  members: number;
  topics: number;
  posts: number;
  latestPostAt: number | null;
}

/** The categories a board can be filed under (and the only ones the model may pick). */
export const BOARD_CATEGORIES = ['tech', 'gaming', 'creative', 'local', 'general', 'adult'];

/** The directory hub's base URL, without a trailing slash. */
export function directoryUrl(): string {
  return (process.env.TSBB_DIRECTORY_URL?.trim() || DEFAULT_DIRECTORY_URL).replace(/\/+$/, '');
}

/** Whether this board is the hub: it takes submissions rather than mirroring them. */
export function isDirectoryHub(baseUrl: string): boolean {
  const mode = process.env.TSBB_DIRECTORY?.trim().toLowerCase();
  if (mode === 'hub') return true;
  if (mode === 'mirror' || mode === 'off') return false;
  return normalizeBoardUrl(baseUrl) === normalizeBoardUrl(directoryUrl());
}

/**
 * A board's address as the directory keys it: https, lowercase host, no
 * default port, no query or fragment, no trailing slash. A board mounted under
 * a path (https://w3bs.org/bbs) keeps the path. Null for anything that is not
 * an http(s) URL with a host.
 */
export function normalizeBoardUrl(input: string): string | null {
  let s = String(input ?? '').trim();
  if (!s) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${s}`;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (!u.hostname || u.username || u.password) return null;
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  const port = u.port && u.port !== '443' && u.port !== '80' ? `:${u.port}` : '';
  const path = u.pathname.replace(/\/+$/, '');
  return `https://${host}${port}${path}`;
}

type Row = Record<string, unknown>;

const num = (v: unknown): number | null => (v === null || v === undefined || v === '' ? null : Number(v));

function fromRow(r: Row): DirectoryBoard {
  let tags: string[] = [];
  try {
    tags = r.tags ? (JSON.parse(String(r.tags)) as string[]) : [];
  } catch {
    tags = [];
  }
  return {
    id: Number(r.id),
    url: String(r.url),
    origin: String(r.origin),
    name: String(r.name),
    about: String(r.about ?? ''),
    description: (r.description as string | null) ?? null,
    longDescription: (r.long_description as string | null) ?? null,
    category: (r.category as string | null) ?? null,
    tags,
    screenshotUrl: (r.screenshot_url as string | null) ?? null,
    faviconUrl: (r.favicon_url as string | null) ?? null,
    members: num(r.members),
    topics: num(r.topics),
    posts: num(r.posts),
    latestPostAt: num(r.latest_post_at),
    statsAt: num(r.stats_at),
    source: String(r.source ?? 'seed'),
    enrichedAt: num(r.enriched_at),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}

export async function listBoards(): Promise<DirectoryBoard[]> {
  const rows = await all<Row>(
    `SELECT * FROM board_directory WHERE status = 'published' ORDER BY COALESCE(posts, -1) DESC, name`,
  );
  return rows.map(fromRow);
}

export async function boardByUrl(url: string): Promise<DirectoryBoard | null> {
  const row = await one<Row>('SELECT * FROM board_directory WHERE url = ?', [url]);
  return row ? fromRow(row) : null;
}

/** Listed boards on one origin (a host can carry a board at / and another under /bbs). */
export async function boardsOnOrigin(origin: string): Promise<DirectoryBoard[]> {
  const rows = await all<Row>('SELECT * FROM board_directory WHERE origin = ?', [origin]);
  return rows.map(fromRow);
}

export interface BoardWrite {
  url: string;
  name: string;
  about?: string | null;
  description?: string | null;
  longDescription?: string | null;
  category?: string | null;
  tags?: string[] | null;
  screenshotUrl?: string | null;
  faviconUrl?: string | null;
  stats?: BoardStats | null;
  source: 'seed' | 'bulk' | 'network';
  submittedBy?: string | null;
  batchId?: string | null;
  enriched?: boolean;
}

/**
 * Insert or update one board by URL. A value left null keeps what the row
 * already had, so a refresh that could not take a screenshot does not throw
 * away the last one.
 */
export async function upsertBoard(w: BoardWrite): Promise<DirectoryBoard> {
  const url = normalizeBoardUrl(w.url);
  if (!url) throw new Error(`not a board URL: ${w.url}`);
  const origin = new URL(url).origin;
  const t = now();
  const s = w.stats ?? null;
  await run(
    `INSERT INTO board_directory
       (url, origin, name, about, description, long_description, category, tags, screenshot_url, favicon_url,
        members, topics, posts, latest_post_at, stats_at, source, status, submitted_by, batch_id, enriched_at,
        created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'published', ?, ?, ?, ?, ?)
     ON CONFLICT (url) DO UPDATE SET
       name = excluded.name,
       about = CASE WHEN excluded.about = '' THEN board_directory.about ELSE excluded.about END,
       description = COALESCE(excluded.description, board_directory.description),
       long_description = COALESCE(excluded.long_description, board_directory.long_description),
       category = COALESCE(excluded.category, board_directory.category),
       tags = COALESCE(excluded.tags, board_directory.tags),
       screenshot_url = COALESCE(excluded.screenshot_url, board_directory.screenshot_url),
       favicon_url = COALESCE(excluded.favicon_url, board_directory.favicon_url),
       members = COALESCE(excluded.members, board_directory.members),
       topics = COALESCE(excluded.topics, board_directory.topics),
       posts = COALESCE(excluded.posts, board_directory.posts),
       latest_post_at = COALESCE(excluded.latest_post_at, board_directory.latest_post_at),
       stats_at = COALESCE(excluded.stats_at, board_directory.stats_at),
       source = CASE WHEN board_directory.source = 'bulk' THEN board_directory.source ELSE excluded.source END,
       status = 'published',
       submitted_by = COALESCE(excluded.submitted_by, board_directory.submitted_by),
       batch_id = COALESCE(excluded.batch_id, board_directory.batch_id),
       enriched_at = COALESCE(excluded.enriched_at, board_directory.enriched_at),
       updated_at = excluded.updated_at`,
    [
      url,
      origin,
      w.name,
      w.about ?? '',
      w.description ?? null,
      w.longDescription ?? null,
      w.category ?? null,
      w.tags?.length ? JSON.stringify(w.tags) : null,
      w.screenshotUrl ?? null,
      w.faviconUrl ?? null,
      s ? s.members : null,
      s ? s.topics : null,
      s ? s.posts : null,
      s ? s.latestPostAt : null,
      s ? t : null,
      w.source,
      w.submittedBy ?? null,
      w.batchId ?? null,
      w.enriched ? t : null,
      t,
      t,
    ],
  );
  return (await boardByUrl(url))!;
}

export async function saveStats(url: string, stats: BoardStats): Promise<void> {
  const t = now();
  await run(
    `UPDATE board_directory SET members = ?, topics = ?, posts = ?, latest_post_at = ?, stats_at = ?, updated_at = ? WHERE url = ?`,
    [stats.members, stats.topics, stats.posts, stats.latestPostAt, t, t, url],
  );
}

// ---------------------------------------------------------------------------
// Talking to other boards

export class NotTsbb extends Error {}

export interface Fingerprint {
  url: string;
  name: string;
  tagline: string;
  reportedUrl: string | null;
  stats: BoardStats | null;
}

export type JsonGetter = (url: string) => Promise<unknown>;

/**
 * GET a small JSON document from another board. Redirects are followed by hand
 * (at most three) so `check`, the SSRF guard on the hub, sees every hop. Not
 * robots-aware on purpose: this is the board's documented public API, asked
 * once, not a crawl (and some host sites disallow /api for crawlers).
 */
export async function fetchJson(url: string, check?: (url: string) => Promise<unknown>): Promise<unknown> {
  let target = url;
  for (let hop = 0; hop < 4; hop += 1) {
    if (check) await check(target);
    const response = await fetch(target, {
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
      headers: { accept: 'application/json', 'user-agent': UA },
      redirect: 'manual',
    });
    const location = response.headers.get('location');
    if (response.status >= 300 && response.status < 400 && location) {
      target = new URL(location, target).toString();
      continue;
    }
    if (!response.ok) throw new NotTsbb(`${target} answered HTTP ${response.status}`);
    const type = response.headers.get('content-type') ?? '';
    if (!/json/i.test(type)) throw new NotTsbb(`${target} did not answer with JSON`);
    return response.json();
  }
  throw new NotTsbb(`${url} redirects too many times`);
}

const plainJson = (url: string) => fetchJson(url);

function toStats(raw: unknown): BoardStats | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Partial<BoardStats>;
  return {
    members: Number(r.members ?? 0),
    topics: Number(r.topics ?? 0),
    posts: Number(r.posts ?? 0),
    latestPostAt: typeof r.latestPostAt === 'number' ? r.latestPostAt : null,
  };
}

/**
 * Is there a live tsbb board at this URL?
 *
 * Every tsbb board answers GET /api/v1, unauthenticated, with
 * `{ "api": "tsbb", "board": { name, tagline, url } }`: it exists precisely so a
 * client given a bare URL can tell whether it is looking at a tsbb board. That
 * is the fingerprint. /api/v1/stats then gives the numbers; a board that hides
 * them is still a board.
 */
export async function fingerprintBoard(url: string, getJson: JsonGetter = plainJson): Promise<Fingerprint> {
  const base = normalizeBoardUrl(url);
  if (!base) throw new NotTsbb('not a URL');
  let index: unknown;
  try {
    index = await getJson(`${base}/api/v1`);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new NotTsbb(`no tsbb API at ${base}/api/v1 (${reason})`);
  }
  const body = index as { api?: unknown; board?: { name?: unknown; tagline?: unknown; url?: unknown } } | null;
  if (!body || typeof body !== 'object' || body.api !== 'tsbb') {
    throw new NotTsbb(`${base}/api/v1 does not answer as the tsbb API`);
  }
  let stats: BoardStats | null = null;
  try {
    stats = toStats(await getJson(`${base}/api/v1/stats`));
  } catch {
    stats = null;
  }
  return {
    url: base,
    name: typeof body.board?.name === 'string' && body.board.name.trim() ? body.board.name.trim() : new URL(base).host,
    tagline: typeof body.board?.tagline === 'string' ? body.board.tagline.trim() : '',
    reportedUrl: typeof body.board?.url === 'string' ? normalizeBoardUrl(body.board.url) : null,
    stats,
  };
}

/** One board's numbers from its own /api/v1/stats, or null when it does not answer. */
export async function fetchStats(url: string): Promise<BoardStats | null> {
  try {
    return toStats(await plainJson(`${url.replace(/\/+$/, '')}/api/v1/stats`));
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Keeping the numbers (and, on a mirror, the list) fresh without a page waiting

const REFRESH_MS = 10 * 60 * 1000;
let lastRefresh = 0;
let refreshing: Promise<void> | null = null;

/**
 * Refresh every board's numbers, and on a mirror the list itself, at most once
 * every ten minutes and never in front of a page view: the page renders from
 * the table as it is and the refresh lands for the next reader. A board that
 * does not answer keeps its last numbers.
 */
export function refreshInBackground(baseUrl: string): Promise<void> {
  if (process.env.TSBB_NETWORK_STATS === 'off') return Promise.resolve();
  if (refreshing) return refreshing;
  if (Date.now() - lastRefresh < REFRESH_MS) return Promise.resolve();
  lastRefresh = Date.now();
  refreshing = (async () => {
    if (!isDirectoryHub(baseUrl) && process.env.TSBB_DIRECTORY !== 'off') await syncFromHub().catch(() => 0);
    const boards = await listBoards();
    await Promise.all(
      boards.map(async (board) => {
        const stats = await fetchStats(board.url);
        if (stats) await saveStats(board.url, stats);
      }),
    );
  })()
    .catch(() => {})
    .finally(() => {
      refreshing = null;
    });
  return refreshing;
}

export interface HubBoard {
  url: string;
  name: string;
  about?: string;
  description?: string | null;
  longDescription?: string | null;
  category?: string | null;
  tags?: string[];
  screenshot?: string | null;
  favicon?: string | null;
  members?: number | null;
  topics?: number | null;
  posts?: number | null;
  latestPostAt?: number | null;
}

/** A mirror copies the hub's list into its own table. Returns how many boards it took. */
export async function syncFromHub(fetchImpl: typeof fetch = fetch): Promise<number> {
  const response = await fetchImpl(`${directoryUrl()}/api/v1/boards?all=1`, {
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
    headers: { accept: 'application/json', 'user-agent': UA },
  });
  if (!response.ok) return 0;
  const body = (await response.json()) as { boards?: HubBoard[] };
  const absolute = (u: string | null | undefined) => (u && /^https:\/\//.test(u) ? u : null);
  let n = 0;
  for (const b of body.boards ?? []) {
    if (!b?.url || !b.name || !normalizeBoardUrl(b.url)) continue;
    await upsertBoard({
      url: b.url,
      name: String(b.name).slice(0, 120),
      about: String(b.about ?? '').slice(0, 300),
      description: b.description ? String(b.description).slice(0, 300) : null,
      longDescription: b.longDescription ? String(b.longDescription).slice(0, 1000) : null,
      category: b.category && BOARD_CATEGORIES.includes(b.category) ? b.category : null,
      tags: Array.isArray(b.tags) ? b.tags.map(String).slice(0, 8) : null,
      screenshotUrl: absolute(b.screenshot),
      faviconUrl: absolute(b.favicon),
      stats:
        typeof b.posts === 'number'
          ? {
              members: Number(b.members ?? 0),
              topics: Number(b.topics ?? 0),
              posts: b.posts,
              latestPostAt: typeof b.latestPostAt === 'number' ? b.latestPostAt : null,
            }
          : null,
      source: 'network',
    });
    n += 1;
  }
  return n;
}
