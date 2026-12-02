import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildArguments, cliToolManifestSchema, resolveExecutable } from './index.ts';

describe('CLI tool arguments', () => {
  it('passes each input as one argument, whatever it contains', () => {
    assert.deepEqual(
      buildArguments(['get', '{{input.name}}', '--format={{ input.format }}'], {
        name: 'a b; rm -rf /',
        format: 'json',
      }),
      ['get', 'a b; rm -rf /', '--format=json'],
    );
    assert.deepEqual(buildArguments(['tag', '{{input.tags}}'], { tags: ['x', 'y'] }), ['tag', 'x', 'y']);
    assert.deepEqual(buildArguments(['show', '{{input.id}}', '{{input.filter}}'], { id: 7 }), ['show', '7']);
  });

  it('never lets a value become an option', () => {
    assert.throws(
      () => buildArguments(['get', '{{input.name}}'], { name: '--output=/etc/passwd' }),
      /would be read as an option/,
    );
    assert.throws(
      () => buildArguments(['get', '{{input.names}}'], { names: ['ok', '-x'] }),
      /would be read as an option/,
    );
    // Inside an option the value is its argument, not a new option.
    assert.deepEqual(buildArguments(['--name={{input.name}}'], { name: '--x' }), ['--name=--x']);
  });

  it('resolves an executable to an absolute path and its content digest', () => {
    const resolved = resolveExecutable('node', process.env.PATH);
    assert.match(resolved.path, /\/node$/);
    assert.match(resolved.digest, /^sha256:[0-9a-f]{64}$/);
    assert.throws(() => resolveExecutable('no-such-binary-hdp', '/usr/bin'), /was not found in PATH/);
  });

  it('refuses a manifest that asks for a shell and treats effects as external unless stated', () => {
    const base = { kind: 'Tool', metadata: { id: 'x.y' }, provider: { type: 'cli', executable: 'x' } };
    assert.equal(cliToolManifestSchema.safeParse({ ...base, execution: { shell: true } }).success, false);
    assert.equal(cliToolManifestSchema.parse(base).sideEffects, 'external');
  });
});
