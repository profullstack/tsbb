import { Hono } from 'hono';
import { getCookie } from 'hono/cookie';
import type { Context } from 'hono';
import { boardUrl, loadSettings, touchLastSeen, viewerFromToken } from '@tsbb/core';
import { Card, CardContent, Empty, fontFile, lookScriptForHash, stylesheet, stylesheetForHash } from '@tsbb/ui';
import type { Registry } from '@tsbb/plugin-host';
import type { PluginRequest, Viewer } from '@tsbb/plugin-api';
import { readTheme, render, resolveViewer, type AppEnv, type Services } from './context.ts';
import { bridgeConfig, coinpayConfig, wantsSilentSignIn } from './bridge.ts';
import { adminRoutes } from './routes/admin.ts';
import { pwaRoutes } from './routes/pwa.ts';
import { apiRoutes } from './routes/api.ts';
import { boardRoutes } from './routes/board.ts';
import { boardsRoutes } from './routes/boards.ts';
import { discoverRoutes } from './routes/discover.ts';
import { discoveryRoutes } from './routes/discovery.ts';
import { docsRoutes } from './routes/docs.ts';
import { legalRoutes } from './routes/legal.ts';
import { mcpRoutes } from './routes/mcp.ts';
import { userRoutes } from './routes/user.ts';
import { authRoutes } from './routes/auth.ts';
import { writeRoutes } from './routes/write.ts';
import { communityRoutes } from './routes/community.ts';
import { messageRoutes } from './routes/messages.ts';
import { settingsRoutes } from './routes/settings.ts';

export function createApp(registry: Registry, baseUrl: string): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const services: Services = { registry, baseUrl, bridge: bridgeConfig(baseUrl), coinpay: coinpayConfig(baseUrl) };

  /*
   * The stylesheet is served under a content hash, so it can be cached for a
   * year safely: the URL changes the moment the bytes do. A stable filename
   * with a long max-age is how a CSS fix ends up invisible to everybody who
   * already visited.
   */
  /*
   * The stylesheet is served under a content hash, so it can be cached for a
   * year safely: the URL changes the moment the bytes do. A stable filename
   * with a long max-age is how a CSS fix ends up invisible to everyone who has
   * already visited.
   *
   * The hash is parsed out of the filename rather than captured by a route
   * pattern. A pattern with literal dots on both sides of a parameter is easy
   * to write and does not match, and the failure is silent — every request
   * falls through to the 404 handler and the board renders unstyled.
   */
  // Fonts a skin ships. Immutable for the same reason: a new face is a new name.
  app.get('/assets/fonts/:file', (c) => {
    const font = fontFile(c.req.param('file'));
    if (!font) return c.notFound();
    return c.body(new Uint8Array(font), 200, {
      'content-type': 'font/woff2',
      'cache-control': 'public, max-age=31536000, immutable',
    });
  });

  app.get('/assets/:file', (c) => {
    const script = /^look\.([0-9a-f]+)\.js$/.exec(c.req.param('file'));
    if (script?.[1]) {
      const js = lookScriptForHash(script[1]);
      if (!js) return c.body('', 200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' });
      return c.body(js, 200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'public, max-age=31536000, immutable' });
    }
    const match = /^app\.([0-9a-f]+)\.css$/.exec(c.req.param('file'));
    if (!match?.[1]) return c.notFound();

    // Any skin's hash is valid: a reader mid-navigation when the board switches
    // skins must still get the sheet their page asked for.
    const sheet = stylesheetForHash(match[1]);
    if (!sheet) return c.redirect(`/assets/app.${stylesheet('modern').hash}.css`, 302);

    return c.body(sheet.css, 200, {
      'content-type': 'text/css; charset=utf-8',
      'cache-control': 'public, max-age=31536000, immutable',
    });
  });

  /*
   * One canonical host.
   *
   * www is redirected, never served. Serving both means two origins for the
   * same board, and a session cookie set on one is not sent to the other — so a
   * magic link opened on www signs you in to a host you then leave, and a
   * passkey registered on the apex cannot be asserted on www at all.
   *
   * 308 rather than 302 because only 308 requires the method and body to be
   * preserved: a form POST to www must arrive at the apex as the same POST.
   */
  const canonicalHost = (() => {
    try {
      return new URL(baseUrl).host;
    } catch {
      return null;
    }
  })();

  app.use('*', async (c, next) => {
    const url = new URL(c.req.url);
    if (canonicalHost && url.host !== canonicalHost && url.host === `www.${canonicalHost}`) {
      // boardUrl keeps a mount prefix: under /bbs this path arrives without it.
      return c.redirect(boardUrl(url.pathname + url.search, baseUrl), 308);
    }
    await next();
  });

  /*
   * One canonical path, too.
   *
   * Every route here is written without a trailing slash, and a request for
   * `/docs/` used to fall through to the 404 page. Crawlers try both forms
   * constantly, and a link checker reports each one as a broken link on the
   * page it came from. A permanent redirect keeps the slash-less form the only
   * one that ever gets indexed. GET and HEAD only: a form posted to the wrong
   * path should fail loudly rather than be silently re-addressed.
   */
  app.use('*', async (c, next) => {
    const url = new URL(c.req.url);
    if (
      url.pathname.length > 1 &&
      url.pathname.endsWith('/') &&
      (c.req.method === 'GET' || c.req.method === 'HEAD')
    ) {
      url.pathname = url.pathname.replace(/\/+$/, '');
      return c.redirect(url.pathname + url.search, 301);
    }
    await next();
  });

  app.use('*', async (c, next) => {
    // A bearer token identifies API clients (the TUI); a cookie identifies
    // browsers. A token never confers admin, whatever it was minted with.
    const authorization = c.req.header('authorization');
    const viewer: Viewer = authorization?.startsWith('Bearer ')
      ? await viewerFromToken(authorization.slice(7).trim())
      : await resolveViewer(c);

    const settings = await loadSettings();
    c.set('viewer', viewer);
    c.set('settings', settings);
    c.set('theme', readTheme(c, settings as Record<string, unknown>));

    if (viewer.user) {
      // Fire and forget: a presence write must never delay a page.
      void touchLastSeen(viewer.user.id).catch(() => {});
    }

    // Signed in on the host site but not here: take a silent detour through
    // it and come back signed in. Nothing is shown either way.
    const bridge = services.bridge;
    if (
      bridge &&
      !viewer.user &&
      !viewer.viaToken &&
      wantsSilentSignIn(bridge, {
        method: c.req.method,
        path: new URL(c.req.url).pathname,
        accept: c.req.header('accept') ?? '',
        userAgent: c.req.header('user-agent') ?? '',
        cookie: (name) => getCookie(c, name),
      })
    ) {
      const here = new URL(c.req.url);
      return c.redirect(`/auth/bridge?prompt=none&return=${encodeURIComponent(here.pathname + here.search)}`, 302);
    }
    await next();
  });

  /*
   * Content-Security-Policy, assembled through a filter so a plugin can widen
   * it for what it actually needs and the permission disappears when the plugin
   * is disabled.
   *
   * The base policy has no 'unsafe-inline' anywhere, which the board can afford
   * because it ships no inline styles and no script at all. That is precisely
   * why the ads plugin uses the cross-origin frame endpoint rather than ad.js:
   * ad.js renders its creative into a srcdoc iframe, and a srcdoc document
   * inherits this policy.
   */
  const secure = baseUrl.startsWith('https://');
  app.use('*', async (c, next) => {
    await next();

    // On every response, not only pages: a browser learns the rule from
    // whichever response it sees first, and that is as likely to be the
    // stylesheet as the document. Only when the board is actually served over
    // https — the header is ignored on http, but sending it there would
    // still be a lie about the deployment.
    if (secure && !c.res.headers.has('strict-transport-security')) {
      c.res.headers.set('strict-transport-security', 'max-age=31536000; includeSubDomains');
    }

    if (!c.res.headers.get('content-type')?.includes('text/html')) return;

    const base: Record<string, string[]> = {
      'default-src': ["'self'"],
      // 'self' rather than 'none' only because of /register-sw.js and /sw.js.
      // Still no 'unsafe-inline' and no third-party origin anywhere: the board
      // serves exactly two scripts, both of its own, both optional.
      'script-src': ["'self'"],
      'worker-src': ["'self'"],
      'manifest-src': ["'self'"],
      'style-src': ["'self'"],
      'img-src': ["'self'", 'data:', 'https:'],
      'font-src': ["'self'"],
      'connect-src': ["'self'"],
      'frame-src': ["'self'"],
      'frame-ancestors': ["'none'"],
      'form-action': ["'self'"],
      'base-uri': ["'none'"],
      'object-src': ["'none'"],
    };

    const url = new URL(c.req.url);
    const directives = await registry.bus.applyFilter('security:csp', base, {
      viewer: c.get('viewer'),
      url,
      settings: (c.get('settings') ?? {}) as Record<string, unknown>,
    });

    c.res.headers.set(
      'content-security-policy',
      Object.entries(directives)
        .map(([name, values]) => `${name} ${[...new Set(values)].join(' ')}`)
        .join('; '),
    );
    c.res.headers.set('referrer-policy', 'strict-origin-when-cross-origin');
    c.res.headers.set('x-content-type-options', 'nosniff');
    // frame-ancestors above is the real control; this is the same rule for
    // the clients that predate it.
    c.res.headers.set('x-frame-options', 'DENY');
    // The board asks for none of these, so say so.
    c.res.headers.set(
      'permissions-policy',
      'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()',
    );

    /*
     * A page is personal the moment somebody is signed in — it carries their
     * name, their unread count, their draft — so it must never sit in a shared
     * cache. A guest's page is the same for every guest and can be held for a
     * minute, which is what lets a crawler or a CDN revalidate cheaply. Vary
     * on the cookie so the two never share an entry.
     */
    if (!c.res.headers.has('cache-control')) {
      c.res.headers.set(
        'cache-control',
        c.get('viewer')?.user ? 'private, no-cache' : 'public, max-age=60, must-revalidate',
      );
      c.res.headers.append('vary', 'Cookie');
    }
  });

  app.route('/', pwaRoutes(services));
  app.route('/', apiRoutes(services));
  /*
   * The MCP tools reach the board by dispatching back through this same app, so
   * they are answered by the routes above rather than by a second copy of them.
   * The closure resolves `app` when a request arrives, not now.
   */
  app.route('/', mcpRoutes(services, (request) => app.fetch(request)));
  app.route('/', authRoutes(services));
  app.route('/', adminRoutes(services));
  app.route('/', userRoutes(services));
  app.route('/', docsRoutes(services));
  app.route('/', legalRoutes(services));
  app.route('/', discoveryRoutes(services));
  app.route('/', discoverRoutes(services));
  app.route('/', boardsRoutes(services));
  app.route('/', communityRoutes(services));
  app.route('/', messageRoutes(services));
  app.route('/', writeRoutes(services));
  app.route('/', settingsRoutes(services));
  app.route('/', boardRoutes(services));

  mountPluginRoutes(app, services);

  app.get('/healthz', (c) =>
    c.json({
      ok: true,
      plugins: [...registry.enabled],
      pluginErrors: Object.fromEntries(registry.errors),
    }),
  );

  app.notFound(async (c) =>
    render(c, services, {
      title: 'Not found',
      status: 404,
      body: Card(CardContent(Empty('Not found', 'That page does not exist, or is not yours to see.'))),
    }),
  );

  app.onError(async (error, c) => {
    console.error('[server]', error);
    return render(c as never, services, {
      title: 'Something went wrong',
      status: 500,
      body: Card(CardContent(Empty('Something went wrong', 'The error has been logged.'))),
    });
  });

  return app;
}

/**
 * Mount every route a plugin registered, under `/p/<slug>`.
 *
 * Routes are read from the registry on each request rather than bound once at
 * boot, so enabling or disabling a plugin takes effect without a restart. The
 * `requires` gate is enforced here rather than being left to each plugin: a
 * plugin that forgets the check would otherwise be a hole in the board.
 */
function mountPluginRoutes(app: Hono<AppEnv>, services: Services): void {
  app.all('/p/:slug/*', async (c) => {
    const url = new URL(c.req.url);
    const routes = services.registry.routes.filter((route) => route.method === c.req.method);
    // An exact path wins. A path ending in `/*` then matches anything below it
    // (never the bare prefix), and the rest of the path reaches the handler as
    // `params['*']`: how a plugin serves a directory of files from one route.
    let rest: string | undefined;
    const match =
      routes.find((route) => route.path === url.pathname) ??
      routes.find((route) => {
        if (!route.path.endsWith('/*')) return false;
        const prefix = route.path.slice(0, -1);
        if (!url.pathname.startsWith(prefix) || url.pathname.length === prefix.length) return false;
        rest = url.pathname.slice(prefix.length);
        return true;
      });
    if (!match) return c.notFound();

    const viewer = c.get('viewer');
    const requires = match.options.requires ?? 'guest';
    if (requires === 'user' && !viewer.user) return c.redirect('/login', 302);
    if (requires === 'moderator' && !viewer.isModerator) return c.text('Not allowed', 403);
    if (requires === 'admin' && !viewer.isAdmin) return c.text('Not allowed', 403);

    const request = pluginRequest(c, viewer);
    if (rest !== undefined) {
      try {
        request.params['*'] = decodeURIComponent(rest);
      } catch {
        return c.notFound(); // a malformed %-escape names no file
      }
    }
    const result = await match.handler(request);

    if (result instanceof Response) return result;
    if (typeof result === 'string') return c.html(result);
    if (result && typeof result === 'object') return c.json(result);
    return c.body(null, 204);
  });
}

function pluginRequest(c: Context<AppEnv>, viewer: Viewer): PluginRequest {
  const url = new URL(c.req.url);
  return {
    method: c.req.method,
    url,
    params: c.req.param() as Record<string, string>,
    query: Object.fromEntries(url.searchParams),
    headers: c.req.raw.headers,
    viewer,
    json: <T,>() => c.req.json() as Promise<T>,
    form: async () => {
      const body = await c.req.parseBody();
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(body)) out[k] = typeof v === 'string' ? v : '';
      return out;
    },
    text: () => c.req.text(),
  };
}
