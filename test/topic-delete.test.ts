import { strict as assert } from 'node:assert';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

const scratch = mkdtempSync(join(tmpdir(), 'tsbb-topicdel-'));
process.env.TSBB_DATABASE_URL = `file:${join(scratch, 'board.db')}`;
process.env.TSBB_BASE_URL = 'http://localhost:3994';
process.env.TSBB_SESSION_SECRET = 'test-secret';
process.env.TSBB_MAIL_TRANSPORT = 'console';

import type { Forum, Viewer } from '@tsbb/plugin-api';

const { seed } = await import('../packages/db/src/seed.ts');
const core = await import('../packages/core/src/index.ts');
const db = await import('../packages/db/src/index.ts');

let viewer: Viewer;
let forum: Forum;

const listIds = async () => (await core.listTopics({ forumId: forum.id })).map((t) => t.id);
// topicById never returns a deleted row (not even with includeHidden), so read
// the flag straight from the table to tell "deleted" from "never existed".
const isDeleted = async (id: number) =>
  (await db.one<{ is_deleted: number }>('SELECT is_deleted FROM topics WHERE id = ?', [id]))?.is_deleted === 1;

describe('deleting a topic (#49)', () => {
  before(async () => {
    await seed({ quiet: true });
    await core.setSettings({ 'posts.floodSeconds': 0 });
    const ann = await core.createUser({ username: 'ann', email: 'ann@example.com' });
    forum = (await core.forumBySlug('general'))!;
    viewer = { user: ann, groupIds: [], isAdmin: false, isModerator: false, viaToken: false };
  });

  after(() => db.setDb(null));

  it('deleting a topic\u2019s only post deletes the topic, leaving no empty shell', async () => {
    const { topic, post } = await core.createTopic({
      forum,
      viewer,
      title: 'A topic with one post',
      body: 'The only post in this topic, long enough to be a real body.',
    });
    assert.ok((await listIds()).includes(topic.id), 'the topic is listed to begin with');

    await core.deletePost(post.id, viewer);

    assert.equal(await core.topicById(topic.id), null, 'the topic is gone from normal lookups');
    assert.equal(await isDeleted(topic.id), true, 'the topic row is marked deleted, not stranded');
    assert.ok(!(await listIds()).includes(topic.id), 'the topic no longer appears in the forum');
  });

  it('deleting one post of a topic with replies leaves the topic alive', async () => {
    const { topic, post } = await core.createTopic({
      forum,
      viewer,
      title: 'A topic with a reply',
      body: 'The opening post, long enough to make a summary out of.',
    });
    const replyPost = await core.reply({ topic, viewer, body: 'A reply so the topic has two posts.' });

    // Delete the reply: the opening post remains, so the topic stays.
    await core.deletePost(replyPost.id, viewer);
    assert.equal(await isDeleted(topic.id), false, 'topic survives while a post remains');

    // Now delete the opening post too: the topic is empty and goes with it.
    await core.deletePost(post.id, viewer);
    assert.equal(await isDeleted(topic.id), true, 'the emptied topic is deleted');
  });

  it('deleteTopic removes a topic outright, posts and all', async () => {
    const { topic } = await core.createTopic({
      forum,
      viewer,
      title: 'A topic to remove wholesale',
      body: 'Opening post of a topic a moderator will delete outright.',
    });
    await core.reply({ topic, viewer, body: 'A reply that should vanish with the topic.' });

    await core.deleteTopic(topic.id, viewer);

    assert.equal(await core.topicById(topic.id), null);
    assert.equal(await isDeleted(topic.id), true);
    assert.ok(!(await listIds()).includes(topic.id));
  });
});
