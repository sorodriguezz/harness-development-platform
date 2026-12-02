// npm ecosystem reader (`technology.provider`): package.json, package-lock.json and
// pnpm-lock.yaml, plus the Node version a project pins. It reads files; it runs nothing.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseAllDocuments } from 'yaml';
import type {
  DeclaredDependency,
  EcosystemInventory,
  TechnologyIdentity,
  TechnologyProvider,
  VersionEdit,
} from '../../core/contracts/index.ts';

function purlOf(ecosystem: string, name: string, version: string): string {
  const [scope, bare] = name.startsWith('@') ? name.split('/', 2) : [undefined, name];
  const path = scope ? `${encodeURIComponent(scope)}/${bare}` : name;
  return `pkg:${ecosystem}/${path}@${version}`;
}

function identity(
  name: string,
  version: string,
  direct: boolean,
  dev: boolean,
  extra: { integrity?: string; resolved?: string; installScript?: boolean },
): TechnologyIdentity {
  let registry: string | undefined;
  try {
    registry = extra.resolved ? new URL(extra.resolved).host : undefined;
  } catch {
    registry = undefined;
  }
  return {
    ecosystem: 'npm',
    name,
    version,
    purl: purlOf('npm', name, version),
    relationship: direct ? 'direct' : 'transitive',
    scope: dev ? 'dev' : 'runtime',
    ...(name.startsWith('@') ? { namespace: name.split('/')[0] as string } : {}),
    ...(extra.integrity ? { integrityHash: extra.integrity } : {}),
    ...(registry ? { registry } : {}),
    ...(extra.installScript ? { installScript: true } : {}),
  };
}

/** `v22`, `22.3` or `22.3.1` as a full version; anything else (a range, an alias) is not one. */
function exactVersion(text: string): string | undefined {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(text.trim());
  return match ? `${match[1]}.${match[2] ?? 0}.${match[3] ?? 0}` : undefined;
}

/**
 * Recent pnpm versions write several YAML documents into one lockfile (one for the package
 * manager itself, one for the project). The project document is the one whose root importer
 * declares dependencies.
 */
function readPnpmLock(path: string): Record<string, unknown> | undefined {
  try {
    const documents = parseAllDocuments(readFileSync(path, 'utf8')).map(
      (document) => document.toJS() as Record<string, unknown> | null,
    );
    const usable = documents.filter(
      (document): document is Record<string, unknown> => !!document && typeof document === 'object',
    );
    const declaresDependencies = (document: Record<string, unknown>) => {
      const root = (document.importers as Record<string, Record<string, unknown>> | undefined)?.['.'];
      return !!root && ('dependencies' in root || 'devDependencies' in root);
    };
    return usable.findLast(declaresDependencies) ?? usable.at(-1);
  } catch {
    return undefined;
  }
}

function readJson(path: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

export class NpmProvider implements TechnologyProvider {
  readonly id = 'npm';
  readonly ecosystem = 'npm';
  readonly manifests = ['package.json', 'package-lock.json', 'pnpm-lock.yaml'];

  read(dir: string): EcosystemInventory | undefined {
    const sources: string[] = [];
    const packages: TechnologyIdentity[] = [];
    const declared: DeclaredDependency[] = [];
    const runtime: Record<string, string> = {};
    const manifest = readJson(join(dir, 'package.json'));
    const runtimeDeps = (manifest?.dependencies ?? {}) as Record<string, string>;
    const devDeps = (manifest?.devDependencies ?? {}) as Record<string, string>;
    if (manifest) {
      sources.push('package.json');
      for (const [name, range] of Object.entries(runtimeDeps))
        declared.push({ ecosystem: 'npm', name, range, scope: 'runtime' });
      for (const [name, range] of Object.entries(devDeps))
        declared.push({ ecosystem: 'npm', name, range, scope: 'dev' });
      for (const [name, range] of Object.entries((manifest.peerDependencies ?? {}) as Record<string, string>))
        declared.push({ ecosystem: 'npm', name, range, scope: 'peer' });
    }
    // The runtime is a concrete version, not a range: it comes from a version file, or from
    // `engines.node` only when that names one exact version.
    for (const file of ['.nvmrc', '.node-version']) {
      const version = existsSync(join(dir, file))
        ? exactVersion(readFileSync(join(dir, file), 'utf8'))
        : undefined;
      if (version) {
        runtime.node = version;
        sources.push(file);
        break;
      }
    }
    if (!runtime.node) {
      const engines = exactVersion(
        String((manifest?.engines as Record<string, string> | undefined)?.node ?? ''),
      );
      if (engines) runtime.node = engines;
    }
    const directNames = new Set([...Object.keys(runtimeDeps), ...Object.keys(devDeps)]);

    const npmLock = readJson(join(dir, 'package-lock.json'));
    const pnpmLockPath = join(dir, 'pnpm-lock.yaml');
    let coverage: 'resolved' | 'declared-only' | 'none' = manifest ? 'declared-only' : 'none';

    if (npmLock?.packages && typeof npmLock.packages === 'object') {
      sources.push('package-lock.json');
      coverage = 'resolved';
      for (const [path, entry] of Object.entries(
        npmLock.packages as Record<string, Record<string, unknown>>,
      )) {
        if (path === '' || typeof entry.version !== 'string' || entry.link === true) continue;
        const name = path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length);
        const topLevel = path === `node_modules/${name}`;
        packages.push(
          identity(name, entry.version, topLevel && directNames.has(name), entry.dev === true, {
            ...(typeof entry.integrity === 'string' ? { integrity: entry.integrity } : {}),
            ...(typeof entry.resolved === 'string' ? { resolved: entry.resolved } : {}),
            ...(entry.hasInstallScript === true ? { installScript: true } : {}),
          }),
        );
      }
    } else if (existsSync(pnpmLockPath)) {
      const lock = readPnpmLock(pnpmLockPath);
      if (lock?.packages && typeof lock.packages === 'object') {
        sources.push('pnpm-lock.yaml');
        coverage = 'resolved';
        const importer = (lock.importers as Record<string, Record<string, unknown>> | undefined)?.['.'] ?? {};
        const direct = new Map<string, boolean>();
        for (const [field, dev] of [
          ['dependencies', false],
          ['devDependencies', true],
          ['optionalDependencies', false],
        ] as const) {
          for (const [name, value] of Object.entries(
            (importer[field] ?? {}) as Record<string, { version?: string }>,
          )) {
            const version = String(value?.version ?? '').split('(')[0];
            if (version) direct.set(`${name}@${version}`, dev);
          }
        }
        for (const [key, entry] of Object.entries(lock.packages as Record<string, Record<string, unknown>>)) {
          const clean = key.replace(/^\//, '').split('(')[0] as string;
          const at = clean.lastIndexOf('@');
          if (at <= 0) continue;
          const name = clean.slice(0, at);
          const version = clean.slice(at + 1);
          const integrity = (entry.resolution as { integrity?: string } | undefined)?.integrity;
          packages.push(
            identity(
              name,
              version,
              direct.has(`${name}@${version}`),
              direct.get(`${name}@${version}`) === true,
              {
                ...(integrity ? { integrity } : {}),
              },
            ),
          );
        }
      }
    }

    if (!manifest && coverage === 'none') return undefined;
    const name = typeof manifest?.name === 'string' ? manifest.name : undefined;
    return {
      ecosystem: 'npm',
      ...(name ? { name } : {}),
      packages,
      declared,
      runtime,
      sources,
      coverage: coverage === 'resolved' ? 'resolved' : 'declared-only',
    };
  }

  /**
   * Moves a direct dependency to an exact version by editing `package.json` and, when it can
   * be done without resolving anything, `package-lock.json`. That is the case when the new
   * version depends on exactly what the locked one does and the registry states its
   * integrity. Anything else needs the package manager, and is reported instead of guessed.
   */
  setVersion(
    dir: string,
    name: string,
    version: string,
    metadata: { integrity?: string; tarball?: string; dependencies?: Record<string, string> } = {},
  ): VersionEdit {
    const manifestPath = join(dir, 'package.json');
    const manifestText = existsSync(manifestPath) ? readFileSync(manifestPath, 'utf8') : undefined;
    const manifest = manifestText ? readJson(manifestPath) : undefined;
    if (!manifest || !manifestText) return { problem: 'package.json cannot be read' };
    const field = (['dependencies', 'devDependencies'] as const).find(
      (candidate) => name in ((manifest[candidate] ?? {}) as Record<string, string>),
    );
    if (!field) return { problem: `${name} is not a direct dependency in package.json` };
    const declared = (manifest[field] as Record<string, string>)[name] as string;
    const operator = /^(\^|~|)\d+\.\d+\.\d+$/.exec(declared.trim());
    if (!operator)
      return { problem: `${name} is declared as "${declared}", which is not a plain version or ^/~ range` };
    const range = `${operator[1]}${version}`;
    if (existsSync(join(dir, 'pnpm-lock.yaml')))
      return { problem: 'pnpm-lock.yaml can only be rewritten by pnpm' };
    if (existsSync(join(dir, 'yarn.lock'))) return { problem: 'yarn.lock can only be rewritten by yarn' };

    const lockPath = join(dir, 'package-lock.json');
    const lockText = existsSync(lockPath) ? readFileSync(lockPath, 'utf8') : undefined;
    const lock = lockText ? readJson(lockPath) : undefined;
    if (lockText && !lock) return { problem: 'package-lock.json cannot be read' };
    const changed = ['package.json'];
    if (lock) {
      const packages = lock.packages as Record<string, Record<string, unknown>> | undefined;
      const entry = packages?.[`node_modules/${name}`];
      const root = packages?.[''];
      if (!packages || !entry || !root)
        return { problem: 'package-lock.json has no entry for it (lockfile version 1 is not edited)' };
      if (!metadata.integrity || !metadata.tarball)
        return {
          problem: `the registry states no integrity for ${name}@${version}; the lockfile needs a real resolution`,
        };
      const sorted = (value: unknown) =>
        JSON.stringify(Object.entries((value ?? {}) as Record<string, string>).sort());
      if (sorted(entry.dependencies) !== sorted(metadata.dependencies))
        return {
          problem: `${name}@${version} depends on something else than ${name}@${String(entry.version)}; the lockfile needs the package manager`,
        };
      entry.version = version;
      entry.resolved = metadata.tarball;
      entry.integrity = metadata.integrity;
      const rootField = (root[field] ?? {}) as Record<string, string>;
      if (name in rootField) rootField[name] = range;
      // Lockfile version 2 keeps a second copy of the tree for old clients.
      const legacy = (lock.dependencies as Record<string, Record<string, unknown>> | undefined)?.[name];
      if (legacy) {
        legacy.version = version;
        legacy.resolved = metadata.tarball;
        legacy.integrity = metadata.integrity;
      }
      writeFileSync(lockPath, serializeLike(lockText as string, lock));
      changed.push('package-lock.json');
    }
    (manifest[field] as Record<string, string>)[name] = range;
    writeFileSync(manifestPath, serializeLike(manifestText, manifest));
    return { changed };
  }
}

/** JSON written the way the file was: same indentation, same final newline. */
function serializeLike(original: string, value: unknown): string {
  const indent = /^\{\r?\n([ \t]+)"/.exec(original)?.[1] ?? '  ';
  return `${JSON.stringify(value, null, indent)}${original.endsWith('\n') ? '\n' : ''}`;
}
