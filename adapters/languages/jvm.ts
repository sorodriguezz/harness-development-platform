// JVM ecosystem readers (`technology.provider`): Maven `pom.xml` and Gradle build files.
// They read what a project declares. Maven has no lockfile, so exact transitive versions are
// unknown and the coverage says so; Gradle is resolved only when dependency locking is on.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  DeclaredDependency,
  EcosystemInventory,
  TechnologyIdentity,
  TechnologyProvider,
  VersionEdit,
} from '../../core/contracts/index.ts';

interface XmlNode {
  name: string;
  children: XmlNode[];
  text: string;
}

/** Minimal element tree of an XML document. Attributes are ignored. Undefined if malformed. */
export function parseXml(source: string): XmlNode | undefined {
  const text = source
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\?[\s\S]*?\?>/g, '')
    .replace(/<!DOCTYPE[^>]*>/gi, '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_match, inner: string) =>
      inner.replace(/&/g, '&amp;').replace(/</g, '&lt;'),
    );
  const root: XmlNode = { name: '', children: [], text: '' };
  const stack: XmlNode[] = [root];
  const tag = /<(\/?)([A-Za-z_][\w.:-]*)([^<>]*?)(\/?)>/g;
  let cursor = 0;
  for (let match = tag.exec(text); match; match = tag.exec(text)) {
    const top = stack.at(-1) as XmlNode;
    top.text += text.slice(cursor, match.index);
    cursor = match.index + match[0].length;
    const [, closing, name, , selfClosing] = match;
    if (closing) {
      if (stack.length < 2 || top.name !== name) return undefined;
      stack.pop();
    } else {
      const node: XmlNode = { name: name as string, children: [], text: '' };
      top.children.push(node);
      if (!selfClosing) stack.push(node);
    }
  }
  if (stack.length !== 1 || root.children.length !== 1) return undefined;
  return root.children[0];
}

const child = (node: XmlNode | undefined, name: string) =>
  node?.children.find((candidate) => candidate.name === name);
const textOf = (node: XmlNode | undefined, name: string) => {
  const value = child(node, name)?.text.trim();
  return value ? value.replace(/&lt;/g, '<').replace(/&amp;/g, '&') : undefined;
};

function mavenPurl(name: string, version: string): string {
  return `pkg:maven/${name.replace(':', '/')}@${version}`;
}

export class MavenProvider implements TechnologyProvider {
  readonly id = 'maven';
  readonly ecosystem = 'maven';
  readonly manifests = ['pom.xml'];

  read(dir: string): EcosystemInventory | undefined {
    const path = join(dir, 'pom.xml');
    if (!existsSync(path)) return undefined;
    const base: EcosystemInventory = {
      ecosystem: 'maven',
      packages: [],
      declared: [],
      runtime: {},
      sources: ['pom.xml'],
      coverage: 'declared-only',
    };
    let project: XmlNode | undefined;
    try {
      project = parseXml(readFileSync(path, 'utf8'));
    } catch {
      project = undefined;
    }
    if (project?.name !== 'project') return { ...base, problems: ['pom.xml cannot be parsed'] };

    const parent = child(project, 'parent');
    const groupId = textOf(project, 'groupId') ?? textOf(parent, 'groupId');
    const artifactId = textOf(project, 'artifactId');
    const version = textOf(project, 'version') ?? textOf(parent, 'version');
    const properties = new Map<string, string>();
    for (const property of child(project, 'properties')?.children ?? [])
      properties.set(property.name, property.text.trim());
    if (version) properties.set('project.version', version);
    if (groupId) properties.set('project.groupId', groupId);
    // A property whose value is not in this file (inherited, or from a profile) stays as written.
    const resolve = (value: string | undefined) =>
      value?.replace(/\$\{([^}]+)\}/g, (whole, key: string) => properties.get(key) ?? whole);

    const managed = new Map<string, string>();
    for (const entry of child(child(project, 'dependencyManagement'), 'dependencies')?.children ?? []) {
      const key = `${resolve(textOf(entry, 'groupId'))}:${resolve(textOf(entry, 'artifactId'))}`;
      const managedVersion = resolve(textOf(entry, 'version'));
      if (managedVersion) managed.set(key, managedVersion);
    }
    const declared: DeclaredDependency[] = [];
    for (const entry of child(project, 'dependencies')?.children ?? []) {
      const group = resolve(textOf(entry, 'groupId'));
      const artifact = resolve(textOf(entry, 'artifactId'));
      if (entry.name !== 'dependency' || !group || !artifact) continue;
      const name = `${group}:${artifact}`;
      declared.push({
        ecosystem: 'maven',
        name,
        // No version here and none managed in this file: a parent or an imported BOM decides it.
        range: resolve(textOf(entry, 'version')) ?? managed.get(name) ?? '(managed)',
        scope: textOf(entry, 'scope') === 'test' ? 'dev' : 'runtime',
      });
    }
    const java =
      properties.get('maven.compiler.release') ??
      properties.get('java.version') ??
      properties.get('maven.compiler.target');
    return {
      ...base,
      ...(groupId && artifactId ? { name: `${groupId}:${artifactId}` } : {}),
      declared,
      runtime: java && /^\d+(\.\d+)*$/.test(java) ? { java } : {},
    };
  }

  /**
   * Moves a dependency declared in this `pom.xml` to an exact version, by editing the text
   * of the file. A version given through a property is changed in the property only when
   * nothing else uses it; a version that a parent or a BOM manages is not something this
   * file decides, and is reported.
   */
  setVersion(dir: string, name: string, version: string): VersionEdit {
    const path = join(dir, 'pom.xml');
    if (!existsSync(path)) return { problem: 'pom.xml not found' };
    const source = readFileSync(path, 'utf8');
    const [group, artifact] = name.split(':');
    if (!group || !artifact) return { problem: `${name} is not group:artifact` };
    const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const block = new RegExp(
      `<dependency>(?:(?!</dependency>)[\\s\\S])*?<groupId>\\s*${literal(group)}\\s*</groupId>(?:(?!</dependency>)[\\s\\S])*?<artifactId>\\s*${literal(artifact)}\\s*</artifactId>(?:(?!</dependency>)[\\s\\S])*?</dependency>`,
      'g',
    );
    const blocks = [...source.matchAll(block)];
    if (blocks.length === 0) return { problem: `${name} is not declared in pom.xml` };
    const versions = blocks
      .map((match) => /<version>\s*([^<]+?)\s*<\/version>/.exec(match[0])?.[1])
      .filter((value): value is string => value !== undefined);
    if (versions.length === 0)
      return {
        problem: `the version of ${name} is managed by a parent or an imported BOM, not by this pom.xml`,
      };
    if (new Set(versions).size > 1)
      return { problem: `${name} is declared with different versions in pom.xml` };
    const declared = versions[0] as string;
    const property = /^\$\{([^}]+)\}$/.exec(declared)?.[1];
    let result: string;
    if (property) {
      const uses = source.split(`\${${property}}`).length - 1;
      if (uses !== versions.length)
        return {
          problem: `the version of ${name} comes from \${${property}}, which other declarations use too; changing it would move them as well`,
        };
      const definition = new RegExp(`(<${literal(property)}>)\\s*[^<]*?\\s*(</${literal(property)}>)`);
      if (!definition.test(source)) return { problem: `\${${property}} is not defined in this pom.xml` };
      result = source.replace(
        definition,
        (_whole, open: string, close: string) => `${open}${version}${close}`,
      );
    } else {
      result = source.replace(block, (whole) =>
        whole.replace(
          /(<version>)\s*[^<]+?\s*(<\/version>)/,
          (_match, open: string, close: string) => `${open}${version}${close}`,
        ),
      );
    }
    if (result === source) return { changed: [] };
    writeFileSync(path, result);
    return { changed: ['pom.xml'] };
  }
}

const GRADLE_DEPENDENCY =
  /^\s*(?<configuration>[A-Za-z]+)\s*\(?\s*(?:platform\s*\(\s*)?['"](?<group>[^'":\s]+):(?<artifact>[^'":\s]+)(?::(?<version>[^'"\s]+))?['"]/;
const GRADLE_CONFIGURATIONS =
  /^(api|implementation|compileOnly|compileOnlyApi|runtimeOnly|annotationProcessor|kapt|test[A-Z]\w*|androidTest[A-Z]\w*)$/;

export class GradleProvider implements TechnologyProvider {
  readonly id = 'gradle';
  readonly ecosystem = 'maven';
  readonly manifests = ['build.gradle', 'build.gradle.kts', 'gradle.lockfile'];

  read(dir: string): EcosystemInventory | undefined {
    const buildFile = ['build.gradle', 'build.gradle.kts'].find((file) => existsSync(join(dir, file)));
    if (!buildFile) return undefined;
    const sources = [buildFile];
    const declared: DeclaredDependency[] = [];
    // Only dependencies written as a `group:artifact:version` string are recognised. Version
    // catalogs, variables and plugins that add dependencies are not: the coverage stays partial.
    for (const line of readFileSync(join(dir, buildFile), 'utf8').split('\n')) {
      const groups = GRADLE_DEPENDENCY.exec(line)?.groups;
      if (!groups?.configuration || !GRADLE_CONFIGURATIONS.test(groups.configuration)) continue;
      declared.push({
        ecosystem: 'maven',
        name: `${groups.group}:${groups.artifact}`,
        range: groups.version ?? '(managed)',
        scope: /^(test|androidTest)/.test(groups.configuration) ? 'dev' : 'runtime',
      });
    }
    const packages: TechnologyIdentity[] = [];
    const lockPath = join(dir, 'gradle.lockfile');
    const locked = existsSync(lockPath);
    if (locked) {
      sources.push('gradle.lockfile');
      const direct = new Map(declared.map((item) => [item.name, item.scope]));
      for (const line of readFileSync(lockPath, 'utf8').split('\n')) {
        const match = /^([^#=:\s]+):([^=:\s]+):([^=\s]+)=(.*)$/.exec(line.trim());
        if (!match) continue;
        const name = `${match[1]}:${match[2]}`;
        const onlyTests = (match[4] ?? '')
          .split(',')
          .every((configuration) => /^test/i.test(configuration.trim()));
        packages.push({
          ecosystem: 'maven',
          namespace: match[1] as string,
          name,
          version: match[3] as string,
          purl: mavenPurl(name, match[3] as string),
          relationship: direct.has(name) ? 'direct' : 'transitive',
          scope: onlyTests ? 'dev' : 'runtime',
        });
      }
    }
    return {
      ecosystem: 'maven',
      packages,
      declared,
      runtime: {},
      sources,
      coverage: locked ? 'resolved' : 'declared-only',
    };
  }
}
