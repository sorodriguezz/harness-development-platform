import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parse } from 'yaml';
import { digestOfValue, HdpError } from '../../core/contracts/index.ts';
import { openDatabase } from '../../core/state/index.ts';
import { InMemoryArtifacts } from '../../tests/support/artifacts.ts';
import { FixedClock } from '../../tests/support/technology.ts';
import { mergePatch } from '../experiments/index.ts';
import { HarnessVersionStore, harnessContent, harnessDigest, patchHarnessText } from './index.ts';

const TEXT = [
  '# The harness of the shop.',
  'packs: [typescript]',
  'skills:',
  '  maxActive: 3 # three at most',
  '  optimization:',
  '    minTokenSaving: 0.1',
  'context:',
  '  mapTokens: 400',
  '',
].join('\n');

describe('writing a candidate into harness.yaml', () => {
  it('changes only what the candidate changes, and keeps comments and order', () => {
    const after = patchHarnessText(TEXT, { skills: { maxActive: 0 } });
    assert.equal(after, TEXT.replace('maxActive: 3', 'maxActive: 0'));
  });

  it('keeps a comment that closes the file where it was', () => {
    const tight = `${TEXT}# end\n# of the file\n`;
    assert.equal(
      patchHarnessText(tight, { skills: { maxActive: 0 } }),
      tight.replace('maxActive: 3', 'maxActive: 0'),
    );
    const spaced = `${TEXT}\n# end\n`;
    assert.equal(
      patchHarnessText(spaced, { skills: { maxActive: 0 } }),
      spaced.replace('maxActive: 3', 'maxActive: 0'),
    );
  });

  it('gives the same content as merging the patch into the content', () => {
    for (const patch of [
      { skills: { maxActive: 0 } },
      { context: { mapTokens: null } },
      { context: null, packs: [] },
      { execution: { runtime: { maxRepairs: 0 } } },
      { skills: { optimization: null, extra: { deep: { list: [1, 2] } } } },
      { tools: {} },
    ] as Record<string, unknown>[]) {
      const after = patchHarnessText(TEXT, patch);
      assert.equal(
        digestOfValue(parse(after)),
        digestOfValue(mergePatch(harnessContent(TEXT), patch)),
        JSON.stringify(patch),
      );
    }
  });

  it('starts a file when there is none, or an empty one', () => {
    for (const before of [undefined, '', '# only a comment\n']) {
      const after = patchHarnessText(before, { context: { mapTokens: 0 } });
      assert.deepEqual(parse(after), { context: { mapTokens: 0 } });
    }
    assert.deepEqual(harnessContent(undefined), {});
    assert.deepEqual(harnessContent('# nothing\n'), {});
  });

  it('refuses a file that is not a mapping or cannot be read', () => {
    assert.throws(
      () => harnessContent('- a\n- b\n'),
      (error: HdpError) => error.code === 'invalid-config',
    );
    assert.throws(() => patchHarnessText('skills: [unclosed\n', { a: 1 }), HdpError);
  });
});

describe('versions of harness.yaml', () => {
  const setup = () =>
    new HarnessVersionStore({
      db: openDatabase(':memory:'),
      clock: new FixedClock(),
      artifacts: new InMemoryArtifacts(),
    });

  it('keeps every text exactly, once, and tells "no file" from an empty one', () => {
    const store = setup();
    const none = store.register('shop', undefined, {
      status: 'replaced',
      origin: 'installed',
      createdBy: 'user:ana',
    });
    const first = store.register('shop', TEXT, {
      status: 'active',
      origin: 'experiment',
      experimentId: 'EXP-0001',
      resultId: 'EXR-0001',
      createdBy: 'user:ana',
    });
    assert.deepEqual([none.id, first.id], ['HCV-0001', 'HCV-0002']);
    assert.equal(store.content(none), undefined);
    assert.equal(store.content(first), TEXT);
    assert.notEqual(harnessDigest(undefined), harnessDigest(''));
    // The same text again is the version already on record.
    const again = store.register('shop', TEXT, {
      status: 'replaced',
      origin: 'installed',
      createdBy: 'user:bo',
    });
    assert.deepEqual(again, first);
    assert.equal(store.list('shop').length, 2);
    assert.equal(store.findByDigest('shop', harnessDigest(TEXT))?.id, 'HCV-0002');
    assert.equal(store.findByDigest('other', harnessDigest(TEXT)), undefined);
  });

  it('records what a version replaced and why it was withdrawn', () => {
    const store = setup();
    const before = store.register('shop', 'a: 1\n', {
      status: 'replaced',
      origin: 'installed',
      createdBy: 'user:ana',
    });
    const after = store.register('shop', 'a: 2\n', {
      status: 'active',
      origin: 'experiment',
      createdBy: 'user:ana',
    });
    const linked = store.update('shop', after.id, { replaces: before.id });
    assert.equal(linked.replaces, before.id);
    const withdrawn = store.update('shop', after.id, {
      status: 'rolled-back',
      statusReason: 'rolled back: slower',
    });
    assert.deepEqual(
      [withdrawn.status, withdrawn.statusReason, withdrawn.replaces],
      ['rolled-back', 'rolled back: slower', before.id],
    );
    // An empty reason clears it.
    assert.equal(
      store.update('shop', after.id, { status: 'active', statusReason: '' }).statusReason,
      undefined,
    );
    assert.throws(
      () => store.get('shop', 'HCV-0099'),
      (error: HdpError) => error.code === 'not-found',
    );
  });
});
