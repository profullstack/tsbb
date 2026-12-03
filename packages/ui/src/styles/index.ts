import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { brandCss } from './brand.ts';

const require = createRequire(import.meta.url);

const HERE = dirname(fileURLToPath(import.meta.url));
const TOKENS = join(HERE, '../../../design-tokens/src/tokens.css');

/**
 * The board ships three skins over one set of markup.
 *
 *   modern    cards, generous spacing, soft shadows
 *   classic   a 2000s bulletin board: boxy, dense, gradient title bars
 *   terminal  neutral surfaces, hairline rules, monospace chrome
 *   deals     a coupon/deal storefront: white, slate, flat accent fills, Geist
 *   paper     editorial: warm paper, ink, a serif for headlines, hairline rules
 *
 * Each is a LAYER on top of the modern sheet rather than a replacement, so
 * there is exactly one place where a component's structure is defined and the
 * skin only argues about how it looks. A second full stylesheet would drift
 * from the first within a week.
 */
export type Skin = 'modern' | 'classic' | 'terminal' | 'deals' | 'paper';

export const SKINS: readonly Skin[] = ['modern', 'classic', 'terminal', 'deals', 'paper'];

/**
 * Skins with no dark palette. Paper is paper: a site built on it is light-only,
 * and a board inside such a site that turned dark on a reader's OS setting
 * would stop looking like the site around it. These render light for everyone
 * and drop the theme toggle.
 */
export const LIGHT_ONLY_SKINS: readonly Skin[] = ['paper'];

const BASE = ['base.css', 'components.css', 'forum.css'];
const LAYER: Partial<Record<Skin, string>> = {
  classic: 'classic.css',
  terminal: 'terminal.css',
  deals: 'deals.css',
  paper: 'paper.css',
};

export interface Brand {
  /** `board.accent` as a hex value. Anything unparseable is ignored. */
  accent?: string | null;
  /**
   * A @profullstack/css look (`board.look`), the same art direction the board's
   * own site wears. With one, the sheet carries every look (the page picks one
   * with data-look, so an A/B arm needs no second sheet) and the accent is
   * ignored: the look owns the palette.
   */
  look?: string | null;
}

/** looks.css from @profullstack/css: every look, each scoped to :root[data-look="<look>"]. */
let looksCss: string | null = null;
function readLooks(): string {
  looksCss ??= readFileSync(join(dirname(require.resolve('@profullstack/css/css')), 'looks.css'), 'utf8');
  return looksCss;
}

/** Every look @profullstack/css ships, read from the stylesheet itself so a new look needs no change here. */
export function looks(): string[] {
  return [...new Set([...readLooks().matchAll(/:root\[data-look="([a-z0-9-]+)"\]/g)].map((m) => m[1]!))];
}

export function isLook(value: unknown): value is string {
  return typeof value === 'string' && looks().includes(value);
}

/**
 * The browser-chrome colour for each skin, light and dark.
 *
 * Two values rather than one: a single theme-color paints a light bar above a
 * dark page on every mobile browser. These track each skin's --background,
 * because that is the surface the chrome is pretending to continue.
 */
export const SKIN_THEME_COLOR: Record<Skin, { light: string; dark: string }> = {
  modern: { light: '#fffcf9', dark: '#1a120c' },
  classic: { light: '#fffcf9', dark: '#1a120c' },
  terminal: { light: '#fefefe', dark: '#0b0b0b' },
  deals: { light: '#ffffff', dark: '#030712' },
  paper: { light: '#f6f4ed', dark: '#f6f4ed' },
};

/**
 * One stylesheet per skin and accent, assembled on demand and served under a
 * content hash.
 *
 * A hashed filename is what makes a long cache lifetime safe: the URL changes
 * whenever the bytes do, so a CSS fix — or a change of accent in the admin
 * panel — reaches a returning reader immediately instead of waiting out
 * whatever max-age the last deploy set. A stylesheet cached for an hour under
 * a stable name is a fix nobody can see.
 *
 * The accent is baked into the sheet rather than written as an inline <style>
 * because the board's Content-Security-Policy carries no 'unsafe-inline' in
 * style-src, and widening a policy for a handful of custom properties would be
 * a poor trade.
 */
const cache = new Map<string, { css: string; hash: string }>();

/**
 * Every sheet this process has built, by hash.
 *
 * A reader mid-navigation when the board changes skin or accent must still get
 * the sheet their page asked for, and that sheet is no longer any current
 * setting's — so it is remembered here rather than re-derived from settings.
 */
const byHash = new Map<string, { css: string; hash: string }>();

export function stylesheet(
  skin: Skin = 'modern',
  brand: Brand = {},
): { css: string; hash: string } {
  const look = isLook(brand.look) ? brand.look : '';
  const accent = look ? '' : (brand.accent ?? '');
  const key = `${skin}|${accent}|${look ? 'looks' : ''}`;
  const hit = cache.get(key);
  if (hit) return hit;

  const chunks = [readFileSync(TOKENS, 'utf8')];
  for (const part of BASE) chunks.push(readFileSync(join(HERE, part), 'utf8'));
  // A look is the art direction, so it replaces the skin's layer rather than
  // stacking a second set of decorations (two sets of window dots) on top.
  const layer = look ? undefined : LAYER[skin];
  if (layer) chunks.push(readFileSync(join(HERE, layer), 'utf8'));
  // The accent goes last so it wins over both the base tokens and the skin's
  // own palette: a skin says how the board is shaped, the accent says what
  // colour it is.
  const tail = brandCss(accent);
  if (tail) chunks.push(tail);
  if (look) {
    chunks.push(readLooks());
    chunks.push(readFileSync(join(HERE, 'looks-bridge.css'), 'utf8'));
  }

  const css = chunks.join('\n');
  const hash = createHash('sha256').update(css).digest('hex').slice(0, 12);
  const built = { css, hash };
  cache.set(key, built);
  byHash.set(hash, built);
  return built;
}

/** Any sheet this process has served, so an older page's URL still resolves. */
export function stylesheetForHash(hash: string): { css: string; hash: string } | null {
  const hit = byHash.get(hash);
  if (hit) return hit;
  // A skin whose sheet has not been built yet in this process: the first
  // request after a restart can arrive carrying a hash from before it.
  for (const skin of SKINS) {
    const sheet = stylesheet(skin);
    if (sheet.hash === hash) return sheet;
  }
  return null;
}

export function stylesheetUrl(skin: Skin = 'modern', brand: Brand = {}): string {
  return `/assets/app.${stylesheet(skin, brand).hash}.css`;
}

export function isSkin(value: unknown): value is Skin {
  return SKINS.includes(value as Skin);
}

const FONTS = join(HERE, '../fonts');
const FONT_FILES: Record<string, string> = { 'geist.woff2': 'geist.woff2' };

/**
 * A font a skin ships (served at /assets/fonts/<name>). Self-hosted because the
 * board's policy is `font-src 'self'`, and a third-party font host would see
 * every reader anyway. Geist is SIL OFL 1.1 (GEIST-OFL.txt beside it).
 */
export function fontFile(name: string): Buffer | null {
  const file = FONT_FILES[name];
  return file ? readFileSync(join(FONTS, file)) : null;
}

/**
 * The look A/B test, shared with the board's own site.
 *
 * The site (@profullstack/waitlist) gives each visitor a random id in the
 * `wl-unit` cookie on its host, and bbs.<host> and social.<host> sit under that
 * host, so they read the same cookie and land in the same arm: a visitor sees
 * one look across the site, its board and its social feed. The arm comes from
 * the same hash the site uses (@profullstack/abtest assignArm). `themed` means
 * the board's own look.
 *
 * A small external script rather than inline, because the board's CSP allows
 * no inline script. It runs before first paint (no defer) and only sets
 * data-look; without it the board shows its own look.
 */
export interface LookAb {
  experiment: string;
  arms: string[];
}

const scripts = new Map<string, { js: string; hash: string }>();

export function lookScript(ab: LookAb, themed: string): { js: string; hash: string } {
  const arms = ab.arms.filter((a) => a === 'themed' || isLook(a));
  const cfg = JSON.stringify({ e: ab.experiment, a: arms, t: themed }).replace(/</g, '\\u003c');
  const js = `(function(c){try{if(!c.a.length)return;var m=document.cookie.match(/(?:^|; )wl-unit=([a-z0-9]{6,32})/),u=m&&m[1];
if(!u){u=Array.from(crypto.getRandomValues(new Uint8Array(12)),function(b){return(b%36).toString(36)}).join("")}
var base=location.hostname.replace(/^(bbs|social|www)\\./,"");
document.cookie="wl-unit="+u+"; Domain="+base+"; Path=/; Max-Age=31536000; SameSite=Lax"+(location.protocol==="https:"?"; Secure":"");
function h(s){var a=3735928559,b=1103547991;for(var i=0;i<s.length;i++){var k=s.charCodeAt(i);a=Math.imul(a^k,2654435761);b=Math.imul(b^k,1597334677)}a=Math.imul(a^a>>>16,2246822507);a^=Math.imul(b^b>>>13,3266489909);b=Math.imul(b^b>>>16,2246822507);b^=Math.imul(a^a>>>13,3266489909);return 4294967296*(2097151&b)+(a>>>0)}
var arm=c.a[Math.floor(h(c.e+"\\0"+u)/Math.pow(2,53)*c.a.length)],d=document.documentElement;
d.dataset.look=arm==="themed"?c.t:arm;d.dataset.abArm=arm;window.__wlab={experiment:c.e,unit:u,arm:arm,themed:c.t}}catch(x){}})(${cfg});
`;
  const hash = createHash('sha256').update(js).digest('hex').slice(0, 12);
  const built = { js, hash };
  scripts.set(hash, built);
  return built;
}

export function lookScriptForHash(hash: string): string | null {
  return scripts.get(hash)?.js ?? null;
}
