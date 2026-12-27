import { strict as assert } from 'node:assert';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

const scratch = mkdtempSync(join(tmpdir(), 'tsbb-mount-'));
process.env.TSBB_DATABASE_URL = `file:${join(scratch, 'board.db')}`;
process.env.TSBB_BASE_URL = 'http://localhost:3994/bbs';
process.env.TSBB_SESSION_SECRET = 'test-secret';
process.env.TSBB_MAIL_TRANSPORT = 'console';

const { seed } = await import('../packages/db/src/seed.ts');
const { boot } = await import('../apps/server/src/index.ts');
const { mountAt, rewriteBody } = await import('../apps/server/src/mount.ts');
const { boardUrl, basePathOf } = await import('../packages/plugin-api/src/index.ts');
const db = await import('../packages/db/src/index.ts');

let fetch: (req: Request) => Response | Promise<Response>;
const get = (p: string) => fetch(new Request(`http://localhost:3994${p}`, { redirect: 'manual' }));

describe('a board mounted under a path', () => {
  before(async () => {
    await seed({ quiet: true });
    const { app, baseUrl } = await boot({ listen: false });
    fetch = mountAt(basePathOf(baseUrl), app.fetch);
  });
  after(() => db.setDb(null));

  it('builds absolute URLs that keep the prefix', () => {
    assert.equal(boardUrl('/t/1', 'https://c0upons.pwa.pit.world/bbs'), 'https://c0upons.pwa.pit.world/bbs/t/1');
    assert.equal(boardUrl('/t/1', 'https://c0upons.pwa.pit.world/bbs/'), 'https://c0upons.pwa.pit.world/bbs/t/1');
    assert.equal(boardUrl('/t/1?x=1', 'https://tsbb.pwa.pit.world'), 'https://tsbb.pwa.pit.world/t/1?x=1');
    assert.equal(boardUrl('https://example.com/a', 'https://tsbb.pwa.pit.world/bbs'), 'https://example.com/a');
    assert.equal(basePathOf('https://tsbb.pwa.pit.world'), '');
    assert.equal(basePathOf('https://c0upons.pwa.pit.world/bbs/'), '/bbs');
  });

  it('serves the index with every root-relative link prefixed', async () => {
    const response = await get('/bbs');
    assert.equal(response.status, 200);
    const page = await response.text();
    const links = [...page.matchAll(/\s(?:href|src|action)="(\/[^"]*)"/g)].map((m) => m[1]);
    assert.ok(links.length > 5, 'the page has links');
    const stray = links.filter((l) => l !== undefined && !l.startsWith('/bbs/') && l !== '/bbs' && !l.startsWith('//'));
    assert.deepEqual(stray, []);
    assert.match(page, /rel="canonical" href="http:\/\/localhost:3994\/bbs\//);
  });

  it('serves the stylesheet the page links to', async () => {
    const page = await (await get('/bbs')).text();
    const css = /href="(\/bbs\/assets\/app\.[0-9a-f]+\.css)"/.exec(page)?.[1];
    assert.ok(css);
    const response = await get(css);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /text\/css/);
  });

  it('redirects paths outside the prefix into it, but answers /healthz', async () => {
    const response = await get('/latest?page=2');
    assert.equal(response.status, 308);
    assert.equal(response.headers.get('location'), '/bbs/latest?page=2');
    assert.equal((await get('/healthz')).status, 200);
  });

  it('prefixes the manifest and the service worker', async () => {
    const manifest = (await (await get('/bbs/manifest.webmanifest')).json()) as { start_url: string; scope: string };
    assert.equal(manifest.start_url, '/bbs/');
    assert.equal(manifest.scope, '/bbs/');

    const sw = await get('/bbs/sw.js');
    assert.equal(sw.headers.get('service-worker-allowed'), '/bbs/');
    const source = await sw.text();
    assert.ok(source.includes("startsWith('/bbs/api/')"));
    assert.ok(source.includes("'/bbs/offline'"));
    assert.match(await (await get('/bbs/register-sw.js')).text(), /register\('\/bbs\/sw\.js'\)/);
  });

  it('prefixes redirects and cookie paths from the app', async () => {
    const stub = mountAt('/bbs', async (_request: Request) => {
      const headers = new Headers({ location: '/login' });
      headers.append('set-cookie', 'tsbb_session=abc; Path=/; HttpOnly');
      headers.append('set-cookie', 'other=1; Path=/settings');
      return new Response(null, { status: 302, headers });
    });
    const response = await stub(new Request('http://localhost:3994/bbs/whatever'));
    assert.equal(response.headers.get('location'), '/bbs/login');

    // The site around the board shares its host; a redirect there is not ours.
    const toHost = mountAt('/bbs', async (_request: Request) =>
      new Response(null, { status: 302, headers: { location: 'http://localhost:3994/api/v1/bridge/authorize?x=1' } }),
    );
    const out = await toHost(new Request('http://localhost:3994/bbs/auth/bridge'));
    assert.equal(out.headers.get('location'), 'http://localhost:3994/api/v1/bridge/authorize?x=1');
    assert.deepEqual(response.headers.getSetCookie(), [
      'tsbb_session=abc; Path=/bbs; HttpOnly',
      'other=1; Path=/bbs/settings',
    ]);
  });
});

describe('rewriteBody and paths already under the mount', () => {
  it('prefixes a bare root-relative link but leaves an already-mounted one alone', () => {
    // The #47 case: a post body links to /bbs/f/x (already prefixed) and to
    // /f/y (not). Only the second should gain the prefix.
    const html = '<a href="/f/help">a</a> <a href="/bbs/f/desktop-agents">b</a>';
    assert.equal(
      rewriteBody(html, 'text/html', '/bbs'),
      '<a href="/bbs/f/help">a</a> <a href="/bbs/f/desktop-agents">b</a>',
    );
  });

  it('treats the mount root itself as already mounted', () => {
    assert.equal(rewriteBody('<a href="/bbs">home</a>', 'text/html', '/bbs'), '<a href="/bbs">home</a>');
  });

  it('does not mistake a sibling path that merely starts with the prefix text', () => {
    // /bbsx is not under /bbs, so it must still be prefixed.
    assert.equal(
      rewriteBody('<a href="/bbsx/y">a</a>', 'text/html', '/bbs'),
      '<a href="/bbs/bbsx/y">a</a>',
    );
  });

  it('still skips protocol-relative and absolute URLs', () => {
    const html = '<img src="//cdn.example/x.png"><a href="https://x.test/y">z</a>';
    assert.equal(rewriteBody(html, 'text/html', '/bbs'), html);
  });

  it('leaves an already-mounted css url() alone', () => {
    assert.equal(
      rewriteBody('a{background:url(/bbs/assets/x.png)}', 'text/css', '/bbs'),
      'a{background:url(/bbs/assets/x.png)}',
    );
    assert.equal(
      rewriteBody('a{background:url(/assets/x.png)}', 'text/css', '/bbs'),
      'a{background:url(/bbs/assets/x.png)}',
    );
  });
});
