import type { Context } from 'hono';
import { getCookie } from 'hono/cookie';
import type { NavItem, Viewer } from '@tsbb/plugin-api';
import type { Registry } from '@tsbb/plugin-host';
import type { BridgeConfig, SignInProvider } from './bridge.ts';
import { guestViewer, loadSettings, unreadCount, viewerFromSession, type Settings, boardUrl } from '@tsbb/core';
import {
  Layout,
  isSkin,
  stylesheetUrl,
  SKIN_THEME_COLOR,
  LIGHT_ONLY_SKINS,
  type Brand,
  type LayoutSlots,
  type Skin,
  type ThemeChoice,
  isLook,
  lookScript,
  type LookAb,
} from '@tsbb/ui';

/** The board's chosen skin, defaulting to modern for an unset or bad value. */
export function skinOf(settings: Record<string, unknown>): Skin {
  const value = settings['board.skin'];
  return isSkin(value) ? value : 'modern';
}

/** The board's accent and @profullstack/css look, if configured. */
export function brandOf(settings: Record<string, unknown>): Brand {
  const accent = settings['board.accent'];
  const look = settings['board.look'];
  return {
    accent: typeof accent === 'string' && accent.trim() ? accent.trim() : null,
    look: isLook(look) ? look : null,
  };
}

/** board.lookAb: the site's look experiment ({ experiment, arms }), as an object or JSON text. */
export function lookAbOf(settings: Record<string, unknown>): LookAb | null {
  let v = settings['board.lookAb'];
  if (typeof v === 'string') {
    if (!v.trim()) return null;
    try {
      v = JSON.parse(v);
    } catch {
      return null;
    }
  }
  if (!v || typeof v !== 'object') return null;
  const { experiment, arms } = v as { experiment?: unknown; arms?: unknown };
  if (typeof experiment !== 'string' || !/^[a-z0-9-]{1,64}$/i.test(experiment) || !Array.isArray(arms)) return null;
  const ok = arms.filter((a): a is string => a === 'themed' || isLook(a)).slice(0, 12);
  return ok.length ? { experiment, arms: ok } : null;
}

/** The host name of an absolute URL, for labelling a host site's links. */
function hostOf(href: string | undefined): string | undefined {
  if (!href || !/^https?:/i.test(href)) return undefined;
  try {
    return new URL(href).hostname.replace(/^www\./, '');
  } catch {
    return undefined;
  }
}

/** A configured URL, or undefined for the empty string every setting defaults to. */
function urlSetting(settings: Record<string, unknown>, key: string): string | undefined {
  const value = settings[key];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export const SESSION_COOKIE = 'tsbb_session';
export const THEME_COOKIE = 'tsbb_theme';

export interface AppEnv {
  Variables: {
    viewer: Viewer;
    settings: Settings;
    theme: ThemeChoice;
  };
}

export interface Services {
  registry: Registry;
  baseUrl: string;
  /** A host site whose accounts work here, when one is configured. */
  bridge?: BridgeConfig | null;
  /** CoinPay sign-in, when the board is a registered CoinPay client. */
  coinpay?: SignInProvider | null;
}

export async function resolveViewer(c: Context): Promise<Viewer> {
  const sessionId = getCookie(c, SESSION_COOKIE);
  const viewer = await viewerFromSession(sessionId);
  if (viewer.user) return viewer;
  return guestViewer();
}

/**
 * The reader's theme.
 *
 * A cookie is the reader's own choice and always wins. With no cookie the
 * board's `board.theme` setting decides, and only if that is 'system' (the
 * default) does the page ship without a data-theme attribute and follow the
 * operating system. That ordering is what lets a board be dark by default
 * without taking the choice away from anyone who has made one.
 */
export function readTheme(c: Context, settings?: Record<string, unknown>): ThemeChoice {
  const value = getCookie(c, THEME_COOKIE);
  if (value === 'light' || value === 'dark' || value === 'system') return value;
  const preferred = settings?.['board.theme'];
  return preferred === 'light' || preferred === 'dark' ? preferred : 'system';
}

function navFor(viewer: Viewer, path: string): NavItem[] {
  const items: NavItem[] = [
    { label: 'Forums', href: '/', weight: 0, match: path === '/' ? 'active' : undefined },
    { label: "What's new", href: '/whats-new', weight: 5, match: path.startsWith('/whats-new') || path.startsWith('/featured') ? 'active' : undefined },
    { label: 'Latest', href: '/latest', weight: 10, match: path.startsWith('/latest') ? 'active' : undefined },
    { label: 'Members', href: '/members', weight: 20, match: path.startsWith('/members') ? 'active' : undefined },
  ];
  if (viewer.isModerator) {
    items.push({
      label: 'Moderation',
      href: '/moderation',
      weight: 30,
      match: path.startsWith('/moderation') ? 'active' : undefined,
      requires: 'moderator',
    });
  }
  return items;
}

/**
 * `board.navLinks`: the host site's own navigation, for a board that is one
 * room in a larger site. One link per line, `Label | https://…`. A line that
 * says `{board}` marks where the board's own items (Forums, Latest, Members)
 * go, and `{forums}` puts only the Forums link there, for a site whose header
 * has no room for more; without either, the site's links come first.
 * `Label | {forums}` does the same under the host site's own word for it
 * ("Community"), and a link ending `| button` is drawn as the header's call to
 * action beside the account controls rather than as a nav item.
 *
 * Only absolute http(s) URLs are accepted. A root-relative path would be read
 * as a path on the board, and a board mounted under /bbs would rewrite it.
 */
export function siteLinks(settings: Record<string, unknown>): {
  items: NavItem[];
  actions: NavItem[];
  forumsOnly: boolean;
  forumsLabel: string | null;
} {
  const lines = String(settings['board.navLinks'] ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const parts = (line: string) => line.split('|').map((part) => part.trim());
  const tokenOf = (line: string) => {
    const bits = parts(line);
    const token = bits.length === 1 ? bits[0] : bits.length === 2 ? bits[1] : '';
    return token === '{board}' || token === '{forums}' ? token : null;
  };
  const boardAt = lines.findIndex((line) => tokenOf(line) !== null);
  const items: NavItem[] = [];
  const actions: NavItem[] = [];
  lines.forEach((line, index) => {
    if (tokenOf(line)) return;
    const [label = '', href = '', kind = ''] = parts(line);
    if (!label || !/^https?:\/\/[^\s"'<>]+$/i.test(href)) return;
    if (kind.toLowerCase() === 'button') {
      actions.push({ label, href, weight: index });
      return;
    }
    const after = boardAt !== -1 && index > boardAt;
    items.push({ label, href, weight: after ? 1000 + index : -1000 + index });
  });
  const token = boardAt === -1 ? null : tokenOf(lines[boardAt]!);
  const named = boardAt === -1 ? [] : parts(lines[boardAt]!);
  return {
    items,
    actions,
    forumsOnly: token === '{forums}',
    forumsLabel: token === '{forums}' && named.length === 2 && named[0] ? named[0] : null,
  };
}

export interface RenderOptions {
  title: string;
  description?: string;
  canonical?: string;
  feedUrl?: string;
  /**
   * The response status. It has to travel with the render rather than being
   * set beforehand, because c.html() writes 200 over whatever c.status() said —
   * which is how an error page ends up being served as a successful one.
   */
  status?: 200 | 400 | 403 | 404 | 410 | 500;
  /** JSON-LD graphs specific to this page, after the site-wide ones. */
  jsonLd?: unknown[];
  body: unknown;
}

/**
 * Render a full page.
 *
 * The five layout slots are rendered concurrently — no plugin can see another's
 * output, so there is nothing to serialise — and the bus orders the results by
 * weight afterwards, which keeps the page stable however the network behaved.
 */
export async function render(
  c: Context<AppEnv>,
  services: Services,
  options: RenderOptions,
): Promise<Response> {
  /*
   * The viewer and settings are normally put in place by the middleware, but
   * render() is also reached from the 404 and error handlers — and those can
   * fire on a route registered before the middleware, or when the middleware
   * itself is what threw. So both are resolved defensively here. An error page
   * that throws while rendering is the one failure with no floor under it.
   */
  const viewer = c.get('viewer') ?? (await resolveViewer(c));
  const settings = c.get('settings') ?? (await loadSettings());
  const url = new URL(c.req.url);
  const renderContext = { viewer, url, settings: settings as Record<string, unknown> };
  const bus = services.registry.bus;

  const [head, header, bodyStart, bodyEnd, footer, unread] = await Promise.all([
    bus.renderSlot('layout:head', renderContext),
    bus.renderSlot('layout:header', renderContext),
    bus.renderSlot('layout:body_start', renderContext),
    bus.renderSlot('layout:body_end', renderContext),
    bus.renderSlot('layout:footer', renderContext),
    viewer.user ? unreadCount(viewer.user.id) : Promise.resolve(0),
  ]);

  const slots: LayoutSlots = { head, header, bodyStart, bodyEnd, footer };
  const site = siteLinks(settings as Record<string, unknown>);
  const board = navFor(viewer, url.pathname);
  const own = site.forumsOnly
    ? // `{forums}` asks for the board's Forums link alone in the site's nav.
      // It is then the board's only entry in someone else's header, so it is
      // the current section on every board page, not just the front one.
      board
        .filter((item) => item.href === '/')
        .map((item) => ({ ...item, label: site.forumsLabel ?? item.label, match: 'active' }))
    : board;
  const nav = (await bus.applyFilter('nav:items', [...own, ...site.items], renderContext)).sort(
    (a, b) => (a.weight ?? 0) - (b.weight ?? 0),
  );

  const skin = skinOf(settings as Record<string, unknown>);
  // A light-only skin is light for everybody: it has no dark palette to show,
  // so neither a cookie nor board.theme can ask it for one.
  const lightOnly = LIGHT_ONLY_SKINS.includes(skin);
  // A @profullstack/css look decides light or dark itself, like the site it matches.
  const brand = brandOf(settings as Record<string, unknown>);
  const ab = brand.look ? lookAbOf(settings as Record<string, unknown>) : null;
  const boardName = String(settings['board.name'] ?? 'tsbb');
  const tagline = String(settings['board.tagline'] ?? '').trim();
  const operator = String(settings['board.operator'] ?? '').trim() || undefined;

  /*
   * Structured data on every page: the site and who publishes it. Search
   * engines and answer engines resolve the board as an entity from this rather
   * than guessing it from the footer, and the SearchAction is what lets one
   * offer a search box for the board. A page adds its own graphs after these.
   */
  const jsonLd: unknown[] = [
    {
      '@context': 'https://schema.org',
      '@type': 'WebSite',
      name: boardName,
      url: services.baseUrl,
      ...(tagline ? { description: tagline } : {}),
      inLanguage: String(settings['board.language'] ?? 'en'),
      potentialAction: {
        '@type': 'SearchAction',
        target: {
          '@type': 'EntryPoint',
          urlTemplate: `${boardUrl('/search', services.baseUrl)}?q={search_term_string}`,
        },
        'query-input': 'required name=search_term_string',
      },
      ...(operator
        ? {
            publisher: {
              '@type': 'Organization',
              name: operator,
              url: services.baseUrl,
            },
          }
        : {}),
    },
    ...(options.jsonLd ?? []),
  ];

  const markup = await Layout({
    title: options.title,
    description: options.description,
    boardName,
    tagline,
    operator,
    jsonLd,
    viewer,
    nav,
    unread,
    stylesheetUrl: stylesheetUrl(skin, brand),
    look: brand.look ?? undefined,
    lookScriptUrl: brand.look && ab ? boardUrl(`/assets/look.${lookScript(ab, brand.look).hash}.js`, services.baseUrl).replace(/^https?:\/\/[^/]+/, '') : undefined,
    actions: site.actions,
    footerNav: {
      site: site.items,
      siteLabel: hostOf(urlSetting(settings as Record<string, unknown>, 'board.logoHref')) ?? hostOf(site.items[0]?.href),
      board: [
        ...board.filter((item) => !item.requires).map((item) => ({ ...item, match: undefined })),
        { label: 'Search', href: '/search' },
        { label: 'More tsbb boards', href: '/boards' },
        { label: 'Privacy', href: '/privacy' },
        { label: 'Terms', href: '/terms' },
      ],
    },
    showThemeToggle: !lightOnly && !brand.look,
    logoUrl: urlSetting(settings as Record<string, unknown>, 'board.logoUrl'),
    logoHref: urlSetting(settings as Record<string, unknown>, 'board.logoHref'),
    faviconUrl: urlSetting(settings as Record<string, unknown>, 'board.faviconUrl'),
    themeColor: SKIN_THEME_COLOR[skin],
    canonical: options.canonical ?? boardUrl(url.pathname, services.baseUrl),
    feedUrl: options.feedUrl,
    slots,
    theme: lightOnly ? 'light' : (c.get('theme') ?? readTheme(c, settings as Record<string, unknown>)),
    body: options.body as never,
  });

  return c.html(String(markup), options.status ?? 200);
}

/** Render a plugin slot in a page body. Returns '' when nothing is registered. */
export async function slot(
  c: Context<AppEnv>,
  services: Services,
  name: Parameters<Registry['bus']['renderSlot']>[0],
  extra: Record<string, unknown> = {},
): Promise<string> {
  const url = new URL(c.req.url);
  return services.registry.bus.renderSlot(name, {
    viewer: c.get('viewer'),
    url,
    settings: c.get('settings') as Record<string, unknown>,
    ...extra,
  } as never);
}
