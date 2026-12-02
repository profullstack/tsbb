import type { Context } from 'hono';
import { Hono } from 'hono';
import { html } from 'hono/html';
import { mountHono } from '@profullstack/bulk-submit/hono';
import { SCRIPT as BULK_SCRIPT, STYLES as BULK_STYLES } from '@profullstack/bulk-submit/ui';
import { LimitError } from '@profullstack/bulk-submit';
import { Badge, Card, CardContent, TimeAgo } from '@tsbb/ui';
import { render, type AppEnv, type Services } from '../context.ts';
import { allowance, createBoardBulk, cutToAllowance, LIMITS, type BoardBulk } from '../bulk.ts';
import {
  directoryUrl,
  isDirectoryHub,
  listBoards,
  refreshInBackground,
  type DirectoryBoard,
} from '../directory.ts';

/**
 * The tsbb network: every board that runs tsbb, listed on every board.
 *
 * The list lives in the database (board_directory). The directory hub,
 * tsbb.pwa.pit.world, takes submissions: paste board URLs at /boards/submit
 * (or POST /api/submit/bulk, `tsbb boards submit`, the MCP tools) and each one
 * is checked for a live tsbb API, described, photographed and listed with no
 * human step. Every other board mirrors the hub's list into its own table, so
 * a self-hosted board shows the whole network and keeps showing it when the
 * hub is down.
 *
 * Numbers come from each board's own /api/v1/stats, refreshed in the
 * background at most every ten minutes, never in front of a page view.
 *
 * A board that answers with zero topics is left off the page: an empty room
 * is a worse advertisement than no room. A board whose numbers are unknown
 * stays listed, because one failed fetch says nothing about the board.
 */

export const SUBMIT_PATH = '/api/submit/bulk';

/** The boards worth showing, busiest first; unknown numbers sort last but stay. */
export function visibleBoards<T extends { topics: number | null; posts: number | null }>(boards: T[]): T[] {
  return boards
    .filter((board) => board.topics === null || board.topics > 0)
    .sort((a, b) => (b.posts ?? -1) - (a.posts ?? -1));
}

/** One board as the API (and every mirror) sees it. */
function publicBoard(board: DirectoryBoard, base: string) {
  return {
    url: board.url,
    name: board.name,
    about: board.about,
    description: board.description,
    longDescription: board.longDescription,
    category: board.category,
    tags: board.tags,
    screenshot: board.screenshotUrl,
    favicon: board.faviconUrl,
    members: board.members,
    topics: board.topics,
    posts: board.posts,
    latestPostAt: board.latestPostAt,
    listing: `${base}/boards/${board.id}`,
    listedAt: new Date(board.createdAt).toISOString(),
  };
}

/**
 * The caller's address, from the header this deployment's own proxy sets
 * (X-Real-IP behind Caddy or nginx), never CF-Connecting-IP: without
 * Cloudflare in front anybody can send that header and pick their own IP.
 */
export function clientIp(c: Context): string {
  const header = (process.env.TSBB_CLIENT_IP_HEADER?.trim() || 'x-real-ip').toLowerCase();
  const direct = c.req.header(header)?.split(',')[0]?.trim();
  if (direct) return direct;
  const forwarded = c.req.header('x-forwarded-for')?.split(',')[0]?.trim();
  return forwarded || 'unknown';
}

function shotOf(board: DirectoryBoard) {
  return board.screenshotUrl
    ? html`<img class="board-shot" src="${board.screenshotUrl}" alt="${board.name}, its front page" loading="lazy" width="960" height="600">`
    : html`<div class="board-shot-empty">no screenshot yet</div>`;
}

function statsLine(board: DirectoryBoard) {
  return html`<div class="board-card-meta">
    ${board.category ? Badge(board.category, 'secondary') : ''}
    <span>${board.topics ?? '?'} topics</span>
    <span>${board.posts ?? '?'} posts</span>
    <span>${board.members ?? '?'} members</span>
    <span>last post ${board.latestPostAt ? TimeAgo(board.latestPostAt) : 'unknown'}</span>
  </div>`;
}

export function boardsRoutes(services: Services) {
  const app = new Hono<AppEnv>();
  const here = services.baseUrl.replace(/\/+$/, '');
  const hub = isDirectoryHub(services.baseUrl);
  const hubUrl = hub ? here : directoryUrl();

  // The words people reach for when they look for this page.
  for (const alias of ['/partners', '/instances', '/network']) {
    app.get(alias, (c) => c.redirect('/boards', 301));
  }

  app.get('/api/v1/boards', async (c) => {
    void refreshInBackground(services.baseUrl);
    const boards = await listBoards();
    const rows = c.req.query('all') ? boards : visibleBoards(boards);
    return c.json({
      boards: rows.map((board) => publicBoard(board, here)),
      directory: hubUrl,
      submit: `${hubUrl}/boards/submit`,
      api: `${hubUrl}${SUBMIT_PATH}`,
    });
  });

  app.get('/boards', async (c) => {
    void refreshInBackground(services.baseUrl);
    const rows = visibleBoards(await listBoards());

    const body = html`
      <div class="page-head">
        <div>
          <h1 class="page-title">The tsbb network</h1>
          <p class="page-subtitle">${rows.length} boards running tsbb. Pick one and say hello.</p>
        </div>
        <div><a class="btn btn-outline" href="${hub ? '/boards/submit' : `${hubUrl}/boards/submit`}">Add boards</a></div>
      </div>
      <div class="board-grid">
        ${rows.map(
          (board) => html`<article class="board-card">
            <a href="${board.url}" rel="noopener" tabindex="-1" aria-hidden="true">${shotOf(board)}</a>
            <div class="board-card-title">
              ${board.faviconUrl ? html`<img src="${board.faviconUrl}" alt="" loading="lazy" width="16" height="16">` : ''}
              <a href="${board.url}" rel="noopener">${board.name}</a>${board.url === here ? html`<span class="small muted">(you are here)</span>` : ''}
            </div>
            <div class="board-card-body">
              ${board.about ? html`<p>${board.about}</p>` : ''}
              ${board.description && board.description !== board.about ? html`<p class="small">${board.description}</p>` : ''}
              <p class="small"><a href="${hub ? `/boards/${board.id}` : board.url}">${new URL(board.url).host}${new URL(board.url).pathname === '/' ? '' : new URL(board.url).pathname}</a></p>
            </div>
            ${statsLine(board)}
          </article>`,
        )}
      </div>
      ${Card(
        CardContent(html`<h2>Add your board</h2>
          <p>
            tsbb is free and MIT licensed, and a board is one Node process and a SQLite file:
            <a href="https://github.com/profullstack/tsbb#readme">set one up</a>, then
            <a href="${hub ? '/boards/submit' : `${hubUrl}/boards/submit`}">paste its URL here</a>. It is checked,
            described and listed on its own within minutes, here and on every other tsbb board. Paste as many as you like.
          </p>
          <p class="small muted">Boards with no topics yet are left off until their first post. The list is also at
            <a href="/api/v1/boards">/api/v1/boards</a>, and <code>tsbb boards submit &lt; urls.txt</code> submits from a terminal.</p>`),
      )}`;

    return render(c, services, {
      title: 'The tsbb network',
      description: 'Every bulletin board running tsbb, with live topic and post counts. Join one, or add your own.',
      body,
    });
  });

  // Everything below takes submissions, which only the hub does. A mirror sends
  // people (and the CLI, and MCP clients) there; a 307 keeps a POST a POST, and
  // fetch drops the Authorization header on the way to another origin.
  if (!hub) {
    app.get('/boards/submit', (c) => c.redirect(`${hubUrl}/boards/submit`, 302));
    app.all(SUBMIT_PATH, (c) => c.redirect(`${hubUrl}${SUBMIT_PATH}`, 307));
    app.all(`${SUBMIT_PATH}/*`, (c) => c.redirect(`${hubUrl}${new URL(c.req.url).pathname}${new URL(c.req.url).search}`, 307));
    return app;
  }

  let engine: BoardBulk | null = null;
  const bulk = () => (engine ??= createBoardBulk({ baseUrl: services.baseUrl, pollMs: 3000 }));

  // A deploy or a crash mid-batch: pick the queue back up once the board is up.
  if (process.env.TSBB_NETWORK_STATS !== 'off') {
    setTimeout(() => {
      const e = bulk();
      e.store
        .pending()
        .then((n) => n > 0 && e.bulk.start())
        .catch(() => {});
    }, 5000).unref?.();
  }

  app.get('/boards/submit.js', (c) =>
    c.body(BULK_SCRIPT, 200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'public, max-age=3600' }),
  );
  app.get('/boards/submit.css', (c) =>
    c.body(BULK_STYLES, 200, { 'content-type': 'text/css; charset=utf-8', 'cache-control': 'public, max-age=3600' }),
  );
  app.get('/indexnow-key.txt', (c) => {
    const key = process.env.INDEXNOW_KEY?.trim();
    return key ? c.text(key) : c.notFound();
  });

  app.get('/boards/submit', async (c) => {
    const viewer = c.get('viewer');
    const cap = viewer.isAdmin
      ? 'As an administrator you are not capped.'
      : viewer.user
        ? `Signed in: up to ${LIMITS.memberPerDay} a day.`
        : `Anonymous: up to ${LIMITS.anonymousPerDay} a day from one address. Sign in, or use a tsbb_ API token, for ${LIMITS.memberPerDay}.`;
    const body = html`
      <link rel="stylesheet" href="/boards/submit.css">
      <div class="page-head">
        <div>
          <h1 class="page-title">Add boards to the tsbb network</h1>
          <p class="page-subtitle">Paste board URLs, one per line. Each is checked for a live tsbb board, described, photographed and listed on its own.</p>
        </div>
      </div>
      ${Card(
        CardContent(html`<section class="bulk-submit" data-action="${SUBMIT_PATH}">
          <form>
            <label for="bs-domains" class="sr-only">Board URLs</label>
            <textarea id="bs-domains" name="domains" spellcheck="false" autocomplete="off" placeholder="https://bbs.example.com&#10;https://example.org/bbs"></textarea>
            <div class="bs-bar"><button type="submit">Submit boards</button><span class="bs-count">0 domains</span></div>
          </form>
          <p class="bs-summary" aria-live="polite"></p>
          <ol></ol>
          <details class="bs-rejected" hidden><summary></summary><ul></ul></details>
          <script src="/boards/submit.js" defer></script>
        </section>`),
      )}
      ${Card(
        CardContent(html`<h2>What happens to each URL</h2>
          <p><b>Validate</b>: it resolves, answers over HTTPS and is not parked. <b>Scan</b>: reputation, adult content and
            robots signals. Then the board itself is asked: a URL that does not answer <code>/api/v1</code> as a tsbb board is
            rejected as <i>not a tsbb board</i>. <b>Enrich</b>: its own name, tagline and numbers, a screenshot and a short
            description (c0mpute first). <b>Publish</b>: listed here and on every other tsbb board.</p>
          <p class="small muted">${cap} The same thing from a terminal: <code>tsbb boards submit &lt; urls.txt</code>, or
            <code>POST ${here}${SUBMIT_PATH}</code> with <code>{"domains": "..."}</code>.</p>`),
      )}`;
    return render(c, services, {
      title: 'Add boards',
      description: 'Paste the URLs of tsbb boards to list them in the tsbb network, checked and described automatically.',
      body,
    });
  });

  app.get('/boards/:id{[0-9]+}', async (c) => {
    const id = Number(c.req.param('id'));
    const board = (await listBoards()).find((b) => b.id === id);
    if (!board) return c.notFound();
    const body = html`
      <div class="page-head">
        <div>
          <h1 class="page-title">${board.name}</h1>
          <p class="page-subtitle">${board.about}</p>
        </div>
        <div><a class="btn" href="${board.url}" rel="noopener">Visit the board</a></div>
      </div>
      ${Card(
        CardContent(html`
          ${board.screenshotUrl ? html`<p><img class="board-detail-shot" src="${board.screenshotUrl}" alt="${board.name}, its front page" width="960" height="600"></p>` : ''}
          ${board.longDescription ? html`<p>${board.longDescription}</p>` : board.description ? html`<p>${board.description}</p>` : ''}
          ${board.tags.length ? html`<p class="small muted">${board.tags.join(', ')}</p>` : ''}
          <p><a href="${board.url}" rel="noopener">${board.url}</a></p>`),
      )}
      ${Card(CardContent(statsLine(board), { flush: true }))}
      <p class="small"><a href="/boards">Every board in the tsbb network</a></p>`;
    return render(c, services, {
      title: board.name,
      description: board.description ?? board.about ?? `${board.name}, a tsbb board.`,
      canonical: `${here}/boards/${board.id}`,
      body,
    });
  });

  app.get(SUBMIT_PATH, (c) => c.redirect('/boards/submit', 302));

  app.post(SUBMIT_PATH, async (c) => {
    const viewer = c.get('viewer');
    // A browser form on another site cannot spend a signed-in member's allowance.
    const origin = c.req.header('origin');
    if (origin && !viewer.viaToken && origin !== new URL(here).origin) {
      return c.json({ error: 'forbidden', detail: 'cross-site submission refused' }, 403);
    }
    const role = viewer.isAdmin && !viewer.viaToken ? 'admin' : viewer.user ? 'member' : 'anonymous';
    const who = { account: viewer.user ? `user:${viewer.user.id}` : null, ip: clientIp(c) };

    const type = c.req.header('content-type') ?? '';
    let blob: unknown;
    if (/application\/json/i.test(type)) {
      const parsed = (await c.req.json().catch(() => null)) as Record<string, unknown> | string | unknown[] | null;
      blob =
        parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed.domains ?? parsed.urls ?? parsed.boards ?? parsed.list ?? null)
          : parsed;
    } else if (/form/i.test(type)) {
      const form = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
      blob = (form as Record<string, unknown>).domains ?? (form as Record<string, unknown>).urls ?? null;
    } else {
      blob = await c.req.text();
    }
    if (blob == null || (typeof blob === 'string' && !blob.trim())) {
      return c.json({ error: 'bad_request', detail: 'send { "domains": "..." } as JSON, a text/plain body, or a form field named domains' }, 400);
    }
    if (typeof blob === 'string' && blob.length > 2_000_000) return c.json({ error: 'too_large' }, 413);

    const engine = bulk();
    const used = role === 'admin' ? 0 : await engine.used(who);
    const { room, cap } = allowance(role, used);
    const cut = cutToAllowance(blob, room);
    if (!cut.inputs.length && room === 0 && cut.overCap > 0) {
      c.header('retry-after', '3600');
      return c.json({ error: 'rate_limited', detail: `daily limit of ${cap} boards reached`, limit: { cap, used } }, 429);
    }
    try {
      // The lines intake rejected ride along so the batch records why.
      const result = await engine.bulk.submit([...cut.inputs, ...cut.rejected.map((r) => r.input)], {
        account: who.account,
        ip: who.ip,
      });
      engine.bulk.start();
      return c.json(
        {
          ...result,
          rejected: result.rejected.slice(0, 200),
          duplicates: result.duplicates + cut.duplicates,
          truncated: result.truncated + cut.overCap,
          statusUrl: `${here}${SUBMIT_PATH}/${result.batchId}`,
          streamUrl: `${here}${SUBMIT_PATH}/${result.batchId}?stream=1`,
          pageUrl: `${here}/boards/submit#batch=${result.batchId}`,
          limit: { cap: Number.isFinite(cap) ? cap : null, used: used + result.accepted },
        },
        202,
      );
    } catch (error) {
      if (error instanceof LimitError) {
        const e = error as LimitError & { rejected?: unknown[] };
        return c.json(
          { error: e.status === 429 ? 'rate_limited' : 'bad_request', detail: e.message, rejected: e.rejected ?? cut.rejected },
          e.status as 400 | 429,
        );
      }
      throw error;
    }
  });

  // Status and the live stream come from bulk-submit itself. publicOrigin pins
  // the links it builds to this board's own address, not whatever Host the
  // proxy passed in.
  const lazy = new Hono<AppEnv>();
  let mounted = false;
  app.all(`${SUBMIT_PATH}/*`, async (c) => {
    if (!mounted) {
      mountHono(lazy, bulk().bulk, { basePath: SUBMIT_PATH, publicOrigin: here, page: false });
      mounted = true;
    }
    return lazy.fetch(c.req.raw, c.env);
  });

  return app;
}

