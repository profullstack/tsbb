import { strict as assert } from 'node:assert';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, describe, it } from 'node:test';
import sharp from 'sharp';

/**
 * Bulk board submissions on the directory hub. The network is faked end to
 * end (pages, the board fingerprint, screenshots, the model) so this runs
 * offline; the queue, the adapter, the database writes and the HTTP surface
 * are the real ones.
 */
const scratch = mkdtempSync(join(tmpdir(), 'tsbb-submit-'));
process.env.TSBB_DATABASE_URL = `file:${join(scratch, 'board.db')}`;
process.env.TSBB_BASE_URL = 'http://localhost:3997';
process.env.TSBB_SESSION_SECRET = 'test-secret';
process.env.TSBB_MAIL_TRANSPORT = 'console';
process.env.TSBB_NETWORK_STATS = 'off';
process.env.TSBB_DIRECTORY_URL = 'http://localhost:3997';
delete process.env.TSBB_DIRECTORY;

const { seed } = await import('../packages/db/src/seed.ts');
const { boot } = await import('../apps/server/src/index.ts');
const { run } = await import('../packages/db/src/index.ts');
const { createBoardBulk, allowance, cutToAllowance, LIMITS } = await import('../apps/server/src/bulk.ts');
const { boardByUrl, isDirectoryHub } = await import('../apps/server/src/directory.ts');

const png = await sharp({ create: { width: 1440, height: 900, channels: 3, background: '#336699' } }).png().toBuffer();

const HTML = (title: string) =>
  `<!doctype html><html lang="en"><head><title>${title}</title><meta name="description" content="${title} is a place to talk."></head><body><h1>${title}</h1><p>${'Forums and topics and replies. '.repeat(30)}</p></body></html>`;

/** Boards that exist, by URL, and what their /api/v1 says. */
const BOARDS: Record<string, { name: string; tagline: string }> = {
  'https://goodboard.dev/bbs': { name: 'Good Board', tagline: 'Where good things are discussed.' },
  'https://tsbb.pwa.pit.world': { name: 'tsbb', tagline: 'The project board.' },
};

function fakeFetcher() {
  return {
    async check(url: string) {
      return new URL(url);
    },
    async page(url: string) {
      const u = new URL(url);
      return { url: `${u.origin}/`, status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, text: HTML(u.host), via: 'local' };
    },
    async json() {
      throw new Error('no manifest');
    },
  };
}

async function getJson(url: string) {
  const m = /^(.*)\/api\/v1(\/stats)?$/.exec(url);
  const board = m ? BOARDS[m[1]!] : undefined;
  if (!board) throw new Error('HTTP 404');
  if (m![2]) return { members: 4, topics: 12, posts: 40, latestPostAt: 1_790_000_000_000 };
  return { api: 'tsbb', version: '1', board: { ...board, url: m![1] } };
}

const shooter = {
  providers: [],
  async capture() {
    return { desktop: { bytes: new Uint8Array(png), mime: 'image/png', width: 1440, height: 900, via: 'fake' }, errors: [] };
  },
  async close() {},
};

const ai = {
  async generateObject(req: { schema: (v: unknown) => unknown }) {
    const object = req.schema({
      short: 'A community board for good discussion.',
      long: 'A tsbb board with forums for good discussion. Members post topics and replies.',
      category: 'tech',
      tags: ['forum', 'community', 'tsbb'],
      quality: 72,
      spam: false,
      reason: 'An active board.',
    });
    return { object, provider: 'fake', model: 'fake-1' };
  },
};

let app: { fetch: (req: Request) => Response | Promise<Response> };
const post = (body: string, headers: Record<string, string> = {}) =>
  app.fetch(new Request('http://localhost:3997/api/submit/bulk', { method: 'POST', body, headers: { 'content-type': 'text/plain', ...headers } }));

describe('bulk board submissions', () => {
  before(async () => {
    await seed({ quiet: true });
    app = (await boot({ listen: false })).app;
  });

  it('lists a live tsbb board, rejects anything else, and re-enriches a seeded one', async () => {
    const engine = createBoardBulk({
      baseUrl: 'http://localhost:3997',
      fetcher: fakeFetcher() as never,
      shooter: shooter as never,
      ai,
      reputation: false,
      getJson,
      indexNow: false,
      backoffMs: 10,
      pollMs: 20,
    });
    const sent = await engine.bulk.submit(['https://goodboard.dev/bbs', 'https://notaboard.dev', 'https://tsbb.pwa.pit.world', 'nope']);
    assert.equal(sent.accepted, 3);
    assert.equal(sent.rejected.length, 1);
    await engine.bulk.drain({ timeoutMs: 20_000 });

    const status = await engine.bulk.status(sent.batchId);
    assert.ok(status?.finished);
    const by = Object.fromEntries(status!.items.map((i) => [i.input, i]));

    assert.equal(by['https://goodboard.dev/bbs']!.state, 'done', JSON.stringify(by['https://goodboard.dev/bbs']));
    assert.equal(by['https://notaboard.dev']!.state, 'rejected');
    assert.match(by['https://notaboard.dev']!.reason ?? '', /^not a tsbb board/);
    assert.equal(by['https://tsbb.pwa.pit.world']!.state, 'done', 'a seeded board is enriched, not "already listed"');

    const good = await boardByUrl('https://goodboard.dev/bbs');
    assert.ok(good, 'listed under the pasted path, not the bare host');
    assert.equal(good.name, 'Good Board');
    assert.equal(good.about, 'Where good things are discussed.');
    assert.equal(good.description, 'A community board for good discussion.');
    assert.equal(good.category, 'tech');
    assert.equal(good.posts, 40);
    assert.equal(good.source, 'bulk');
    assert.ok(good.enrichedAt);
    assert.match(good.screenshotUrl ?? '', /^http:\/\/localhost:3997\/uploads\/[0-9a-f]{32}\.webp$/);
    assert.equal(by['https://goodboard.dev/bbs']!.url, `http://localhost:3997/boards/${good.id}`);

    const shot = await app.fetch(new Request(good.screenshotUrl!));
    assert.equal(shot.status, 200);
    assert.equal(shot.headers.get('content-type'), 'image/webp');

    const seeded = await boardByUrl('https://tsbb.pwa.pit.world');
    assert.equal(seeded?.about, 'The project board.');
    assert.ok(seeded?.screenshotUrl);

    // Pasting it again is a duplicate now.
    const again = await engine.bulk.submit(['https://goodboard.dev/bbs']);
    await engine.bulk.drain({ timeoutMs: 20_000 });
    const second = await engine.bulk.status(again.batchId);
    assert.equal(second!.items[0]!.state, 'rejected');
    assert.match(second!.items[0]!.reason ?? '', /already listed/);
    await engine.bulk.stop();

    const page = await (await app.fetch(new Request('http://localhost:3997/boards'))).text();
    assert.match(page, /Good Board/);
    const detail = await app.fetch(new Request(`http://localhost:3997/boards/${good.id}`));
    assert.equal(detail.status, 200);
    assert.match(await detail.text(), /A tsbb board with forums for good discussion/);
  });

  it('is the hub when its own URL is the directory', () => {
    assert.equal(isDirectoryHub('http://localhost:3997'), true);
  });

  it('serves the paste page with no inline script', async () => {
    const response = await app.fetch(new Request('http://localhost:3997/boards/submit'));
    assert.equal(response.status, 200);
    const page = await response.text();
    assert.match(page, /class="bulk-submit" data-action="\/api\/submit\/bulk"/);
    assert.match(page, /<script src="\/boards\/submit\.js" defer><\/script>/);
    assert.doesNotMatch(page, /<script>/);
    const js = await app.fetch(new Request('http://localhost:3997/boards/submit.js'));
    assert.equal(js.status, 200);
    assert.match(await js.text(), /EventSource/);
  });

  it('caps anonymous, member and admin submissions differently', () => {
    assert.equal(allowance('anonymous', 0).room, LIMITS.anonymousPerDay);
    assert.equal(allowance('anonymous', 49).room, 1);
    assert.equal(allowance('anonymous', 60).room, 0);
    assert.equal(allowance('member', 10).room, LIMITS.memberPerDay - 10);
    assert.equal(allowance('admin', 1_000_000).room, LIMITS.adminMaxPerSubmit);
    const cut = cutToAllowance('a.dev\nb.dev\nc.dev\nb.dev\nnope', 2);
    assert.deepEqual(cut.inputs, ['a.dev', 'b.dev']);
    assert.equal(cut.overCap, 1);
    assert.equal(cut.duplicates, 1);
    assert.equal(cut.rejected.length, 1);
  });

  it('answers the HTTP API: refusals, limits and cross-site posts', async () => {
    const empty = await post('   ');
    assert.equal(empty.status, 400);

    const junk = await post('not a url, also@not.a.site');
    assert.equal(junk.status, 400);
    assert.match(((await junk.json()) as { detail: string }).detail, /no usable domains/);

    const crossSite = await post('https://bbs.hqtui.com', { origin: 'https://evil.dev' });
    assert.equal(crossSite.status, 403);

    // Fifty already today from this address: the fifty-first is refused.
    const t = Date.now();
    for (let i = 0; i < LIMITS.anonymousPerDay; i += 1) {
      await run(
        `INSERT INTO bulk_submit_items (id, batch_id, seq, origin, input, state, stages, data, attempts, next_at, lease_until, account, ip, created_at, updated_at)
         VALUES (?, 'b_old', ?, ?, ?, 'done', '{}', '{}', 0, 0, 0, NULL, '203.0.113.9', ?, ?)`,
        [`b_old_${i}`, i, `https://x${i}.dev`, `x${i}.dev`, t, t],
      );
    }
    const capped = await post('https://bbs.hqtui.com', { 'x-real-ip': '203.0.113.9' });
    assert.equal(capped.status, 429);
    assert.equal(capped.headers.get('retry-after'), '3600');
    // CF-Connecting-IP is not trusted: it cannot move a caller out of its bucket.
    const spoofed = await post('https://bbs.hqtui.com', { 'x-real-ip': '203.0.113.9', 'cf-connecting-ip': '198.51.100.1' });
    assert.equal(spoofed.status, 429);
  });
});
