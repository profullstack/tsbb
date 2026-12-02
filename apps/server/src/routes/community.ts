import { Hono } from 'hono';
import type { Context } from 'hono';
import { html } from 'hono/html';
import { now, run } from '@tsbb/db';
import { excerpt } from '@tsbb/markup';
import {
  ancestryOf,
  breadcrumb,
  CommunityError,
  countTopics,
  fileReport,
  listBookmarks,
  listPrefixes,
  listTopics,
  notify,
  pageOfPost,
  pollForTopic,
  postById,
  REACTIONS,
  recountUser,
  REPORT_REASONS,
  resolvePermissions,
  setFeatured,
  setTopicFlags,
  setTopicPrefix,
  toggleBookmark,
  toggleReaction,
  topicById,
  TROPHIES,
  unreadTopicCounts,
  visibleForumIds,
  votePoll,
  listConversations,
  trophiesFor,
  userByUsername,
} from '@tsbb/core';
import {
  Alert,
  Button,
  Card,
  CardContent,
  CardHeader,
  Empty,
  LinkButton,
  Pagination,
  TimeAgo,
  TopicRow,
  TrophyList,
  setReactionChoices,
} from '@tsbb/ui';
import type { Forum, Post, Topic, Viewer } from '@tsbb/plugin-api';
import { render, type AppEnv, type Services } from '../context.ts';
import { forbidden } from './board.ts';
import { clampLimit, flattenTopic } from './api.ts';

function topicIdFromHandle(handle: string): number {
  const id = Number.parseInt(handle.slice(handle.lastIndexOf('-') + 1), 10);
  return Number.isFinite(id) ? id : 0;
}

interface PostContext {
  post: Post;
  topic: Topic;
  forum: Forum;
  permissions: Awaited<ReturnType<typeof resolvePermissions>>;
}

/**
 * The post, its topic and forum, and what this viewer may do there — or null
 * when the viewer may not even read it. Hidden posts resolve only for staff, so
 * a guessed id never confirms that a hidden post exists.
 */
async function postContext(viewer: Viewer, postId: number): Promise<PostContext | null> {
  const post = await postById(postId, true);
  if (!post) return null;
  const topic = await topicById(post.topicId, true);
  const forum = (await breadcrumb(post.forumId)).at(-1);
  if (!topic || !forum) return null;
  const permissions = await resolvePermissions(viewer, forum, await ancestryOf(forum.id));
  if (!permissions.canView || !permissions.canRead) return null;
  if ((post.isHidden || topic.isHidden) && !permissions.canModerate) return null;
  return { post, topic, forum, permissions };
}

async function topicContext(viewer: Viewer, handle: string) {
  const topic = await topicById(topicIdFromHandle(handle), true);
  if (!topic) return null;
  const forum = (await breadcrumb(topic.forumId)).at(-1);
  if (!forum) return null;
  const permissions = await resolvePermissions(viewer, forum, await ancestryOf(forum.id));
  if (!permissions.canView || !permissions.canRead) return null;
  if (topic.isHidden && !permissions.canModerate) return null;
  return { topic, forum, permissions };
}

function permalink(topic: Topic, postId: number) {
  return `/t/${topic.slug}-${topic.id}/p/${postId}#p${postId}`;
}

async function modLog(viewer: Viewer, action: string, topic: Topic, detail?: unknown) {
  await run(
    `INSERT INTO mod_log (actor_id, action, target_type, target_id, forum_id, detail, created_at)
     VALUES (?, ?, 'topic', ?, ?, ?, ?)`,
    [viewer.user?.id ?? null, action, topic.id, topic.forumId, detail === undefined ? null : JSON.stringify(detail), now()],
  );
}

function signIn(c: Context<AppEnv>, back: string) {
  return c.redirect(`/login?redirect=${encodeURIComponent(back)}`, 302);
}

export function communityRoutes(services: Services) {
  setReactionChoices(REACTIONS);
  const app = new Hono<AppEnv>();

  // --- A post by id ---------------------------------------------------------
  // XenForo's /posts/:id: a link to a post that survives the topic being
  // renamed or the post moving to another page.

  app.get('/p/:id{[0-9]+}', async (c) => {
    const found = await postContext(c.get('viewer'), Number(c.req.param('id')));
    if (!found || found.post.isDeleted) return c.notFound();
    const perPage = Number(c.get('settings')['posts.perPage'] ?? 20);
    const page = await pageOfPost(found.post.id, perPage);
    const base = `/t/${found.topic.slug}-${found.topic.id}`;
    return c.redirect(`${base}${page > 1 ? `?page=${page}` : ''}#p${found.post.id}`, 302);
  });

  // --- Reactions --------------------------------------------------------------

  app.post('/p/:id/react', async (c) => {
    const viewer = c.get('viewer');
    if (!viewer.user) return c.redirect('/login', 302);
    const found = await postContext(viewer, Number(c.req.param('id')));
    if (!found) return c.notFound();
    const form = await c.req.parseBody();
    const kind = String(form.kind ?? 'like');
    try {
      const result = await toggleReaction(found.post.id, viewer.user.id, kind);
      if (result.added) {
        await services.registry.bus.emit('reaction:added', { postId: found.post.id, userId: viewer.user.id, kind });
        if (found.post.userId) {
          const reaction = REACTIONS.find((r) => r.kind === kind);
          await notify({
            userId: found.post.userId,
            kind: 'reaction',
            actorId: viewer.user.id,
            subjectType: 'post',
            subjectId: found.post.id,
            url: permalink(found.topic, found.post.id),
            title: `${reaction?.emoji ?? ''} ${found.topic.title}`.trim(),
            excerpt: excerpt(found.post.body, found.post.bodyFormat, 120),
            dedupeKey: `reaction:${found.post.id}`,
          });
        }
      }
    } catch (error) {
      if (!(error instanceof CommunityError)) throw error;
    }
    if (found.post.userId) await recountUser(found.post.userId);
    return c.redirect(permalink(found.topic, found.post.id), 303);
  });

  // --- Bookmarks --------------------------------------------------------------

  app.post('/p/:id/bookmark', async (c) => {
    const viewer = c.get('viewer');
    if (!viewer.user) return c.redirect('/login', 302);
    const found = await postContext(viewer, Number(c.req.param('id')));
    if (!found) return c.notFound();
    const form = await c.req.parseBody();
    await toggleBookmark(viewer.user.id, found.post.id, String(form.note ?? '') || null);
    const back = String(form.back ?? '');
    return c.redirect(back === 'bookmarks' ? '/bookmarks' : permalink(found.topic, found.post.id), 303);
  });

  app.get('/bookmarks', async (c) => {
    const viewer = c.get('viewer');
    if (!viewer.user) return signIn(c, '/bookmarks');
    const perPage = 30;
    const page = Math.max(1, Number(c.req.query('page') ?? 1));
    const { items, total } = await listBookmarks(viewer.user.id, await visibleForumIds(viewer), perPage, (page - 1) * perPage);

    const body = html`
      <div class="page-head">
        <div><h1 class="page-title">Bookmarks</h1>
          <p class="page-subtitle">Posts you saved to come back to. Bookmark any post from its footer.</p></div>
      </div>
      ${Card(
        CardContent(
          items.length
            ? html`<ul class="item-list">${items.map(
                (item) => html`<li>
                  <div class="row-between">
                    <a class="item-title" href="/t/${item.topicSlug}-${item.topicId}/p/${item.postId}#p${item.postId}">${item.topicTitle}</a>
                    <form action="/p/${item.postId}/bookmark" method="post">
                      <input type="hidden" name="back" value="bookmarks" />
                      ${Button('Remove', { type: 'submit', variant: 'ghost', size: 'sm' })}
                    </form>
                  </div>
                  <div class="item-excerpt">${item.excerpt}</div>
                  <div class="tiny muted">
                    ${item.authorName ? html`by <a href="/u/${item.authorName}">${item.authorName}</a> · ` : ''}posted
                    ${TimeAgo(item.postedAt)} · saved ${TimeAgo(item.bookmarkedAt)}
                  </div>
                </li>`,
              )}</ul>`
            : Empty('No bookmarks yet', 'Press Bookmark under any post to keep it here.'),
          { flush: true },
        ),
      )}
      ${Pagination(page, Math.ceil(total / perPage), (p) => `/bookmarks?page=${p}`)}`;
    return render(c, services, { title: 'Bookmarks', body });
  });

  // --- Reports ----------------------------------------------------------------

  app.get('/p/:id/report', async (c) => {
    const viewer = c.get('viewer');
    if (!viewer.user) return signIn(c, c.req.path);
    const found = await postContext(viewer, Number(c.req.param('id')));
    if (!found) return c.notFound();
    return render(c, services, { title: 'Report a post', body: reportForm(found, c.req.query('sent')) });
  });

  app.post('/p/:id/report', async (c) => {
    const viewer = c.get('viewer');
    if (!viewer.user) return c.redirect('/login', 302);
    const found = await postContext(viewer, Number(c.req.param('id')));
    if (!found) return c.notFound();
    const form = await c.req.parseBody();
    const outcome = await fileReport({
      reporterId: viewer.user.id,
      targetType: 'post',
      targetId: found.post.id,
      reason: String(form.reason ?? 'Other'),
      detail: String(form.detail ?? ''),
    });
    return c.redirect(`/p/${found.post.id}/report?sent=${outcome}`, 303);
  });

  // --- Solutions (question threads) ------------------------------------------
  // The topic's author or a moderator marks one reply as the answer, XenForo's
  // question threads. Marking another post moves the mark; marking the same one
  // again clears it.

  app.post('/p/:id/solution', async (c) => {
    const viewer = c.get('viewer');
    if (!viewer.user) return c.redirect('/login', 302);
    const found = await postContext(viewer, Number(c.req.param('id')));
    if (!found) return c.notFound();
    const { post, topic, permissions } = found;
    const isAuthor = topic.userId !== null && topic.userId === viewer.user.id;
    if (!isAuthor && !permissions.canModerate) return forbidden(c, services, 'Only the topic starter or a moderator can mark a solution.');
    if (post.id === topic.firstPostId) return forbidden(c, services, 'The opening post cannot be its own answer.');

    const clearing = topic.solvedPostId === post.id;
    await setTopicFlags(topic.id, { isSolved: !clearing, solvedPostId: clearing ? null : post.id });
    if (!clearing && post.userId && post.userId !== viewer.user.id) {
      await notify({
        userId: post.userId,
        kind: 'solved',
        actorId: viewer.user.id,
        subjectType: 'post',
        subjectId: post.id,
        url: permalink(topic, post.id),
        title: topic.title,
        excerpt: 'Your reply was marked as the solution.',
      });
    }
    if (!isAuthor) await modLog(viewer, clearing ? 'topic.unsolve' : 'topic.solve', topic, { postId: post.id });
    return c.redirect(permalink(topic, post.id), 303);
  });

  // --- Polls ------------------------------------------------------------------

  app.post('/t/:handle/poll', async (c) => {
    const viewer = c.get('viewer');
    if (!viewer.user) return c.redirect('/login', 302);
    const found = await topicContext(viewer, c.req.param('handle'));
    if (!found) return c.notFound();
    const { topic, permissions } = found;
    const back = `/t/${topic.slug}-${topic.id}`;
    if (!permissions.canReply || topic.isLocked) return forbidden(c, services, 'You cannot vote in this topic.');
    const poll = await pollForTopic(topic.id, viewer.user.id);
    if (!poll) return c.notFound();
    const form = await c.req.parseBody({ all: true });
    const raw = form.option;
    const chosen = (Array.isArray(raw) ? raw : raw === undefined ? [] : [raw]).map((v) => Number(v));
    try {
      await votePoll(poll, viewer.user.id, chosen);
    } catch (error) {
      if (!(error instanceof CommunityError)) throw error;
      return c.redirect(`${back}?pollError=${encodeURIComponent(error.message)}#poll`, 303);
    }
    return c.redirect(`${back}#poll`, 303);
  });

  // --- Thread tools -------------------------------------------------------------
  // Lock, pin, feature and prefix, from the topic page. A topic's starter may
  // change its prefix; everything else is a moderator's call and is logged.

  app.post('/t/:handle/tools', async (c) => {
    const viewer = c.get('viewer');
    if (!viewer.user) return c.redirect('/login', 302);
    const found = await topicContext(viewer, c.req.param('handle'));
    if (!found) return c.notFound();
    const { topic, forum, permissions } = found;
    const back = `/t/${topic.slug}-${topic.id}`;
    const form = await c.req.parseBody();
    const action = String(form.action ?? '');
    const isAuthor = topic.userId !== null && topic.userId === viewer.user.id;

    if (action === 'prefix') {
      if (!isAuthor && !permissions.canModerate) return forbidden(c, services, 'You cannot change this topic.');
      try {
        await setTopicPrefix(topic.id, forum.id, Number(form.prefixId ?? 0) || null);
      } catch (error) {
        if (!(error instanceof CommunityError)) throw error;
        return forbidden(c, services, error.message);
      }
      if (!isAuthor) await modLog(viewer, 'topic.prefix', topic, { prefixId: Number(form.prefixId ?? 0) || null });
      return c.redirect(back, 303);
    }

    if (!permissions.canModerate) return forbidden(c, services, 'Only moderators can do that.');
    switch (action) {
      case 'lock':
      case 'unlock':
        await setTopicFlags(topic.id, { isLocked: action === 'lock' });
        break;
      case 'pin':
      case 'unpin':
        await setTopicFlags(topic.id, { kind: action === 'pin' ? 'sticky' : 'normal' });
        break;
      case 'feature':
      case 'unfeature':
        await setFeatured(topic.id, action === 'feature');
        break;
      default:
        return c.redirect(back, 303);
    }
    await modLog(viewer, `topic.${action}`, topic);
    return c.redirect(back, 303);
  });

  // --- What's new -------------------------------------------------------------
  // XenForo's front door for a returning member: what changed since they last
  // looked. A member gets their unread topics; a guest, who has no read state,
  // gets the latest, with the featured topics a tab away.

  app.get('/whats-new', async (c) => {
    const viewer = c.get('viewer');
    const perPage = Number(c.get('settings')['topics.perPage'] ?? 30);
    const page = Math.max(1, Number(c.req.query('page') ?? 1));
    const forumIds = await visibleForumIds(viewer);
    const viewerId = viewer.user?.id ?? null;

    let topics;
    let total: number;
    if (viewerId !== null) {
      [topics, total] = await Promise.all([
        listTopics({ forumIds, viewerId, unreadOnly: true, limit: perPage, offset: (page - 1) * perPage }),
        unreadTopicCounts(viewerId, forumIds).then((m) => [...m.values()].reduce((a, b) => a + b, 0)),
      ]);
    } else {
      [topics, total] = await Promise.all([
        listTopics({ forumIds, viewerId, limit: perPage, offset: (page - 1) * perPage }),
        countTopics({ forumIds }),
      ]);
    }

    const body = html`
      ${whatsNewTabs('new')}
      <div class="page-head">
        <div>
          <h1 class="page-title">What's new</h1>
          <p class="page-subtitle">${viewerId !== null
            ? html`Topics with posts you have not read yet`
            : html`The latest topics. <a href="/login?redirect=%2Fwhats-new">Sign in</a> to see only what you have not read.`}</p>
        </div>
        ${viewerId !== null && total
          ? html`<form action="/read" method="post">${Button('Mark all read', { type: 'submit', variant: 'outline', size: 'sm' })}</form>`
          : ''}
      </div>
      ${Card(
        CardContent(
          topics.length
            ? topics.map((t) => TopicRow(t))
            : Empty("You're all caught up", html`Nothing new since you last looked. Try <a href="/featured">featured topics</a>.`),
          { flush: true },
        ),
      )}
      ${Pagination(page, Math.ceil(total / perPage), (p) => `/whats-new?page=${p}`)}`;
    return render(c, services, { title: "What's new", body });
  });

  app.get('/featured', async (c) => {
    const viewer = c.get('viewer');
    const perPage = 30;
    const page = Math.max(1, Number(c.req.query('page') ?? 1));
    const forumIds = await visibleForumIds(viewer);
    const [topics, total] = await Promise.all([
      listTopics({ forumIds, featured: true, viewerId: viewer.user?.id ?? null, limit: perPage, offset: (page - 1) * perPage }),
      countTopics({ forumIds, featured: true }),
    ]);
    const body = html`
      ${whatsNewTabs('featured')}
      <div class="page-head"><div><h1 class="page-title">Featured</h1>
        <p class="page-subtitle">Topics the moderators picked out as worth your time</p></div></div>
      ${Card(
        CardContent(
          topics.length ? topics.map((t) => TopicRow(t)) : Empty('Nothing featured yet', 'Moderators feature a topic from its thread tools.'),
          { flush: true },
        ),
      )}
      ${Pagination(page, Math.ceil(total / perPage), (p) => `/featured?page=${p}`)}`;
    return render(c, services, { title: 'Featured topics', feedUrl: '/latest/feed.xml', body });
  });

  app.get('/trophies', async (c) =>
    render(c, services, {
      title: 'Trophies',
      body: html`
        <div class="page-head"><div><h1 class="page-title">Trophies</h1>
          <p class="page-subtitle">Earned by taking part. Each is worth trophy points, shown on your profile.</p></div></div>
        ${Card(CardContent(TrophyList([...TROPHIES])))}`,
    }),
  );

  // --- REST API ---------------------------------------------------------------
  // The same features for the TUI, the CLI and MCP clients. Reads follow the
  // viewer's forum permissions exactly as the pages do.

  app.get('/api/v1/reactions', (c) => c.json({ reactions: REACTIONS }));

  app.get('/api/v1/whats-new', async (c) => {
    const viewer = c.get('viewer');
    const forumIds = await visibleForumIds(viewer);
    const viewerId = viewer.user?.id ?? null;
    const topics = await listTopics({
      forumIds,
      viewerId,
      unreadOnly: viewerId !== null,
      limit: clampLimit(c.req.query('limit')),
      offset: Number(c.req.query('offset') ?? 0),
    });
    return c.json({ unreadOnly: viewerId !== null, topics: topics.map(apiTopic) });
  });

  app.get('/api/v1/featured', async (c) => {
    const viewer = c.get('viewer');
    const topics = await listTopics({
      forumIds: await visibleForumIds(viewer),
      featured: true,
      viewerId: viewer.user?.id ?? null,
      limit: clampLimit(c.req.query('limit')),
      offset: Number(c.req.query('offset') ?? 0),
    });
    return c.json({ topics: topics.map(apiTopic) });
  });

  app.get('/api/v1/bookmarks', async (c) => {
    const viewer = c.get('viewer');
    if (!viewer.user) return c.json({ error: 'unauthorized' }, 401);
    const { items, total } = await listBookmarks(
      viewer.user.id,
      await visibleForumIds(viewer),
      clampLimit(c.req.query('limit')),
      Number(c.req.query('offset') ?? 0),
    );
    return c.json({ total, bookmarks: items });
  });

  app.post('/api/v1/posts/:id/react', async (c) => {
    const viewer = c.get('viewer');
    if (!viewer.user) return c.json({ error: 'unauthorized' }, 401);
    const found = await postContext(viewer, Number(c.req.param('id')));
    if (!found) return c.json({ error: 'not_found' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { kind?: unknown };
    try {
      const result = await toggleReaction(found.post.id, viewer.user.id, String(body.kind ?? 'like'));
      if (result.added) {
        await services.registry.bus.emit('reaction:added', { postId: found.post.id, userId: viewer.user.id, kind: result.kind });
      }
      if (found.post.userId) await recountUser(found.post.userId);
      return c.json({ postId: found.post.id, reaction: result.added ? result.kind : null });
    } catch (error) {
      if (error instanceof CommunityError) return c.json({ error: 'invalid_reaction', message: error.message }, 400);
      throw error;
    }
  });

  app.post('/api/v1/posts/:id/bookmark', async (c) => {
    const viewer = c.get('viewer');
    if (!viewer.user) return c.json({ error: 'unauthorized' }, 401);
    const found = await postContext(viewer, Number(c.req.param('id')));
    if (!found) return c.json({ error: 'not_found' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { note?: unknown };
    const bookmarked = await toggleBookmark(viewer.user.id, found.post.id, body.note ? String(body.note) : null);
    return c.json({ postId: found.post.id, bookmarked });
  });

  app.get('/api/v1/topics/:id/poll', async (c) => {
    const viewer = c.get('viewer');
    const found = await topicContext(viewer, `x-${c.req.param('id')}`);
    if (!found) return c.json({ error: 'not_found' }, 404);
    const poll = await pollForTopic(found.topic.id, viewer.user?.id ?? null);
    if (!poll) return c.json({ error: 'not_found' }, 404);
    return c.json({ poll: { ...poll, viewerVotes: [...poll.viewerVotes] } });
  });

  app.post('/api/v1/topics/:id/poll', async (c) => {
    const viewer = c.get('viewer');
    if (!viewer.user) return c.json({ error: 'unauthorized' }, 401);
    const found = await topicContext(viewer, `x-${c.req.param('id')}`);
    if (!found) return c.json({ error: 'not_found' }, 404);
    if (!found.permissions.canReply || found.topic.isLocked) return c.json({ error: 'forbidden' }, 403);
    const poll = await pollForTopic(found.topic.id, viewer.user.id);
    if (!poll) return c.json({ error: 'not_found' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { options?: unknown };
    const options = Array.isArray(body.options) ? body.options.map(Number) : [];
    try {
      await votePoll(poll, viewer.user.id, options);
    } catch (error) {
      if (error instanceof CommunityError) return c.json({ error: 'invalid_vote', message: error.message }, 400);
      throw error;
    }
    const after = await pollForTopic(found.topic.id, viewer.user.id);
    return c.json({ poll: after ? { ...after, viewerVotes: [...after.viewerVotes] } : null });
  });

  app.get('/api/v1/users/:username/trophies', async (c) => {
    const user = await userByUsername(c.req.param('username'));
    if (!user) return c.json({ error: 'not_found' }, 404);
    const { earned, points } = trophiesFor(user);
    return c.json({
      username: user.username,
      points,
      trophies: earned.map(({ id, title, description, points: p }) => ({ id, title, description, points: p })),
    });
  });

  app.get('/api/v1/conversations', async (c) => {
    const viewer = c.get('viewer');
    if (!viewer.user) return c.json({ error: 'unauthorized' }, 401);
    const { items, total } = await listConversations(
      viewer.user.id,
      clampLimit(c.req.query('limit')),
      Number(c.req.query('offset') ?? 0),
    );
    return c.json({ total, conversations: items });
  });

  return app;
}

/** A topic as the API lists it, with the new prefix and featured fields. */
function apiTopic(topic: Parameters<typeof flattenTopic>[0] & { prefixLabel: string | null; featuredAt?: number | null }) {
  return {
    ...(flattenTopic(topic) as Record<string, unknown>),
    prefix: topic.prefixLabel,
    featuredAt: topic.featuredAt ?? null,
  };
}

function whatsNewTabs(active: 'new' | 'featured') {
  const tab = (key: string, label: string, href: string) =>
    LinkButton(label, href, { size: 'sm', variant: key === active ? 'secondary' : 'ghost' });
  return html`<nav class="tab-bar" aria-label="What's new">
    ${tab('new', 'New posts', '/whats-new')}${tab('featured', 'Featured', '/featured')}${tab('latest', 'Latest', '/latest')}
  </nav>`;
}

function reportForm(found: PostContext, sent: string | undefined) {
  const { post, topic } = found;
  return html`<div class="composer-page">
    ${Card(html`
      ${CardHeader('Report a post', {
        description: html`In <a href="${permalink(topic, post.id)}">${topic.title}</a>. Reports go to the moderators, not to the author.`,
      })}
      ${CardContent(html`
        ${sent === 'filed'
          ? Alert('Thanks. A moderator will take a look.', { variant: 'success', title: 'Report sent' })
          : sent === 'duplicate'
            ? Alert('You have already reported this post and the report is still open.', { title: 'Already reported' })
            : ''}
        <blockquote class="item-excerpt">${excerpt(post.body, post.bodyFormat, 300)}</blockquote>
        <form method="post" action="/p/${post.id}/report" class="stack">
          <div class="field">
            <label class="label" for="reason">Reason</label>
            <select class="select" id="reason" name="reason">
              ${REPORT_REASONS.map((r) => html`<option value="${r}">${r}</option>`)}
            </select>
          </div>
          <div class="field">
            <label class="label" for="detail">Anything the moderators should know (optional)</label>
            <textarea class="textarea" id="detail" name="detail" rows="4" maxlength="1000"></textarea>
          </div>
          <div class="row">
            ${LinkButton('Back to the post', permalink(topic, post.id), { variant: 'ghost' })}
            ${Button('Send report', { type: 'submit' })}
          </div>
        </form>
      `)}
    `)}
  </div>`;
}

/** The thread tools bar for the topic page: prefix for the starter, the rest for moderators. */
export async function threadTools(options: {
  topic: Topic;
  forumId: number;
  viewer: Viewer;
  canModerate: boolean;
}) {
  const { topic, viewer, canModerate } = options;
  const isAuthor = !!viewer.user && topic.userId === viewer.user.id;
  if (!canModerate && !isAuthor) return '';
  const prefixes = await listPrefixes(options.forumId);
  const handle = `${topic.slug}-${topic.id}`;
  const toggle = (on: boolean, yes: string, no: string, yesLabel: string, noLabel: string) =>
    html`<form action="/t/${handle}/tools" method="post">
      <input type="hidden" name="action" value="${on ? no : yes}" />
      ${Button(on ? noLabel : yesLabel, { type: 'submit', variant: 'outline', size: 'sm' })}
    </form>`;

  return html`<div class="thread-tools" aria-label="Thread tools">
    <span class="tiny muted">Thread tools</span>
    ${prefixes.length
      ? html`<form action="/t/${handle}/tools" method="post">
          <input type="hidden" name="action" value="prefix" />
          <label class="sr-only" for="prefixId">Prefix</label>
          <select class="select" id="prefixId" name="prefixId">
            <option value="">No prefix</option>
            ${prefixes.map((p) => html`<option value="${p.id}" ${topic.prefixId === p.id ? 'selected' : ''}>${p.label}</option>`)}
          </select>
          ${Button('Set prefix', { type: 'submit', variant: 'ghost', size: 'sm' })}
        </form>`
      : ''}
    ${canModerate
      ? html`${toggle(topic.isLocked, 'lock', 'unlock', 'Lock', 'Unlock')}
          ${toggle(topic.kind === 'sticky', 'pin', 'unpin', 'Pin', 'Unpin')}
          ${toggle(!!topic.featuredAt, 'feature', 'unfeature', '★ Feature', 'Unfeature')}`
      : ''}
  </div>`;
}
