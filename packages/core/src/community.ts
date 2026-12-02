import { all, now, one, run } from '@tsbb/db';
import type { Id, User } from '@tsbb/plugin-api';
import { excerpt } from '@tsbb/markup';

/**
 * Community features in the XenForo mould: a set of reactions rather than one
 * like, bookmarks, thread prefixes, featured topics, polls, member reports and
 * trophies. Each is a handful of queries over tables the board already has (or
 * 0012_community adds), kept together because they share one idea: small
 * signals members give each other that make a quiet board feel inhabited.
 */

export class CommunityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CommunityError';
  }
}

// --- Reactions -------------------------------------------------------------

export interface ReactionKind {
  kind: string;
  emoji: string;
  label: string;
}

/**
 * The reactions a member can give. `like` stays first and keeps its name, so
 * every reaction recorded before there was a choice is still a Like.
 */
export const REACTIONS: readonly ReactionKind[] = [
  { kind: 'like', emoji: '👍', label: 'Like' },
  { kind: 'love', emoji: '❤️', label: 'Love' },
  { kind: 'haha', emoji: '😂', label: 'Haha' },
  { kind: 'wow', emoji: '😮', label: 'Wow' },
  { kind: 'sad', emoji: '😢', label: 'Sad' },
  { kind: 'angry', emoji: '😡', label: 'Angry' },
];

export function reactionKind(kind: unknown): ReactionKind | null {
  return REACTIONS.find((r) => r.kind === kind) ?? null;
}

/**
 * Give, change or withdraw a reaction. One reaction per member per post, as on
 * XenForo: pressing the reaction you already gave takes it back, pressing a
 * different one replaces it.
 */
export async function toggleReaction(
  postId: Id,
  userId: Id,
  kind: string,
): Promise<{ added: boolean; kind: string }> {
  if (!reactionKind(kind)) throw new CommunityError('That is not a reaction this board offers.');
  const previous = await one<{ kind: string }>(
    'SELECT kind FROM reactions WHERE post_id = ? AND user_id = ?',
    [postId, userId],
  );
  await run('DELETE FROM reactions WHERE post_id = ? AND user_id = ?', [postId, userId]);
  if (previous?.kind === kind) return { added: false, kind };
  await run('INSERT INTO reactions (post_id, user_id, kind, created_at) VALUES (?, ?, ?, ?)', [
    postId,
    userId,
    kind,
    now(),
  ]);
  return { added: true, kind };
}

export interface ReactionSummary {
  counts: Array<ReactionKind & { count: number }>;
  total: number;
  viewerKind: string | null;
}

/** Per-kind counts for a page of posts, and which one this viewer gave. Two queries for the page. */
export async function reactionSummaries(
  postIds: Id[],
  viewerId: Id | null,
): Promise<Map<Id, ReactionSummary>> {
  const result = new Map<Id, ReactionSummary>();
  if (!postIds.length) return result;
  const marks = postIds.map(() => '?').join(',');
  const [rows, mine] = await Promise.all([
    all<{ post_id: number; kind: string; n: number }>(
      `SELECT post_id, kind, COUNT(*) AS n FROM reactions WHERE post_id IN (${marks}) GROUP BY post_id, kind`,
      postIds as never,
    ),
    viewerId === null
      ? Promise.resolve([] as Array<{ post_id: number; kind: string }>)
      : all<{ post_id: number; kind: string }>(
          `SELECT post_id, kind FROM reactions WHERE user_id = ? AND post_id IN (${marks})`,
          [viewerId, ...postIds] as never,
        ),
  ]);
  for (const id of postIds) result.set(Number(id), { counts: [], total: 0, viewerKind: null });
  for (const row of rows) {
    const summary = result.get(Number(row.post_id));
    const known = reactionKind(row.kind) ?? { kind: row.kind, emoji: '👍', label: row.kind };
    if (!summary) continue;
    summary.counts.push({ ...known, count: Number(row.n) });
    summary.total += Number(row.n);
  }
  for (const summary of result.values()) {
    summary.counts.sort(
      (a, b) => b.count - a.count || REACTIONS.findIndex((r) => r.kind === a.kind) - REACTIONS.findIndex((r) => r.kind === b.kind),
    );
  }
  for (const row of mine) {
    const summary = result.get(Number(row.post_id));
    if (summary) summary.viewerKind = row.kind;
  }
  return result;
}

// --- Bookmarks -------------------------------------------------------------

/** Bookmark a post, or remove the bookmark. Returns whether it is now bookmarked. */
export async function toggleBookmark(userId: Id, postId: Id, note?: string | null): Promise<boolean> {
  const removed = await run(
    'DELETE FROM bookmarks WHERE user_id = ? AND post_id = ? RETURNING post_id',
    [userId, postId],
  );
  if (removed.rows.length) return false;
  await run('INSERT INTO bookmarks (user_id, post_id, note, created_at) VALUES (?, ?, ?, ?)', [
    userId,
    postId,
    note?.trim().slice(0, 200) || null,
    now(),
  ]);
  return true;
}

export async function bookmarkedPostIds(userId: Id | null, postIds: Id[]): Promise<Set<number>> {
  if (userId === null || !postIds.length) return new Set();
  const rows = await all<{ post_id: number }>(
    `SELECT post_id FROM bookmarks WHERE user_id = ? AND post_id IN (${postIds.map(() => '?').join(',')})`,
    [userId, ...postIds] as never,
  );
  return new Set(rows.map((r) => Number(r.post_id)));
}

export interface BookmarkItem {
  postId: number;
  note: string | null;
  bookmarkedAt: number;
  excerpt: string;
  postedAt: number;
  authorName: string | null;
  topicId: number;
  topicTitle: string;
  topicSlug: string;
}

/**
 * A member's bookmarks, newest first, limited to posts they can still read: a
 * post that was deleted or moved somewhere they cannot see drops out of the
 * list rather than leading to a refusal.
 */
export async function listBookmarks(
  userId: Id,
  forumIds: Id[],
  limit = 30,
  offset = 0,
): Promise<{ items: BookmarkItem[]; total: number }> {
  if (!forumIds.length) return { items: [], total: 0 };
  const scope = `p.forum_id IN (${forumIds.map(() => '?').join(',')})`;
  const where = `b.user_id = ? AND p.is_deleted = 0 AND p.is_hidden = 0 AND t.is_deleted = 0 AND t.is_hidden = 0 AND ${scope}`;
  const [rows, count] = await Promise.all([
    all<{
      post_id: number; note: string | null; bookmarked_at: number; body: string; body_format: string;
      created_at: number; username: string | null; topic_id: number; title: string; slug: string;
    }>(
      `SELECT b.post_id, b.note, b.created_at AS bookmarked_at, p.body, p.body_format, p.created_at,
              u.username, t.id AS topic_id, t.title, t.slug
         FROM bookmarks b
         JOIN posts p ON p.id = b.post_id
         JOIN topics t ON t.id = p.topic_id
         LEFT JOIN users u ON u.id = p.user_id
        WHERE ${where}
        ORDER BY b.created_at DESC
        LIMIT ? OFFSET ?`,
      [userId, ...forumIds, limit, offset] as never,
    ),
    one<{ n: number }>(
      `SELECT COUNT(*) AS n FROM bookmarks b JOIN posts p ON p.id = b.post_id JOIN topics t ON t.id = p.topic_id WHERE ${where}`,
      [userId, ...forumIds] as never,
    ),
  ]);
  return {
    total: Number(count?.n ?? 0),
    items: rows.map((row) => ({
      postId: Number(row.post_id),
      note: row.note,
      bookmarkedAt: Number(row.bookmarked_at),
      excerpt: excerpt(row.body, row.body_format as never, 240),
      postedAt: Number(row.created_at),
      authorName: row.username,
      topicId: Number(row.topic_id),
      topicTitle: row.title,
      topicSlug: row.slug,
    })),
  };
}

// --- Thread prefixes ---------------------------------------------------------

export const PREFIX_TONES = ['secondary', 'success', 'warning', 'destructive', 'outline', 'staff'] as const;
export type PrefixTone = (typeof PREFIX_TONES)[number];

export interface TopicPrefix {
  id: number;
  forumId: number | null;
  label: string;
  tone: PrefixTone;
  position: number;
}

function toPrefix(row: { id: number; forum_id: number | null; label: string; tone: string; position: number }): TopicPrefix {
  return {
    id: Number(row.id),
    forumId: row.forum_id === null ? null : Number(row.forum_id),
    label: row.label,
    tone: (PREFIX_TONES as readonly string[]).includes(row.tone) ? (row.tone as PrefixTone) : 'secondary',
    position: Number(row.position),
  };
}

/** The prefixes offered in a forum: its own, then the board-wide ones. */
export async function listPrefixes(forumId: Id | null): Promise<TopicPrefix[]> {
  const rows = await all<{ id: number; forum_id: number | null; label: string; tone: string; position: number }>(
    forumId === null
      ? 'SELECT * FROM topic_prefixes WHERE forum_id IS NULL ORDER BY position, id'
      : 'SELECT * FROM topic_prefixes WHERE forum_id = ? OR forum_id IS NULL ORDER BY forum_id IS NULL, position, id',
    forumId === null ? [] : [forumId],
  );
  return rows.map(toPrefix);
}

export async function addPrefix(input: { forumId: Id | null; label: string; tone?: string }): Promise<TopicPrefix> {
  const label = input.label.trim().slice(0, 32);
  if (!label) throw new CommunityError('A prefix needs a label.');
  const tone = (PREFIX_TONES as readonly string[]).includes(input.tone ?? '') ? input.tone! : 'secondary';
  // `forum_id IS ?` reads well but is SQLite-only, so the null case is spelled out.
  const position = await one<{ n: number }>(
    input.forumId === null
      ? 'SELECT COALESCE(MAX(position), 0) + 1 AS n FROM topic_prefixes WHERE forum_id IS NULL'
      : 'SELECT COALESCE(MAX(position), 0) + 1 AS n FROM topic_prefixes WHERE forum_id = ?',
    input.forumId === null ? [] : [input.forumId],
  );
  const result = await run(
    'INSERT INTO topic_prefixes (forum_id, label, tone, position, created_at) VALUES (?, ?, ?, ?, ?) RETURNING *',
    [input.forumId, label, tone, Number(position?.n ?? 1), now()],
  );
  return toPrefix(result.rows[0] as never);
}

export async function deletePrefix(id: Id): Promise<void> {
  await run('UPDATE topics SET prefix_id = NULL WHERE prefix_id = ?', [id]);
  await run('DELETE FROM topic_prefixes WHERE id = ?', [id]);
}

/**
 * Put a prefix on a topic, or clear it with null. A prefix from another forum is
 * refused, so a topic never carries a label its forum does not offer.
 */
export async function setTopicPrefix(topicId: Id, forumId: Id, prefixId: Id | null): Promise<void> {
  if (prefixId) {
    const allowed = (await listPrefixes(forumId)).some((p) => p.id === Number(prefixId));
    if (!allowed) throw new CommunityError('That prefix is not offered in this forum.');
  }
  await run('UPDATE topics SET prefix_id = ? WHERE id = ?', [prefixId || null, topicId]);
}

// --- Featured topics ---------------------------------------------------------

export async function setFeatured(topicId: Id, on: boolean): Promise<void> {
  await run('UPDATE topics SET featured_at = ? WHERE id = ?', [on ? now() : null, topicId]);
}

export async function isFeatured(topicId: Id): Promise<boolean> {
  const row = await one<{ featured_at: number | null }>('SELECT featured_at FROM topics WHERE id = ?', [topicId]);
  return row?.featured_at != null;
}

// --- Polls -------------------------------------------------------------------

export interface PollView {
  id: number;
  question: string;
  maxChoices: number;
  changeVote: boolean;
  hideResults: boolean;
  closesAt: number | null;
  closed: boolean;
  options: Array<{ id: number; label: string; votes: number; percent: number }>;
  voters: number;
  viewerVotes: Set<number>;
}

/** Parse the composer's poll fields. Returns null when no poll was asked for. */
export function parsePollForm(form: Record<string, unknown>): {
  question: string;
  options: string[];
  maxChoices: number;
  closesInDays: number | null;
} | null {
  const question = String(form.pollQuestion ?? '').trim();
  const options = String(form.pollOptions ?? '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (!question && !options.length) return null;
  if (!question) throw new CommunityError('A poll needs a question.');
  if (question.length > 200) throw new CommunityError('Keep the poll question under 200 characters.');
  const unique = [...new Set(options.map((o) => o.slice(0, 120)))];
  if (unique.length < 2) throw new CommunityError('A poll needs at least two different options, one per line.');
  if (unique.length > 20) throw new CommunityError('A poll can have at most 20 options.');
  const maxChoices = Math.min(unique.length, Math.max(1, Number(form.pollMaxChoices ?? 1) || 1));
  const days = Number(form.pollDays ?? 0);
  return { question, options: unique, maxChoices, closesInDays: days > 0 ? Math.min(days, 365) : null };
}

export async function createPoll(
  topicId: Id,
  poll: { question: string; options: string[]; maxChoices: number; closesInDays: number | null },
): Promise<number> {
  const created = now();
  const result = await run(
    `INSERT INTO polls (topic_id, question, max_choices, change_vote, hide_results, closes_at, created_at)
     VALUES (?, ?, ?, 1, 0, ?, ?) RETURNING id`,
    [topicId, poll.question, poll.maxChoices, poll.closesInDays ? created + poll.closesInDays * 86_400_000 : null, created],
  );
  const pollId = Number((result.rows[0] as unknown as { id: number }).id);
  for (const [position, label] of poll.options.entries()) {
    await run('INSERT INTO poll_options (poll_id, label, position) VALUES (?, ?, ?)', [pollId, label, position]);
  }
  return pollId;
}

export async function pollForTopic(topicId: Id, viewerId: Id | null): Promise<PollView | null> {
  const poll = await one<{
    id: number; question: string; max_choices: number; change_vote: number; hide_results: number; closes_at: number | null;
  }>('SELECT * FROM polls WHERE topic_id = ? ORDER BY id LIMIT 1', [topicId]);
  if (!poll) return null;
  const [options, voters, mine] = await Promise.all([
    all<{ id: number; label: string; votes: number }>(
      `SELECT o.id, o.label, (SELECT COUNT(*) FROM poll_votes v WHERE v.option_id = o.id) AS votes
         FROM poll_options o WHERE o.poll_id = ? ORDER BY o.position, o.id`,
      [poll.id],
    ),
    one<{ n: number }>('SELECT COUNT(DISTINCT user_id) AS n FROM poll_votes WHERE poll_id = ?', [poll.id]),
    viewerId === null
      ? Promise.resolve([] as Array<{ option_id: number }>)
      : all<{ option_id: number }>('SELECT option_id FROM poll_votes WHERE poll_id = ? AND user_id = ?', [poll.id, viewerId]),
  ]);
  const totalVotes = options.reduce((sum, o) => sum + Number(o.votes), 0);
  return {
    id: Number(poll.id),
    question: poll.question,
    maxChoices: Number(poll.max_choices),
    changeVote: Number(poll.change_vote) === 1,
    hideResults: Number(poll.hide_results) === 1,
    closesAt: poll.closes_at === null ? null : Number(poll.closes_at),
    closed: poll.closes_at !== null && Number(poll.closes_at) <= now(),
    options: options.map((o) => ({
      id: Number(o.id),
      label: o.label,
      votes: Number(o.votes),
      percent: totalVotes ? Math.round((Number(o.votes) / totalVotes) * 100) : 0,
    })),
    voters: Number(voters?.n ?? 0),
    viewerVotes: new Set(mine.map((m) => Number(m.option_id))),
  };
}

/** Cast (or, where the poll allows it, change) a member's vote. */
export async function votePoll(poll: PollView, userId: Id, optionIds: number[]): Promise<void> {
  if (poll.closed) throw new CommunityError('This poll has closed.');
  const valid = new Set(poll.options.map((o) => o.id));
  const chosen = [...new Set(optionIds)].filter((id) => valid.has(id));
  if (!chosen.length) throw new CommunityError('Pick an option to vote.');
  if (chosen.length > poll.maxChoices) {
    throw new CommunityError(`Pick at most ${poll.maxChoices} ${poll.maxChoices === 1 ? 'option' : 'options'}.`);
  }
  if (poll.viewerVotes.size && !poll.changeVote) throw new CommunityError('You have already voted in this poll.');
  await run('DELETE FROM poll_votes WHERE poll_id = ? AND user_id = ?', [poll.id, userId]);
  const at = now();
  for (const optionId of chosen) {
    await run('INSERT INTO poll_votes (poll_id, option_id, user_id, created_at) VALUES (?, ?, ?, ?)', [
      poll.id,
      optionId,
      userId,
      at,
    ]);
  }
}

// --- Reports -----------------------------------------------------------------

export const REPORT_REASONS = ['Spam', 'Abusive or harassing', 'Off-topic', 'Breaks the board rules', 'Other'] as const;

/**
 * File a report into the moderation queue. A member with an open report on the
 * same post is told so instead of adding a second row, so a queue counts posts
 * that need a look, not how hard one person pressed the button.
 */
export async function fileReport(input: {
  reporterId: Id;
  targetType: 'post' | 'message';
  targetId: Id;
  reason: string;
  detail?: string | null;
}): Promise<'filed' | 'duplicate'> {
  const reason = (REPORT_REASONS as readonly string[]).includes(input.reason) ? input.reason : 'Other';
  const open = await one<{ id: number }>(
    "SELECT id FROM reports WHERE reporter_id = ? AND target_type = ? AND target_id = ? AND status = 'open'",
    [input.reporterId, input.targetType, input.targetId],
  );
  if (open) return 'duplicate';
  await run(
    `INSERT INTO reports (reporter_id, target_type, target_id, reason, detail, status, created_at)
     VALUES (?, ?, ?, ?, ?, 'open', ?)`,
    [input.reporterId, input.targetType, input.targetId, reason, input.detail?.trim().slice(0, 1000) || null, now()],
  );
  return 'filed';
}

// --- Trophies ----------------------------------------------------------------

export interface Trophy {
  id: string;
  title: string;
  description: string;
  points: number;
  earned: (user: Pick<User, 'postCount' | 'topicCount' | 'reactionCount' | 'createdAt'>) => boolean;
}

const DAY = 86_400_000;

/**
 * Trophies are derived from numbers the board already keeps, so there is no
 * award job to run and no table to drift: a member has a trophy exactly when
 * their counts say so. Points add up to the trophy score shown on a profile.
 */
export const TROPHIES: readonly Trophy[] = [
  { id: 'first-post', title: 'First message', description: 'Posted a message for the first time.', points: 1, earned: (u) => u.postCount >= 1 },
  { id: 'first-topic', title: 'Conversation starter', description: 'Started a topic.', points: 2, earned: (u) => u.topicCount >= 1 },
  { id: 'posts-10', title: 'Keeps coming back', description: 'Posted 10 messages.', points: 2, earned: (u) => u.postCount >= 10 },
  { id: 'posts-100', title: 'Regular', description: 'Posted 100 messages.', points: 5, earned: (u) => u.postCount >= 100 },
  { id: 'posts-1000', title: 'Pillar of the board', description: 'Posted 1,000 messages.', points: 20, earned: (u) => u.postCount >= 1000 },
  { id: 'topics-25', title: 'Topic machine', description: 'Started 25 topics.', points: 5, earned: (u) => u.topicCount >= 25 },
  { id: 'reactions-1', title: 'Somebody liked that', description: 'Received a first reaction.', points: 2, earned: (u) => u.reactionCount >= 1 },
  { id: 'reactions-25', title: 'Liked', description: 'Received 25 reactions.', points: 5, earned: (u) => u.reactionCount >= 25 },
  { id: 'reactions-250', title: 'Well liked', description: 'Received 250 reactions.', points: 10, earned: (u) => u.reactionCount >= 250 },
  { id: 'reactions-1000', title: 'Can do no wrong', description: 'Received 1,000 reactions.', points: 20, earned: (u) => u.reactionCount >= 1000 },
  { id: 'member-1y', title: 'One year in', description: 'A member for a year.', points: 5, earned: (u) => now() - u.createdAt >= 365 * DAY },
  { id: 'member-5y', title: 'Old guard', description: 'A member for five years.', points: 15, earned: (u) => now() - u.createdAt >= 5 * 365 * DAY },
];

export function trophiesFor(user: Pick<User, 'postCount' | 'topicCount' | 'reactionCount' | 'createdAt'>): {
  earned: Trophy[];
  points: number;
} {
  const earned = TROPHIES.filter((t) => t.earned(user));
  return { earned, points: earned.reduce((sum, t) => sum + t.points, 0) };
}
