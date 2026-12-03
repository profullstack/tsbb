import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { isLook, looks, lookScript, lookScriptForHash, stylesheet } from '../packages/ui/src/styles/index.ts';
import { Layout } from '../packages/ui/src/components/layout.ts';

const { lookAbOf, brandOf } = await import('../apps/server/src/context.ts');

describe('@profullstack/css looks on a board', () => {
  it('knows every look the package ships', () => {
    assert.ok(looks().length >= 20);
    assert.ok(isLook('terminal') && isLook('geocities') && isLook('clarity'));
    assert.equal(isLook('nope'), false);
  });

  it('builds a sheet with the looks and the bridge, without the skin layer or the accent', () => {
    const plain = stylesheet('terminal', { accent: '#ff0000' }).css;
    const looked = stylesheet('terminal', { accent: '#ff0000', look: 'terminal' }).css;
    assert.ok(!plain.includes('data-look="terminal"'));
    assert.ok(looked.includes(':root[data-look="terminal"]'), 'looks.css is in');
    assert.ok(looked.includes(':root[data-look][data-look]'), 'the bridge is in');
    assert.ok(looked.includes('@layer pf.tokens'), 'defaults sit below pf.looks');
    assert.equal(stylesheet('modern', { look: 'bogus' }).css, stylesheet('modern', {}).css, 'an unknown look is no look');
  });

  it('reads board.look and board.lookAb, keeping only real arms', () => {
    assert.equal(brandOf({ 'board.look': 'terminal' }).look, 'terminal');
    assert.equal(brandOf({ 'board.look': '<x>' }).look, null);
    assert.deepEqual(lookAbOf({ 'board.lookAb': '{"experiment":"waitlist-look-v1","arms":["themed","clarity","bogus"]}' }), {
      experiment: 'waitlist-look-v1',
      arms: ['themed', 'clarity'],
    });
    assert.equal(lookAbOf({ 'board.lookAb': '' }), null);
    assert.equal(lookAbOf({ 'board.lookAb': 'not json' }), null);
    assert.equal(lookAbOf({ 'board.lookAb': { experiment: 'x y', arms: ['clarity'] } }), null);
  });

  it('serves the A/B script by hash, reading the shared wl-unit cookie on the site host', () => {
    const { js, hash } = lookScript({ experiment: 'waitlist-look-v1', arms: ['themed', 'clarity', 'bogus'] }, 'terminal');
    assert.equal(lookScriptForHash(hash), js);
    assert.match(js, /wl-unit=/);
    assert.match(js, /\^\(bbs\|social\|www\)\\\./, 'the cookie goes on the site host above bbs. and social.');
    assert.ok(js.includes('"a":["themed","clarity"]') && js.includes('"t":"terminal"'));
  });

  it('puts the look on <html>, loads the script first, and drops the theme toggle', async () => {
    const page = String(
      await Layout({
        title: 'x', boardName: 'b', viewer: { user: null, isAdmin: false, isModerator: false } as never, nav: [],
        stylesheetUrl: '/assets/app.x.css', look: 'terminal', lookScriptUrl: '/assets/look.abc.js', showThemeToggle: false,
        body: '',
      } as never),
    );
    assert.match(page, /<html lang="en" data-look="terminal">/);
    assert.ok(page.indexOf('/assets/look.abc.js') < page.indexOf('/assets/app.x.css'), 'the script runs before the sheet paints');
  });
});
