import { strict as assert } from 'node:assert';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

/**
 * The XenForo-style community features end to end, through the real app on a
 * fresh database: reactions, bookmarks, reports, solutions, polls, prefixes,
 * featured topics, What's new, trophies and conversations.
 */
const scratch = mkdtempSync(join(tmpdir(), 'tsbb-community-'));
process.env.TSBB_DATABASE_URL = `file:${join(scratch, 'board.db')}`;
process.env.TSBB_BASE_URL = 'http://localhost:3998';
process.env.TSBB_SESSION_SECRET = 'test-secret-not-a-real-one';
process.env.TSBB_MAIL_TRANSPORT = 'console';

const { seed } = await import('../packages/db/src/seed.ts');
const { boot } = await import('../apps/server/src/index.ts');
const db = await import('../packages/db/src/index.ts');
const core = await import('../packages/core/src/index.ts');

let app: { fetch: (req: Request) => Response | Promise<Response> };
const cookies: Record<string, string> = {};
const ids: Record<string, number> = {};

function url(path: string): string {
  return `http://localhost:3998${path}`;
}

async function get(path: string, who?: string): Promise<Response> {
  return app.fetch(new Request(url(path), { headers: who ? { cookie: cookies[who]! } : {}, redirect: 'manual' }));
}

async function post(path: string, body: Record<string, string> | URLSearchParams, who: string): Promise<Response> {
  return app.fetch(
    new Request(url(path), {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: cookies[who]! },
      body: (body instanceof URLSearchParams ? body : new URLSearchParams(body)).toString(),
      redirect: 'manual',
    }),
  );
}

async function member(name: string, admin = false) {
  const user = await core.createUser({ username: name, email: `${name}@example.com` });
  if (admin) await db.run('UPDATE users SET is_admin = 1 WHERE id = ?', [user.id]);
  const session = await core.createSession(user.id);
  cookies[name] = `tsbb_session=${session.id}`;
  ids[name] = user.id;
  return user;
}

let topicPath = '';
let topicId = 0;
let replyId = 0;

describe('community features', () => {
  before(async () => {
    await seed({ quiet: true });
    app = (await boot({ listen: false })).app;
    await core.setSettings({ 'posts.floodSeconds': 0 });
    await member('ann', true);
    await member('bob');
    await member('cat');
  });

  after(() => {
    db.setDb(null);
  });

  it('starts a topic with a prefix and a poll', async () => {
    const forum = await db.one<{ id: number }>("SELECT id FROM forums WHERE slug = 'general'");
    const prefix = await core.addPrefix({ forumId: forum!.id, label: 'Question', tone: 'warning' });
    const response = await post(
      '/f/general/new',
      {
        title: 'Which editor do you use?',
        body: 'Curious what everyone runs.',
        prefixId: String(prefix.id),
        pollQuestion: 'Editor?',
        pollOptions: 'Vim\nEmacs\nVS Code',
        pollMaxChoices: '1',
      },
      'ann',
    );
    assert.equal(response.status, 303);
    topicPath = response.headers.get('location') ?? '';
    topicId = Number(topicPath.split('-').at(-1));
    const topic = await core.topicById(topicId);
    assert.equal(topic?.prefixId, prefix.id, 'the prefix was saved');

    const page = await (await get(topicPath, 'bob')).text();
    assert.ok(page.includes('Question'), 'the prefix shows on the topic');
    assert.ok(page.includes('Editor?'), 'the poll shows on the topic');
    assert.ok(page.includes('name="option"'), 'a member who has not voted sees the ballot');

    const filtered = await (await get(`/f/general?prefix=${prefix.id}`)).text();
    assert.ok(filtered.includes('Which editor do you use?'), 'the forum filters by prefix');
  });

  it('refuses a poll with a single option and keeps what was typed', async () => {
    const response = await post(
      '/f/general/new',
      { title: 'Bad poll', body: 'x', pollQuestion: 'Only one?', pollOptions: 'Yes' },
      'bob',
    );
    assert.equal(response.status, 400);
    const body = await response.text();
    assert.match(body, /at least two different options/);
    assert.ok(body.includes('Only one?'), 'the poll question survives the error');
    const none = await db.one<{ n: number }>("SELECT COUNT(*) AS n FROM topics WHERE title = 'Bad poll'");
    assert.equal(Number(none?.n), 0, 'no topic is left behind without its poll');
  });

  it('counts a vote, lets it change, and refuses too many choices', async () => {
    const poll = await core.pollForTopic(topicId, ids.bob!);
    assert.ok(poll);
    const [vim, emacs] = poll.options;
    assert.equal((await post(`${topicPath}/poll`, { option: String(vim!.id) }, 'bob')).status, 303);
    assert.equal((await post(`${topicPath}/poll`, { option: String(emacs!.id) }, 'bob')).status, 303);
    const after = await core.pollForTopic(topicId, ids.bob!);
    assert.equal(after?.voters, 1, 'changing a vote does not count a second voter');
    assert.deepEqual([...after!.viewerVotes], [emacs!.id]);

    const both = new URLSearchParams([['option', String(vim!.id)], ['option', String(emacs!.id)]]);
    const refused = await post(`${topicPath}/poll`, both, 'cat');
    assert.match(refused.headers.get('location') ?? '', /pollError=/);
    assert.equal((await core.pollForTopic(topicId, null))?.voters, 1);

    const page = await (await get(topicPath, 'bob')).text();
    assert.ok(page.includes('<progress'), 'a voter sees results');
  });

  it('gives one reaction per member, switches it, and takes it back', async () => {
    const reply = await post(`${topicPath}/reply`, { body: 'Vim, obviously.' }, 'bob');
    replyId = Number((reply.headers.get('location') ?? '').match(/\/p\/(\d+)/)?.[1]);
    assert.ok(replyId);

    await post(`/p/${replyId}/react`, { kind: 'love' }, 'cat');
    await post(`/p/${replyId}/react`, { kind: 'haha' }, 'cat');
    let rows = await db.all<{ kind: string }>('SELECT kind FROM reactions WHERE post_id = ?', [replyId]);
    assert.deepEqual(rows.map((r) => r.kind), ['haha'], 'a second reaction replaces the first');

    const bob = await core.userById(ids.bob!);
    assert.equal(bob?.reactionCount, 1, 'the author earns reaction score');
    assert.ok((await core.unreadCount(ids.bob!)) >= 1, 'the author is notified');

    await post(`/p/${replyId}/react`, { kind: 'haha' }, 'cat');
    rows = await db.all<{ kind: string }>('SELECT kind FROM reactions WHERE post_id = ?', [replyId]);
    assert.equal(rows.length, 0, 'pressing the same reaction takes it back');

    await post(`/p/${replyId}/react`, { kind: 'nonsense' }, 'cat');
    rows = await db.all<{ kind: string }>('SELECT kind FROM reactions WHERE post_id = ?', [replyId]);
    assert.equal(rows.length, 0, 'an unknown reaction is ignored');
  });

  it('bookmarks a post and lists it', async () => {
    assert.equal((await post(`/p/${replyId}/bookmark`, {}, 'cat')).status, 303);
    const page = await (await get('/bookmarks', 'cat')).text();
    assert.ok(page.includes('Which editor do you use?'));
    assert.ok(page.includes('Vim, obviously.'));
    await post(`/p/${replyId}/bookmark`, { back: 'bookmarks' }, 'cat');
    assert.ok((await (await get('/bookmarks', 'cat')).text()).includes('No bookmarks yet'), 'a second press removes it');
    assert.equal((await get('/bookmarks')).status, 302, 'a guest is sent to sign in');
  });

  it('files a report once into the moderation queue', async () => {
    const form = await get(`/p/${replyId}/report`, 'cat');
    assert.equal(form.status, 200, 'the Report link no longer 404s');
    await post(`/p/${replyId}/report`, { reason: 'Spam', detail: 'looks like an ad' }, 'cat');
    const again = await post(`/p/${replyId}/report`, { reason: 'Spam' }, 'cat');
    assert.match(again.headers.get('location') ?? '', /sent=duplicate/);
    const open = await db.all<{ reason: string }>("SELECT reason FROM reports WHERE status = 'open'");
    assert.equal(open.length, 1);
    const queue = await (await get('/admin/moderation', 'ann')).text();
    assert.ok(queue.includes(`/p/${replyId}`), 'the queue links to the post');
  });

  it('resolves a post id to its place in the topic', async () => {
    const response = await get(`/p/${replyId}`);
    assert.equal(response.status, 302);
    assert.ok((response.headers.get('location') ?? '').endsWith(`#p${replyId}`));
  });

  it('lets the topic starter mark a solution, and nobody else', async () => {
    assert.equal((await post(`/p/${replyId}/solution`, {}, 'cat')).status, 403);
    assert.equal((await post(`/p/${replyId}/solution`, {}, 'ann')).status, 303);
    const topic = await core.topicById(topicId);
    assert.equal(topic?.isSolved, true);
    assert.equal(topic?.solvedPostId, replyId);
    assert.ok((await (await get(topicPath)).text()).includes('Marked as the solution'));
  });

  it('features, pins and locks from the thread tools, moderators only', async () => {
    assert.equal((await post(`${topicPath}/tools`, { action: 'feature' }, 'bob')).status, 403);
    await post(`${topicPath}/tools`, { action: 'feature' }, 'ann');
    await post(`${topicPath}/tools`, { action: 'lock' }, 'ann');
    const topic = await core.topicById(topicId);
    assert.ok(topic?.featuredAt, 'featured');
    assert.equal(topic?.isLocked, true, 'locked');
    assert.ok((await (await get('/featured')).text()).includes('Which editor do you use?'));
    assert.ok((await (await get('/')).text()).includes('★ Featured'), 'the index carries the featured strip');
    const logged = await db.one<{ n: number }>("SELECT COUNT(*) AS n FROM mod_log WHERE action LIKE 'topic.%'");
    assert.ok(Number(logged?.n) >= 2, 'moderator actions are logged');
  });

  it("shows a member only what they have not read under What's new", async () => {
    const fresh = await (await get('/whats-new', 'cat')).text();
    assert.ok(fresh.includes('Which editor do you use?'), 'unread topics are listed');
    await get(topicPath, 'cat');
    const caughtUp = await (await get('/whats-new', 'cat')).text();
    assert.ok(!caughtUp.includes('Which editor do you use?'), 'a read topic drops off');
    await post('/read', {}, 'cat');
    assert.ok((await (await get('/whats-new', 'cat')).text()).includes('all caught up'));
  });

  it('shows trophies and trophy points on a profile', async () => {
    const page = await (await get('/u/bob')).text();
    assert.ok(page.includes('trophy points'));
    assert.ok(page.includes('First message'));
    assert.equal((await get('/trophies')).status, 200);
  });

  it('runs a private conversation between members', async () => {
    const start = await post('/messages/new', { to: 'bob, cat', subject: 'Meetup', body: 'Friday?' }, 'ann');
    assert.equal(start.status, 303);
    const path = start.headers.get('location') ?? '';
    assert.match(path, /^\/messages\/\d+$/);

    const inbox = await (await get('/messages', 'bob')).text();
    assert.ok(inbox.includes('Meetup'), 'the recipient sees it');
    assert.equal(await core.unreadConversationCount(ids.bob!), 1);

    await post(`${path}/reply`, { body: 'Friday works.' }, 'bob');
    const thread = await (await get(path, 'ann')).text();
    assert.ok(thread.includes('Friday works.'));

    await post(`${path}/leave`, {}, 'cat');
    assert.equal((await get(path, 'cat')).status, 404, 'a member who left cannot read on');
    const stranger = await member('dan');
    assert.ok(stranger);
    assert.equal((await get(path, 'dan')).status, 404, 'a non-member gets 404, not 403');
  });

  it('offers the same features over the JSON API', async () => {
    const kinds = (await (await get('/api/v1/reactions')).json()) as { reactions: Array<{ kind: string }> };
    assert.deepEqual(kinds.reactions.map((r) => r.kind), ['like', 'love', 'haha', 'wow', 'sad', 'angry']);

    const react = await app.fetch(
      new Request(url(`/api/v1/posts/${replyId}/react`), {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: cookies.ann! },
        body: JSON.stringify({ kind: 'wow' }),
      }),
    );
    assert.deepEqual(await react.json(), { postId: replyId, reaction: 'wow' });

    const featured = (await (await get('/api/v1/featured')).json()) as { topics: Array<{ prefix: string | null }> };
    assert.equal(featured.topics[0]?.prefix, 'Question');

    const poll = (await (await get(`/api/v1/topics/${topicId}/poll`)).json()) as { poll: { voters: number } };
    assert.equal(poll.poll.voters, 1);

    const trophies = (await (await get('/api/v1/users/bob/trophies')).json()) as { points: number };
    assert.ok(trophies.points > 0);
    assert.equal((await get('/api/v1/bookmarks')).status, 401);
  });

  it('refuses a conversation with somebody who blocked you', async () => {
    await db.run('INSERT INTO blocks (user_id, blocked_id, created_at) VALUES (?, ?, ?)', [ids.cat!, ids.dan!, Date.now()]);
    const response = await post('/messages/new', { to: 'cat', subject: 'hi', body: 'hello' }, 'dan');
    assert.equal(response.status, 400);
    assert.match(await response.text(), /not accepting conversations/);
  });
});
