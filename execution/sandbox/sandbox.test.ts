import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { cleanup, tempDir } from '../../tests/support/workspace.ts';
import { ContainerSandbox } from './container.ts';
import { ProcessSandbox } from './process.ts';
import { SeatbeltSandbox, seatbeltAvailable, seatbeltProfile, toolchainRoots } from './seatbelt.ts';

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

describe('the profile the operating system is given', () => {
  it('denies everything, then allows the copy, what is named, and nothing of the network', () => {
    const profile = seatbeltProfile({ writable: ['/work/copy'], readable: ['/opt/tool "x"'] });
    assert.match(profile, /^\(version 1\)\n\(deny default\)\n/);
    assert.match(profile, /\(allow file-write\* \(subpath "\/work\/copy"\)/);
    // What is readable is the copy and what was named; a quote in a path does not end the string.
    assert.match(
      profile,
      /\(allow file-read\* \(subpath "\/opt\/tool \\"x\\""\) \(subpath "\/work\/copy"\)\)/,
    );
    assert.match(profile, /\(deny file-read\* [^\n]*\(subpath "\/private\/tmp"\)\)/);
    assert.doesNotMatch(profile, /network/);
    assert.doesNotMatch(profile, /securityd|SecurityServer/);
    const loopback = seatbeltProfile({ writable: ['/w'], readable: [], allowLoopback: true });
    assert.match(loopback, /\(allow network-outbound \(remote ip "localhost:\*"\)\)/);
    assert.doesNotMatch(loopback, /\(allow network\*\)|remote ip "\*/);
  });

  it('takes each directory of the PATH and the libraries next to a bin, never what is above them', () => {
    assert.deepEqual(toolchainRoots('/home/ana/.nvm/v26/bin:/home/ana/tools::relative/bin'), [
      '/home/ana/.nvm/v26/bin',
      '/home/ana/.nvm/v26/lib',
      '/home/ana/.nvm/v26/libexec',
      '/home/ana/tools',
    ]);
    // `~/bin` does not open the home, nor `/bin` the whole disk.
    assert.ok(!toolchainRoots('/home/ana/bin:/bin').some((root) => root === '/home/ana' || root === '/'));
    assert.deepEqual(toolchainRoots(undefined), []);
  });
});

const seatbelt = await seatbeltAvailable();

describe('SeatbeltSandbox', { skip: seatbelt.ok ? false : seatbelt.detail }, () => {
  const sandbox = new SeatbeltSandbox({ PATH: process.env.PATH, SECRET_TOKEN: 'do-not-leak' });
  const run = (command: string, cwd = temp(), extra: Partial<Parameters<typeof sandbox.run>[0]> = {}) =>
    sandbox.run({ command, cwd, timeoutMs: 20_000, ...extra });

  it('runs a command in the copy, with a clean environment, and says how it was isolated', async () => {
    const dir = temp();
    writeFileSync(join(dir, 'input.txt'), 'candidate');
    const result = await run('cat input.txt; echo written > output.txt; echo "[$SECRET_TOKEN]" >&2', dir);
    assert.deepEqual(
      [result.exitCode, result.stdout, result.stderr.trim(), result.isolation],
      [0, 'candidate', '[]', 'os-sandbox'],
    );
    assert.equal(readFileSync(join(dir, 'output.txt'), 'utf8'), 'written\n');
    assert.equal((await run('exit 3')).exitCode, 3);
    // The toolchain on the PATH is usable, and so is a home of its own.
    const node = await run('node -e "console.log(1 + 1)" && echo x > "$HOME/scratch" && cat "$HOME/scratch"');
    assert.deepEqual([node.exitCode, node.stdout], [0, '2\nx\n']);
  });

  it('runs a test suite of the copy: the runtime finds no manifest above it and goes on', async () => {
    const dir = temp();
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module' }));
    writeFileSync(join(dir, 'sum.ts'), 'export const sum = (a: number, b: number): number => a + b;\n');
    writeFileSync(
      join(dir, 'sum.test.ts'),
      "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { sum } from './sum.ts';\ntest('sums', () => assert.equal(sum(1, 2), 3));\n",
    );
    const result = await run('node --test', dir);
    assert.equal(result.exitCode, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /pass 1/);
  });

  it('cannot write outside the copy', async () => {
    const elsewhere = temp();
    const result = await run(
      `echo x > ${join(elsewhere, 'planted')}; echo x > ${join(homedir(), '.hdp-planted')}`,
    );
    assert.match(result.stderr, /Operation not permitted/);
    assert.equal(existsSync(join(elsewhere, 'planted')), false);
    assert.equal(existsSync(join(homedir(), '.hdp-planted')), false);
  });

  it('cannot read the home of the user or the temporary files of other programs', async () => {
    const elsewhere = temp();
    writeFileSync(join(elsewhere, 'credentials'), 'hunter2-hunter2');
    const result = await run(`cat ${join(elsewhere, 'credentials')}; ls ${homedir()}`);
    assert.notEqual(result.exitCode, 0);
    assert.equal(result.stdout, '');
    assert.equal((result.stderr.match(/Operation not permitted/g) ?? []).length, 2);
  });

  it('reads what the caller names: what the copy links to, and paths of an approved environment', async () => {
    const dir = temp();
    const dependencies = temp();
    mkdirSync(join(dependencies, 'pkg'));
    writeFileSync(join(dependencies, 'pkg', 'index.js'), 'module.exports = 42;');
    symlinkSync(dependencies, join(dir, 'deps'));
    const denied = await run('cat deps/pkg/index.js', dir);
    assert.notEqual(denied.exitCode, 0);
    const linked = await run('cat deps/pkg/index.js', dir, { readable: [dependencies] });
    assert.deepEqual([linked.exitCode, linked.stdout], [0, 'module.exports = 42;']);
    // Reading it is not being able to change it.
    const tampered = await run('echo x > deps/pkg/index.js', dir, { readable: [dependencies] });
    assert.notEqual(tampered.exitCode, 0);
    assert.equal(readFileSync(join(dependencies, 'pkg', 'index.js'), 'utf8'), 'module.exports = 42;');
    const named = await run('cat "$FIXTURES/pkg/index.js"', temp(), { env: { FIXTURES: dependencies } });
    assert.deepEqual([named.exitCode, named.stdout], [0, 'module.exports = 42;']);
  });

  it('has no network, not even to this machine, unless loopback is allowed', async () => {
    const server = createServer((socket) => socket.end('hello')).listen(0, '127.0.0.1');
    await new Promise((done) => server.once('listening', done));
    const { port } = server.address() as { port: number };
    const connect = `node -e "require('net').connect(${port}, '127.0.0.1').on('data', (d) => console.log(String(d))).on('error', (e) => { console.log(e.code); process.exitCode = 7; })"`;
    try {
      const blocked = await run(connect);
      assert.deepEqual([blocked.exitCode, blocked.stdout.trim()], [7, 'EPERM']);
      const open = new SeatbeltSandbox({ PATH: process.env.PATH }, { allowLoopback: true });
      const reached = await open.run({ command: connect, cwd: temp(), timeoutMs: 20_000 });
      assert.deepEqual([reached.exitCode, reached.stdout.trim()], [0, 'hello']);
    } finally {
      server.close();
    }
  });

  it('kills the whole process group on timeout and refuses package installs', async () => {
    const result = await sandbox.run({ command: 'sleep 30 & sleep 30', cwd: temp(), timeoutMs: 300 });
    assert.equal(result.timedOut, true);
    assert.ok(result.durationMs < 5_000);
    const install = await run('npm install left-pad');
    assert.equal(install.exitCode, 126);
    assert.match(install.stderr, /hdp install guard/);
  });
});
