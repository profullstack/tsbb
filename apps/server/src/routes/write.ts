import { Hono } from 'hono';
import type { Context } from 'hono';
import { html } from 'hono/html';
import {
  ancestryOf,
  audit,
  breadcrumb,
  canEditPost,
  CommunityError,
  createPoll,
  listPrefixes,
  parsePollForm,
  setTopicPrefix,
  type TopicPrefix,
  createTopic,
  deletePost,
  editPost,
  forumBySlug,
  forumWithDescendants,
  markForumsRead,
  notifyNewPost,
  postById,
  PostError,
  reply,
  resolvePermissions,
  setSubscribed,
  topicById,
  userById,
  visibleForumIds,
  type Settings,
} from '@tsbb/core';
import { quoteBody } from '@tsbb/markup';
import { Alert, Button, Card, CardContent, CardHeader, LinkButton, trusted } from '@tsbb/ui';
import type { BodyFormat, Viewer } from '@tsbb/plugin-api';
import { render, slot, type AppEnv, type Services } from '../context.ts';
import { forbidden } from './board.ts';

function topicIdFromHandle(handle: string): number {
  const id = Number.parseInt(handle.slice(handle.lastIndexOf('-') + 1), 10);
  return Number.isFinite(id) ? id : 0;
}

function clientIp(c: { req: { header: (n: string) => string | undefined } }): string | null {
  return (
    c.req.header('cf-connecting-ip') ??
    c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ??
    c.req.header('x-real-ip') ??
    null
  );
}

export function writeRoutes(services: Services) {
  const app = new Hono<AppEnv>();

  // --- New topic ----------------------------------------------------------

  app.get('/f/:slug/new', async (c) => {
    const viewer = c.get('viewer');
    const forum = await forumBySlug(c.req.param('slug'));
    if (!forum) return c.notFound();
    if (!viewer.user) return c.redirect(`/login?redirect=${encodeURIComponent(c.req.path)}`, 302);

    const permissions = await resolvePermissions(viewer, forum, await ancestryOf(forum.id));
    if (!permissions.canPost || forum.isLocked) {
      return forbidden(c, services, 'You cannot start a topic in this forum.');
    }

    return render(c, services, {
      title: `New topic in ${forum.name}`,
      body: composerPage(c, services, {
        action: `/f/${forum.slug}/new`,
        heading: `New topic in ${forum.name}`,
        withTitle: true,
        settings: c.get('settings'),
        submit: 'Post topic',
        cancelHref: `/f/${forum.slug}`,
        toolbar: await slot(c, services, 'composer:toolbar'),
        prefixes: await listPrefixes(forum.id),
        withPoll: permissions.canPoll,
      }),
    });
  });

  app.post('/f/:slug/new', async (c) => {
    const viewer = c.get('viewer');
    const forum = await forumBySlug(c.req.param('slug'));
    if (!forum) return c.notFound();
    if (!viewer.user) return c.redirect('/login', 302);

    const permissions = await resolvePermissions(viewer, forum, await ancestryOf(forum.id));
    if (!permissions.canPost || forum.isLocked) {
      return forbidden(c, services, 'You cannot start a topic in this forum.');
    }

    const form = await c.req.parseBody();
    const prefixes = await listPrefixes(forum.id);
    try {
      // The poll is checked before the topic exists, so a bad poll never
      // leaves a topic behind without one.
      const poll = permissions.canPoll ? parsePollForm(form) : null;
      const { topic, post } = await createTopic({
        forum,
        viewer,
        title: String(form.title ?? ''),
        body: String(form.body ?? ''),
        format: pickFormat(form.format, c.get('settings')),
        ip: clientIp(c),
        bus: services.registry.bus,
      });
      const prefixId = Number(form.prefixId ?? 0) || null;
      if (prefixId) await setTopicPrefix(topic.id, forum.id, prefixId).catch(() => {});
      if (poll) await createPoll(topic.id, poll);
      await notifyNewPost({ post, topic, viewer, baseUrl: services.baseUrl, bus: services.registry.bus });
      return c.redirect(`/t/${topic.slug}-${topic.id}`, 303);
    } catch (error) {
      return composerError(c, services, error, {
        action: `/f/${forum.slug}/new`,
        heading: `New topic in ${forum.name}`,
        withTitle: true,
        submit: 'Post topic',
        cancelHref: `/f/${forum.slug}`,
        title: String(form.title ?? ''),
        body: String(form.body ?? ''),
        prefixes,
        withPoll: permissions.canPoll,
        form,
      });
    }
  });

  // --- Reply --------------------------------------------------------------

  app.get('/t/:handle/reply', async (c) => {
    const viewer = c.get('viewer');
    const topic = await topicById(topicIdFromHandle(c.req.param('handle')));
    if (!topic) return c.notFound();
    if (!viewer.user) return c.redirect(`/login?redirect=${encodeURIComponent(c.req.path)}`, 302);

    const forum = (await breadcrumb(topic.forumId)).at(-1);
    if (!forum) return c.notFound();
    const permissions = await resolvePermissions(viewer, forum, await ancestryOf(forum.id));
    if (!permissions.canReply || topic.isLocked) {
      return forbidden(c, services, 'You cannot reply to this topic.');
    }

    // Quoting composes the reply in the format the *replier* writes in, not the
    // format the quoted post happened to use.
    let prefill = '';
    const quoteId = Number(c.req.query('quote') ?? 0);
    if (quoteId) {
      const quoted = await postById(quoteId);
      const author = quoted?.userId ? await userById(quoted.userId) : null;
      if (quoted) {
        prefill = quoteBody({
          author: author?.username ?? 'Anonymous',
          body: quoted.body,
          sourceFormat: quoted.bodyFormat,
          targetFormat: pickFormat(undefined, c.get('settings')),
        });
      }
    }

    return render(c, services, {
      title: `Reply to ${topic.title}`,
      body: composerPage(c, services, {
        action: `/t/${topic.slug}-${topic.id}/reply`,
        heading: `Reply to ${topic.title}`,
        withTitle: false,
        settings: c.get('settings'),
        submit: 'Post reply',
        cancelHref: `/t/${topic.slug}-${topic.id}`,
        body: prefill,
        replyTo: Number(c.req.query('to') ?? 0) || undefined,
        toolbar: await slot(c, services, 'composer:toolbar'),
      }),
    });
  });

  app.post('/t/:handle/reply', async (c) => {
    const viewer = c.get('viewer');
    const topic = await topicById(topicIdFromHandle(c.req.param('handle')));
    if (!topic) return c.notFound();
    if (!viewer.user) return c.redirect('/login', 302);

    const forum = (await breadcrumb(topic.forumId)).at(-1);
    if (!forum) return c.notFound();
    const permissions = await resolvePermissions(viewer, forum, await ancestryOf(forum.id));
    if (!permissions.canReply || topic.isLocked) {
      return forbidden(c, services, 'You cannot reply to this topic.');
    }

    const form = await c.req.parseBody();
    try {
      const post = await reply({
        topic,
        viewer,
        body: String(form.body ?? ''),
        format: pickFormat(form.format, c.get('settings')),
        replyToId: Number(form.replyTo ?? 0) || null,
        ip: clientIp(c),
        bus: services.registry.bus,
      });
      await notifyNewPost({ post, topic, viewer, baseUrl: services.baseUrl, bus: services.registry.bus });
      return c.redirect(`/t/${topic.slug}-${topic.id}/p/${post.id}#p${post.id}`, 303);
    } catch (error) {
      return composerError(c, services, error, {
        action: `/t/${topic.slug}-${topic.id}/reply`,
        heading: `Reply to ${topic.title}`,
        withTitle: false,
        submit: 'Post reply',
        cancelHref: `/t/${topic.slug}-${topic.id}`,
        body: String(form.body ?? ''),
      });
    }
  });

  // --- Edit / delete ------------------------------------------------------

  app.get('/p/:id/edit', async (c) => {
    const viewer = c.get('viewer');
    const post = await postById(Number(c.req.param('id')), true);
    if (!post) return c.notFound();
    const forum = (await breadcrumb(post.forumId)).at(-1);
    if (!forum) return c.notFound();
    const permissions = await resolvePermissions(viewer, forum, await ancestryOf(forum.id));
    const settings = c.get('settings');
    if (!canEditPost(viewer, permissions, post, Number(settings['posts.editWindowMinutes'] ?? 0))) {
      return forbidden(c, services, 'You cannot edit this post.');
    }
    const topic = await topicById(post.topicId, true);

    return render(c, services, {
      title: 'Edit post',
      body: composerPage(c, services, {
        action: `/p/${post.id}/edit`,
        heading: 'Edit post',
        withTitle: false,
        settings,
        submit: 'Save changes',
        cancelHref: topic ? `/t/${topic.slug}-${topic.id}/p/${post.id}` : '/',
        body: post.body,
        withReason: true,
        toolbar: await slot(c, services, 'composer:toolbar'),
      }),
    });
  });

  app.post('/p/:id/edit', async (c) => {
    const viewer = c.get('viewer');
    const post = await postById(Number(c.req.param('id')), true);
    if (!post) return c.notFound();
    const forum = (await breadcrumb(post.forumId)).at(-1);
    if (!forum) return c.notFound();
    const permissions = await resolvePermissions(viewer, forum, await ancestryOf(forum.id));
    const settings = c.get('settings');
    if (!canEditPost(viewer, permissions, post, Number(settings['posts.editWindowMinutes'] ?? 0))) {
      return forbidden(c, services, 'You cannot edit this post.');
    }

    const form = await c.req.parseBody();
    const topic = await topicById(post.topicId, true);
    try {
      await editPost({
        post,
        viewer,
        body: String(form.body ?? ''),
        reason: String(form.reason ?? '') || null,
        bus: services.registry.bus,
      });
      return c.redirect(topic ? `/t/${topic.slug}-${topic.id}/p/${post.id}#p${post.id}` : '/', 303);
    } catch (error) {
      return composerError(c, services, error, {
        action: `/p/${post.id}/edit`,
        heading: 'Edit post',
        withTitle: false,
        submit: 'Save changes',
        cancelHref: topic ? `/t/${topic.slug}-${topic.id}` : '/',
        body: String(form.body ?? ''),
      });
    }
  });

  app.post('/p/:id/delete', async (c) => {
    const viewer = c.get('viewer');
    const post = await postById(Number(c.req.param('id')), true);
    if (!post) return c.notFound();
    const forum = (await breadcrumb(post.forumId)).at(-1);
    if (!forum) return c.notFound();
    const permissions = await resolvePermissions(viewer, forum, await ancestryOf(forum.id));
    const settings = c.get('settings');
    if (!canEditPost(viewer, permissions, post, Number(settings['posts.editWindowMinutes'] ?? 0))) {
      return forbidden(c, services, 'You cannot delete this post.');
    }
    await deletePost(post.id, viewer, services.registry.bus);
    // Deleting a topic's only post deletes the topic (#49), so its page would
    // now 404. Send the author back to the topic if it survives, otherwise to
    // the forum it was in.
    const topic = await topicById(post.topicId, true);
    if (topic && !topic.isDeleted) return c.redirect(`/t/${topic.slug}-${topic.id}`, 303);
    return c.redirect(forum.slug ? `/f/${forum.slug}` : '/', 303);
  });

  // Reactions moved to routes/community.ts, which offers the full set.

  // --- Mark read ----------------------------------------------------------
  // A marker per forum, not a row per topic, so both are a handful of writes
  // however big the board is. Guests have no read state, so they are sent to
  // sign in rather than shown a success that changed nothing.

  app.post('/read', async (c) => {
    const viewer = c.get('viewer');
    if (!viewer.user) return c.redirect('/login?redirect=%2F', 302);
    await markForumsRead(viewer.user.id, await visibleForumIds(viewer));
    // The button lives on the index and on /latest; go back to whichever.
    const from = c.req.header('referer') ?? '';
    return c.redirect(/\/latest(\?|$)/.test(from) ? '/latest' : '/', 303);
  });

  app.post('/f/:slug/read', async (c) => {
    const viewer = c.get('viewer');
    const forum = await forumBySlug(c.req.param('slug'));
    if (!forum) return c.notFound();
    if (!viewer.user) return c.redirect(`/login?redirect=${encodeURIComponent(`/f/${forum.slug}`)}`, 302);

    const permissions = await resolvePermissions(viewer, forum, await ancestryOf(forum.id));
    if (!permissions.canView || !permissions.canRead) {
      return forbidden(c, services, 'You do not have access to this forum.');
    }
    await markForumsRead(viewer.user.id, await forumWithDescendants(forum.id));
    return c.redirect(`/f/${forum.slug}`, 303);
  });

  app.post('/t/:handle/subscribe', async (c) => {
    const viewer = c.get('viewer');
    if (!viewer.user) return c.redirect('/login', 302);
    const topic = await topicById(topicIdFromHandle(c.req.param('handle')));
    if (!topic) return c.notFound();
    const form = await c.req.parseBody();
    await setSubscribed(viewer.user.id, topic.id, String(form.on ?? '1') === '1');
    await audit({ userId: viewer.user.id, action: 'topic.subscribe', targetType: 'topic', targetId: topic.id });
    return c.redirect(`/t/${topic.slug}-${topic.id}`, 303);
  });

  return app;
}

function pickFormat(value: unknown, settings: Settings): BodyFormat {
  const requested = String(value ?? settings['posts.defaultFormat'] ?? 'markdown');
  return requested === 'bbcode' ? 'bbcode' : 'markdown';
}

interface ComposerOptions {
  action: string;
  heading: string;
  withTitle: boolean;
  settings: Settings;
  submit: string;
  cancelHref: string;
  title?: string;
  body?: string;
  replyTo?: number;
  withReason?: boolean;
  error?: string;
  toolbar?: string;
  /** Thread prefixes offered in this forum; a select appears when there are any. */
  prefixes?: TopicPrefix[];
  /** Offer the poll fields (new topics, with the forum's poll permission). */
  withPoll?: boolean;
  /** The submitted form, to refill the prefix and poll fields after an error. */
  form?: Record<string, unknown>;
}

function composerPage(
  _c: unknown,
  _services: Services,
  options: ComposerOptions,
) {
  const format = String(options.settings['posts.defaultFormat'] ?? 'markdown');
  return html`<div class="composer-page">
    ${Card(html`
      ${CardHeader(options.heading)}
      ${CardContent(html`
        ${options.error ? Alert(options.error, { variant: 'destructive' }) : ''}
        <form method="post" action="${options.action}" class="composer">
          ${options.replyTo ? html`<input type="hidden" name="replyTo" value="${options.replyTo}" />` : ''}
          ${options.withTitle
            ? html`<div class="row composer-title-row">
                ${options.prefixes?.length
                  ? html`<div class="field">
                      <label class="label" for="prefixId">Prefix</label>
                      <select class="select" id="prefixId" name="prefixId">
                        <option value="">None</option>
                        ${options.prefixes.map(
                          (p) => html`<option value="${p.id}" ${String(options.form?.prefixId ?? '') === String(p.id) ? 'selected' : ''}>${p.label}</option>`,
                        )}
                      </select>
                    </div>`
                  : ''}
                <div class="field grow">
                  <label class="label" for="title">Title</label>
                  <input class="input" id="title" name="title" required maxlength="160" value="${options.title ?? ''}" />
                </div>
              </div>`
            : ''}
          ${options.toolbar ? html`<div class="composer-toolbar">${trusted(options.toolbar)}</div>` : ''}
          <label class="sr-only" for="body">Message</label>
          <textarea class="textarea mono" id="body" name="body" required rows="14"
            placeholder="Write your message. ${format === 'bbcode' ? 'BBCode' : 'Markdown'} is supported.">${options.body ?? ''}</textarea>
          ${options.withPoll ? pollFields(options.form) : ''}
          ${options.withReason
            ? html`<div class="field" style="margin-top:.75rem">
                <label class="label" for="reason">Reason for editing (optional)</label>
                <input class="input" id="reason" name="reason" maxlength="120" />
              </div>`
            : ''}
          <div class="composer-actions">
            <div class="row">
              <label class="label" for="format" style="margin:0">Format</label>
              <select class="select" id="format" name="format" style="width:auto">
                <option value="markdown" ${format === 'markdown' ? 'selected' : ''}>Markdown</option>
                <option value="bbcode" ${format === 'bbcode' ? 'selected' : ''}>BBCode</option>
              </select>
            </div>
            <div class="row">
              ${LinkButton('Cancel', options.cancelHref, { variant: 'ghost' })}
              ${Button(options.submit, { type: 'submit' })}
            </div>
          </div>
        </form>
      `)}
    `)}
  </div>`;
}

async function composerError(
  c: Context<AppEnv>,
  services: Services,
  error: unknown,
  options: Omit<ComposerOptions, 'settings'>,
) {
  const known = error instanceof PostError || error instanceof CommunityError;
  const message = known ? (error as Error).message : 'Something went wrong saving that. Try again.';
  if (!known) console.error('[write]', error);
  return render(c, services, {
    title: options.heading,
    status: known ? 400 : 500,
    body: composerPage(c, services, { ...options, settings: c.get('settings'), error: message }),
  });
}

/**
 * The optional poll, folded away in a <details> so a topic without one costs
 * the author nothing. Opened already when the form comes back with a poll in it.
 */
function pollFields(form?: Record<string, unknown>) {
  const question = String(form?.pollQuestion ?? '');
  const options = String(form?.pollOptions ?? '');
  return html`<details class="composer-poll" ${question || options ? 'open' : ''}>
    <summary>Add a poll</summary>
    <div class="stack">
      <div class="field">
        <label class="label" for="pollQuestion">Question</label>
        <input class="input" id="pollQuestion" name="pollQuestion" maxlength="200" value="${question}" />
      </div>
      <div class="field">
        <label class="label" for="pollOptions">Options, one per line (2 to 20)</label>
        <textarea class="textarea" id="pollOptions" name="pollOptions" rows="4">${options}</textarea>
      </div>
      <div class="row">
        <div class="field">
          <label class="label" for="pollMaxChoices">Choices per voter</label>
          <input class="input" id="pollMaxChoices" name="pollMaxChoices" type="number" min="1" max="20" value="${String(form?.pollMaxChoices ?? '1')}" />
        </div>
        <div class="field">
          <label class="label" for="pollDays">Close after (days, blank = never)</label>
          <input class="input" id="pollDays" name="pollDays" type="number" min="0" max="365" value="${String(form?.pollDays ?? '')}" />
        </div>
      </div>
    </div>
  </details>`;
}
