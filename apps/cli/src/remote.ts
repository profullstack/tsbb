import { spawn } from 'node:child_process';
import {
  ApiError,
  BoardClient,
  currentBoard,
  loadConfig,
  login,
  LoginError,
  normaliseServer,
  rememberBoard,
  saveConfig,
} from '@tsbb/client';

/**
 * The half of the CLI that talks to a board over the network.
 *
 * Everything in commands.ts operates on the database this process can open: it
 * is how you run *your* board. This file is the other thing people want from a
 * `tsbb` binary — reading and posting on a board somebody else runs, from a
 * script or a pipeline, with no database and no browser.
 *
 * Every command takes `--json`, because the reason to have a CLI rather than
 * only a terminal client is that its output can be somebody else's input.
 */

export interface RemoteFlags {
  json?: boolean;
  server?: string;
  limit?: number;
  /** `tsbb login --with coinpay`: sign in through that provider. */
  with?: string;
}

/**
 * Open a URL in the person's browser, best effort. False when there is no
 * desktop to open it on (SSH, a container): the URL is printed either way.
 */
function openBrowser(url: string): boolean {
  if (process.env.TSBB_NO_BROWSER || (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY)) {
    return false;
  }
  const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
  try {
    const child = spawn(command, [url], { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

class UsageError extends Error {}

/** Print a value as JSON, or hand it to a formatter for a human. */
function emit(flags: RemoteFlags, value: unknown, human: () => string): void {
  if (flags.json) {
    console.log(JSON.stringify(value, null, 2));
    return;
  }
  const text = human();
  if (text) console.log(text);
}

function when(seconds: number | null | undefined): string {
  if (!seconds) return 'never';
  const delta = Math.floor(Date.now() / 1000) - seconds;
  if (delta < 60) return 'just now';
  if (delta < 3600) return `${Math.floor(delta / 60)}m ago`;
  if (delta < 86400) return `${Math.floor(delta / 3600)}h ago`;
  return `${Math.floor(delta / 86400)}d ago`;
}

/**
 * Which board, and with whose token.
 *
 * `--server` names one explicitly; otherwise it is whichever board `tsbb login`
 * last signed in to. A `--server` that has been logged in to before still gets
 * its token, so `tsbb latest --server other.example` works without switching.
 */
export function clientFor(flags: RemoteFlags): BoardClient {
  const config = loadConfig();
  if (flags.server) {
    const server = normaliseServer(flags.server);
    return new BoardClient({ server, token: config.boards[server]?.token ?? null });
  }

  const board = currentBoard(config);
  if (!board) {
    throw new UsageError(
      'No board configured. Run `tsbb login <server>` first, or pass --server <url>.',
    );
  }
  return new BoardClient({ server: board.server, token: board.token });
}

/** Read a post body from an argument, or from a pipe when it is not given. */
async function bodyFrom(args: string[], index: number): Promise<string> {
  const inline = args.slice(index).join(' ').trim();
  if (inline) return inline;

  if (process.stdin.isTTY) {
    throw new UsageError('No body given. Pass it as an argument, or pipe it in on stdin.');
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  const piped = Buffer.concat(chunks).toString('utf8').trim();
  if (!piped) throw new UsageError('Nothing arrived on stdin.');
  return piped;
}

// --- account ---------------------------------------------------------------

export async function loginCommand(server: string | undefined, flags: RemoteFlags): Promise<void> {
  const target = server ?? flags.server;
  if (!target) throw new UsageError('Which board? Run `tsbb login <server>`.');

  const client = new BoardClient({ server: normaliseServer(target) });

  // Ask the board what it is before asking it for a token: a typo'd hostname
  // that answers HTTP should not produce a wait for a code that never comes.
  const index = await client.index().catch(() => null);
  if (!flags.json && index) console.log(`${index.board.name} at ${client.server}\n`);

  const token = await login(client, {
    label: 'tsbb cli',
    onPrompt: (grant) => {
      // `--with coinpay` (or `--with bridge`, the board's host site) sends the
      // browser straight to that sign-in instead of the board's sign-in page.
      const url = new URL(grant.verifyUrl);
      if (flags.with) url.searchParams.set('via', flags.with);
      const opened = flags.json ? false : openBrowser(url.toString());
      if (flags.json) return;
      console.log(opened ? '  Opened your browser. If it did not open, visit:\n' : '  Open this page and approve the code:\n');
      console.log(`    ${url}`);
      console.log(`    code: ${grant.userCode}\n`);
      console.log('  Waiting…');
    },
  });

  const me = await client.me();
  rememberBoard({ server: client.server, token, username: me.user?.username ?? null });
  emit(flags, { server: client.server, username: me.user?.username ?? null }, () =>
    `Signed in to ${client.server} as ${me.user?.username ?? 'someone'}.`,
  );
}

export function logoutCommand(server: string | undefined, flags: RemoteFlags): void {
  const config = loadConfig();
  const target = normaliseServer(server ?? flags.server ?? config.current ?? '');
  if (!target || !config.boards[target]) {
    throw new UsageError('Not signed in to that board.');
  }
  delete config.boards[target];
  if (config.current === target) {
    config.current = Object.keys(config.boards)[0] ?? null;
  }
  saveConfig(config);
  emit(flags, { server: target, signedOut: true }, () => `Forgot the token for ${target}.`);
}

export function boardsCommand(flags: RemoteFlags): void {
  const config = loadConfig();
  const boards = Object.values(config.boards);
  emit(flags, { current: config.current, boards }, () => {
    if (!boards.length) return 'No boards configured. Run `tsbb login <server>`.';
    return boards
      .map((board) => {
        const mark = board.server === config.current ? '*' : ' ';
        const who = board.username ? ` as ${board.username}` : ' (not signed in)';
        return `  ${mark} ${board.server}${who}`;
      })
      .join('\n');
  });
}

export function useCommand(server: string, flags: RemoteFlags): void {
  const config = loadConfig();
  const target = normaliseServer(server);
  const board = config.boards[target];
  if (!board) throw new UsageError(`Not signed in to ${target}. Run \`tsbb login ${target}\`.`);
  config.current = target;
  saveConfig(config);
  emit(flags, { current: target }, () => `Now using ${target}.`);
}

export async function whoamiCommand(flags: RemoteFlags): Promise<void> {
  const client = clientFor(flags);
  const me = await client.me();
  emit(flags, me, () =>
    me.authenticated
      ? `${me.user?.username} on ${client.server} — ${me.user?.postCount ?? 0} posts, ${me.unread ?? 0} unread.`
      : `Not signed in to ${client.server}.`,
  );
}

// --- reading ---------------------------------------------------------------

export async function forumsCommand(flags: RemoteFlags): Promise<void> {
  const client = clientFor(flags);
  const { forums } = await client.forums();
  emit(flags, { forums }, () =>
    forums.length
      ? forums
          .map(
            (forum) =>
              `${'  '.repeat(forum.depth)}${forum.name}${forum.kind === 'category' ? '' : `  (${forum.slug}) ${forum.topics} topics`}`,
          )
          .join('\n')
      : 'No forums are visible here.',
  );
}

function topicLines(topics: { id: number; title: string; author: string | null; replies: number; lastPostAt: number | null }[]): string {
  return topics
    .map(
      (topic) =>
        `  ${String(topic.id).padStart(5)}  ${topic.title}\n         ${topic.author ?? 'someone'} · ${topic.replies} replies · ${when(topic.lastPostAt)}`,
    )
    .join('\n');
}

export async function latestCommand(flags: RemoteFlags): Promise<void> {
  const client = clientFor(flags);
  const { topics } = await client.latest(flags.limit ?? 20);
  emit(flags, { topics }, () => (topics.length ? topicLines(topics) : 'Nothing posted yet.'));
}

export async function topicsCommand(slug: string, flags: RemoteFlags): Promise<void> {
  if (!slug) throw new UsageError('Which forum? Run `tsbb forums` for the slugs.');
  const client = clientFor(flags);
  const result = await client.topics(slug, flags.limit ?? 20);
  emit(flags, result, () =>
    result.topics.length ? topicLines(result.topics) : `No topics in ${slug}.`,
  );
}

export async function readCommand(id: string, flags: RemoteFlags): Promise<void> {
  const topicId = Number(id);
  if (!Number.isInteger(topicId) || topicId <= 0) {
    throw new UsageError('Which topic? Pass its id, as shown by `tsbb latest`.');
  }
  const client = clientFor(flags);
  const result = await client.topic(topicId, flags.limit ?? 50);
  emit(flags, result, () => {
    const head = `${result.topic.title}\nin ${result.forum.name}${result.topic.locked ? ' · locked' : ''}\n`;
    const posts = result.posts
      .map(
        (post) =>
          `\n--- #${post.id} ${post.author ?? 'someone'} · ${when(post.createdAt)} ---\n${post.text}`,
      )
      .join('\n');
    return `${head}${posts}`;
  });
}

export async function searchCommand(query: string[], flags: RemoteFlags): Promise<void> {
  const q = query.join(' ').trim();
  if (!q) throw new UsageError('Search for what?');
  const client = clientFor(flags);
  const result = await client.search(q, flags.limit ?? 20);
  emit(flags, result, () =>
    result.hits.length
      ? result.hits
          .map(
            (hit) =>
              `  topic ${hit.topicId} post ${hit.postId}  ${hit.title}\n         ${hit.author ?? 'someone'}: ${hit.snippet}`,
          )
          .join('\n')
      : `Nothing matched "${q}".`,
  );
}

export async function inboxCommand(flags: RemoteFlags): Promise<void> {
  const client = clientFor(flags);
  const result = await client.notifications(flags.limit ?? 20);
  emit(flags, result, () =>
    result.notifications.length
      ? `${result.unread} unread\n\n${result.notifications
          .map((n) => `  ${n.readAt ? ' ' : '*'} ${n.kind}  ${n.title ?? ''}${n.excerpt ? ` — ${n.excerpt}` : ''}`)
          .join('\n')}`
      : 'Nothing waiting.',
  );
}

// --- writing ---------------------------------------------------------------

export async function postCommand(args: string[], flags: RemoteFlags): Promise<void> {
  const [slug, title] = args;
  if (!slug || !title) {
    throw new UsageError('Usage: tsbb post <forum> "<title>" [body]  (body may be piped in)');
  }
  const body = await bodyFrom(args, 2);
  const client = clientFor(flags);
  const created = await client.newTopic(slug, title, body);
  emit(flags, { ...created, url: `${client.server}${created.url}` }, () =>
    `Posted topic ${created.id}: ${client.server}${created.url}`,
  );
}

export async function replyCommand(args: string[], flags: RemoteFlags): Promise<void> {
  const topicId = Number(args[0]);
  if (!Number.isInteger(topicId) || topicId <= 0) {
    throw new UsageError('Usage: tsbb reply <topic-id> [body]  (body may be piped in)');
  }
  const body = await bodyFrom(args, 1);
  const client = clientFor(flags);
  const created = await client.reply(topicId, body);
  emit(flags, { ...created, url: `${client.server}${created.url}` }, () =>
    `Replied: ${client.server}${created.url}`,
  );
}

// --- errors ----------------------------------------------------------------

/**
 * Turn a failure into one line and a non-zero exit.
 *
 * A stack trace from a CLI is noise: the reader wants to know whether they
 * typed something wrong, are not signed in, or the board is down.
 */
/**
 * `tsbb sync [status|save|load|revisions] [--force] [--dry-run]`: the boards
 * you use, on every machine, through the current board.
 */
export async function syncCommand(sub: string | undefined, flags: RemoteFlags & { force?: boolean; dryRun?: boolean }): Promise<void> {
  const sync = await import('@tsbb/client');
  const options = { ...(flags.server ? { server: flags.server } : {}) };
  switch (sub ?? 'status') {
    case 'status': {
      const state = await sync.syncStatus(options);
      emit(flags, state, () => {
        const lines = [
          `here   ${state.marker ? `revision ${state.marker.revision}, synced ${state.marker.at.slice(0, 16).replace('T', ' ')}` : 'never synced'}`,
          `board  ${state.serverRevision !== undefined ? `revision ${state.serverRevision}${state.serverHost ? ` from ${state.serverHost}` : ''}` : 'nothing yet'}`,
        ];
        if (state.drifted.length) lines.push(`changed here: ${state.drifted.join(', ')}  (tsbb sync save)`);
        if (state.behind) lines.push('the board is newer  (tsbb sync load)');
        if (state.marker && !state.drifted.length && !state.behind) lines.push('in sync.');
        return lines.join('\n');
      });
      return;
    }
    case 'save': {
      const result = await sync.syncSave({ ...options, force: flags.force });
      emit(flags, result, () => {
        switch (result.status) {
          case 'saved':
            return `Saved revision ${result.revision}: the boards you use.`;
          case 'unchanged':
            return `Nothing changed since revision ${result.revision}.`;
          case 'empty':
            return 'Nothing to save yet.';
          case 'conflict':
            return `Not saved: another machine saved revision ${result.serverRevision} first. \`tsbb sync load\` to take theirs, or \`tsbb sync save --force\`.`;
        }
      });
      if (result.status === 'conflict') process.exitCode = 1;
      return;
    }
    case 'load': {
      const result = await sync.syncLoad({ ...options, force: flags.force, dryRun: flags.dryRun });
      emit(flags, result, () => {
        switch (result.status) {
          case 'empty':
            return 'Nothing saved on the board yet. `tsbb sync save` on the machine whose boards you want.';
          case 'same':
            return `Already at revision ${result.revision}.`;
          case 'planned':
            return result.plan.map((entry) => `${entry.status.padEnd(8)} ${entry.path}`).concat(`Would take revision ${result.revision}; nothing written.`).join('\n');
          case 'local_changes':
            return `Not loaded: ${result.drifted.join(', ')} changed here since the last sync. \`tsbb sync save\` to keep yours, \`tsbb sync load --force\` to replace them.`;
          case 'newer':
            return 'The board holds settings saved by a newer tsbb. Upgrade first.';
          case 'loaded':
            return `Loaded revision ${result.revision}.${result.added.length ? ` Added ${result.added.join(', ')}; \`tsbb login\` each to get a token.` : ''}`;
        }
      });
      if (result.status === 'local_changes') process.exitCode = 1;
      return;
    }
    case 'revisions': {
      const revisions = await sync.syncContext(options).client.revisions();
      emit(flags, revisions, () =>
        revisions.length
          ? revisions.map((entry) => `${String(entry.revision).padStart(4)}  ${entry.savedAt.slice(0, 16).replace('T', ' ')}  ${entry.host ?? ''}  ${entry.size} bytes`).join('\n')
          : 'Nothing saved yet.',
      );
      return;
    }
    default:
      throw new UsageError(`Unknown: tsbb sync ${sub}. Try status, save, load or revisions.`);
  }
}

// --- the tsbb network directory ----------------------------------------------

/** Where board submissions go unless --server says otherwise. */
export const DIRECTORY_URL = 'https://tsbb.pwa.pit.world';

function directoryClient(flags: RemoteFlags): BoardClient {
  const config = loadConfig();
  const server = normaliseServer(flags.server ?? process.env.TSBB_DIRECTORY_URL ?? DIRECTORY_URL);
  // A token for the hub raises the daily cap from 50 to 1,000; without one the
  // submission is anonymous.
  return new BoardClient({ server, token: config.boards[server]?.token ?? null });
}

async function readAll(file: string | undefined): Promise<string> {
  if (file && file !== '-') {
    const { readFileSync } = await import('node:fs');
    return readFileSync(file, 'utf8');
  }
  if (process.stdin.isTTY) {
    throw new UsageError('Pipe the URLs in (tsbb boards submit < urls.txt) or name a file: tsbb boards submit urls.txt');
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

const MARK: Record<string, string> = { done: 'listed  ', rejected: 'rejected', failed: 'failed  ' };

/**
 * `tsbb boards submit [file]`: paste board URLs into the network directory and
 * follow them until each is listed or rejected. One line per board on stdout
 * (JSON lines with --json); --no-wait returns as soon as the batch is queued.
 */
export async function boardsSubmitCommand(
  args: string[],
  flags: RemoteFlags & { wait?: boolean },
): Promise<void> {
  const text = (await readAll(args[0])).trim();
  if (!text) throw new UsageError('No URLs given.');
  const client = directoryClient(flags);
  const sent = await client.submitBoards(text);
  if (!flags.json) {
    console.error(`Queued ${sent.accepted} at ${client.server}${sent.truncated ? ` (${sent.truncated} over today's limit)` : ''}${sent.duplicates ? `, ${sent.duplicates} duplicates` : ''}.`);
    for (const r of sent.rejected) console.log(`  skipped   ${r.input}  ${r.reason}`);
    if (sent.pageUrl) console.error(`Watch it: ${sent.pageUrl}`);
  }
  if (flags.wait === false) {
    emit(flags, sent, () => `batch ${sent.batchId}`);
    return;
  }
  const seen = new Set<string>();
  for (;;) {
    const status = await client.submissionStatus(sent.statusUrl);
    for (const item of status.items) {
      if (!['done', 'rejected', 'failed'].includes(item.state) || seen.has(item.origin)) continue;
      seen.add(item.origin);
      if (flags.json) console.log(JSON.stringify(item));
      else console.log(`  ${MARK[item.state]}  ${item.input}  ${item.state === 'done' ? item.url : item.reason}`);
    }
    if (!flags.json) process.stderr.write(`\r  ${status.counts.done ?? 0} listed, ${status.counts.rejected ?? 0} rejected, ${status.counts.failed ?? 0} failed, ${(status.counts.queued ?? 0) + (status.counts.running ?? 0)} to go   `);
    if (status.finished) {
      if (!flags.json) process.stderr.write('\n');
      if ((status.counts.failed ?? 0) > 0) process.exitCode = 1;
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
}

/** `tsbb boards status <batch-id|status-url>` */
export async function boardsStatusCommand(id: string | undefined, flags: RemoteFlags): Promise<void> {
  if (!id) throw new UsageError('Which batch? Run: tsbb boards status <batch-id>');
  const status = await directoryClient(flags).submissionStatus(id);
  emit(flags, status, () =>
    [
      `${status.finished ? 'finished' : 'running'}: ${status.counts.done ?? 0} listed, ${status.counts.rejected ?? 0} rejected, ${status.counts.failed ?? 0} failed of ${status.total}`,
      ...status.items.map((item) => `  ${item.state.padEnd(8)}  ${item.input}  ${item.url ?? item.reason ?? item.stage ?? ''}`),
    ].join('\n'),
  );
}

/** `tsbb boards network`: every board in the directory. */
export async function boardsNetworkCommand(flags: RemoteFlags): Promise<void> {
  const { boards } = await directoryClient(flags).networkBoards();
  emit(flags, { boards }, () =>
    boards.map((b) => `  ${b.name.padEnd(24)} ${String(b.posts ?? '?').padStart(6)} posts  ${b.url}`).join('\n'),
  );
}

export function reportRemoteError(error: unknown): void {
  process.exitCode = 1;
  if (error instanceof UsageError || error instanceof LoginError) {
    console.error(error.message);
    return;
  }
  if (error instanceof ApiError) {
    if (error.code === 'unauthorized') {
      console.error('Not signed in. Run `tsbb login <server>`.');
      return;
    }
    if (error.code === 'forbidden') {
      console.error('The board will not let this account do that here.');
      return;
    }
    console.error(error.message);
    return;
  }
  console.error((error as Error).message);
}
