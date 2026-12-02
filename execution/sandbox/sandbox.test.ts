import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { cleanup, tempDir } from '../../tests/support/workspace.ts';
import { ContainerSandbox } from './container.ts';
import { ProcessSandbox } from './process.ts';

const dirs: string[] = [];
const temp = () => {
  const dir = tempDir('hdp-sandbox-');
  dirs.push(dir);
  return dir;
};
after(() => cleanup(...dirs));

describe('ProcessSandbox', () => {
  const sandbox = new ProcessSandbox({
    PATH: process.env.PATH,
    SECRET_TOKEN: 'do-not-leak',
    ANTHROPIC_API_KEY: 'sk-x',
  });

  it('reports exit codes and output', async () => {
    const ok = await sandbox.run({ command: 'echo out; echo err >&2', cwd: temp(), timeoutMs: 5_000 });
    assert.deepEqual(
      [ok.exitCode, ok.stdout.trim(), ok.stderr.trim(), ok.isolation],
      [0, 'out', 'err', 'process'],
    );
    const failed = await sandbox.run({ command: 'exit 3', cwd: temp(), timeoutMs: 5_000 });
    assert.deepEqual([failed.exitCode, failed.startFailure], [3, undefined]);
  });

  it('does not expose host secrets and gives the command its own HOME', async () => {
    const result = await sandbox.run({
      command: 'echo "token=[$SECRET_TOKEN] key=[$ANTHROPIC_API_KEY] extra=[$EXTRA] home=$HOME"',
      cwd: temp(),
      env: { EXTRA: 'declared' },
      timeoutMs: 5_000,
    });
    assert.match(result.stdout, /token=\[\] key=\[\] extra=\[declared\]/);
    assert.doesNotMatch(result.stdout, new RegExp(`home=${process.env.HOME}\\b`));
  });

  it('runs in the given directory', async () => {
    const dir = temp();
    writeFileSync(join(dir, 'marker.txt'), 'x');
    const result = await sandbox.run({ command: 'ls', cwd: dir, timeoutMs: 5_000 });
    assert.equal(result.stdout.trim(), 'marker.txt');
  });

  it('distinguishes a tool that cannot start from a check that failed', async () => {
    const missing = await sandbox.run({
      command: 'definitely-not-a-real-tool --version',
      cwd: temp(),
      timeoutMs: 5_000,
    });
    assert.equal(missing.exitCode, 127);
    assert.match(missing.startFailure ?? '', /could not be started/);
  });

  it('kills the whole process group on timeout', async () => {
    const dir = temp();
    const result = await sandbox.run({
      command: '(sleep 30; touch survived.txt) & sleep 30',
      cwd: dir,
      timeoutMs: 300,
    });
    assert.deepEqual([result.timedOut, result.exitCode], [true, null]);
    assert.ok(result.durationMs < 5_000);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(existsSync(join(dir, 'survived.txt')), false);
  });

  it('caps captured output and says so', async () => {
    const result = await sandbox.run({
      command: 'yes x | head -c 100000',
      cwd: temp(),
      timeoutMs: 5_000,
      maxOutputBytes: 1_000,
    });
    assert.deepEqual([result.stdout.length, result.truncated], [1_000, true]);
  });
});

// Uses an image that is already on this machine. HDP never pulls one; if none is present the
// container sandbox must report itself unavailable, which is the behaviour tested below.
const IMAGE = process.env.HDP_TEST_SANDBOX_IMAGE ?? 'redis:7.4-alpine';
const container = new ContainerSandbox({ image: IMAGE });
const { ok: containerAvailable, detail } = await container.available();

describe('ContainerSandbox', () => {
  it('reports itself unavailable instead of running without isolation', async () => {
    const missing = new ContainerSandbox({ image: 'hdp-nonexistent-image:0' });
    assert.equal((await missing.available()).ok, false);
    const result = await missing.run({ command: 'echo hi', cwd: temp(), timeoutMs: 5_000 });
    assert.equal(result.exitCode, null);
    assert.match(result.startFailure ?? '', /not present locally|not reachable/);
    assert.equal(result.stdout, '');
  });

  it('runs the command with the candidate mounted', {
    skip: containerAvailable ? false : detail,
  }, async () => {
    const dir = temp();
    writeFileSync(join(dir, 'input.txt'), 'candidate');
    const result = await container.run({
      command: 'cat input.txt; echo written > output.txt',
      cwd: dir,
      timeoutMs: 30_000,
    });
    assert.deepEqual([result.exitCode, result.stdout, result.isolation], [0, 'candidate', 'container']);
    assert.equal(existsSync(join(dir, 'output.txt')), true);
  });

  it('has no network, a read-only root and no host environment', {
    skip: containerAvailable ? false : detail,
  }, async () => {
    const result = await container.run({
      command:
        'ls /sys/class/net; touch /escape 2>&1 || echo root-read-only; echo "home=$HOME path-secret=[$SECRET]"; id -u',
      cwd: temp(),
      timeoutMs: 30_000,
    });
    const lines = result.stdout.trim().split('\n');
    assert.equal(lines[0], 'lo', 'only the loopback interface may exist');
    assert.ok(result.stdout.includes('root-read-only'));
    assert.ok(result.stdout.includes('home=/tmp path-secret=[]'));
    assert.notEqual(lines.at(-1), '0', 'must not run as root');
  });

  it('kills the container on timeout', { skip: containerAvailable ? false : detail }, async () => {
    const result = await container.run({ command: 'sleep 60', cwd: temp(), timeoutMs: 1_500 });
    assert.equal(result.timedOut, true);
    assert.ok(result.durationMs < 20_000);
  });
});
