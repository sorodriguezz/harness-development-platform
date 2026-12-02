// Dependency gate used by verification: every dependency a candidate adds or changes must
// have a valid admission. It reads manifests and lockfiles, so it does not depend on having
// intercepted whatever command modified them.
import type { DependencyGate, Id, TechnologyProvider } from '../../core/contracts/index.ts';
import { diffInventories, isResolved, readInventory } from '../inventory/inventory.ts';
import type { AdmissionController } from './controller.ts';

export class AdmissionGate implements DependencyGate {
  readonly #controller: AdmissionController;
  readonly #providers: () => readonly TechnologyProvider[];

  constructor(controller: AdmissionController, providers: () => readonly TechnologyProvider[]) {
    this.#controller = controller;
    this.#providers = providers;
  }

  async evaluate(input: { workspaceId: Id; repositoryId: Id; baselineDir: string; candidateDir: string }) {
    const providers = this.#providers();
    const baseline = readInventory(input.baselineDir, providers);
    const candidate = readInventory(input.candidateDir, providers);
    const changes = diffInventories(baseline, candidate);
    const notAdmitted = [];
    for (const change of changes) {
      if (!isResolved(candidate, change.ecosystem)) {
        notAdmitted.push({
          change,
          reason: 'no lockfile: the exact version that would be installed is unknown',
        });
        continue;
      }
      const latest = this.#controller.latest(
        input.workspaceId,
        change.ecosystem,
        change.name,
        change.version,
      );
      if (!latest) notAdmitted.push({ change, reason: 'never evaluated by the admission controller' });
      else if (latest.decision.status !== 'admitted') {
        notAdmitted.push({
          change,
          reason: `${latest.decision.status}: ${latest.decision.reasons.join('; ')}`,
        });
      } else if (!latest.valid)
        notAdmitted.push({ change, reason: 'its admission expired; security evidence must be refreshed' });
    }
    return { changes, notAdmitted, unsupported: candidate.unsupported };
  }
}
