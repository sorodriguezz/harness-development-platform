// Minimal semantic versioning for npm-style versions and ranges. It covers what version
// selection and compatibility checks need: comparison, prerelease handling and the common
// range operators. Unparseable input is reported, never guessed.

export interface SemVer {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

export function parseVersion(text: string): SemVer | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(text.trim());
  if (!match) return undefined;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : [],
  };
}

export function isPrerelease(version: string): boolean {
  return (parseVersion(version)?.prerelease.length ?? 0) > 0;
}

/** Negative when a < b, positive when a > b. Unparseable versions sort first. */
export function compareVersions(a: string, b: string): number {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) return left ? 1 : right ? -1 : a.localeCompare(b);
  for (const field of ['major', 'minor', 'patch'] as const) {
    if (left[field] !== right[field]) return left[field] - right[field];
  }
  // A release is greater than any of its prereleases.
  if (left.prerelease.length === 0 || right.prerelease.length === 0) {
    return right.prerelease.length - left.prerelease.length;
  }
  for (let index = 0; index < Math.max(left.prerelease.length, right.prerelease.length); index += 1) {
    const x = left.prerelease[index];
    const y = right.prerelease[index];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const numeric = /^\d+$/.test(x) && /^\d+$/.test(y);
    return numeric ? Number(x) - Number(y) : x.localeCompare(y);
  }
  return 0;
}

type Comparator = { operator: '<' | '<=' | '>' | '>=' | '='; version: string };

function partial(text: string): { major: number; minor?: number; patch?: number; rest: string } | undefined {
  const match = /^v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(.*)$/.exec(text);
  if (!match) return undefined;
  const number = (value: string | undefined) =>
    value === undefined || /[xX*]/.test(value) ? undefined : Number(value);
  const major = number(match[1]);
  if (major === undefined) return undefined;
  const minor = number(match[2]);
  const patch = minor === undefined ? undefined : number(match[3]);
  return {
    major,
    rest: match[4] ?? '',
    ...(minor === undefined ? {} : { minor }),
    ...(patch === undefined ? {} : { patch }),
  };
}

/** Expands one range term (`^1.2.3`, `~1.2`, `>=2`, `1.x`, `1.2.3`) into comparators. */
function comparatorsOf(term: string): Comparator[] | undefined {
  if (term === '' || term === '*' || /^[xX]$/.test(term)) return [];
  const match = /^(\^|~|>=|<=|>|<|=)?\s*(.+)$/.exec(term);
  if (!match?.[2]) return undefined;
  const operator = match[1] ?? '';
  const parts = partial(match[2]);
  if (!parts) return undefined;
  const { major, minor, patch } = parts;
  const full = `${major}.${minor ?? 0}.${patch ?? 0}${parts.rest}`;
  if (!parseVersion(full)) return undefined;
  const next = (kind: 'major' | 'minor' | 'patch') =>
    kind === 'major'
      ? `${major + 1}.0.0-0`
      : kind === 'minor'
        ? `${major}.${(minor ?? 0) + 1}.0-0`
        : `${major}.${minor ?? 0}.${(patch ?? 0) + 1}-0`;

  if (operator === '^') {
    // ^ keeps the left-most non-zero component fixed.
    const upper =
      major > 0 || minor === undefined
        ? next('major')
        : minor > 0 || patch === undefined
          ? next('minor')
          : next('patch');
    return [
      { operator: '>=', version: full },
      { operator: '<', version: upper },
    ];
  }
  if (operator === '~') {
    return [
      { operator: '>=', version: full },
      { operator: '<', version: minor === undefined ? next('major') : next('minor') },
    ];
  }
  if (operator === '' || operator === '=') {
    if (minor === undefined)
      return [
        { operator: '>=', version: full },
        { operator: '<', version: next('major') },
      ];
    if (patch === undefined)
      return [
        { operator: '>=', version: full },
        { operator: '<', version: next('minor') },
      ];
    return [{ operator: '=', version: full }];
  }
  return [{ operator: operator as Comparator['operator'], version: full }];
}

function test(version: string, comparator: Comparator): boolean {
  const order = compareVersions(version, comparator.version);
  switch (comparator.operator) {
    case '<':
      return order < 0;
    case '<=':
      return order <= 0;
    case '>':
      return order > 0;
    case '>=':
      return order >= 0;
    default:
      return order === 0;
  }
}

/**
 * Whether `version` satisfies an npm-style range. Returns `undefined` when the range cannot
 * be understood, so callers treat it as unknown instead of as a match.
 */
export function satisfies(version: string, range: string): boolean | undefined {
  if (!parseVersion(version)) return undefined;
  const alternatives = range.split('||').map((alternative) => alternative.trim());
  let understood = false;
  for (const alternative of alternatives) {
    const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(alternative);
    const terms = hyphen ? [`>=${hyphen[1]}`, `<=${hyphen[2]}`] : alternative.split(/\s+/).filter(Boolean);
    const comparators: Comparator[] = [];
    let valid = true;
    for (const term of terms.length ? terms : ['*']) {
      const expanded = comparatorsOf(term);
      if (!expanded) {
        valid = false;
        break;
      }
      comparators.push(...expanded);
    }
    if (!valid) continue;
    understood = true;
    // A prerelease only matches a range that names a prerelease of the same version line.
    const prerelease = isPrerelease(version);
    const allowed =
      !prerelease ||
      comparators.some(
        (c) => isPrerelease(c.version) && !c.version.endsWith('-0') && sameTuple(c.version, version),
      );
    if (allowed && comparators.every((comparator) => test(version, comparator))) return true;
  }
  return understood ? false : undefined;
}

function sameTuple(a: string, b: string): boolean {
  const left = parseVersion(a);
  const right = parseVersion(b);
  return (
    !!left &&
    !!right &&
    left.major === right.major &&
    left.minor === right.minor &&
    left.patch === right.patch
  );
}

export function changeKind(from: string, to: string): 'major' | 'minor' | 'patch' | 'none' | undefined {
  const a = parseVersion(from);
  const b = parseVersion(to);
  if (!a || !b) return undefined;
  if (a.major !== b.major) return 'major';
  if (a.minor !== b.minor) return 'minor';
  if (a.patch !== b.patch) return 'patch';
  return 'none';
}
