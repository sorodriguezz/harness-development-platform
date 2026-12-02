// Pack dependency resolver (spec §12.6). Deterministic and conservative: it never installs
// or picks a version on its own. A pack that cannot be satisfied is left out, with the reason,
// together with everything that depends on it.
import {
  ARCHITECTURE_VERSION,
  EXTENSION_API_VERSION,
  FOUNDATION_CAPABILITIES,
} from '../../core/contracts/index.ts';
import { satisfies } from '../../technology/index.ts';
import type { LoadedPack, PackProblem } from './loader.ts';

export interface PackRequest {
  id: string;
  /** Version range the workspace accepts. Any version when absent. */
  version?: string;
}

export interface PackResolution {
  /** Usable packs, dependencies first. */
  packs: LoadedPack[];
  problems: PackProblem[];
  /** Which pack provides each capability. */
  capabilities: Record<string, string>;
}

const accepts = (version: string, range: string) => satisfies(version, range) === true;

export function resolvePacks(
  requested: PackRequest[],
  available: LoadedPack[],
  options: { capabilities?: readonly string[] } = {},
): PackResolution {
  const problems: PackProblem[] = [];
  const problem = (pack: string, code: PackProblem['code'], message: string) =>
    problems.push({ pack, code, message });
  const byId = new Map(available.map((pack) => [pack.id, pack]));
  const selected = new Map<string, LoadedPack>();

  for (const request of requested) {
    const pack = byId.get(request.id);
    if (!pack) {
      problem(request.id, 'not-found', `pack ${request.id} is not installed`);
    } else if (selected.has(pack.id)) {
      problem(pack.id, 'conflict', `pack ${pack.id} is listed more than once`);
    } else if (request.version && !accepts(pack.version, request.version)) {
      problem(
        pack.id,
        'version-mismatch',
        `${pack.id} is ${pack.version}; the workspace asks for ${request.version}`,
      );
    } else if (!accepts(ARCHITECTURE_VERSION, pack.manifest.compatibility.architectureVersion)) {
      problem(
        pack.id,
        'incompatible',
        `${pack.id}@${pack.version} supports architecture ${pack.manifest.compatibility.architectureVersion}; this is ${ARCHITECTURE_VERSION}`,
      );
    } else if (!accepts(EXTENSION_API_VERSION, pack.manifest.compatibility.extensionApi)) {
      problem(
        pack.id,
        'incompatible',
        `${pack.id}@${pack.version} supports extension API ${pack.manifest.compatibility.extensionApi}; this is ${EXTENSION_API_VERSION}`,
      );
    } else selected.set(pack.id, pack);
  }

  // Remove packs until what is left is consistent: each removal can invalidate dependents.
  const drop = (id: string, code: PackProblem['code'], message: string) => {
    if (!selected.delete(id)) return;
    problem(id, code, message);
  };
  const foundation = new Set<string>([...FOUNDATION_CAPABILITIES, ...(options.capabilities ?? [])]);
  for (let changed = true; changed; ) {
    changed = false;
    const provided = new Map<string, string>();
    for (const pack of selected.values())
      for (const capability of pack.manifest.provides) provided.set(capability, pack.id);
    for (const pack of [...selected.values()]) {
      const before = selected.size;
      for (const [dependency, range] of Object.entries(pack.manifest.dependencies)) {
        const found = selected.get(dependency);
        if (!found)
          drop(
            pack.id,
            'missing-dependency',
            `${pack.id} needs pack ${dependency} (${range}), which is not installed or was rejected`,
          );
        else if (!accepts(found.version, range))
          drop(
            pack.id,
            'missing-dependency',
            `${pack.id} needs ${dependency} ${range}; ${found.version} is installed`,
          );
      }
      for (const capability of pack.manifest.requires) {
        if (!foundation.has(capability) && !provided.has(capability))
          drop(
            pack.id,
            'missing-capability',
            `${pack.id} requires capability "${capability}", which nothing installed provides`,
          );
      }
      for (const other of pack.manifest.conflicts) {
        if (selected.has(other))
          drop(pack.id, 'conflict', `${pack.id} cannot be installed together with ${other}`);
      }
      if (selected.size !== before) changed = true;
    }
  }

  // Order: dependencies first. What cannot be ordered is in a cycle.
  const ordered: LoadedPack[] = [];
  const state = new Map<string, 'visiting' | 'done'>();
  const cyclic = new Set<string>();
  const visit = (pack: LoadedPack, path: string[]) => {
    if (state.get(pack.id) === 'done') return;
    if (state.get(pack.id) === 'visiting') {
      for (const id of path.slice(path.indexOf(pack.id))) cyclic.add(id);
      return;
    }
    state.set(pack.id, 'visiting');
    for (const dependency of Object.keys(pack.manifest.dependencies).sort()) {
      const found = selected.get(dependency);
      if (found) visit(found, [...path, pack.id]);
    }
    state.set(pack.id, 'done');
    ordered.push(pack);
  };
  for (const pack of [...selected.values()].sort((a, b) => a.id.localeCompare(b.id))) visit(pack, []);
  for (const id of [...cyclic].sort())
    problem(id, 'cycle', `${id} is part of a dependency cycle: ${[...cyclic].sort().join(', ')}`);
  const packs = ordered.filter((pack) => !cyclic.has(pack.id));
  // A pack that depended on a cyclic one cannot be used either.
  const usable = new Set(packs.map((pack) => pack.id));
  const final = packs.filter((pack) => {
    const blocked = Object.keys(pack.manifest.dependencies).find((dependency) => !usable.has(dependency));
    if (blocked) {
      problem(
        pack.id,
        'blocked-by-dependency',
        `${pack.id} depends on ${blocked}, which could not be resolved`,
      );
      usable.delete(pack.id);
    }
    return !blocked;
  });

  const capabilities: Record<string, string> = {};
  for (const capability of [...foundation].sort()) capabilities[capability] = 'foundation';
  for (const pack of final)
    for (const capability of pack.manifest.provides) capabilities[capability] = pack.id;
  return { packs: final, problems, capabilities };
}

/** Whether a pack applies to a repository, from its activation rules. */
export function isActive(
  pack: LoadedPack,
  repository: { hasFile: (path: string) => boolean; extensions: ReadonlySet<string> },
): boolean {
  const rules = pack.manifest.activation.anyOf;
  if (rules.length === 0) return true;
  return rules.some((rule) => {
    if (rule.files?.some((file) => repository.hasFile(file))) return true;
    if (rule.language) {
      const analyzer = pack.analyzers.find((candidate) => candidate.id === rule.language);
      return !!analyzer?.extensions.some((extension) => repository.extensions.has(extension));
    }
    return false;
  });
}
