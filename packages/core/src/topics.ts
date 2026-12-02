import { all, now, one, run } from '@tsbb/db';
import type { Id, Topic, Viewer } from '@tsbb/plugin-api';
import { UNREAD_PREDICATE } from './reads.ts';
import { slugify } from './util.ts';

export interface TopicRow {
  id: number;
  forum_id: number;
  user_id: number | null;
  title: string;
  slug: string;
  kind: string;
  is_locked: number;
  is_hidden: number;
  is_deleted: number;
  is_solved: number;
  solved_post_id: number | null;
  view_count: number;
  reply_count: number;
  first_post_id: number | null;
  last_post_id: number | null;
  last_post_at: number | null;
  last_poster_id: number | null;
  moved_to_id: number | null;
  bumped_at: number;
  created_at: number;
  prefix_id?: number | null;
  featured_at?: number | null;
}

export function toTopic(row: TopicRow): Topic {
  return {
    id: row.id,
    forumId: row.forum_id,
    userId: row.user_id,
    title: row.title,
    slug: row.slug,
    kind: (row.kind as Topic['kind']) ?? 'normal',
    isLocked: row.is_locked === 1,
    isHidden: row.is_hidden === 1,
    isDeleted: row.is_deleted === 1,
    isSolved: row.is_solved === 1,
    solvedPostId: row.solved_post_id ?? null,
    prefixId: row.prefix_id ?? null,
    featuredAt: row.featured_at ?? null,
    viewCount: row.view_count,
    replyCount: row.reply_count,
    firstPostId: row.first_post_id,
    lastPostId: row.last_post_id,
    lastPostAt: row.last_post_at,
    bumpedAt: row.bumped_at,
    createdAt: row.created_at,
  };
}

/**
 * Hidden and deleted are two independent flags with different owners: a
 * moderator sets is_hidden, an author sets is_deleted. Every public query must
 * test both, so the guard lives here and is interpolated rather than spelled
 * out at each call site — three read paths in a previous project drifted apart
 * and quietly stopped filtering anything.
 */
export function visibleTopic(alias = 't'): string {
  return `${alias}.is_deleted = 0 AND ${alias}.is_hidden = 0`;
}

export function visiblePost(alias = 'p'): string {
  return `${alias}.is_deleted = 0 AND ${alias}.is_hidden = 0`;
}

export interface TopicListItem extends Topic {
  authorName: string | null;
  authorId: Id | null;
  /** Everything an avatar needs, so a list never has to fall back to a letter. */
  authorEmail: string | null;
  authorAvatarKind: string | null;
  authorAvatarUrl: string | null;
  lastPosterName: string | null;
  lastPosterId: Id | null;
  unread: boolean;
  hasPoll: boolean;
  prefixLabel: string | null;
  prefixTone: string | null;
}

export interface ListTopicsOptions {
  forumId?: Id;
  forumIds?: Id[];
  userId?: Id;
  limit?: number;
  offset?: number;
  viewerId?: Id | null;
  includeHidden?: boolean;
  order?: 'recent' | 'created' | 'replies';
  /** Only topics carrying this thread prefix. */
  prefixId?: Id;
  /** Only featured topics, most recently featured first. */
  featured?: boolean;
  /** Only topics this viewer has not read (needs viewerId). */
  unreadOnly?: boolean;
}

/** The WHERE clauses every topic list shares, so the list and its count cannot disagree. */
function topicFilters(options: ListTopicsOptions): { where: string[]; args: unknown[] } | null {
  const where: string[] = [options.includeHidden ? 't.is_deleted = 0' : visibleTopic('t')];
  const args: unknown[] = [];
  if (options.forumId !== undefined) {
    where.push('t.forum_id = ?');
    args.push(options.forumId);
  }
  if (options.forumIds) {
    if (!options.forumIds.length) return null;
    where.push(`t.forum_id IN (${options.forumIds.map(() => '?').join(',')})`);
    args.push(...options.forumIds);
  }
  if (options.userId !== undefined) {
    where.push('t.user_id = ?');
    args.push(options.userId);
  }
  if (options.prefixId !== undefined) {
    where.push('t.prefix_id = ?');
    args.push(options.prefixId);
  }
  if (options.featured) where.push('t.featured_at IS NOT NULL');
  return { where, args };
}

export async function listTopics(options: ListTopicsOptions = {}): Promise<TopicListItem[]> {
  const filters = topicFilters(options);
  if (!filters) return [];
  const { where, args } = filters;
  if (options.unreadOnly) {
    if (options.viewerId == null) return [];
    where.push(`(${UNREAD_PREDICATE})`);
  }

  const order = options.featured
    ? 't.featured_at DESC'
    : options.order === 'created'
      ? 't.created_at DESC'
      : options.order === 'replies'
        ? 't.reply_count DESC'
        : 't.bumped_at DESC';

  // Announcements and stickies float, in that order, then the chosen sort.
  // Not on the featured or unread lists, which are about what to read next.
  const kindRank = options.featured || options.unreadOnly
    ? ''
    : `CASE t.kind WHEN 'global' THEN 0 WHEN 'announcement' THEN 1 WHEN 'sticky' THEN 2 ELSE 3 END, `;

  const viewerId = options.viewerId ?? null;
  const rows = await all<TopicRow & {
    author_name: string | null;
    author_email: string | null;
    author_avatar_kind: string | null;
    author_avatar_url: string | null;
    last_poster_name: string | null;
    is_unread: number;
    poll_id: number | null;
    prefix_label: string | null;
    prefix_tone: string | null;
  }>(
    `SELECT t.*, ua.username AS author_name, ul.username AS last_poster_name,
            ua.email AS author_email, ua.avatar_kind AS author_avatar_kind,
            ua.avatar_url AS author_avatar_url,
            (${UNREAD_PREDICATE}) AS is_unread, pl.id AS poll_id,
            px.label AS prefix_label, px.tone AS prefix_tone
       FROM topics t
       LEFT JOIN topic_prefixes px ON px.id = t.prefix_id
       LEFT JOIN users ua ON ua.id = t.user_id
       LEFT JOIN users ul ON ul.id = t.last_poster_id
       LEFT JOIN topic_reads tr ON tr.topic_id = t.id AND tr.user_id = ?
       LEFT JOIN forum_reads fr ON fr.forum_id = t.forum_id AND fr.user_id = ?
       LEFT JOIN polls pl ON pl.topic_id = t.id
      WHERE ${where.join(' AND ')}
      ORDER BY ${kindRank}${order}
      LIMIT ? OFFSET ?`,
    [viewerId, viewerId, ...args, options.limit ?? 30, options.offset ?? 0] as never,
  );

  return rows.map((row) => ({
    ...toTopic(row),
    authorId: row.user_id,
    authorName: row.author_name,
    authorEmail: row.author_email,
    authorAvatarKind: row.author_avatar_kind,
    authorAvatarUrl: row.author_avatar_url,
    lastPosterId: row.last_poster_id,
    lastPosterName: row.last_poster_name,
    // A guest has no read state, so nothing is ever marked unread for them —
    // an unread badge on every row is noise, not information. The predicate
    // itself lives in reads.ts so the forum counts and this list cannot
    // disagree about what unread means.
    unread: viewerId !== null && Number(row.is_unread) === 1,
    hasPoll: row.poll_id !== null,
    prefixLabel: row.prefix_label ?? null,
    prefixTone: row.prefix_tone ?? null,
  }));
}

export async function countTopics(options: ListTopicsOptions = {}): Promise<number> {
  const filters = topicFilters(options);
  if (!filters) return 0;
  const { where, args } = filters;
  const row = await one<{ n: number }>(
    `SELECT COUNT(*) AS n FROM topics t WHERE ${where.join(' AND ')}`,
    args as never,
  );
  return Number(row?.n ?? 0);
}

export async function topicById(id: Id, includeHidden = false): Promise<Topic | null> {
  const guard = includeHidden ? 'is_deleted = 0' : 'is_deleted = 0 AND is_hidden = 0';
  const row = await one<TopicRow>(`SELECT * FROM topics WHERE id = ? AND ${guard}`, [id]);
  return row ? toTopic(row) : null;
}

export async function topicBySlug(
  forumId: Id,
  slug: string,
  includeHidden = false,
): Promise<Topic | null> {
  const guard = includeHidden ? 'is_deleted = 0' : 'is_deleted = 0 AND is_hidden = 0';
  const row = await one<TopicRow>(
    `SELECT * FROM topics WHERE forum_id = ? AND slug = ? AND ${guard}`,
    [forumId, slug],
  );
  return row ? toTopic(row) : null;
}

export async function uniqueTopicSlug(forumId: Id, title: string): Promise<string> {
  const base = slugify(title, 'topic');
  let candidate = base;
  for (let i = 2; i < 500; i += 1) {
    const clash = await one<{ id: number }>(
      'SELECT id FROM topics WHERE forum_id = ? AND slug = ?',
      [forumId, candidate],
    );
    if (!clash) return candidate;
    candidate = `${base}-${i}`;
  }
  return `${base}-${Date.now().toString(36)}`;
}

/**
 * A view is counted once per viewer per topic per hour, tracked in the read
 * state that already exists. Counting every request makes the number a measure
 * of how often somebody refreshed.
 */
export async function recordView(topicId: Id, viewerId: Id | null): Promise<void> {
  if (viewerId === null) {
    await run('UPDATE topics SET view_count = view_count + 1 WHERE id = ?', [topicId]);
    return;
  }
  const seen = await one<{ read_at: number }>(
    'SELECT read_at FROM topic_reads WHERE user_id = ? AND topic_id = ?',
    [viewerId, topicId],
  );
  if (!seen || now() - Number(seen.read_at) > 3_600_000) {
    await run('UPDATE topics SET view_count = view_count + 1 WHERE id = ?', [topicId]);
  }
}

export async function markRead(topicId: Id, userId: Id, lastPostId: Id): Promise<void> {
  await run(
    `INSERT INTO topic_reads (user_id, topic_id, last_post_id, read_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (user_id, topic_id) DO UPDATE SET
       last_post_id = CASE WHEN excluded.last_post_id > topic_reads.last_post_id
                           THEN excluded.last_post_id ELSE topic_reads.last_post_id END,
       read_at = excluded.read_at`,
    [userId, topicId, lastPostId, now()],
  );
}

export async function recountTopic(topicId: Id): Promise<void> {
  await run(
    `UPDATE topics SET
       reply_count = CASE WHEN (SELECT COUNT(*) FROM posts WHERE topic_id = ? AND is_deleted = 0 AND is_hidden = 0) > 1
                          THEN (SELECT COUNT(*) FROM posts WHERE topic_id = ? AND is_deleted = 0 AND is_hidden = 0) - 1
                          ELSE 0 END,
       first_post_id = (SELECT id FROM posts WHERE topic_id = ? AND is_deleted = 0 ORDER BY position, id LIMIT 1),
       last_post_id  = (SELECT id FROM posts WHERE topic_id = ? AND is_deleted = 0 AND is_hidden = 0 ORDER BY position DESC, id DESC LIMIT 1),
       last_post_at  = (SELECT created_at FROM posts WHERE topic_id = ? AND is_deleted = 0 AND is_hidden = 0 ORDER BY position DESC, id DESC LIMIT 1),
       last_poster_id = (SELECT user_id FROM posts WHERE topic_id = ? AND is_deleted = 0 AND is_hidden = 0 ORDER BY position DESC, id DESC LIMIT 1)
     WHERE id = ?`,
    [topicId, topicId, topicId, topicId, topicId, topicId, topicId],
  );
}

export async function setTopicFlags(
  topicId: Id,
  flags: Partial<{ isLocked: boolean; isHidden: boolean; kind: Topic['kind']; isSolved: boolean; solvedPostId: Id | null }>,
): Promise<void> {
  const columns: Record<string, string> = {
    isLocked: 'is_locked',
    isHidden: 'is_hidden',
    kind: 'kind',
    isSolved: 'is_solved',
    solvedPostId: 'solved_post_id',
  };
  const sets: string[] = [];
  const values: unknown[] = [];
  for (const [key, column] of Object.entries(columns)) {
    if (!(key in flags)) continue;
    const value = (flags as Record<string, unknown>)[key];
    sets.push(`${column} = ?`);
    values.push(typeof value === 'boolean' ? (value ? 1 : 0) : (value ?? null));
  }
  if (!sets.length) return;
  values.push(topicId);
  await run(`UPDATE topics SET ${sets.join(', ')} WHERE id = ?`, values as never);
}

export async function isSubscribed(userId: Id, topicId: Id): Promise<boolean> {
  const row = await one<{ user_id: number }>(
    "SELECT user_id FROM subscriptions WHERE user_id = ? AND target_type = 'topic' AND target_id = ?",
    [userId, topicId],
  );
  return row !== null;
}

export async function setSubscribed(userId: Id, topicId: Id, on: boolean): Promise<void> {
  if (on) {
    await run(
      `INSERT INTO subscriptions (user_id, target_type, target_id, created_at)
       VALUES (?, 'topic', ?, ?) ON CONFLICT DO NOTHING`,
      [userId, topicId, now()],
    );
    await run(
      "DELETE FROM ignores WHERE user_id = ? AND target_type = 'topic' AND target_id = ?",
      [userId, topicId],
    );
  } else {
    await run(
      "DELETE FROM subscriptions WHERE user_id = ? AND target_type = 'topic' AND target_id = ?",
      [userId, topicId],
    );
    // Unsubscribing is also a statement of intent: auto-subscribe must not put
    // the user straight back in the next time they reply.
    await run(
      `INSERT INTO ignores (user_id, target_type, target_id, created_at)
       VALUES (?, 'topic', ?, ?) ON CONFLICT DO NOTHING`,
      [userId, topicId, now()],
    );
  }
}
