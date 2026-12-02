// Contract tests of the network adapters against responses captured from the real services
// (npm registry and OSV, 2026-12-01). The suite itself never touches the network.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { mapOsvResponse, OsvAdvisorySource } from '../security/index.ts';
import { mapPackument, NpmRegistrySource } from './npm.ts';

const fixture = (path: string) =>
  JSON.parse(readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8'));
const respond = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

describe('npm registry adapter', () => {
  it('maps a real registry document', () => {
    const metadata = mapPackument(fixture('./fixtures/npm-is-odd.json'));
    assert.deepEqual(
      [metadata.name, metadata.versions.length, metadata.distTags.latest],
      ['is-odd', 7, '3.0.1'],
    );
    const latest = metadata.versions.find((item) => item.version === '3.0.1');
    assert.deepEqual(
      [latest?.publishedAt, latest?.license, latest?.engines],
      ['2018-05-31T20:04:53.306Z', 'MIT', { node: '>=4' }],
    );
    assert.deepEqual(latest?.dependencies, { 'is-number': '^6.0.0' });
  });

  it('distinguishes "does not exist" from "could not be asked"', async () => {
    const urls: string[] = [];
    const source = (status: number, body: unknown) =>
      new NpmRegistrySource({
        fetch: (async (url: string) => {
          urls.push(url);
          return respond(status, body);
        }) as unknown as typeof fetch,
      });
    assert.equal(await source(404, { error: 'Not found' }).getPackage('npm', 'no-such-package'), undefined);
    await assert.rejects(source(503, {}).getPackage('npm', 'is-odd'), /registry answered 503/);
    await assert.rejects(source(200, { unexpected: true }).getPackage('npm', 'is-odd'));
    await source(404, {}).getPackage('npm', '@scope/name');
    assert.equal(urls.at(-1), 'https://registry.npmjs.org/@scope%2Fname');
  });

  it('is identified by its host and is public unless told otherwise', () => {
    assert.deepEqual(
      [new NpmRegistrySource().id, new NpmRegistrySource().public],
      ['registry.npmjs.org', true],
    );
    const mirror = new NpmRegistrySource({ baseUrl: 'https://npm.internal.example/', public: false });
    assert.deepEqual([mirror.id, mirror.public], ['npm.internal.example', false]);
  });
});

describe('OSV adapter', () => {
  it('maps a real response: ids, aliases, severity and fixed versions', () => {
    const advisories = mapOsvResponse(fixture('../security/fixtures/osv-lodash-4.17.15.json'));
    assert.deepEqual(
      advisories.map((advisory) => [advisory.id, advisory.severity, advisory.fixedIn]),
      [
        ['GHSA-29mw-wpgm-hmr9', 'medium', ['4.17.21']],
        ['GHSA-35jh-r3h4-6jhm', 'high', ['4.17.21']],
        ['GHSA-p6mc-m468-83gw', 'high', ['4.17.19', '4.17.20']],
      ],
    );
    assert.deepEqual(advisories[0]?.aliases, ['CVE-2020-28500']);
  });

  it('an empty answer means no known advisory; an unreadable one is an error', async () => {
    assert.deepEqual(mapOsvResponse({}), []);
    assert.throws(() => mapOsvResponse({ vulns: [{ summary: 'no id' }] }));
    const failing = new OsvAdvisorySource({
      fetch: (async () => respond(500, {})) as unknown as typeof fetch,
    });
    await assert.rejects(failing.getAdvisories('npm', 'lodash', '4.17.15'), /OSV answered 500/);
    await assert.rejects(
      new OsvAdvisorySource().getAdvisories('unknown-ecosystem', 'x', '1.0.0'),
      /ecosystem unknown/,
    );
  });

  it('follows pagination instead of stopping at the first page', async () => {
    const bodies: Record<string, unknown>[] = [];
    const pages = [{ vulns: [{ id: 'A' }], next_page_token: 'p2' }, { vulns: [{ id: 'B' }] }];
    const source = new OsvAdvisorySource({
      fetch: (async (_url: string, init: { body: string }) => {
        bodies.push(JSON.parse(init.body));
        return respond(200, pages[bodies.length - 1]);
      }) as unknown as typeof fetch,
    });
    assert.deepEqual(
      (await source.getAdvisories('npm', 'pkg', '1.0.0')).map((advisory) => advisory.id),
      ['A', 'B'],
    );
    assert.deepEqual(bodies[0], { package: { ecosystem: 'npm', name: 'pkg' }, version: '1.0.0' });
    assert.equal(bodies[1]?.page_token, 'p2');
  });
});
