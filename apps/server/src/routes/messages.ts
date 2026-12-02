import { Hono } from 'hono';
import { html } from 'hono/html';
import {
  CommunityError,
  conversationFor,
  conversationMessages,
  leaveConversation,
  listConversations,
  markConversationRead,
  MAX_RECIPIENTS,
  render as renderMarkup,
  replyToConversation,
  startConversation,
  type Settings,
} from '@tsbb/core';
import {
  Alert,
  Avatar,
  Button,
  Card,
  CardContent,
  CardHeader,
  Empty,
  LinkButton,
  Pagination,
  TimeAgo,
  trusted,
} from '@tsbb/ui';
import type { BodyFormat } from '@tsbb/plugin-api';
import { render, type AppEnv, type Services } from '../context.ts';

function pickFormat(value: unknown, settings: Settings): BodyFormat {
  const requested = String(value ?? settings['posts.defaultFormat'] ?? 'markdown');
  return requested === 'bbcode' ? 'bbcode' : 'markdown';
}

/**
 * Conversations (private messages), at /messages. Everything here needs a
 * signed-in member, and a conversation id the member is not part of answers
 * 404, never 403, so ids cannot be probed for existence.
 */
export function messageRoutes(services: Services) {
  const app = new Hono<AppEnv>();

  app.use('/messages', async (c, next) => {
    if (!c.get('viewer').user) return c.redirect(`/login?redirect=${encodeURIComponent(c.req.path)}`, 302);
    await next();
  });
  app.use('/messages/*', async (c, next) => {
    if (!c.get('viewer').user) return c.redirect(`/login?redirect=${encodeURIComponent(c.req.path)}`, 302);
    await next();
  });

  app.get('/messages', async (c) => {
    const user = c.get('viewer').user!;
    const perPage = 30;
    const page = Math.max(1, Number(c.req.query('page') ?? 1));
    const { items, total } = await listConversations(user.id, perPage, (page - 1) * perPage);
    const body = html`
      <div class="page-head">
        <div><h1 class="page-title">Conversations</h1><p class="page-subtitle">Private messages with other members</p></div>
        ${LinkButton('Start a conversation', '/messages/new', { size: 'sm' })}
      </div>
      ${Card(
        CardContent(
          items.length
            ? html`<ul class="item-list">${items.map(
                (item) => html`<li class="${item.unread ? 'unread' : ''}">
                  <div class="row-between">
                    <a class="item-title" href="/messages/${item.id}">${item.unread ? '● ' : ''}${item.subject}</a>
                    <span class="tiny muted">${TimeAgo(item.lastMessageAt)}</span>
                  </div>
                  <div class="tiny muted">with ${item.participants.length ? item.participants.join(', ') : 'nobody else now'} ·
                    ${item.messageCount} ${item.messageCount === 1 ? 'message' : 'messages'}</div>
                  ${item.lastExcerpt
                    ? html`<div class="item-excerpt">${item.lastAuthor ? html`<strong>${item.lastAuthor}:</strong> ` : ''}${item.lastExcerpt}</div>`
                    : ''}
                </li>`,
              )}</ul>`
            : Empty('No conversations yet', 'Start one from here, or from the Message button on any profile.'),
          { flush: true },
        ),
      )}
      ${Pagination(page, Math.ceil(total / perPage), (p) => `/messages?page=${p}`)}`;
    return render(c, services, { title: 'Conversations', body });
  });

  app.get('/messages/new', async (c) =>
    render(c, services, {
      title: 'Start a conversation',
      body: newForm({ to: c.req.query('to') ?? '', settings: c.get('settings') }),
    }),
  );

  app.post('/messages/new', async (c) => {
    const user = c.get('viewer').user!;
    const form = await c.req.parseBody();
    const values = { to: String(form.to ?? ''), subject: String(form.subject ?? ''), body: String(form.body ?? '') };
    try {
      const id = await startConversation({
        fromId: user.id,
        ...values,
        format: pickFormat(form.format, c.get('settings')),
      });
      return c.redirect(`/messages/${id}`, 303);
    } catch (error) {
      if (!(error instanceof CommunityError)) throw error;
      return render(c, services, {
        title: 'Start a conversation',
        status: 400,
        body: newForm({ ...values, settings: c.get('settings'), error: error.message }),
      });
    }
  });

  app.get('/messages/:id{[0-9]+}', async (c) => {
    const user = c.get('viewer').user!;
    const conversation = await conversationFor(Number(c.req.param('id')), user.id);
    if (!conversation) return c.notFound();
    const messages = await conversationMessages(conversation.id);
    await markConversationRead(conversation.id, user.id);
    const internalHosts = [new URL(services.baseUrl).host];
    const others = conversation.participants.filter((p) => p.id !== user.id);

    const body = html`
      <div class="page-head">
        <div>
          <h1 class="page-title">${conversation.subject}</h1>
          <p class="page-subtitle">with ${others.length
            ? others.map((p, i) => html`${i ? ', ' : ''}<a href="/u/${p.username}">${p.username}</a>${p.left ? ' (left)' : ''}`)
            : 'nobody else'}</p>
        </div>
        <div class="row">
          ${LinkButton('All conversations', '/messages', { variant: 'ghost', size: 'sm' })}
          <form action="/messages/${conversation.id}/leave" method="post">
            ${Button('Leave', { type: 'submit', variant: 'outline', size: 'sm' })}
          </form>
        </div>
      </div>
      ${Card(
        CardContent(
          messages.map(
            (m) => html`<article class="message" id="m${m.id}">
              ${m.authorName
                ? Avatar({ id: m.userId ?? 0, username: m.authorName, email: m.authorEmail ?? '', avatarKind: (m.authorAvatarKind ?? 'identicon') as never, avatarUrl: m.authorAvatarUrl }, 'default')
                : html`<span class="avatar" aria-hidden="true"></span>`}
              <div class="message-main">
                <div class="message-head">
                  ${m.authorName ? html`<a href="/u/${m.authorName}">${m.authorName}</a>` : html`<span>Deleted account</span>`}
                  ${TimeAgo(m.createdAt)}
                </div>
                <div class="post-body">${trusted(renderMarkup(m.body, m.bodyFormat, { internalHosts, mentionUrl: (u) => `/u/${u}` }))}</div>
              </div>
            </article>`,
          ),
          { flush: true },
        ),
      )}
      ${Card(html`${CardHeader('Reply')}${CardContent(html`
        <form method="post" action="/messages/${conversation.id}/reply" class="composer">
          <label class="sr-only" for="body">Message</label>
          <textarea class="textarea" id="body" name="body" required rows="6"></textarea>
          <div class="composer-actions"><span></span>${Button('Send', { type: 'submit' })}</div>
        </form>`)}`)}`;
    return render(c, services, { title: conversation.subject, body });
  });

  app.post('/messages/:id{[0-9]+}/reply', async (c) => {
    const user = c.get('viewer').user!;
    const conversation = await conversationFor(Number(c.req.param('id')), user.id);
    if (!conversation) return c.notFound();
    const form = await c.req.parseBody();
    try {
      await replyToConversation({
        conversation,
        fromId: user.id,
        body: String(form.body ?? ''),
        format: pickFormat(form.format, c.get('settings')),
      });
    } catch (error) {
      if (!(error instanceof CommunityError)) throw error;
    }
    return c.redirect(`/messages/${conversation.id}`, 303);
  });

  app.post('/messages/:id{[0-9]+}/leave', async (c) => {
    const user = c.get('viewer').user!;
    const conversation = await conversationFor(Number(c.req.param('id')), user.id);
    if (!conversation) return c.notFound();
    await leaveConversation(conversation.id, user.id);
    return c.redirect('/messages', 303);
  });

  return app;
}

function newForm(options: { to: string; subject?: string; body?: string; settings: Settings; error?: string }) {
  const format = String(options.settings['posts.defaultFormat'] ?? 'markdown');
  return html`<div class="composer-page">
    ${Card(html`
      ${CardHeader('Start a conversation', { description: `Private between you and up to ${MAX_RECIPIENTS} other members.` })}
      ${CardContent(html`
        ${options.error ? Alert(options.error, { variant: 'destructive' }) : ''}
        <form method="post" action="/messages/new" class="composer stack">
          <div class="field">
            <label class="label" for="to">To</label>
            <input class="input" id="to" name="to" required value="${options.to}" placeholder="username, another_username" />
          </div>
          <div class="field">
            <label class="label" for="subject">Subject</label>
            <input class="input" id="subject" name="subject" required maxlength="160" value="${options.subject ?? ''}" />
          </div>
          <label class="sr-only" for="body">Message</label>
          <textarea class="textarea" id="body" name="body" required rows="10"
            placeholder="${format === 'bbcode' ? 'BBCode' : 'Markdown'} is supported.">${options.body ?? ''}</textarea>
          <input type="hidden" name="format" value="${format}" />
          <div class="composer-actions">
            ${LinkButton('Cancel', '/messages', { variant: 'ghost' })}
            ${Button('Send', { type: 'submit' })}
          </div>
        </form>
      `)}
    `)}
  </div>`;
}
