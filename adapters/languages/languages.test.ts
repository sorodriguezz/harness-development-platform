import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { TechnologyProvider } from '../../core/contracts/index.ts';
import { technologyProviderConformance } from '../../platform/plugin-sdk/index.ts';
import { GradleProvider, MavenProvider, NpmProvider } from './index.ts';

const JAVA_FIXTURE = fileURLToPath(new URL('../../fixtures/java-inventory', import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 'hdp-languages-'));
after(() => rmSync(scratch, { recursive: true, force: true }));

let counter = 0;
function project(files: Record<string, string>): string {
  counter += 1;
  const dir = join(scratch, `project-${counter}`);
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), content);
  }
  return dir;
}

const providers: TechnologyProvider[] = [new NpmProvider(), new MavenProvider(), new GradleProvider()];

describe('ecosystem adapters', () => {
  for (const provider of providers) {
    it(`${provider.id} passes the technology provider conformance suite`, () => {
      assert.deepEqual(
        technologyProviderConformance(provider).filter((result) => !result.passed),
        [],
      );
    });
  }
});

describe('Maven', () => {
  const maven = new MavenProvider();

  it('reads what a POM declares, and says versions are not resolved', () => {
    const inventory = maven.read(JAVA_FIXTURE);
    assert.equal(inventory?.name, 'com.example:inventory');
    assert.equal(inventory?.coverage, 'declared-only');
    assert.deepEqual(inventory?.packages, []);
    assert.deepEqual(inventory?.runtime, { java: '21' });
    assert.deepEqual(
      inventory?.declared.map((item) => [item.name, item.range, item.scope]),
      [
        // From a property of the same file.
        ['com.fasterxml.jackson.core:jackson-databind', '2.17.2', 'runtime'],
        // From dependencyManagement of the same file.
        ['org.junit.jupiter:junit-jupiter', '5.11.0', 'dev'],
        ['com.tngtech.archunit:archunit-junit5', '1.3.0', 'dev'],
      ],
    );
  });

  it('does not invent a version that a parent or an imported BOM decides', () => {
    const dir = project({
      'pom.xml': `<project>
  <parent><groupId>org.acme</groupId><artifactId>parent</artifactId><version>3.1.0</version></parent>
  <artifactId>service</artifactId>
  <dependencies>
    <dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-web</artifactId></dependency>
    <dependency><groupId>\${project.groupId}</groupId><artifactId>shared</artifactId><version>\${project.version}</version></dependency>
    <dependency><groupId>org.acme</groupId><artifactId>legacy</artifactId><version>\${legacy.version}</version></dependency>
    <!-- <dependency><groupId>commented</groupId><artifactId>out</artifactId><version>1</version></dependency> -->
  </dependencies>
</project>`,
    });
    const inventory = maven.read(dir);
    assert.equal(inventory?.name, 'org.acme:service');
    assert.deepEqual(
      inventory?.declared.map((item) => [item.name, item.range]),
      [
        ['org.springframework.boot:spring-boot-starter-web', '(managed)'],
        ['org.acme:shared', '3.1.0'],
        // A property this file does not define stays as written: it is not guessed.
        // biome-ignore lint/suspicious/noTemplateCurlyInString: a Maven property, verbatim
        ['org.acme:legacy', '${legacy.version}'],
      ],
    );
    assert.deepEqual(inventory?.runtime, {});
  });

  it('a POM it cannot parse is a problem, never an empty project', () => {
    for (const content of ['<project><dependencies>', 'not xml at all', '<settings></settings>']) {
      const inventory = maven.read(project({ 'pom.xml': content }));
      assert.deepEqual(inventory?.problems, ['pom.xml cannot be parsed'], content);
      assert.deepEqual(inventory?.declared, []);
    }
    assert.equal(maven.read(project({ 'package.json': '{}' })), undefined);
  });
});

describe('Gradle', () => {
  const gradle = new GradleProvider();
  const build = `plugins { id 'java' }
dependencies {
    implementation 'com.google.guava:guava:33.2.1-jre'
    api("org.slf4j:slf4j-api:2.0.13")
    testImplementation "org.junit.jupiter:junit-jupiter:5.11.0"
    implementation project(':shared')
    implementation libs.jackson
    // implementation 'commented:out:1.0'
}
`;

  it('reads dependencies written as coordinates and admits what it cannot see', () => {
    const inventory = gradle.read(project({ 'build.gradle': build }));
    assert.equal(inventory?.ecosystem, 'maven');
    assert.equal(inventory?.coverage, 'declared-only');
    assert.deepEqual(
      inventory?.declared.map((item) => [item.name, item.range, item.scope]),
      [
        ['com.google.guava:guava', '33.2.1-jre', 'runtime'],
        ['org.slf4j:slf4j-api', '2.0.13', 'runtime'],
        ['org.junit.jupiter:junit-jupiter', '5.11.0', 'dev'],
      ],
    );
  });

  it('with a lockfile it knows exact versions, direct and transitive', () => {
    const inventory = gradle.read(
      project({
        'build.gradle.kts': build,
        'gradle.lockfile': `# This is a Gradle generated file for dependency locking.
com.google.guava:guava:33.2.1-jre=compileClasspath,runtimeClasspath
com.google.guava:failureaccess:1.0.2=compileClasspath,runtimeClasspath
org.junit.jupiter:junit-jupiter:5.11.0=testCompileClasspath,testRuntimeClasspath
empty=annotationProcessor
`,
      }),
    );
    assert.equal(inventory?.coverage, 'resolved');
    assert.deepEqual(inventory?.sources, ['build.gradle.kts', 'gradle.lockfile']);
    assert.deepEqual(
      inventory?.packages.map((item) => [item.purl, item.relationship, item.scope]),
      [
        ['pkg:maven/com.google.guava/guava@33.2.1-jre', 'direct', 'runtime'],
        ['pkg:maven/com.google.guava/failureaccess@1.0.2', 'transitive', 'runtime'],
        ['pkg:maven/org.junit.jupiter/junit-jupiter@5.11.0', 'direct', 'dev'],
      ],
    );
  });
});

describe('npm', () => {
  it('keeps peer dependencies apart: they are expected from the consumer, not installed', () => {
    const inventory = new NpmProvider().read(
      project({
        'package.json': JSON.stringify({
          name: '@acme/widgets',
          dependencies: { zod: '^4.0.0' },
          devDependencies: { typescript: '~5.9.0' },
          peerDependencies: { react: '>=18' },
        }),
      }),
    );
    assert.equal(inventory?.name, '@acme/widgets');
    assert.equal(inventory?.coverage, 'declared-only');
    assert.deepEqual(
      inventory?.declared.map((item) => [item.name, item.scope]),
      [
        ['zod', 'runtime'],
        ['typescript', 'dev'],
        ['react', 'peer'],
      ],
    );
  });
});

describe('npm: setting a version without the package manager', () => {
  const DIST = {
    integrity: 'sha512-new',
    tarball: 'https://registry.npmjs.org/limiter/-/limiter-2.8.5.tgz',
  };
  const manifest = (range: string, field = 'dependencies') =>
    `${JSON.stringify({ name: 'app', [field]: { limiter: range, zod: '^4.0.0' } }, null, 2)}\n`;
  const lock = (extra: Record<string, unknown> = {}, range = '^2.8.4') =>
    `${JSON.stringify(
      {
        name: 'app',
        lockfileVersion: 3,
        packages: {
          '': { name: 'app', dependencies: { limiter: range, zod: '^4.0.0' } },
          'node_modules/limiter': {
            version: '2.8.4',
            resolved: 'https://registry.npmjs.org/limiter/-/limiter-2.8.4.tgz',
            integrity: 'sha512-old',
            ...extra,
          },
          'node_modules/zod': { version: '4.0.0', integrity: 'sha512-zod' },
        },
      },
      null,
      2,
    )}\n`;
  const read = (dir: string, file: string) => JSON.parse(readFileSync(join(dir, file), 'utf8'));
  const npm = new NpmProvider();

  it('moves the range and the locked entry together, and nothing else', () => {
    const dir = project({ 'package.json': manifest('^2.8.4'), 'package-lock.json': lock() });
    assert.deepEqual(npm.setVersion(dir, 'limiter', '2.8.5', DIST), {
      changed: ['package.json', 'package-lock.json'],
    });
    assert.deepEqual(read(dir, 'package.json').dependencies, { limiter: '^2.8.5', zod: '^4.0.0' });
    const locked = read(dir, 'package-lock.json').packages;
    assert.deepEqual(locked['node_modules/limiter'], {
      version: '2.8.5',
      resolved: DIST.tarball,
      integrity: DIST.integrity,
    });
    assert.equal(locked[''].dependencies.limiter, '^2.8.5');
    assert.deepEqual(locked['node_modules/zod'], { version: '4.0.0', integrity: 'sha512-zod' });
    // What it wrote is what the inventory then reads.
    const after = npm.read(dir);
    assert.equal(after?.packages.find((item) => item.name === 'limiter')?.version, '2.8.5');
  });

  it('keeps how the range was written and how the file was formatted', () => {
    const tilde = project({ 'package.json': manifest('~2.8.4', 'devDependencies') });
    assert.deepEqual(npm.setVersion(tilde, 'limiter', '2.8.5'), { changed: ['package.json'] });
    assert.equal(read(tilde, 'package.json').devDependencies.limiter, '~2.8.5');

    const tabs = project({
      'package.json': '{\n\t"name": "app",\n\t"dependencies": {\n\t\t"limiter": "2.8.4"\n\t}\n}',
    });
    npm.setVersion(tabs, 'limiter', '2.8.5');
    assert.equal(
      readFileSync(join(tabs, 'package.json'), 'utf8'),
      '{\n\t"name": "app",\n\t"dependencies": {\n\t\t"limiter": "2.8.5"\n\t}\n}',
    );
  });

  it('does not guess a resolution: what needs the package manager is reported and nothing is written', () => {
    const untouched = (
      files: Record<string, string>,
      metadata: Parameters<NpmProvider['setVersion']>[3],
      problem: RegExp,
    ) => {
      const dir = project(files);
      const result = npm.setVersion(dir, 'limiter', '2.8.5', metadata);
      assert.ok('problem' in result, JSON.stringify(result));
      assert.match(result.problem, problem);
      for (const [file, content] of Object.entries(files))
        assert.equal(readFileSync(join(dir, file), 'utf8'), content, file);
    };
    const files = { 'package.json': manifest('^2.8.4'), 'package-lock.json': lock() };
    // The registry did not state the integrity of the new version.
    untouched(files, {}, /states no integrity for limiter@2\.8\.5/);
    // The new version depends on something the locked one did not.
    untouched(
      files,
      { ...DIST, dependencies: { ms: '^2.0.0' } },
      /depends on something else than limiter@2\.8\.4/,
    );
    untouched(
      { 'package.json': manifest('^2.8.4'), 'package-lock.json': lock({ dependencies: { ms: '^2.0.0' } }) },
      DIST,
      /depends on something else/,
    );
    untouched(
      { 'package.json': manifest('^2.8.4'), 'pnpm-lock.yaml': 'lockfileVersion: 9\n' },
      DIST,
      /only be rewritten by pnpm/,
    );
    untouched(
      { 'package.json': manifest('^2.8.4'), 'yarn.lock': '# yarn\n' },
      DIST,
      /only be rewritten by yarn/,
    );
    untouched({ 'package.json': manifest('>=2 <3') }, DIST, /not a plain version or \^\/~ range/);
    untouched({ 'package.json': manifest('workspace:*') }, DIST, /not a plain version/);
    untouched(
      { 'package.json': manifest('^2.8.4'), 'package-lock.json': '{"lockfileVersion":1,"dependencies":{}}' },
      DIST,
      /lockfile version 1 is not edited/,
    );
    untouched(
      { 'package.json': JSON.stringify({ name: 'app', dependencies: { zod: '^4.0.0' } }) },
      DIST,
      /not a direct dependency/,
    );
    untouched({ 'package.json': '{ not json' }, DIST, /package\.json cannot be read/);
  });

  it('the same dependencies in another order are the same dependencies', () => {
    const dir = project({
      'package.json': manifest('^2.8.4'),
      'package-lock.json': lock({ dependencies: { b: '^1.0.0', a: '^2.0.0' } }),
    });
    const result = npm.setVersion(dir, 'limiter', '2.8.5', {
      ...DIST,
      dependencies: { a: '^2.0.0', b: '^1.0.0' },
    });
    assert.deepEqual(result, { changed: ['package.json', 'package-lock.json'] });
  });
});

describe('Maven: setting a version in the POM', () => {
  const pom = (body: string, properties = '') =>
    `<project>\n  <modelVersion>4.0.0</modelVersion>\n  <properties>${properties}</properties>\n  <dependencies>\n${body}\n  </dependencies>\n</project>\n`;
  const dependency = (group: string, artifact: string, version?: string) =>
    `    <dependency>\n      <groupId>${group}</groupId>\n      <artifactId>${artifact}</artifactId>${version ? `\n      <version>${version}</version>` : ''}\n    </dependency>`;
  const JACKSON = 'com.fasterxml.jackson.core:jackson-databind';
  // biome-ignore lint/suspicious/noTemplateCurlyInString: a Maven property reference, as written in a POM
  const PROPERTY = '${jackson.version}';
  const maven = new MavenProvider();
  const set = (source: string, name = JACKSON, version = '2.18.0') => {
    const dir = project({ 'pom.xml': source });
    return {
      result: maven.setVersion(dir, name, version),
      text: readFileSync(join(dir, 'pom.xml'), 'utf8'),
      source,
    };
  };

  it('rewrites the version of that dependency and leaves every other byte alone', () => {
    const source = pom(
      [
        dependency('com.fasterxml.jackson.core', 'jackson-core', '2.17.2'),
        dependency('com.fasterxml.jackson.core', 'jackson-databind', '2.17.2'),
        dependency('org.slf4j', 'slf4j-api', '2.0.13'),
      ].join('\n'),
    );
    const { result, text } = set(source);
    assert.deepEqual(result, { changed: ['pom.xml'] });
    assert.equal(
      text,
      source.replace(
        '<artifactId>jackson-databind</artifactId>\n      <version>2.17.2</version>',
        '<artifactId>jackson-databind</artifactId>\n      <version>2.18.0</version>',
      ),
    );
    assert.equal((text.match(/2\.17\.2/g) ?? []).length, 1);
  });

  it('changes a property only when that dependency is the only one using it', () => {
    const own = set(
      pom(
        dependency('com.fasterxml.jackson.core', 'jackson-databind', PROPERTY),
        '<jackson.version>2.17.2</jackson.version>',
      ),
    );
    assert.deepEqual(own.result, { changed: ['pom.xml'] });
    assert.match(own.text, /<jackson\.version>2\.18\.0<\/jackson\.version>/);
    assert.match(own.text, /<version>\$\{jackson\.version\}<\/version>/);

    const sharedProperty = set(
      pom(
        [
          dependency('com.fasterxml.jackson.core', 'jackson-core', PROPERTY),
          dependency('com.fasterxml.jackson.core', 'jackson-databind', PROPERTY),
        ].join('\n'),
        '<jackson.version>2.17.2</jackson.version>',
      ),
    );
    assert.ok('problem' in sharedProperty.result);
    assert.match(
      sharedProperty.result.problem,
      /which other declarations use too; changing it would move them as well/,
    );
    assert.equal(sharedProperty.text, sharedProperty.source);
  });

  it('does not invent a version a parent or a BOM decides, nor one it cannot find', () => {
    const managed = set(pom(dependency('com.fasterxml.jackson.core', 'jackson-databind')));
    assert.ok('problem' in managed.result);
    assert.match(managed.result.problem, /managed by a parent or an imported BOM/);
    assert.equal(managed.text, managed.source);

    const absent = set(pom(dependency('org.slf4j', 'slf4j-api', '2.0.13')));
    assert.ok('problem' in absent.result);
    assert.match(absent.result.problem, /is not declared in pom\.xml/);

    const undefinedProperty = set(
      pom(dependency('com.fasterxml.jackson.core', 'jackson-databind', PROPERTY)),
    );
    assert.ok('problem' in undefinedProperty.result);
    assert.match(undefinedProperty.result.problem, /is not defined in this pom\.xml/);

    assert.deepEqual(maven.setVersion(project({ 'README.md': '' }), JACKSON, '2.18.0'), {
      problem: 'pom.xml not found',
    });
    assert.deepEqual(set(pom(''), 'jackson-databind').result, {
      problem: 'jackson-databind is not group:artifact',
    });
  });

  it('already at that version: nothing changes and nothing is rewritten', () => {
    const same = set(pom(dependency('com.fasterxml.jackson.core', 'jackson-databind', '2.18.0')));
    assert.deepEqual(same.result, { changed: [] });
    assert.equal(same.text, same.source);
  });

  it('Gradle builds are not edited: the provider offers no such operation', () => {
    assert.equal((new GradleProvider() as TechnologyProvider).setVersion, undefined);
  });
});
