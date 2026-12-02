import { all, now, one, run } from '@tsbb/db';
import type { BodyFormat, Id } from '@tsbb/plugin-api';
import { excerpt } from '@tsbb/markup';
import { CommunityError } from './community.ts';
import { notify } from './notifications.ts';

/**
 * Conversations: private, multi-person threads between members, as XenForo
 * calls them. The tables have been here since 0003_social; this is the code
 * that uses them.
 *
 * A member who leaves stops seeing the conversation and stops being notified,
 * and a new message does not pull them back in. Blocking is honoured both ways
 * a conversation starts: nobody can open one with a member who blocks them.
 */

export const MAX_RECIPIENTS = 10;

export interface ConversationSummary {
  id: number;
  subject: string;
  messageCount: number;
  lastMessageAt: number | null;
  unread: boolean;
  participants: string[];
  lastExcerpt: string | null;
  lastAuthor: string | null;
}

export interface ConversationMessage {
  id: number;
  userId: number | null;
  authorName: string | null;
  authorEmail: string | null;
  authorAvatarKind: string | null;
  authorAvatarUrl: string | null;
  body: string;
  bodyFormat: BodyFormat;
  createdAt: number;
}

export interface Conversation {
  id: number;
  subject: string;
  createdBy: number | null;
  messageCount: number;
  participants: Array<{ id: number; username: string; left: boolean }>;
}

function parseRecipients(value: string): string[] {
  return [
    ...new Set(
      value
        .split(/[,\s]+/)
        .map((s) => s.replace(/^@/, '').trim().toLowerCase())
        .filter(Boolean),
    ),
  ];
}

export async function startConversation(input: {
  fromId: Id;
  to: string;
  subject: string;
  body: string;
  format: BodyFormat;
}): Promise<number> {
  const subject = input.subject.trim().slice(0, 160);
  const body = input.body.trim();
  if (!subject) throw new CommunityError('Give the conversation a subject.');
  if (!body) throw new CommunityError('Write a message.');
  const names = parseRecipients(input.to);
  if (!names.length) throw new CommunityError('Name at least one member to start a conversation with.');
  if (names.length > MAX_RECIPIENTS) throw new CommunityError(`A conversation can include at most ${MAX_RECIPIENTS} other members.`);

  const recipients: Array<{ id: number; username: string }> = [];
  for (const name of names) {
    const user = await one<{ id: number; username: string }>(
      'SELECT id, username FROM users WHERE username_lower = ? AND is_deleted = 0',
      [name],
    );
    if (!user) throw new CommunityError(`There is no member called ${name}.`);
    if (Number(user.id) === Number(input.fromId)) continue;
    const blocked = await one<{ user_id: number }>(
      'SELECT user_id FROM blocks WHERE user_id = ? AND blocked_id = ?',
      [user.id, input.fromId],
    );
    if (blocked) throw new CommunityError(`${user.username} is not accepting conversations from you.`);
    recipients.push({ id: Number(user.id), username: user.username });
  }
  if (!recipients.length) throw new CommunityError('You cannot start a conversation with only yourself.');

  const at = now();
  const created = await run(
    'INSERT INTO conversations (subject, created_by, last_message_at, message_count, created_at) VALUES (?, ?, ?, 1, ?) RETURNING id',
    [subject, input.fromId, at, at],
  );
  const id = Number((created.rows[0] as unknown as { id: number }).id);
  await run(
    'INSERT INTO conversation_members (conversation_id, user_id, last_read_at, created_at) VALUES (?, ?, ?, ?)',
    [id, input.fromId, at, at],
  );
  for (const recipient of recipients) {
    await run(
      'INSERT INTO conversation_members (conversation_id, user_id, last_read_at, created_at) VALUES (?, ?, NULL, ?)',
      [id, recipient.id, at],
    );
  }
  await run(
    'INSERT INTO messages (conversation_id, user_id, body, body_format, created_at) VALUES (?, ?, ?, ?, ?)',
    [id, input.fromId, body, input.format, at],
  );
  await notifyMembers(id, input.fromId, subject, body, input.format);
  return id;
}

async function notifyMembers(id: number, fromId: Id, subject: string, body: string, format: BodyFormat) {
  const members = await all<{ user_id: number }>(
    'SELECT user_id FROM conversation_members WHERE conversation_id = ? AND left_at IS NULL AND user_id <> ?',
    [id, fromId],
  );
  for (const member of members) {
    await notify({
      userId: Number(member.user_id),
      kind: 'pm',
      actorId: fromId,
      subjectType: 'conversation',
      subjectId: id,
      url: `/messages/${id}`,
      title: subject,
      excerpt: excerpt(body, format, 160),
      dedupeKey: `pm:${id}`,
    });
  }
}

/** The conversation, if this member is (still) in it. */
export async function conversationFor(id: Id, userId: Id): Promise<Conversation | null> {
  const member = await one<{ left_at: number | null }>(
    'SELECT left_at FROM conversation_members WHERE conversation_id = ? AND user_id = ?',
    [id, userId],
  );
  if (!member || member.left_at !== null) return null;
  const row = await one<{ id: number; subject: string; created_by: number | null; message_count: number }>(
    'SELECT id, subject, created_by, message_count FROM conversations WHERE id = ?',
    [id],
  );
  if (!row) return null;
  const participants = await all<{ id: number; username: string; left_at: number | null }>(
    `SELECT u.id, u.username, m.left_at FROM conversation_members m JOIN users u ON u.id = m.user_id
      WHERE m.conversation_id = ? ORDER BY m.created_at, u.username_lower`,
    [id],
  );
  return {
    id: Number(row.id),
    subject: row.subject,
    createdBy: row.created_by === null ? null : Number(row.created_by),
    messageCount: Number(row.message_count),
    participants: participants.map((p) => ({ id: Number(p.id), username: p.username, left: p.left_at !== null })),
  };
}

export async function conversationMessages(id: Id): Promise<ConversationMessage[]> {
  const rows = await all<{
    id: number; user_id: number | null; username: string | null; email: string | null; avatar_kind: string | null;
    avatar_url: string | null; body: string; body_format: string; created_at: number;
  }>(
    `SELECT m.id, m.user_id, u.username, u.email, u.avatar_kind, u.avatar_url, m.body, m.body_format, m.created_at
       FROM messages m LEFT JOIN users u ON u.id = m.user_id
      WHERE m.conversation_id = ? AND m.is_deleted = 0
      ORDER BY m.created_at, m.id`,
    [id],
  );
  return rows.map((row) => ({
    id: Number(row.id),
    userId: row.user_id === null ? null : Number(row.user_id),
    authorName: row.username,
    authorEmail: row.email,
    authorAvatarKind: row.avatar_kind,
    authorAvatarUrl: row.avatar_url,
    body: row.body,
    bodyFormat: row.body_format === 'bbcode' ? 'bbcode' : 'markdown',
    createdAt: Number(row.created_at),
  }));
}

export async function replyToConversation(input: {
  conversation: Conversation;
  fromId: Id;
  body: string;
  format: BodyFormat;
}): Promise<void> {
  const body = input.body.trim();
  if (!body) throw new CommunityError('Write a message.');
  const at = now();
  await run(
    'INSERT INTO messages (conversation_id, user_id, body, body_format, created_at) VALUES (?, ?, ?, ?, ?)',
    [input.conversation.id, input.fromId, body, input.format, at],
  );
  await run(
    'UPDATE conversations SET message_count = message_count + 1, last_message_at = ? WHERE id = ?',
    [at, input.conversation.id],
  );
  await markConversationRead(input.conversation.id, input.fromId);
  await notifyMembers(input.conversation.id, input.fromId, input.conversation.subject, body, input.format);
}

export async function markConversationRead(id: Id, userId: Id): Promise<void> {
  await run('UPDATE conversation_members SET last_read_at = ? WHERE conversation_id = ? AND user_id = ?', [
    now(),
    id,
    userId,
  ]);
}

export async function leaveConversation(id: Id, userId: Id): Promise<void> {
  await run('UPDATE conversation_members SET left_at = ? WHERE conversation_id = ? AND user_id = ?', [now(), id, userId]);
}

export async function listConversations(
  userId: Id,
  limit = 30,
  offset = 0,
): Promise<{ items: ConversationSummary[]; total: number }> {
  const [rows, count] = await Promise.all([
    all<{
      id: number; subject: string; message_count: number; last_message_at: number | null; last_read_at: number | null;
    }>(
      `SELECT c.id, c.subject, c.message_count, c.last_message_at, m.last_read_at
         FROM conversation_members m JOIN conversations c ON c.id = m.conversation_id
        WHERE m.user_id = ? AND m.left_at IS NULL
        ORDER BY c.last_message_at DESC
        LIMIT ? OFFSET ?`,
      [userId, limit, offset],
    ),
    one<{ n: number }>('SELECT COUNT(*) AS n FROM conversation_members WHERE user_id = ? AND left_at IS NULL', [userId]),
  ]);

  const items: ConversationSummary[] = [];
  for (const row of rows) {
    const [people, last] = await Promise.all([
      all<{ username: string }>(
        `SELECT u.username FROM conversation_members m JOIN users u ON u.id = m.user_id
          WHERE m.conversation_id = ? AND m.user_id <> ? AND m.left_at IS NULL ORDER BY u.username_lower`,
        [row.id, userId],
      ),
      one<{ body: string; body_format: string; username: string | null }>(
        `SELECT m.body, m.body_format, u.username FROM messages m LEFT JOIN users u ON u.id = m.user_id
          WHERE m.conversation_id = ? AND m.is_deleted = 0 ORDER BY m.created_at DESC, m.id DESC LIMIT 1`,
        [row.id],
      ),
    ]);
    items.push({
      id: Number(row.id),
      subject: row.subject,
      messageCount: Number(row.message_count),
      lastMessageAt: row.last_message_at === null ? null : Number(row.last_message_at),
      unread: row.last_message_at !== null && (row.last_read_at === null || Number(row.last_message_at) > Number(row.last_read_at)),
      participants: people.map((p) => p.username),
      lastExcerpt: last ? excerpt(last.body, last.body_format as never, 140) : null,
      lastAuthor: last?.username ?? null,
    });
  }
  return { items, total: Number(count?.n ?? 0) };
}

export async function unreadConversationCount(userId: Id): Promise<number> {
  const row = await one<{ n: number }>(
    `SELECT COUNT(*) AS n FROM conversation_members m JOIN conversations c ON c.id = m.conversation_id
      WHERE m.user_id = ? AND m.left_at IS NULL AND c.last_message_at IS NOT NULL
        AND (m.last_read_at IS NULL OR c.last_message_at > m.last_read_at)`,
    [userId],
  );
  return Number(row?.n ?? 0);
}
