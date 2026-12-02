// Install guard (spec §15.6). Inside a governed process sandbox, package managers are replaced
// by wrappers that refuse to install or fetch packages: new dependencies go through the
// admission controller. The wrappers are a convenience that gives a clear message; they are
// not the enforcement. Enforcement is the dependency gate of verification, which reads the
// manifests, and the container sandbox, which has no network.
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Subcommands that install or fetch packages, per tool. `*`: every invocation. */
const BLOCKED: Record<string, string[]> = {
  npm: ['install', 'i', 'add', 'ci', 'update', 'upgrade', 'up', 'exec', 'x', 'install-test', 'it'],
  pnpm: ['install', 'i', 'add', 'update', 'up', 'upgrade', 'dlx', 'import'],
  yarn: ['', 'install', 'add', 'up', 'upgrade', 'dlx'],
  npx: ['*'],
  pip: ['install', 'download'],
  pip3: ['install', 'download'],
  cargo: ['add', 'install', 'update'],
  go: ['get', 'install'],
};

function wrapper(tool: string, blocked: string[]): string {
  const patterns = blocked.includes('*') ? '*' : blocked.map((sub) => (sub === '' ? "''" : sub)).join('|');
  return `#!/bin/sh
# HDP install guard for ${tool}. Generated; do not edit.
sub=""
for arg in "$@"; do
  case "$arg" in
    -*) ;;
    *) sub="$arg"; break ;;
  esac
done
case "$sub" in
  ${patterns})
    echo "hdp install guard: '${tool} $sub' is blocked in this governed environment." >&2
    echo "A new dependency must be admitted first: hdp deps evaluate <ecosystem>:<name>@<version>" >&2
    exit 126 ;;
esac
PATH="$HDP_GUARD_REAL_PATH" exec ${tool} "$@"
`;
}

/** Writes the wrappers into `dir` and returns the environment that activates them. */
export function installGuard(dir: string, realPath: string): Record<string, string> {
  mkdirSync(dir, { recursive: true });
  for (const [tool, blocked] of Object.entries(BLOCKED)) {
    const path = join(dir, tool);
    writeFileSync(path, wrapper(tool, blocked));
    chmodSync(path, 0o755);
  }
  return { PATH: `${dir}:${realPath}`, HDP_GUARD_REAL_PATH: realPath };
}
