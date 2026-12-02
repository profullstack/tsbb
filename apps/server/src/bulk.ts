import { createHash } from 'node:crypto';
import {
  createBulkSubmit,
  createDefaultAi,
  createPageFetcher,
  createScreenshotter,
  describeSite,
  extractMetadata,
  parseList,
  pgStore,
  Rejection,
  visibleText,
  type BulkSubmit,
  type ListingRecord,
  type PageFetcher,
  type Screenshotter,
  type Store,
} from '@profullstack/bulk-submit';
import { normaliseScreenshot } from '@tsbb/core';
import { all, db, isPostgres, now, one, pgPool, run } from '@tsbb/db';
import {
  BOARD_CATEGORIES,
  boardByUrl,
  fetchJson,
  fingerprintBoard,
  normalizeBoardUrl,
  NotTsbb,
  upsertBoard,
  type Fingerprint,
} from './directory.ts';

/**
 * Bulk board submissions on the directory hub, through @profullstack/bulk-submit.
 *
 * Somebody pastes a list of board URLs. Each one is validated (DNS, HTTPS, SSRF
 * guard, not parked), scanned (reputation, adult, noindex), fingerprinted as a
 * live tsbb board through its own /api/v1, enriched (the board's own name,
 * tagline and numbers, a screenshot, one c0mpute-first AI description) and
 * listed, with nobody reviewing anything. A URL that is not a tsbb board is
 * rejected with that reason.
 *
 * bulk-submit works in origins (https://host); a tsbb board may live under a
 * path (https://w3bs.org/bbs). The submitted line is kept on each queued item
 * as `input`, so the adapter maps an item's origin back to the board URL that
 * was actually pasted, fingerprints that, and lists that.
 */

export const LIMITS = {
  /** Anonymous: per IP per day. */
  anonymousPerDay: 50,
  /** A signed-in member or a tsbb_ API token: per account per day. */
  memberPerDay: 1000,
  /** One paste. Administrators are not capped per day at all. */
  maxPerSubmit: 1000,
  adminMaxPerSubmit: 5000,
};

export interface BoardBulk {
  bulk: BulkSubmit;
  store: Store;
  shooter: Screenshotter;
  /** Rows taken by this account or IP in the last 24 hours. */
  used(who: { account: string | null; ip: string | null }): Promise<number>;
}

// ---------------------------------------------------------------------------
// The queue store: bulk-submit's own Postgres store on Postgres, and a small
// libSQL one (same tables, same columns) for a SQLite file or Turso.

const JSON_COLS = new Set(['stages', 'data']);
const FIELDS = ['id', 'batchId', 'seq', 'origin', 'input', 'state', 'stage', 'stages', 'data', 'attempts', 'nextAt', 'leaseUntil', 'url', 'reason', 'account', 'ip', 'createdAt', 'updatedAt'] as const;
const COL: Record<string, string> = { batchId: 'batch_id', nextAt: 'next_at', leaseUntil: 'lease_until', createdAt: 'created_at', updatedAt: 'updated_at' };
const col = (k: string) => COL[k] ?? k;
const enc = (k: string, v: unknown) => (JSON_COLS.has(k) ? JSON.stringify(v ?? {}) : v ?? null);

type Row = Record<string, unknown>;

function itemFrom(r: Row | null) {
  if (!r) return null;
  const parse = (v: unknown) => (v == null ? {} : typeof v === 'string' ? JSON.parse(v) : v);
  return {
    id: String(r.id),
    batchId: String(r.batch_id),
    seq: Number(r.seq),
    origin: String(r.origin),
    input: r.input == null ? null : String(r.input),
    state: String(r.state),
    stage: r.stage == null ? null : String(r.stage),
    stages: parse(r.stages),
    data: parse(r.data),
    attempts: Number(r.attempts ?? 0),
    nextAt: Number(r.next_at ?? 0),
    leaseUntil: Number(r.lease_until ?? 0),
    url: r.url == null ? null : String(r.url),
    reason: r.reason == null ? null : String(r.reason),
    account: r.account == null ? null : String(r.account),
    ip: r.ip == null ? null : String(r.ip),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}

function batchFrom(r: Row | null) {
  if (!r) return null;
  const parse = (v: unknown) => (v == null ? null : typeof v === 'string' ? JSON.parse(v) : v);
  return {
    id: String(r.id),
    account: r.account == null ? null : String(r.account),
    ip: r.ip == null ? null : String(r.ip),
    createdAt: Number(r.created_at),
    total: Number(r.total),
    rejected: parse(r.rejected) ?? [],
    meta: parse(r.meta) ?? {},
  };
}

export function libsqlStore(prefix = 'bulk_submit'): Store {
  let ready: Promise<void> | null = null;
  const init = () =>
    (ready ??= (async () => {
      await db().batch(
        [
          `CREATE TABLE IF NOT EXISTS ${prefix}_batches (id TEXT PRIMARY KEY, account TEXT, ip TEXT, created_at INTEGER NOT NULL, total INTEGER NOT NULL, rejected TEXT, meta TEXT)`,
          `CREATE TABLE IF NOT EXISTS ${prefix}_items (id TEXT PRIMARY KEY, batch_id TEXT NOT NULL, seq INTEGER NOT NULL, origin TEXT NOT NULL, input TEXT, state TEXT NOT NULL, stage TEXT, stages TEXT, data TEXT, attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0, lease_until INTEGER NOT NULL DEFAULT 0, url TEXT, reason TEXT, account TEXT, ip TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
          `CREATE INDEX IF NOT EXISTS ${prefix}_items_due ON ${prefix}_items (state, next_at)`,
          `CREATE INDEX IF NOT EXISTS ${prefix}_items_batch ON ${prefix}_items (batch_id, seq)`,
          `CREATE INDEX IF NOT EXISTS ${prefix}_items_account ON ${prefix}_items (account, created_at)`,
          `CREATE INDEX IF NOT EXISTS ${prefix}_items_ip ON ${prefix}_items (ip, created_at)`,
        ],
        'write',
      );
    })());
  const getItem = async (id: string) => itemFrom(await one<Row>(`SELECT * FROM ${prefix}_items WHERE id = ?`, [id]));
  return {
    kind: 'libsql',
    init,
    async createBatch(batch: any, list: any[]) {
      await init();
      await db().batch(
        [
          {
            sql: `INSERT INTO ${prefix}_batches (id, account, ip, created_at, total, rejected, meta) VALUES (?,?,?,?,?,?,?)`,
            args: [batch.id, batch.account ?? null, batch.ip ?? null, batch.createdAt, batch.total, JSON.stringify(batch.rejected ?? []), JSON.stringify(batch.meta ?? {})],
          },
          ...list.map((it) => ({
            sql: `INSERT INTO ${prefix}_items (${FIELDS.map(col).join(',')}) VALUES (${FIELDS.map(() => '?').join(',')})`,
            args: FIELDS.map((k) => enc(k, it[k])) as any[],
          })),
        ],
        'write',
      );
    },
    async getBatch(id: string) {
      await init();
      return batchFrom(await one<Row>(`SELECT * FROM ${prefix}_batches WHERE id = ?`, [id]));
    },
    async listItems(batchId: string) {
      await init();
      return (await all<Row>(`SELECT * FROM ${prefix}_items WHERE batch_id = ? ORDER BY seq`, [batchId])).map(itemFrom);
    },
    getItem: async (id: string) => {
      await init();
      return getItem(id);
    },
    async claim({ now: t, limit, leaseMs }: { now: number; limit: number; leaseMs: number }) {
      await init();
      const due = await all<Row>(
        `SELECT id FROM ${prefix}_items WHERE (state = 'queued' AND next_at <= ?) OR (state = 'running' AND lease_until <= ?) ORDER BY next_at, created_at, seq LIMIT ?`,
        [t, t, limit],
      );
      const out = [];
      for (const r of due) {
        // Conditional, so a second process racing for the same row loses cleanly.
        const res = await run(
          `UPDATE ${prefix}_items SET state = 'running', lease_until = ?, updated_at = ? WHERE id = ? AND ((state = 'queued' AND next_at <= ?) OR (state = 'running' AND lease_until <= ?))`,
          [t + leaseMs, t, String(r.id), t, t],
        );
        if (res.rowsAffected) out.push(await getItem(String(r.id)));
      }
      return out.filter(Boolean);
    },
    async updateItem(id: string, patch: Record<string, unknown>) {
      await init();
      const keys = Object.keys(patch).filter((k) => (FIELDS as readonly string[]).includes(k) && k !== 'id');
      if (!keys.length) return;
      await run(`UPDATE ${prefix}_items SET ${keys.map((k) => `${col(k)} = ?`).join(', ')} WHERE id = ?`, [
        ...(keys.map((k) => enc(k, patch[k])) as any[]),
        id,
      ]);
    },
    async countItems({ account, ip, since }: { account?: string | null; ip?: string | null; since: number }) {
      await init();
      const r = await one<{ n: number }>(
        `SELECT COUNT(*) AS n FROM ${prefix}_items WHERE created_at >= ? AND ((? IS NOT NULL AND account = ?) OR (? IS NOT NULL AND ip = ?))`,
        [since, account ?? null, account ?? null, ip ?? null, ip ?? null],
      );
      return Number(r?.n ?? 0);
    },
    async pending() {
      await init();
      const r = await one<{ n: number }>(`SELECT COUNT(*) AS n FROM ${prefix}_items WHERE state IN ('queued','running')`);
      return Number(r?.n ?? 0);
    },
  } as unknown as Store;
}

function queueStore(): Store {
  if (isPostgres()) {
    const pool = pgPool() as unknown as { query(sql: string, params?: unknown[]): Promise<{ rows: unknown[] }> } | null;
    if (pool) return pgStore((sql, params) => pool.query(sql, params));
  }
  return libsqlStore();
}

// ---------------------------------------------------------------------------

/** Screenshots go in the uploads table, like avatars: no volume, nothing lost on a redeploy. */
async function saveScreenshot(baseUrl: string, bytes: Uint8Array): Promise<string> {
  const image = await normaliseScreenshot(bytes);
  const name = `${createHash('sha256').update(image.bytes).digest('hex').slice(0, 32)}.webp`;
  await run(
    `INSERT INTO uploads (name, mime, bytes, size_bytes, user_id, kind, created_at)
     VALUES (?, ?, ?, ?, NULL, 'board-screenshot', ?)
     ON CONFLICT (name) DO NOTHING`,
    [name, image.mime, image.bytes, image.bytes.length, now()],
  );
  return `${baseUrl.replace(/\/+$/, '')}/uploads/${name}`;
}

/**
 * Reputation that flags and never rejects.
 *
 * bulk-submit treats a domain on Spamhaus DBL as malicious and drops it. For
 * this directory that drops every board on a shared host or a listed parent
 * zone (every *.pit.world board, as of 2026-12), and a board here has already
 * proved what it is by answering the tsbb API. So a listing is recorded on the
 * row as a flag, with nichedb's own wording, and the board is still listed.
 */
function flaggingReputation() {
  return {
    name: 'nichedb',
    async check(host: string) {
      try {
        const response = await fetch(`https://nichedb.dev/api/v1/reputation/${encodeURIComponent(host)}`, {
          signal: AbortSignal.timeout(10_000),
          headers: { accept: 'application/json', 'user-agent': USER_AGENT },
        });
        if (!response.ok) return { verdict: 'unknown' as const, score: null, reasons: [`nichedb answered ${response.status}`], source: 'nichedb' };
        const j = (await response.json()) as { listed?: boolean; score?: number; reasons?: unknown[] };
        const reasons = (j.reasons ?? []).filter((r): r is string => typeof r === 'string').slice(0, 5);
        return {
          verdict: j.listed ? ('flag' as const) : ('clean' as const),
          score: typeof j.score === 'number' ? j.score : null,
          reasons: reasons.length ? reasons : j.listed ? ['listed'] : [],
          source: 'nichedb',
        };
      } catch (error) {
        return { verdict: 'unknown' as const, score: null, reasons: [(error as Error).message], source: 'nichedb' };
      }
    },
  };
}

/**
 * The directory's fetcher identifies as a bot on purpose: a board behind a
 * host site's silent sign-in (every *.pit.world board) sends a browser through
 * that site's authorize page, which charges crawlers (HTTP 402). tsbb skips the
 * detour for anything whose User-Agent says bot.
 */
const USER_AGENT = 'Mozilla/5.0 (compatible; tsbb-directory-bot/1; +https://tsbb.pwa.pit.world/boards)';

export interface BoardBulkOptions {
  baseUrl: string;
  /** Tests swap the network out. */
  fetcher?: PageFetcher;
  shooter?: Screenshotter;
  ai?: { generateObject(req: unknown): Promise<{ object: unknown; provider: string; model: string }> };
  reputation?: false;
  getJson?: (url: string) => Promise<unknown>;
  store?: Store;
  indexNow?: { key: string; keyLocation?: string } | false;
  backoffMs?: number;
  pollMs?: number;
}

export function createBoardBulk(opts: BoardBulkOptions): BoardBulk {
  const base = opts.baseUrl.replace(/\/+$/, '');
  const store = opts.store ?? queueStore();
  const fetcher = opts.fetcher ?? createPageFetcher({ userAgent: USER_AGENT });
  const shooter = opts.shooter ?? createScreenshotter({ c0mpute: fetcher.c0mpute });

  // origin -> the board URL as pasted, filled as items are claimed (and after a
  // restart, as they are claimed again).
  const pasted = new Map<string, string>();
  const prints = new Map<string, Fingerprint>();
  const tracked: Store = {
    ...store,
    async claim(args) {
      const items = (await store.claim(args)) as { origin: string; input?: string | null }[];
      for (const item of items) {
        const url = normalizeBoardUrl(item.input ?? item.origin);
        if (url && new URL(url).origin === item.origin) pasted.set(item.origin, url);
        else pasted.set(item.origin, item.origin);
      }
      return items as never;
    },
  } as Store;

  const getJson = opts.getJson ?? ((url: string) => fetchJson(url, (hop) => fetcher.check(hop)));

  async function fingerprint(url: string): Promise<Fingerprint> {
    try {
      const print = await fingerprintBoard(url, getJson);
      prints.set(url, print);
      return print;
    } catch (error) {
      if (error instanceof NotTsbb) throw new Rejection(`not a tsbb board: ${error.message}`);
      throw error;
    }
  }

  const env = {
    ...process.env,
    // A background job, not a person waiting: give c0mpute two minutes before
    // the paid fallback (house rule: c0mpute first, OpenAI/Anthropic after).
    BULK_SUBMIT_C0MPUTE_TIMEOUT_MS: process.env.BULK_SUBMIT_C0MPUTE_TIMEOUT_MS ?? '120000',
    C0MPUTE_CONCURRENCY: process.env.C0MPUTE_CONCURRENCY ?? '4',
  };
  const indexNowKey = process.env.INDEXNOW_KEY?.trim();
  const ai = opts.ai ?? createDefaultAi({ env });
  const site = new URL(base).host;

  /**
   * The engine describes the host's homepage. For a board under a path that is
   * the host site (w3bs.org rather than w3bs.org/bbs), so the board's own page
   * is described again; if that fails the host's description stands.
   */
  async function describeBoard(url: string, record: ListingRecord) {
    const fallback = { short: record.shortDescription, long: record.longDescription, category: record.category, tags: record.tags };
    const path = new URL(url).pathname;
    if (!path || path === '/') return fallback;
    try {
      const page = await fetcher.page(url);
      const meta = extractMetadata(page.text, page.url);
      const d = await describeSite(ai, { ...meta, text: visibleText(page.text, 6000) }, BOARD_CATEGORIES, { site });
      return d.spam ? fallback : { short: d.short, long: d.long, category: d.category, tags: d.tags };
    } catch {
      return fallback;
    }
  }

  const bulk = createBulkSubmit({
    adapter: {
      name: site,
      categories: () => BOARD_CATEGORIES,
      async exists(origin: string) {
        const url = pasted.get(origin);
        // Called again with the homepage's post-redirect origin, which says
        // nothing about a board under a path: only the pasted URL counts.
        if (!url) return false;
        await fingerprint(url);
        const row = await boardByUrl(url);
        // A row seeded from boards.json (or mirrored) has never been checked and
        // described; letting it through is how it gets its screenshot.
        return Boolean(row?.enrichedAt);
      },
      async upsert(record: ListingRecord) {
        const url = pasted.get(record.submitted) ?? normalizeBoardUrl(record.origin)!;
        const print = prints.get(url) ?? (await fingerprint(url));
        let screenshotUrl = record.screenshots?.desktop?.url ?? null;
        if (new URL(url).pathname !== '/' && new URL(url).pathname !== '') {
          // The engine photographed the host's homepage; a board under a path
          // gets its own picture.
          const shots = await shooter.capture(url).catch(() => null);
          if (shots?.desktop) screenshotUrl = await saveScreenshot(base, shots.desktop.bytes).catch(() => screenshotUrl);
        }
        if (screenshotUrl?.startsWith('data:')) screenshotUrl = null;
        const described = await describeBoard(url, record);
        const row = await upsertBoard({
          url,
          name: print.name.slice(0, 120),
          about: print.tagline.slice(0, 300),
          description: described.short,
          longDescription: described.long,
          category: described.category,
          tags: described.tags,
          screenshotUrl,
          faviconUrl: record.favicon,
          stats: print.stats,
          source: 'bulk',
          submittedBy: record.submittedBy?.account ?? 'anonymous',
          batchId: record.batchId,
          enriched: true,
        });
        prints.delete(url);
        pasted.delete(record.submitted);
        return { url: `${base}/boards/${row.id}` };
      },
      async saveImage(img) {
        if (img.kind !== 'screenshot') return null;
        return saveScreenshot(base, img.bytes);
      },
      policy: {
        // A board listing is a link to a community: its own robots policy is
        // about its posts, and an adult board is filed under "adult", not dropped.
        adult: 'flag',
        noindex: 'flag',
        // The fingerprint is the real gate; the model's score only orders.
        minQuality: 0,
      },
    },
    store: tracked,
    fetcher,
    screenshot: shooter,
    ai,
    reputation: opts.reputation === false ? false : (flaggingReputation() as never),
    indexNow:
      opts.indexNow ?? (indexNowKey ? { key: indexNowKey, keyLocation: `${base}/indexnow-key.txt` } : false),
    limits: { maxPerSubmit: LIMITS.adminMaxPerSubmit, perAccountPerDay: Infinity, perIpPerDay: Infinity, anonymous: true },
    concurrency: 4,
    ...(opts.backoffMs !== undefined ? { backoffMs: opts.backoffMs } : {}),
    ...(opts.pollMs !== undefined ? { pollMs: opts.pollMs } : {}),
  });

  return {
    bulk,
    store,
    shooter,
    async used(who) {
      await store.init();
      return store.countItems({ account: who.account, ip: who.account ? null : who.ip, since: now() - 86_400_000 });
    },
  };
}

/** How many of a paste this caller may queue right now, and why not more. */
export function allowance(role: 'admin' | 'member' | 'anonymous', used: number) {
  if (role === 'admin') return { room: LIMITS.adminMaxPerSubmit, cap: Infinity };
  const cap = role === 'member' ? LIMITS.memberPerDay : LIMITS.anonymousPerDay;
  return { room: Math.max(0, Math.min(cap - used, LIMITS.maxPerSubmit)), cap };
}

/** The pasted lines, cut to what the caller may still submit today. */
export function cutToAllowance(blob: unknown, room: number) {
  const parsed = parseList(blob, { max: 100_000 });
  const keep = parsed.origins.slice(0, room);
  return {
    inputs: keep.map((o) => o.input),
    overCap: parsed.origins.length - keep.length,
    rejected: parsed.rejected,
    duplicates: parsed.duplicates,
  };
}
