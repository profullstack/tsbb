import { html } from 'hono/html';
import { formatCount } from '@tsbb/core';
import type { Forum, Topic, User, Viewer } from '@tsbb/plugin-api';
import { Avatar, Badge, TimeAgo, trusted } from './primitives.ts';
import { IconCheck, IconFolder, IconLock, IconPin, IconQuote, IconReply } from './icons.ts';

export interface LastPostSummary {
  postId: number;
  topicId: number;
  topicTitle: string;
  topicSlug: string;
  createdAt: number;
  authorName: string | null;
}

export interface ForumRowNode extends Forum {
  children: ForumRowNode[];
  lastPost: LastPostSummary | null;
  unread?: boolean;
  /** Unread topics here and in every subforum; the number on the row's badge. */
  unreadCount?: number;
}

/**
 * The accent hue is passed in rather than chosen by :nth-child, because
 * nth-child counts within one card — so a board with several categories
 * restarts at the first hue in each and only ever shows the first few.
 */
export function ForumRow(forum: ForumRowNode, hue = 0) {
  const href = forum.kind === 'link' ? (forum.linkUrl ?? '#') : `/f/${forum.slug}`;
  const tone = `tone-${(hue % 6) + 1}`;
  return html`<div class="${['forum-row', forum.unread ? 'unread' : '', tone].filter(Boolean).join(' ')}">
    <span class="forum-icon" aria-hidden="true">${IconFolder()}</span>
    <div class="grow">
      <a class="forum-name" href="${href}">${forum.name}</a>
      ${forum.unreadCount
        ? html` <span class="forum-unread" title="${forum.unreadCount} unread ${forum.unreadCount === 1 ? 'topic' : 'topics'}"
              >${formatCount(forum.unreadCount)} new</span
            >`
        : ''}
      ${forum.isLocked ? html` <span class="muted tiny">${IconLock()} locked</span>` : ''}
      ${forum.description ? html`<div class="forum-desc">${forum.description}</div>` : ''}
      ${forum.children.length
        ? html`<div class="topic-sub">
            ${forum.children.map(
              (child, i) =>
                html`${i > 0 ? html`<span aria-hidden="true">·</span>` : ''}<a href="/f/${child.slug}"
                  >${child.name}</a
                >`,
            )}
          </div>`
        : ''}
    </div>
    <div class="forum-meta">
      <div class="forum-stat"><strong>${formatCount(forum.topicCount)}</strong>topics</div>
      <div class="forum-stat"><strong>${formatCount(forum.postCount)}</strong>posts</div>
      ${forum.lastPost
        ? html`<div class="forum-last">
            <a
              class="forum-last-title"
              href="/t/${forum.lastPost.topicSlug}-${forum.lastPost.topicId}/p/${forum.lastPost.postId}"
              >${forum.lastPost.topicTitle}</a
            >
            <span class="tiny muted"
              >${forum.lastPost.authorName
                ? html`by <a href="/u/${forum.lastPost.authorName}">${forum.lastPost.authorName}</a> `
                : ''}${TimeAgo(forum.lastPost.createdAt)}</span
            >
          </div>`
        : html`<div class="forum-last tiny muted">No posts yet</div>`}
    </div>
  </div>`;
}

export interface TopicRowItem extends Topic {
  authorName: string | null;
  authorEmail?: string | null;
  authorAvatarKind?: string | null;
  authorAvatarUrl?: string | null;
  lastPosterName: string | null;
  unread: boolean;
  hasPoll: boolean;
  prefixLabel?: string | null;
  prefixTone?: string | null;
}

/** A thread prefix as a badge. The tone is one of the badge variants; anything else falls back. */
export function PrefixBadge(label: string | null | undefined, tone?: string | null) {
  if (!label) return '';
  const variants = ['secondary', 'success', 'warning', 'destructive', 'outline', 'staff'];
  return html`<span class="topic-prefix">${Badge(label, (variants.includes(tone ?? '') ? tone : 'secondary') as never)}</span>`;
}

export function TopicRow(topic: TopicRowItem) {
  return html`<div class="${topic.unread ? 'topic-row unread' : 'topic-row'}">
    ${topic.authorName
      ? Avatar(
          {
            id: topic.userId ?? 0,
            username: topic.authorName,
            email: topic.authorEmail ?? '',
            avatarKind: (topic.authorAvatarKind as never) ?? 'identicon',
            avatarUrl: topic.authorAvatarUrl ?? null,
          },
          'sm',
        )
      : html`<span class="avatar avatar-sm" aria-hidden="true"></span>`}
    <div class="grow">
      <span class="topic-tags">
        ${topic.kind === 'announcement' || topic.kind === 'global' ? Badge('Announcement', 'destructive') : ''}
        ${topic.kind === 'sticky' ? Badge(html`${IconPin()} Pinned`, 'warning') : ''}
        ${topic.isLocked ? Badge(html`${IconLock()} Locked`, 'outline') : ''}
        ${topic.isSolved ? Badge(html`${IconCheck()} Solved`, 'success') : ''}
        ${topic.hasPoll ? Badge('Poll', 'secondary') : ''}
        ${topic.featuredAt ? Badge('★ Featured', 'warning') : ''}
      </span>
      ${PrefixBadge(topic.prefixLabel, topic.prefixTone)}<a class="topic-title" href="/t/${topic.slug}-${topic.id}">${topic.title}</a>
      <div class="topic-sub">
        ${topic.authorName
          ? html`<a href="/u/${topic.authorName}">${topic.authorName}</a><span class="dot" aria-hidden="true"></span>`
          : ''}${TimeAgo(topic.createdAt)}
      </div>
    </div>
    <div class="topic-meta">
      <div class="topic-count"><strong>${formatCount(topic.replyCount)}</strong><span>replies</span></div>
      <div class="topic-count"><strong>${formatCount(topic.viewCount)}</strong><span>views</span></div>
      <div class="nowrap">
        ${TimeAgo(topic.lastPostAt ?? topic.createdAt)}
        ${topic.lastPosterName
          ? html`<div class="tiny">by <a href="/u/${topic.lastPosterName}">${topic.lastPosterName}</a></div>`
          : ''}
      </div>
    </div>
  </div>`;
}

export interface PostAuthorView
  extends Pick<User, 'id' | 'username' | 'email' | 'avatarKind' | 'avatarUrl'> {
  displayName: string | null;
  title: string | null;
  postCount: number;
  createdAt: number | null;
  isAdmin: boolean;
  isModerator: boolean;
  rank: string | null;
}

export interface PostView {
  id: number;
  bodyHtml: string;
  /**
   * Null when the author has not earned a signature yet. The rule lives in
   * core's signatureGate; this renders only what it is handed, so there is no
   * second place for the threshold to drift out of step.
   */
  signatureHtml: string | null;
  createdAt: number;
  editedAt: number | null;
  editCount: number;
  isHidden: boolean;
  isSolution: boolean;
  reactionCount: number;
  viewerReacted: boolean;
  /** Per-kind counts, most given first, and the kind this viewer gave. */
  reactions?: ReactionTally;
  /** Whether the viewer has bookmarked this post. */
  bookmarked?: boolean;
  /** Whether the viewer may mark (or unmark) this post as the topic's solution. */
  canMarkSolution?: boolean;
  author: PostAuthorView | null;
  canEdit: boolean;
  canDelete: boolean;
  canModerate: boolean;
  /** Plugin output for the post:byline and post:footer slots. */
  slots?: { byline?: string; footer?: string };
}

export function PostArticle(options: {
  post: PostView;
  topicSlug: string;
  topicId: number;
  viewer: Viewer;
  number: number;
  /**
   * Whether this viewer may reply in this topic. The per-post Reply and Quote
   * links follow it, so a read-only forum or a locked topic shows no link
   * that only leads to a refusal.
   */
  canReply?: boolean;
}) {
  const { post, topicSlug, topicId, viewer } = options;
  const canReply = options.canReply ?? true;
  const permalink = `/t/${topicSlug}-${topicId}/p/${post.id}`;
  const classNames = ['post', post.isHidden ? 'is-hidden' : '', post.isSolution ? 'is-solution' : '']
    .filter(Boolean)
    .join(' ');

  return html`<article class="${classNames}" id="p${post.id}">
    <div class="post-author">
      ${post.author
        ? html`${Avatar(post.author, 'lg')}
            <div>
              <a class="post-author-name" href="/u/${post.author.username}"
                >${post.author.displayName ?? post.author.username}</a
              >
              ${post.author.isAdmin
                ? html`<div>${Badge('Admin', 'staff')}</div>`
                : post.author.isModerator
                  ? html`<div>${Badge('Moderator', 'staff')}</div>`
                  : post.author.rank
                    ? html`<div class="post-author-title">${post.author.rank}</div>`
                    : ''}
              ${post.author.title ? html`<div class="post-author-title">${post.author.title}</div>` : ''}
              <div class="post-author-stats">
                ${formatCount(post.author.postCount)} post${post.author.postCount === 1 ? '' : 's'}
                ${post.author.createdAt ? html`<br />joined ${TimeAgo(post.author.createdAt)}` : ''}
              </div>
            </div>`
        : html`<div class="muted small">Deleted account</div>`}
    </div>

    <div class="post-main">
      <div class="post-header">
        <span>
          ${TimeAgo(post.createdAt)}
          ${post.editCount > 0 && post.editedAt ? html`<span class="muted"> · edited ${TimeAgo(post.editedAt)}</span>` : ''}
          ${post.isHidden ? html`<span class="muted"> · hidden by a moderator</span>` : ''}
        </span>
        <span class="row">${trusted(post.slots?.byline)}<a class="post-permalink" href="${permalink}">#${options.number}</a></span>
      </div>

      <div class="post-body">${trusted(post.bodyHtml)}</div>

      ${post.isSolution ? html`<div class="solution-banner">${IconCheck()} Marked as the solution</div>` : ''}
      ${post.signatureHtml ? html`<div class="post-signature">${trusted(post.signatureHtml)}</div>` : ''}

      <div class="post-footer">
        <div class="post-actions">
          ${ReactionBar(post, viewer)}
          ${viewer.user && canReply
            ? html`<a class="btn btn-ghost btn-sm" href="/t/${topicSlug}-${topicId}/reply?to=${post.id}">${IconReply()} Reply</a>
                <a class="btn btn-ghost btn-sm" href="/t/${topicSlug}-${topicId}/reply?quote=${post.id}">${IconQuote()} Quote</a>`
            : ''}
        </div>
        <div class="post-actions">
          ${trusted(post.slots?.footer)}
          ${post.canMarkSolution
            ? html`<form action="/p/${post.id}/solution" method="post">
                <button class="${post.isSolution ? 'btn btn-secondary btn-sm' : 'btn btn-ghost btn-sm'}" type="submit"
                  title="${post.isSolution ? 'Unmark as the solution' : 'Mark this post as the answer'}">
                  ${IconCheck()} ${post.isSolution ? 'Solution' : 'Mark solution'}
                </button>
              </form>`
            : ''}
          ${viewer.user
            ? html`<form action="/p/${post.id}/bookmark" method="post">
                <button class="${post.bookmarked ? 'btn btn-secondary btn-sm' : 'btn btn-ghost btn-sm'}" type="submit"
                  aria-pressed="${post.bookmarked ? 'true' : 'false'}">
                  ${post.bookmarked ? '🔖 Bookmarked' : '🔖 Bookmark'}
                </button>
              </form>`
            : ''}
          ${post.canEdit ? html`<a class="btn btn-ghost btn-sm" href="/p/${post.id}/edit">Edit</a>` : ''}
          ${post.canDelete
            ? html`<form action="/p/${post.id}/delete" method="post">
                <button class="btn btn-ghost btn-sm" type="submit">Delete</button>
              </form>`
            : ''}
          ${viewer.user && !post.canModerate
            ? html`<a class="btn btn-ghost btn-sm" href="/p/${post.id}/report">Report</a>`
            : ''}
        </div>
      </div>
    </div>
  </article>`;
}

/**
 * The line above a listing that says how far behind the member is, and the
 * button that catches them up. Rendered only for a signed-in member: a guest
 * has no read state, so there is nothing to mark.
 *
 * The button is always offered rather than hidden at zero, so it is in the
 * same place every visit and a member never wonders whether the board lost it.
 */
export function ReadBar(options: {
  unread: number;
  action: string;
  label: string;
  /** What the count describes: "on the board", "in this forum". */
  scope: string;
}) {
  const { unread } = options;
  return html`<form class="read-bar" action="${options.action}" method="post">
    <span class="read-bar-status${unread ? ' has-unread' : ''}">
      ${unread
        ? html`<strong>${formatCount(unread)}</strong> unread ${unread === 1 ? 'topic' : 'topics'} ${options.scope}`
        : html`Nothing unread ${options.scope}`}
    </span>
    <button class="btn btn-outline btn-sm" type="submit">${options.label}</button>
  </form>`;
}

export interface ReactionTally {
  counts: Array<{ kind: string; emoji: string; label: string; count: number }>;
  total: number;
  viewerKind: string | null;
}

/** One reaction a board offers. The list itself is core's REACTIONS. */
export interface ReactionChoice {
  kind: string;
  emoji: string;
  label: string;
}

let reactionChoices: readonly ReactionChoice[] = [{ kind: 'like', emoji: '👍', label: 'Like' }];

/** Set once at boot from core's REACTIONS, so the picker and the server agree on what exists. */
export function setReactionChoices(choices: readonly ReactionChoice[]) {
  reactionChoices = choices;
}

/**
 * XenForo-style reactions with no script: the tally, then a <details> picker
 * whose buttons all submit one form with a different `kind`. Pressing the
 * reaction you already gave takes it back.
 */
export function ReactionBar(
  post: Pick<PostView, 'id' | 'reactionCount' | 'viewerReacted' | 'reactions'>,
  viewer: Viewer,
) {
  const tally: ReactionTally = post.reactions ?? {
    counts: post.reactionCount ? [{ ...reactionChoices[0]!, count: post.reactionCount }] : [],
    total: post.reactionCount,
    viewerKind: post.viewerReacted ? 'like' : null,
  };
  const mine = reactionChoices.find((r) => r.kind === tally.viewerKind) ?? null;
  const summary = tally.total
    ? html`<span class="reaction-tally" title="${tally.counts.map((c) => `${c.label} ${c.count}`).join(', ')}">
        ${tally.counts.slice(0, 3).map((c) => html`<span class="reaction-emoji" aria-hidden="true">${c.emoji}</span>`)}
        <span class="reaction-total">${formatCount(tally.total)}</span>
        <span class="sr-only">${tally.counts.map((c) => `${c.count} ${c.label}`).join(', ')}</span>
      </span>`
    : '';
  if (!viewer.user) return summary;
  return html`${summary}<details class="reaction-picker">
      <summary class="${mine ? 'btn btn-secondary btn-sm' : 'btn btn-ghost btn-sm'}">
        ${mine ? html`${mine.emoji} ${mine.label}` : html`👍 React`}
      </summary>
      <form class="reaction-menu" action="/p/${post.id}/react" method="post">
        ${reactionChoices.map(
          (r) => html`<button class="${r.kind === tally.viewerKind ? 'reaction-option is-mine' : 'reaction-option'}"
              type="submit" name="kind" value="${r.kind}" title="${r.label}" aria-label="${r.label}">${r.emoji}</button>`,
        )}
      </form>
    </details>`;
}

export interface PollCardView {
  id: number;
  question: string;
  maxChoices: number;
  closed: boolean;
  closesAt: number | null;
  changeVote: boolean;
  options: Array<{ id: number; label: string; votes: number; percent: number }>;
  voters: number;
  viewerVotes: Set<number>;
}

/**
 * A poll above the opening post. A member who has not voted sees the ballot; a
 * member who has, a guest, or anyone once it closes sees the results. Bars are
 * <progress> elements, because the board's CSP forbids inline style attributes.
 */
export function PollCard(poll: PollCardView, options: { action: string; canVote: boolean; showBallot: boolean }) {
  const voted = poll.viewerVotes.size > 0;
  const multiple = poll.maxChoices > 1;
  const ballot = options.canVote && !poll.closed && options.showBallot;
  return html`<section class="card poll" id="poll" aria-label="Poll">
    <div class="card-header">
      <div>
        <div class="card-title"><span class="badge badge-secondary">Poll</span> ${poll.question}</div>
        <div class="card-description">
          ${poll.voters} ${poll.voters === 1 ? 'voter' : 'voters'}${multiple ? ` · pick up to ${poll.maxChoices}` : ''}${poll.closed
            ? ' · closed'
            : poll.closesAt
              ? html` · closes ${TimeAgo(poll.closesAt)}`
              : ''}
        </div>
      </div>
    </div>
    <div class="card-content">
      ${ballot
        ? html`<form class="poll-ballot stack" method="post" action="${options.action}">
            ${poll.options.map(
              (o) => html`<label class="poll-choice">
                <input type="${multiple ? 'checkbox' : 'radio'}" name="option" value="${o.id}"
                  ${poll.viewerVotes.has(o.id) ? 'checked' : ''} />
                <span>${o.label}</span>
              </label>`,
            )}
            <div class="row">
              <button class="btn btn-sm" type="submit">${voted ? 'Change vote' : 'Vote'}</button>
              <a class="btn btn-ghost btn-sm" href="?results=1#poll">Show results</a>
            </div>
          </form>`
        : html`<div class="poll-results stack">
            ${poll.options.map(
              (o) => html`<div class="${poll.viewerVotes.has(o.id) ? 'poll-result is-mine' : 'poll-result'}">
                <div class="row-between small"><span>${o.label}${poll.viewerVotes.has(o.id) ? ' ✓' : ''}</span>
                  <span class="muted">${o.votes} · ${o.percent}%</span></div>
                <progress class="poll-bar" max="100" value="${o.percent}">${o.percent}%</progress>
              </div>`,
            )}
            ${options.canVote && !poll.closed && (poll.changeVote || !voted)
              ? html`<div><a class="btn btn-ghost btn-sm" href="?vote=1#poll">${voted ? 'Change vote' : 'Vote'}</a></div>`
              : ''}
          </div>`}
    </div>
  </section>`;
}

export interface TrophyView {
  id: string;
  title: string;
  description: string;
  points: number;
}

/** Trophies as a list. With `earned`, the ones not yet earned are drawn dimmed. */
export function TrophyList(trophies: TrophyView[], earned?: Set<string>) {
  return html`<ul class="trophy-list">
    ${trophies.map(
      (t) => html`<li class="${!earned || earned.has(t.id) ? 'trophy earned' : 'trophy'}">
        <span class="trophy-points" title="${t.points} trophy ${t.points === 1 ? 'point' : 'points'}">${t.points}</span>
        <div><strong>🏆 ${t.title}</strong><div class="tiny muted">${t.description}</div></div>
      </li>`,
    )}
  </ul>`;
}
