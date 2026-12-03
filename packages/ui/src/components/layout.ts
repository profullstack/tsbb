import { html, raw } from 'hono/html';
import type { NavItem, User, Viewer } from '@tsbb/plugin-api';
import { Avatar, LinkButton, trusted, type Renderable } from './primitives.ts';
import { IconBell, IconGithub, IconMoon, IconSun } from './icons.ts';

export interface LayoutSlots {
  head?: string;
  header?: string;
  bodyStart?: string;
  bodyEnd?: string;
  footer?: string;
}

export type ThemeChoice = 'light' | 'dark' | 'system';

export interface LayoutProps {
  title: string;
  description?: string;
  boardName: string;
  viewer: Viewer;
  nav: NavItem[];
  unread?: number;
  stylesheetUrl: string;
  /** `board.logoUrl`. Replaces the letter mark in the header when set. */
  logoUrl?: string;
  /** `board.faviconUrl`. Replaces the bundled icons when set. */
  faviconUrl?: string;
  /** `board.logoHref`. Where the header brand points. Defaults to the board. */
  logoHref?: string;
  /**
   * The host site's call-to-action links (`board.navLinks` lines ending
   * `| button`), drawn beside the account controls.
   */
  actions?: NavItem[];
  /**
   * Link columns for skins that draw a full site footer (paper): the host
   * site's links under its host name, and the board's own. Hidden by every
   * skin that does not ask for them.
   */
  footerNav?: { site: NavItem[]; siteLabel?: string; board: NavItem[] };
  /** A @profullstack/css look for the whole page (board.look): data-look on <html>. */
  look?: string;
  /** The look A/B script (shared bucket with the board's site), loaded before first paint. */
  lookScriptUrl?: string;
  /** False for a light-only skin, which has nothing for the toggle to switch to. */
  showThemeToggle?: boolean;
  /** The browser-chrome colour for the active skin, light and dark. */
  themeColor?: { light: string; dark: string };
  canonical?: string;
  feedUrl?: string;
  /** `board.tagline`. Joins the board name in the front page's <title>. */
  tagline?: string;
  /** `board.operator`. The name on the copyright line. */
  operator?: string;
  /**
   * JSON-LD graphs for the page, serialised into a data block. A data block
   * is not a script: the CSP that forbids inline script does not apply to it,
   * and nothing in it ever runs.
   */
  jsonLd?: unknown[];
  slots?: LayoutSlots;
  theme?: ThemeChoice;
  body: Renderable;
}

/**
 * JSON for a <script type="application/ld+json"> block.
 *
 * JSON.stringify alone is not safe there: a value containing `</script>`
 * closes the block and the rest is markup. Escaping `<` as \u003c keeps the
 * JSON identical to a parser and inert to the HTML tokenizer; U+2028/2029 are
 * escaped because they are line terminators in JavaScript but not in JSON.
 */
export function jsonForHtml(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * The front page's title: the board name, then the tagline. A tagline written
 * as "one clause — the rest" contributes only the first clause when the whole
 * would run long, because a title an engine truncates at sixty characters is
 * one it truncates in the middle of a sentence.
 */
function frontPageTitle(boardName: string, tagline?: string): string {
  const line = tagline?.trim();
  if (!line) return boardName;
  const full = `${boardName} · ${line}`;
  if (full.length <= 70) return full;
  const clause = line.split(/\s+[—–-]\s+|:\s+|\.\s+/)[0]?.trim();
  return clause && clause.length < line.length ? `${boardName} · ${clause}` : full;
}

/**
 * The page shell.
 *
 * Deliberately free of client-side JavaScript. Everything a forum does —
 * reading, posting, moderating, paging, searching, even switching theme — is a
 * document request or a form submission, so the board works with scripting off,
 * on a slow connection, and in a terminal browser.
 *
 * The theme in particular is a cookie the server reads, not a localStorage
 * value a script applies after load. That removes the usual pre-paint inline
 * script along with the flash it exists to prevent: `data-theme` is already in
 * the markup when the document arrives. Leaving the attribute off entirely is
 * the third, real state — follow the system — which the CSS answers through
 * prefers-color-scheme.
 */
export function Layout(props: LayoutProps) {
  const slots = props.slots ?? {};
  const universalFooter = slots.footer?.includes('data-pfs-footer') ?? false;
  const theme = props.theme ?? 'system';
  const themeColor = props.themeColor ?? { light: '#fffcf9', dark: '#1a120c' };
  const title =
    props.title === props.boardName
      ? frontPageTitle(props.boardName, props.tagline)
      : `${props.title} · ${props.boardName}`;
  // The share image is the board's own mark. Absolute, because a relative
  // og:image is ignored by every scraper that matters.
  const origin = props.canonical ? new URL(props.canonical).origin : null;
  const icon = props.faviconUrl ?? '/icons/icon-512.png';
  const shareImage = /^https?:/.test(icon) ? icon : origin ? `${origin}${icon}` : null;

  return html`<!doctype html>
<html lang="en"${theme === 'system' || props.look ? '' : raw(` data-theme="${theme}"`)}${props.look ? raw(` data-look="${props.look}"`) : ''}>
  <head>
    <meta charset="utf-8" />
    ${props.lookScriptUrl ? html`<script src="${props.lookScriptUrl}"></script>` : ''}
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${title}</title>
    ${props.description ? html`<meta name="description" content="${props.description}" />` : ''}
    ${props.canonical ? html`<link rel="canonical" href="${props.canonical}" />` : ''}
    ${props.feedUrl
      ? html`<link rel="alternate" type="application/rss+xml" title="${props.boardName}" href="${props.feedUrl}" />`
      : ''}
    <meta property="og:type" content="website" />
    <meta property="og:title" content="${title}" />
    <meta property="og:site_name" content="${props.boardName}" />
    ${props.description ? html`<meta property="og:description" content="${props.description}" />` : ''}
    ${props.canonical ? html`<meta property="og:url" content="${props.canonical}" />` : ''}
    ${shareImage ? html`<meta property="og:image" content="${shareImage}" />` : ''}
    <meta name="twitter:card" content="summary" />
    <meta name="twitter:title" content="${title}" />
    ${props.description ? html`<meta name="twitter:description" content="${props.description}" />` : ''}
    ${shareImage ? html`<meta name="twitter:image" content="${shareImage}" />` : ''}
    ${props.jsonLd?.length
      ? html`<script type="application/ld+json">${raw(jsonForHtml(props.jsonLd.length === 1 ? props.jsonLd[0] : props.jsonLd))}</script>`
      : ''}
    <link rel="stylesheet" href="${props.stylesheetUrl}" />
    <link rel="manifest" href="/manifest.webmanifest" />
    ${props.faviconUrl
      ? html`<link rel="icon" href="${props.faviconUrl}" />
    <link rel="apple-touch-icon" href="${props.faviconUrl}" />`
      : html`<link rel="icon" href="/icons/icon-32.png" sizes="32x32" type="image/png" />
    <link rel="icon" href="/icons/icon-16.png" sizes="16x16" type="image/png" />
    <link rel="apple-touch-icon" href="/icons/icon-180.png" />`}
    <meta name="apple-mobile-web-app-capable" content="yes" />
    <meta name="apple-mobile-web-app-title" content="${props.boardName}" />
    <!--
      Two theme-colors so the browser chrome follows the reader's theme. A
      single one paints a light bar above a dark page on every mobile browser.
    -->
    <meta name="theme-color" content="${themeColor.light}" media="(prefers-color-scheme: light)" />
    <meta name="theme-color" content="${themeColor.dark}" media="(prefers-color-scheme: dark)" />
    <!--
      The only script the board serves, and it is pure enhancement: it registers
      a service worker for offline reading and installability. Every page is
      complete without it, which is why it can be deferred and why the CSP still
      forbids inline script entirely.
    -->
    <script src="/register-sw.js" defer></script>
    ${trusted(slots.head)}
  </head>
  <body>
    <a class="skip-link" href="#main">Skip to content</a>
    ${trusted(slots.bodyStart)}
    <div class="shell">
      <header class="site-header">
        <div class="container site-header-inner">
          <a class="brand" href="${props.logoHref ?? '/'}">
            ${props.logoUrl
              ? html`<img class="brand-logo" src="${props.logoUrl}" alt="${props.boardName}" />
            <span class="brand-name" aria-hidden="true">${props.boardName}</span>`
              : html`<span class="brand-mark" aria-hidden="true">${props.boardName.slice(0, 1).toUpperCase()}</span>
            <span class="brand-name">${props.boardName}</span>`}
          </a>
          <nav class="site-nav" aria-label="Main">
            ${props.nav.map(
              (item) =>
                html`<a class="${item.match === 'active' ? 'nav-link active' : 'nav-link'}" href="${item.href}"
                  >${item.label}</a
                >`,
            )}
          </nav>
          <div class="header-actions">
            <form class="search-form" action="/search" method="get" role="search">
              <input class="input" type="search" name="q" placeholder="Search…" aria-label="Search the board" />
              <button class="search-submit" type="submit">Search</button>
            </form>
            ${(props.actions ?? []).map(SiteAction)}
            ${props.showThemeToggle === false ? '' : ThemeToggle(theme)}
            ${props.viewer.user
              ? html`${NotificationBell(props.unread ?? 0)}${UserMenu(props.viewer.user, props.viewer.isAdmin)}`
              : LinkButton('Sign in', '/login', { size: 'sm' })}
          </div>
        </div>
        ${trusted(slots.header)}
      </header>
      <main class="main" id="main"><div class="container">${props.body}</div></main>
      ${universalFooter
        ? trusted(slots.footer)
        : html`<footer class="site-footer">
            ${props.footerNav ? FooterColumns(props, props.footerNav) : ''}
            <div class="container row-between footer-bottom">
              <span>
                &copy; ${new Date().getFullYear()} ${props.operator ?? 'Profullstack, Inc.'} &middot; running on
                <a href="https://github.com/profullstack/tsbb" rel="noopener">tsbb</a>
              </span>
              <span class="row">
                <a href="/about">About</a>
                <a href="/members">Members</a>
                <a href="/docs">Docs</a>
                <a href="/feeds">Feeds</a>
                <a href="/feed.xml">RSS</a>
                <a href="/privacy">Privacy</a>
                <a href="/terms">Terms</a>
                <a class="footer-link" href="https://github.com/profullstack/tsbb" rel="noopener" title="tsbb on GitHub"
                  >${IconGithub()} GitHub</a
                >
                ${props.viewer.isAdmin ? html`<a href="/admin">Admin</a>` : ''}
              </span>
            </div>
            ${trusted(slots.footer)}
          </footer>`}
    </div>
    ${trusted(slots.bodyEnd)}
  </body>
</html>`;
}

/**
 * A host site's call to action. A trailing arrow in the label (`Start
 * building ↗`) is set apart as decoration, the way the sites that use one
 * mark it up, so the button reads as its words.
 */
function SiteAction(item: NavItem) {
  const arrow = /\s*([↗→›»])$/.exec(item.label);
  const words = arrow ? item.label.slice(0, arrow.index) : item.label;
  return html`<a class="btn btn-outline btn-sm site-action" href="${item.href}"
    >${words}${arrow ? html` <span class="site-action-arrow" aria-hidden="true">${arrow[1]}</span>` : ''}</a
  >`;
}

/**
 * The full footer: the board's name and tagline, the host site's links and the
 * board's own. Rendered for every board but shown only by the skins that draw a
 * site footer (paper); the rest keep their one-line footer and hide it.
 */
function FooterColumns(props: LayoutProps, nav: NonNullable<LayoutProps['footerNav']>) {
  return html`<div class="container footer-columns">
    <div class="footer-about">
      <a class="brand footer-brand" href="${props.logoHref ?? '/'}"
        ><span class="brand-name">${props.boardName}</span></a
      >
      ${props.tagline ? html`<p>${props.tagline}</p>` : ''}
    </div>
    ${nav.site.length
      ? html`<nav class="footer-col" aria-label="${nav.siteLabel ?? 'Site'}">
          ${nav.siteLabel ? html`<span class="footer-heading">${nav.siteLabel}</span>` : ''}
          ${nav.site.map((item) => html`<a href="${item.href}">${item.label}</a>`)}
        </nav>`
      : ''}
    <nav class="footer-col" aria-label="${props.boardName}">
      <span class="footer-heading">The board</span>
      ${nav.board.map((item) => html`<a href="${item.href}">${item.label}</a>`)}
    </nav>
  </div>`;
}

function NotificationBell(unread: number) {
  const label = unread ? `Notifications, ${unread} unread` : 'Notifications';
  return html`<a class="btn btn-ghost btn-icon notif-button" href="/notifications" aria-label="${label}"
    >${IconBell()}${unread ? html`<span class="notif-dot">${unread > 99 ? '99+' : unread}</span>` : ''}</a
  >`;
}

/**
 * Cycles light -> dark -> system. The server already knows which theme is
 * active, so it renders the icon for what pressing the button will do and the
 * control is correct without a line of script.
 */
function ThemeToggle(theme: ThemeChoice) {
  const next = theme === 'light' ? 'dark' : theme === 'dark' ? 'system' : 'light';
  const label =
    next === 'dark'
      ? 'Switch to dark theme'
      : next === 'light'
        ? 'Switch to light theme'
        : 'Follow the system theme';
  return html`<form action="/prefs/theme" method="post">
    <input type="hidden" name="theme" value="${next}" />
    <button class="btn btn-ghost btn-icon" type="submit" aria-label="${label}" title="${label}">
      ${theme === 'dark' ? IconSun() : IconMoon()}
    </button>
  </form>`;
}

function UserMenu(user: User, isAdmin: boolean) {
  return html`<details class="dropdown">
    <summary aria-label="Account menu">${Avatar(user, 'sm')}</summary>
    <div class="dropdown-content">
      <div class="dropdown-label">${user.displayName ?? user.username}</div>
      <a class="dropdown-item" href="/u/${user.username}">Profile</a>
      <a class="dropdown-item" href="/messages">Conversations</a>
      <a class="dropdown-item" href="/bookmarks">Bookmarks</a>
      <a class="dropdown-item" href="/settings">Settings</a>
      ${isAdmin
        ? html`<div class="dropdown-separator"></div>
            <a class="dropdown-item" href="/admin">Administration</a>`
        : ''}
      <div class="dropdown-separator"></div>
      <form action="/logout" method="post">
        <button class="dropdown-item destructive" type="submit">Sign out</button>
      </form>
    </div>
  </details>`;
}
