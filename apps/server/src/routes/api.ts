import { Hono } from 'hono';
import {
  ancestryOf,
  breadcrumb,
  createTopic,
  forumBySlug,
  forumWithDescendants,
  markForumsRead,
  forumTree,
  listNotifications,
  listPosts,
  listTopics,
  markNotificationsRead,
  notifyNewPost,
  pollDeviceCode,
  PostError,
  postById,
  rankFor,
  reply,
  resolvePermissions,
  searchPosts,
  startDeviceAuth,
  topicById,
  unreadCount,
  userById,
  userByUsername,
  visibleForumIds,
} from '@tsbb/core';
import { one } from '@tsbb/db';
import { toPlainText } from '@tsbb/markup';
import { toolsFor } from '@tsbb/mcp';
import type { AppEnv, Services } from '../context.ts';
import { openApiDocument } from './openapi.ts';

/**
 * The REST API.
 *
 * This is what a client of a *centralised install* talks to — the terminal
 * client above all, but equally a script, a bot or another board. It is
 * deliberately the same data the HTML pages render, resolved through the same
 * permission checks, so a token can never see something the browser would hide.
 *
 * Authentication is a bearer token, resolved in the app-wide middleware. A
 * token is never an administrator, however it was minted.
 */
export function apiRoutes(services: Services) {
  const app = new Hono<AppEnv>();

  app.use('/api/*', async (c, next) => {
    await next();
    c.res.headers.set('cache-control', 'no-store');
  });

  /*
   * The index.
   *
   * A client is given one URL and has to work out the rest: whether this is a
   * tsbb board at all, where to sign in, whether it speaks MCP. Answering that
   * in one unauthenticated request is what lets `tsbb login <host>` and an MCP
   * client both start from nothing but a hostname.
   */
  app.get('/api/v1', async (c) => {
    const settings = c.get('settings');
    const viewer = c.get('viewer');
    const base = services.baseUrl.replace(/\/+$/, '');
    return c.json({
      api: 'tsbb',
      version: '1',
      board: {
        name: settings['board.name'],
        tagline: settings['board.tagline'],
        url: base,
      },
      authenticated: Boolean(viewer.user),
      auth: {
        scheme: 'Bearer',
        deviceFlow: `${base}/api/v1/device/start`,
      },
      endpoints: {
        board: `${base}/api/v1/board`,
        forums: `${base}/api/v1/forums`,
        latest: `${base}/api/v1/latest`,
        topic: `${base}/api/v1/topics/{id}`,
        post: `${base}/api/v1/posts/{id}`,
        user: `${base}/api/v1/users/{username}`,
        search: `${base}/api/v1/search?q=`,
        stats: `${base}/api/v1/stats`,
        notifications: `${base}/api/v1/notifications`,
        me: `${base}/api/v1/me`,
        settings: `${base}/api/v1/settings`,
      },
      mcp: {
        endpoint: `${base}/api/mcp`,
        transport: 'streamable-http',
        // Writes are listed here because the board can always offer them; what
        // a given token may actually do is still decided per request.
        tools: toolsFor(true).length,
      },
      openapi: `${base}/api/v1/openapi.json`,
      // Where a human is sent when they paste this URL into a browser and find
      // JSON. The docs are pages on this board, not a separate site.
      docs: `${base}/docs`,
    });
  });

  app.get('/api/v1/openapi.json', (c) => c.json(openApiDocument(services.baseUrl, c.get('settings'))));

  app.get('/api/v1/me', async (c) => {
    const viewer = c.get('viewer');
    if (!viewer.user) return c.json({ authenticated: false }, 200);
    return c.json({
      authenticated: true,
      user: {
        id: viewer.user.id,
        username: viewer.user.username,
        displayName: viewer.user.displayName,
        postCount: viewer.user.postCount,
        isAdmin: viewer.isAdmin,
        isModerator: viewer.isModerator,
      },
      unread: await unreadCount(viewer.user.id),
    });
  });

  app.get('/api/v1/board', async (c) => {
    const settings = c.get('settings');
    const tree = await forumTree(c.get('viewer'));
    return c.json({
      board: { name: settings['board.name'], tagline: settings['board.tagline'] },
      forums: tree.map(flattenForum),
    });
  });

  /*
   * The same tree, flat.
   *
   * A script iterating forums should not have to write a recursive walk to find
   * the slugs, and neither should a model. Depth is kept so the shape survives.
   */
  app.get('/api/v1/forums', async (c) => {
    const tree = await forumTree(c.get('viewer'));
    const forums: unknown[] = [];
    const walk = (nodes: Awaited<ReturnType<typeof forumTree>>, depth: number): void => {
      for (const node of nodes) {
        forums.push({
          id: node.id,
          slug: node.slug,
          name: node.name,
          kind: node.kind,
          description: node.description,
          depth,
          topics: node.topicCount,
          posts: node.postCount,
          unread: node.unreadCount,
          // What this token may do here. Without these a client can only learn
          // that a forum is feed-only, locked, or above its rank by being
          // refused, which for a posting client means finding out in public.
          canPost: node.canPost,
          canReply: node.canReply,
          locked: node.isLocked,
          url: `/f/${node.slug}`,
        });
        walk(node.children, depth + 1);
      }
    };
    walk(tree, 0);
    return c.json({ forums });
  });

  app.get('/api/v1/stats', async (c) => {
    const settings = c.get('settings');
    const counts = await one<{
      users: number;
      topics: number;
      posts: number;
      newest: string | null;
      latest: number | null;
    }>(
      `SELECT
         (SELECT COUNT(*) FROM users WHERE is_deleted = 0 AND is_banned = 0) AS users,
         (SELECT COUNT(*) FROM topics WHERE is_deleted = 0 AND is_hidden = 0) AS topics,
         (SELECT COUNT(*) FROM posts WHERE is_deleted = 0 AND is_hidden = 0) AS posts,
         (SELECT username FROM users WHERE is_deleted = 0 ORDER BY created_at DESC LIMIT 1) AS newest,
         (SELECT MAX(created_at) FROM posts WHERE is_deleted = 0 AND is_hidden = 0) AS latest`,
    );
    return c.json({
      board: {
        name: settings['board.name'],
        tagline: settings['board.tagline'],
        url: services.baseUrl.replace(/\/+$/, ''),
      },
      members: counts?.users ?? 0,
      topics: counts?.topics ?? 0,
      posts: counts?.posts ?? 0,
      newestMember: counts?.newest ?? null,
      latestPostAt: counts?.latest ?? null,
    });
  });

  app.get('/api/v1/forums/:slug/topics', async (c) => {
    const viewer = c.get('viewer');
    const forum = await forumBySlug(c.req.param('slug'));
    if (!forum) return c.json({ error: 'not_found' }, 404);

    const permissions = await resolvePermissions(viewer, forum, await ancestryOf(forum.id));
    if (!permissions.canView || !permissions.canRead) return c.json({ error: 'forbidden' }, 403);

    const limit = clampLimit(c.req.query('limit'));
    const topics = await listTopics({
      forumId: forum.id,
      limit,
      offset: Number(c.req.query('offset') ?? 0),
      viewerId: viewer.user?.id ?? null,
    });
    return c.json({
      forum: { id: forum.id, slug: forum.slug, name: forum.name, description: forum.description },
      topics: topics.map(flattenTopic),
    });
  });

  // --- Mark read ----------------------------------------------------------

  app.post('/api/v1/read', async (c) => {
    const viewer = c.get('viewer');
    if (!viewer.user) return c.json({ error: 'unauthorized' }, 401);
    await markForumsRead(viewer.user.id, await visibleForumIds(viewer));
    return c.json({ ok: true });
  });

  app.post('/api/v1/forums/:slug/read', async (c) => {
    const viewer = c.get('viewer');
    if (!viewer.user) return c.json({ error: 'unauthorized' }, 401);
    const forum = await forumBySlug(c.req.param('slug'));
    if (!forum) return c.json({ error: 'not_found' }, 404);
    const permissions = await resolvePermissions(viewer, forum, await ancestryOf(forum.id));
    if (!permissions.canView || !permissions.canRead) return c.json({ error: 'forbidden' }, 403);
    await markForumsRead(viewer.user.id, await forumWithDescendants(forum.id));
    return c.json({ ok: true });
  });

  app.get('/api/v1/latest', async (c) => {
    const viewer = c.get('viewer');
    const forumIds = await visibleForumIds(viewer);
    const topics = await listTopics({
      forumIds,
      limit: clampLimit(c.req.query('limit')),
      offset: Number(c.req.query('offset') ?? 0),
      viewerId: viewer.user?.id ?? null,
    });
    return c.json({ topics: topics.map(flattenTopic) });
  });

  app.get('/api/v1/topics/:id', async (c) => {
    const viewer = c.get('viewer');
    const topic = await topicById(Number(c.req.param('id')));
    if (!topic) return c.json({ error: 'not_found' }, 404);

    const forum = (await breadcrumb(topic.forumId)).at(-1);
    if (!forum) return c.json({ error: 'not_found' }, 404);
    const permissions = await resolvePermissions(viewer, forum, await ancestryOf(forum.id));
    if (!permissions.canRead) return c.json({ error: 'forbidden' }, 403);

    const posts = await listPosts({
      topicId: topic.id,
      limit: clampLimit(c.req.query('limit'), 50),
      offset: Number(c.req.query('offset') ?? 0),
      viewerId: viewer.user?.id ?? null,
    });

    return c.json({
      topic: flattenTopic({ ...topic, authorName: null, lastPosterName: null, unread: false, hasPoll: false }),
      forum: { id: forum.id, slug: forum.slug, name: forum.name },
      canReply: permissions.canReply && !topic.isLocked,
      posts: posts.map((post) => ({
        id: post.id,
        author: post.authorName,
        authorTitle: post.authorTitle,
        createdAt: post.createdAt,
        editedAt: post.editedAt,
        format: post.bodyFormat,
        body: post.body,
        // A terminal cannot render HTML, so the plain form travels alongside
        // the source rather than making every client reimplement the parser.
        text: toPlainText(post.body, post.bodyFormat),
        reactions: post.reactionCount,
      })),
    });
  });

  /*
   * One post.
   *
   * Search hands back post ids, so a client that wants the thing it found — and
   * not the three hundred replies around it — needs a way to ask for exactly
   * that. The forum's read permission is resolved the same way as everywhere
   * else: a post id is not a capability.
   */
  app.get('/api/v1/posts/:id', async (c) => {
    const viewer = c.get('viewer');
    const post = await postById(Number(c.req.param('id')));
    if (!post) return c.json({ error: 'not_found' }, 404);

    const topic = await topicById(post.topicId);
    if (!topic) return c.json({ error: 'not_found' }, 404);
    const forum = (await breadcrumb(topic.forumId)).at(-1);
    if (!forum) return c.json({ error: 'not_found' }, 404);
    const permissions = await resolvePermissions(viewer, forum, await ancestryOf(forum.id));
    if (!permissions.canRead) return c.json({ error: 'forbidden' }, 403);

    const author = post.userId === null ? null : await userById(post.userId);
    return c.json({
      post: {
        id: post.id,
        author: author?.username ?? null,
        authorTitle: author?.title ?? null,
        createdAt: post.createdAt,
        editedAt: post.editedAt,
        format: post.bodyFormat,
        body: post.body,
        text: toPlainText(post.body, post.bodyFormat),
        reactions: 0,
      },
      topic: { id: topic.id, slug: topic.slug, title: topic.title },
      url: `/t/${topic.slug}-${topic.id}/p/${post.id}`,
    });
  });

  /** A member's public profile — what their page shows, minus the markup. */
  app.get('/api/v1/users/:username', async (c) => {
    const user = await userByUsername(c.req.param('username'));
    if (!user || user.isBanned) return c.json({ error: 'not_found' }, 404);
    const rank = await rankFor(user);
    return c.json({
      user: {
        id: user.id,
        username: user.username,
        displayName: user.displayName,
        // A member's own title wins over the rank they earned, which is the
        // same order the profile page renders them in.
        title: user.title ?? rank?.title ?? null,
        bio: user.bio,
        postCount: user.postCount,
        createdAt: user.createdAt,
        lastSeenAt: user.lastSeenAt,
        isModerator: user.isModerator,
        url: `/u/${user.username}`,
      },
    });
  });

  app.post('/api/v1/topics/:id/posts', async (c) => {
    const viewer = c.get('viewer');
    if (!viewer.user) return c.json({ error: 'unauthorized' }, 401);

    const topic = await topicById(Number(c.req.param('id')));
    if (!topic) return c.json({ error: 'not_found' }, 404);
    const forum = (await breadcrumb(topic.forumId)).at(-1);
    if (!forum) return c.json({ error: 'not_found' }, 404);
    const permissions = await resolvePermissions(viewer, forum, await ancestryOf(forum.id));
    if (!permissions.canReply || topic.isLocked) return c.json({ error: 'forbidden' }, 403);

    type ReplyBody = { body?: string; format?: string };
    const payload: ReplyBody = await c.req.json<ReplyBody>().catch(() => ({}) as ReplyBody);
    try {
      const post = await reply({
        topic,
        viewer,
        body: String(payload.body ?? ''),
        format: payload.format === 'bbcode' ? 'bbcode' : 'markdown',
        bus: services.registry.bus,
      });
      await notifyNewPost({ post, topic, viewer, baseUrl: services.baseUrl, bus: services.registry.bus });
      return c.json({ id: post.id, url: `/t/${topic.slug}-${topic.id}/p/${post.id}` }, 201);
    } catch (error) {
      return apiError(c, error);
    }
  });

  app.post('/api/v1/forums/:slug/topics', async (c) => {
    const viewer = c.get('viewer');
    if (!viewer.user) return c.json({ error: 'unauthorized' }, 401);
    const forum = await forumBySlug(c.req.param('slug'));
    if (!forum) return c.json({ error: 'not_found' }, 404);
    const permissions = await resolvePermissions(viewer, forum, await ancestryOf(forum.id));
    if (!permissions.canPost || forum.isLocked) return c.json({ error: 'forbidden' }, 403);

    type TopicBody = { title?: string; body?: string; format?: string };
    const payload: TopicBody = await c.req.json<TopicBody>().catch(() => ({}) as TopicBody);
    try {
      const { topic, post } = await createTopic({
        forum,
        viewer,
        title: String(payload.title ?? ''),
        body: String(payload.body ?? ''),
        format: payload.format === 'bbcode' ? 'bbcode' : 'markdown',
        bus: services.registry.bus,
      });
      await notifyNewPost({ post, topic, viewer, baseUrl: services.baseUrl, bus: services.registry.bus });
      return c.json({ id: topic.id, slug: topic.slug, url: `/t/${topic.slug}-${topic.id}` }, 201);
    } catch (error) {
      return apiError(c, error);
    }
  });

  app.get('/api/v1/search', async (c) => {
    const query = c.req.query('q') ?? '';
    const { hits } = await searchPosts({
      query,
      viewer: c.get('viewer'),
      limit: clampLimit(c.req.query('limit')),
    });
    return c.json({
      query,
      hits: hits.map((hit) => ({
        postId: hit.postId,
        topicId: hit.topicId,
        title: hit.title,
        author: hit.username,
        createdAt: hit.createdAt,
        // The snippet carries <mark> for the browser; the API hands back the
        // text a terminal can print.
        snippet: hit.snippet.replace(/<\/?mark>/g, ''),
        url: `/t/${hit.slug}-${hit.topicId}/p/${hit.postId}`,
      })),
    });
  });

  app.get('/api/v1/notifications', async (c) => {
    const viewer = c.get('viewer');
    if (!viewer.user) return c.json({ error: 'unauthorized' }, 401);
    const notifications = await listNotifications(viewer.user.id, {
      limit: clampLimit(c.req.query('limit')),
      unreadOnly: c.req.query('unread') === '1',
    });
    return c.json({ unread: await unreadCount(viewer.user.id), notifications });
  });

  app.post('/api/v1/notifications/read', async (c) => {
    const viewer = c.get('viewer');
    if (!viewer.user) return c.json({ error: 'unauthorized' }, 401);

    // An omitted body keeps the original mark-everything behavior. Clients
    // that handle one notification at a time can clear only that alert, so a
    // later reply on the same followed topic can raise and email a new one.
    const raw = await c.req.raw.clone().text();
    let ids: number[] | undefined;
    if (raw.trim()) {
      let body: unknown;
      try {
        body = JSON.parse(raw) as unknown;
      } catch {
        return c.json({ error: 'invalid_json' }, 400);
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return c.json({ error: 'invalid_body' }, 400);
      }

      if ('ids' in body) {
        const requested = (body as { ids?: unknown }).ids;
        if (
          !Array.isArray(requested) ||
          requested.length > 100 ||
          requested.some((id) => !Number.isSafeInteger(id) || Number(id) < 1)
        ) {
          return c.json({ error: 'invalid_notification_ids' }, 400);
        }
        ids = [...new Set(requested as number[])];
        if (ids.length === 0) return c.json({ ok: true });
      }
    }

    await markNotificationsRead(viewer.user.id, ids);
    return c.json({ ok: true });
  });

  // --- Device authorisation ----------------------------------------------
  // A terminal cannot hold a browser session, so it shows a short code, a human
  // approves it in a browser, and the terminal polls for the token.

  app.post('/api/v1/device/start', async (c) => {
    type StartBody = { label?: string; publicKey?: string };
    const payload: StartBody = await c.req.json<StartBody>().catch(() => ({}) as StartBody);
    const grant = await startDeviceAuth({
      publicKey: String(payload.publicKey ?? 'none'),
      label: payload.label ? String(payload.label).slice(0, 60) : 'Terminal',
      baseUrl: services.baseUrl,
    });
    return c.json({
      deviceCode: grant.deviceCode,
      userCode: grant.userCode,
      verifyUrl: grant.verifyUrl,
      expiresAt: grant.expiresAt,
      interval: 2,
    });
  });

  app.post('/api/v1/device/poll', async (c) => {
    type PollBody = { deviceCode?: string };
    const payload: PollBody = await c.req.json<PollBody>().catch(() => ({}) as PollBody);
    const result = await pollDeviceCode(String(payload.deviceCode ?? ''));
    return c.json(result, result.status === 'expired' ? 410 : 200);
  });

  return app;
}

export function clampLimit(value: string | undefined, max = 100): number {
  const parsed = Number.parseInt(value ?? '', 10);
  if (!Number.isFinite(parsed)) return 30;
  return Math.min(max, Math.max(1, parsed));
}

function flattenForum(node: {
  id: number;
  slug: string;
  name: string;
  kind: string;
  description: string | null;
  topicCount: number;
  postCount: number;
  unreadCount: number;
  canPost: boolean;
  canReply: boolean;
  isLocked: boolean;
  children: unknown[];
}): unknown {
  return {
    id: node.id,
    slug: node.slug,
    name: node.name,
    kind: node.kind,
    description: node.description,
    topics: node.topicCount,
    posts: node.postCount,
    unread: node.unreadCount,
    // The nested tree answers the same question the flat list does: a client
    // reading either one should not have to post to find out where it may post.
    canPost: node.canPost,
    canReply: node.canReply,
    locked: node.isLocked,
    children: (node.children as Parameters<typeof flattenForum>[0][]).map(flattenForum),
  };
}

export function flattenTopic(topic: {
  id: number;
  slug: string;
  title: string;
  kind: string;
  isLocked: boolean;
  isSolved: boolean;
  replyCount: number;
  viewCount: number;
  createdAt: number;
  lastPostAt: number | null;
  authorName: string | null;
  lastPosterName: string | null;
  unread: boolean;
  hasPoll?: boolean;
}): unknown {
  return {
    id: topic.id,
    slug: topic.slug,
    title: topic.title,
    kind: topic.kind,
    locked: topic.isLocked,
    solved: topic.isSolved,
    replies: topic.replyCount,
    views: topic.viewCount,
    createdAt: topic.createdAt,
    lastPostAt: topic.lastPostAt,
    author: topic.authorName,
    lastPoster: topic.lastPosterName,
    unread: topic.unread,
    url: `/t/${topic.slug}-${topic.id}`,
  };
}

function apiError(c: { json: (body: unknown, status: 400 | 500) => Response }, error: unknown) {
  if (error instanceof PostError) {
    return c.json({ error: error.code, message: error.message }, 400);
  }
  console.error('[api]', error);
  return c.json({ error: 'internal' }, 500);
}
