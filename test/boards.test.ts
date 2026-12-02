import { strict as assert } from 'node:assert';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, describe, it } from 'node:test';

/**
 * The tsbb network page on an ordinary board: a mirror of the directory hub.
 * Live numbers are switched off so the test never touches the network; the
 * list comes from the board_directory table the migration seeds.
 */
const scratch = mkdtempSync(join(tmpdir(), 'tsbb-boards-'));
process.env.TSBB_DATABASE_URL = `file:${join(scratch, 'board.db')}`;
process.env.TSBB_BASE_URL = 'http://localhost:3996';
process.env.TSBB_SESSION_SECRET = 'test-secret';
process.env.TSBB_MAIL_TRANSPORT = 'console';
process.env.TSBB_NETWORK_STATS = 'off';
delete process.env.TSBB_DIRECTORY;
delete process.env.TSBB_DIRECTORY_URL;

const { seed } = await import('../packages/db/src/seed.ts');
const { boot } = await import('../apps/server/src/index.ts');
const { visibleBoards } = await import('../apps/server/src/routes/boards.ts');
const { listBoards, syncFromHub, normalizeBoardUrl, isDirectoryHub } = await import('../apps/server/src/directory.ts');

let app: { fetch: (req: Request) => Response | Promise<Response> };
const get = (path: string, init: RequestInit = {}) =>
  app.fetch(new Request(`http://localhost:3996${path}`, { redirect: 'manual', ...init }));

describe('the tsbb network', () => {
  before(async () => {
    await seed({ quiet: true });
    app = (await boot({ listen: false })).app;
  });

  it('lists the boards from the database, with a way to add one', async () => {
    const response = await get('/boards');
    assert.equal(response.status, 200);
    const page = await response.text();
    assert.match(page, /The tsbb network/);
    assert.match(page, /href="https:\/\/tsbb\.pwa\.pit\.world"/);
    assert.match(page, /href="https:\/\/w3bs\.org\/bbs"/);
    assert.match(page, /Add your board/);
    assert.match(page, /href="https:\/\/tsbb\.pwa\.pit\.world\/boards\/submit"/);
  });

  it('keeps every board boards.json used to list', async () => {
    const boards = await listBoards();
    assert.equal(boards.length, 17);
    assert.ok(boards.every((b) => b.source === 'seed' && b.enrichedAt === null));
  });

  it('answers the other names for the page with a redirect', async () => {
    for (const path of ['/partners', '/instances', '/network']) {
      const response = await get(path);
      assert.equal(response.status, 301, path);
      assert.equal(response.headers.get('location'), '/boards');
    }
  });

  it('serves the list as JSON, pointing at the hub for submissions', async () => {
    const body = (await (await get('/api/v1/boards')).json()) as {
      boards: { url: string; listing: string }[];
      submit: string;
      api: string;
    };
    assert.ok(body.boards.some((board) => board.url === 'https://tsbb.pwa.pit.world'));
    assert.equal(body.submit, 'https://tsbb.pwa.pit.world/boards/submit');
    assert.equal(body.api, 'https://tsbb.pwa.pit.world/api/submit/bulk');
  });

  it('sends submissions on a mirror to the hub', async () => {
    assert.equal(isDirectoryHub('http://localhost:3996'), false);
    const page = await get('/boards/submit');
    assert.equal(page.status, 302);
    assert.equal(page.headers.get('location'), 'https://tsbb.pwa.pit.world/boards/submit');

    const post = await get('/api/submit/bulk', { method: 'POST', body: 'https://bbs.hqtui.com' });
    assert.equal(post.status, 307, 'a 307 keeps the POST and its body');
    assert.equal(post.headers.get('location'), 'https://tsbb.pwa.pit.world/api/submit/bulk');

    const status = await get('/api/submit/bulk/b_abc123?stream=1');
    assert.equal(status.headers.get('location'), 'https://tsbb.pwa.pit.world/api/submit/bulk/b_abc123?stream=1');
  });

  it('links the page from the footer and the sitemap', async () => {
    assert.match(await (await get('/')).text(), /href="\/boards"/);
    assert.match(await (await get('/sitemaps/pages.xml')).text(), /\/boards</);
  });

  it('copies the hub list into its own table', async () => {
    const hub = {
      boards: [
        {
          url: 'https://bbs.newboard.dev',
          name: 'newboard',
          about: 'A board that joined through the hub.',
          description: 'Talk about new boards.',
          category: 'tech',
          tags: ['boards'],
          screenshot: 'https://tsbb.pwa.pit.world/uploads/0123456789abcdef0123456789abcdef.webp',
          favicon: 'javascript:alert(1)',
          members: 3,
          topics: 4,
          posts: 9,
          latestPostAt: 1,
        },
        { url: 'not a url', name: 'junk' },
      ],
    };
    const fake = (async () => new Response(JSON.stringify(hub), { headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
    assert.equal(await syncFromHub(fake), 1);
    const row = (await listBoards()).find((b) => b.url === 'https://bbs.newboard.dev');
    assert.ok(row);
    assert.equal(row.source, 'network');
    assert.equal(row.posts, 9);
    assert.equal(row.category, 'tech');
    assert.match(row.screenshotUrl ?? '', /^https:\/\/tsbb\.pwa\.pit\.world\/uploads\//);
    assert.equal(row.faviconUrl, null, 'only https URLs are copied');
    const page = await (await get('/boards')).text();
    assert.match(page, /newboard/);
    assert.match(page, /class="board-shot"/);
  });

  it('keys boards by a normalised URL', () => {
    assert.equal(normalizeBoardUrl('W3BS.org/bbs/'), 'https://w3bs.org/bbs');
    assert.equal(normalizeBoardUrl('http://bbs.hqtui.com:443/?x=1#y'), 'https://bbs.hqtui.com');
    assert.equal(normalizeBoardUrl('ftp://x.dev'), null);
  });

  it('hides a board with no topics but keeps one that did not answer', () => {
    const boards = [
      { name: 'a', topics: 0, posts: 0 },
      { name: 'b', topics: 9, posts: 30 },
      { name: 'c', topics: null, posts: null },
    ];
    assert.deepEqual(
      visibleBoards(boards).map((row) => row.name),
      ['b', 'c'],
    );
  });
});
