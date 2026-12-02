import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { HdpError } from '../../core/contracts/index.ts';
import {
  applyOverlay,
  assertNoRejections,
  type ConfigLayer,
  effectivePolicy,
  type PolicyEntry,
  parseOverlay,
  parsePolicy,
  resolveConfiguration,
} from './index.ts';

const layer = (name: ConfigLayer['name'], document: Record<string, unknown>, source = `${name}.yaml`) => ({
  name,
  source,
  document,
});

describe('configuration layers', () => {
  it('a preference takes the last value, and the inspector says who decided it', () => {
    const resolved = resolveConfiguration([
      layer('pack', { skills: { maxActive: 2 } }, 'languages/java'),
      layer('system', { skills: { maxActive: 4 } }),
      layer('user', { skills: { maxActive: 5 } }),
    ]);
    assert.equal(resolved.loaded.config.skills.maxActive, 5);
    assert.deepEqual(resolved.rejected, []);
    const [explained] = resolved.explain('skills.maxActive');
    assert.equal(explained?.layer, 'user');
    assert.deepEqual(
      explained?.attempts.map((attempt) => [attempt.layer, attempt.value, attempt.accepted]),
      [
        ['pack', 2, true],
        ['system', 4, true],
        ['user', 5, true],
      ],
    );
    // What nobody set is the foundation's.
    assert.equal(resolved.explain('resources.enforcement')[0]?.layer, 'foundation');
  });

  it('anyone may tighten a control; a user, a session or a pack may not relax one', () => {
    const tightened = resolveConfiguration([
      layer('user', { tools: { maxCallsPerTask: 10 }, technology: { maturityDays: { stable: 30 } } }),
    ]);
    assert.deepEqual(tightened.rejected, []);
    assert.equal(tightened.loaded.config.tools.maxCallsPerTask, 10);

    // How checks are isolated is a control too: `auto` may end up as a plain process, so it
    // is weaker than a boundary asked for by name, and letting checks reach local ports is
    // weaker than not.
    const confined = resolveConfiguration([
      layer('user', { execution: { sandbox: { mode: 'os' } } }),
      layer('session', { execution: { sandbox: { mode: 'container', image: 'node:26' } } }),
    ]);
    assert.deepEqual(confined.rejected, []);
    assert.equal(confined.loaded.config.execution.sandbox.mode, 'container');
    const loosened = resolveConfiguration([
      layer('user', { execution: { sandbox: { mode: 'process', allowLoopback: true } } }),
    ]);
    assert.deepEqual(loosened.rejected.map((rejection) => rejection.path).sort(), [
      'execution.sandbox.allowLoopback',
      'execution.sandbox.mode',
    ]);
    assert.equal(loosened.loaded.config.execution.sandbox.mode, 'auto');

    for (const name of ['user', 'session', 'pack'] as const) {
      const resolved = resolveConfiguration([
        layer(name, {
          resources: { enforcement: 'monitored', budgets: { finalizationReservePercent: 0 } },
          technology: { mode: 'online' },
          tools: { codeMode: { limits: { maxToolCalls: 500 } } },
        }),
      ]);
      assert.deepEqual(
        resolved.rejected.map((rejection) => rejection.path).sort(),
        [
          'resources.budgets.finalizationReservePercent',
          'resources.enforcement',
          'technology.mode',
          'tools.codeMode.limits.maxToolCalls',
        ],
        name,
      );
      // Rejected means not applied: the foundation's values stand.
      assert.equal(resolved.loaded.config.resources.enforcement, 'strict');
      assert.equal(resolved.loaded.config.technology.mode, 'offline');
      assert.match(resolved.rejected[0]?.reason ?? '', /may tighten a control, not relax it/);
      assert.throws(
        () => assertNoRejections(resolved),
        (error: unknown) => error instanceof HdpError && error.code === 'invalid-config',
      );
    }
  });

  it('the system may relax what the foundation set, but not what the organization set', () => {
    const system = resolveConfiguration([layer('system', { technology: { mode: 'online' } })]);
    assert.deepEqual(system.rejected, []);
    assert.equal(system.loaded.config.technology.mode, 'online');

    const organization = resolveConfiguration([
      layer('organization', { tools: { maxCallsPerTask: 20 } }),
      layer('system', { tools: { maxCallsPerTask: 500 } }),
      layer('user', { tools: { maxCallsPerTask: 5 } }),
    ]);
    assert.equal(organization.loaded.config.tools.maxCallsPerTask, 5);
    assert.deepEqual(
      organization.rejected.map((rejection) => [rejection.layer, rejection.attempted, rejection.kept]),
      [['system', 500, 20]],
    );
    assert.match(organization.rejected[0]?.reason ?? '', /set by the organization layer, which prevails/);
    const [explained] = organization.explain('tools.maxCallsPerTask');
    assert.equal(explained?.control, 'max');
    assert.deepEqual(
      explained?.attempts.map((attempt) => [attempt.layer, attempt.accepted]),
      [
        ['organization', true],
        ['system', false],
        ['user', true],
      ],
    );
  });

  it('what a higher layer turned off stays off', () => {
    const resolved = resolveConfiguration([
      layer('organization', { tools: { codeMode: { enabled: false } } }),
      layer('user', { tools: { codeMode: { enabled: true } } }),
    ]);
    assert.equal(resolved.loaded.config.tools.codeMode.enabled, false);
    assert.deepEqual(
      resolved.rejected.map((rejection) => rejection.path),
      ['tools.codeMode.enabled'],
    );
  });

  it('raising a limit that a higher layer set is refused', () => {
    const resolved = resolveConfiguration([
      layer('organization', { resources: { quotas: { workspaceMaxTokens: 1_000 } } }),
      layer('user', { resources: { quotas: { workspaceMaxTokens: 5_000 } } }),
    ]);
    assert.equal(resolved.loaded.config.resources.quotas.workspaceMaxTokens, 1_000);
    assert.equal(resolved.rejected.length, 1);
  });

  it('how often a comparison is repeated can be asked for more, and not for less', () => {
    const resolved = resolveConfiguration([
      layer('organization', {
        metaHarness: { experiments: { repetitions: 3 } },
        skills: { optimization: { repetitions: 3 } },
      }),
      layer('system', { metaHarness: { experiments: { repetitions: 5 } } }),
      layer('user', {
        metaHarness: { experiments: { repetitions: 1 } },
        skills: { optimization: { repetitions: 1 } },
      }),
    ]);
    assert.equal(resolved.loaded.config.metaHarness.experiments.repetitions, 5);
    assert.equal(resolved.loaded.config.skills.optimization.repetitions, 3);
    assert.deepEqual(resolved.rejected.map((rejection) => rejection.path).sort(), [
      'metaHarness.experiments.repetitions',
      'skills.optimization.repetitions',
    ]);
    assert.equal(resolveConfiguration([]).loaded.config.metaHarness.experiments.repetitions, 1);
  });

  it('what a model is sent of what was remembered can be narrowed by a layer, and not widened', () => {
    const resolved = resolveConfiguration([
      layer('organization', { context: { memory: { maxClassification: 'internal' } } }),
      layer('system', { context: { memory: { maxClassification: 'public' } } }),
      layer('user', { context: { memory: { maxClassification: 'restricted', maxRecords: 1 } } }),
    ]);
    assert.deepEqual(resolved.loaded.config.context.memory, {
      maxRecords: 1,
      maxTokens: 600,
      maxClassification: 'public',
    });
    assert.deepEqual(
      resolved.rejected.map((rejection) => rejection.path),
      ['context.memory.maxClassification'],
    );
  });

  it('where packages may come from is narrowed by a layer, never widened or left open again', () => {
    const MIRROR = 'https://npm.corp.example';
    const PUBLIC = 'https://registry.npmjs.org';
    const registries = (layers: Parameters<typeof resolveConfiguration>[0]) => {
      const resolved = resolveConfiguration(layers);
      return [
        resolved.loaded.config.technology.policy.approvedRegistries,
        resolved.rejected.map((rejection) => `${rejection.layer}: ${rejection.reason}`),
      ];
    };
    const organization = layer('organization', {
      technology: { policy: { approvedRegistries: [MIRROR, PUBLIC] } },
    });
    // Nobody restricted it: the first list is a restriction, whoever sets it.
    assert.deepEqual(
      registries([layer('user', { technology: { policy: { approvedRegistries: [PUBLIC] } } })]),
      [[PUBLIC], []],
    );
    assert.deepEqual(
      registries([organization, layer('user', { technology: { policy: { approvedRegistries: [MIRROR] } } })]),
      [[MIRROR], []],
    );
    const [kept, added] = registries([
      organization,
      layer('user', { technology: { policy: { approvedRegistries: [MIRROR, 'https://evil.example'] } } }),
    ]);
    assert.deepEqual(kept, [MIRROR, PUBLIC]);
    assert.match(String(added), /user: it adds "https:\/\/evil\.example"/);
    const [still, emptied] = registries([
      organization,
      layer('session', { technology: { policy: { approvedRegistries: [] } } }),
    ]);
    assert.deepEqual(still, [MIRROR, PUBLIC]);
    assert.match(String(emptied), /session: it removes the list, which would allow everything/);
  });

  it('decisions that need a second person only accumulate, and start no later than was set', () => {
    const resolved = resolveConfiguration([
      layer('organization', {
        governance: { separationOfDuties: { decisions: ['delivery'], deliveryFromRisk: 'medium' } },
      }),
      layer('system', { governance: { separationOfDuties: { decisions: ['harness-promotion'] } } }),
      layer('user', {
        governance: { separationOfDuties: { decisions: [], deliveryFromRisk: 'critical' } },
      }),
    ]);
    assert.deepEqual(resolved.loaded.config.governance.separationOfDuties, {
      decisions: ['delivery', 'harness-promotion'],
      deliveryFromRisk: 'medium',
    });
    assert.deepEqual(
      resolved.rejected.map((rejection) => rejection.path),
      ['governance.separationOfDuties.deliveryFromRisk'],
    );
  });

  it('obligations accumulate: no layer can drop what another one added', () => {
    const resolved = resolveConfiguration([
      layer('organization', {
        governance: { protectedPaths: ['SECURITY.md'] },
        technology: { privateScopes: ['@corp'] },
        quality: {
          profiles: { professional: { requiredCapabilities: ['unit'], mutation: { minimumScore: 70 } } },
        },
      }),
      layer('system', {
        governance: { protectedPaths: ['migrations/**'] },
        quality: { profiles: { professional: { requiredCapabilities: ['architecture'] } } },
      }),
      layer('user', {
        governance: { protectedPaths: [] },
        technology: { privateScopes: [] },
        quality: { profiles: { professional: { requiredCapabilities: [], mutation: { minimumScore: 10 } } } },
      }),
    ]);
    const { config } = resolved.loaded;
    assert.deepEqual(config.governance.protectedPaths, ['SECURITY.md', 'migrations/**']);
    assert.deepEqual(config.technology.privateScopes, ['@corp']);
    assert.deepEqual(config.quality.profiles.professional?.requiredCapabilities, ['unit', 'architecture']);
    assert.equal(config.quality.profiles.professional?.mutation.minimumScore, 70);
    assert.deepEqual(
      resolved.rejected.map((rejection) => rejection.path),
      ['quality.profiles.professional.mutation.minimumScore'],
    );
  });

  it('the resolved hash names the effective configuration, not how it was written', () => {
    const a = resolveConfiguration([layer('system', { skills: { maxActive: 2 } })]);
    const b = resolveConfiguration([
      layer('pack', { skills: { maxActive: 9 } }),
      layer('user', { skills: { maxActive: 2 } }),
    ]);
    const c = resolveConfiguration([layer('system', { skills: { maxActive: 3 } })]);
    assert.equal(a.resolvedHash, b.resolvedHash);
    assert.notEqual(a.resolvedHash, resolveConfiguration([]).resolvedHash);
    // 3 is the default: setting it explicitly changes nothing.
    assert.equal(c.resolvedHash, resolveConfiguration([]).resolvedHash);
  });
});

describe('overlays', () => {
  const base = { quality: { mutation: { minimumScore: 60 } }, lint: { rules: ['a', 'b'] } };
  const overlay = (changes: unknown[]) =>
    parseOverlay(
      {
        apiVersion: 'hdp.io/v1',
        kind: 'HarnessOverlay',
        metadata: { id: 'stricter' },
        target: { pack: 'languages/java', version: '^1.0.0' },
        changes,
      },
      'overlay.yaml',
    );
  const conflict = (text: RegExp) => (error: unknown) =>
    error instanceof HdpError &&
    error.code === 'conflict' &&
    text.test(((error.details.issues as string[]) ?? []).join(' '));

  it('applies explicit, ordered changes to a copy of the base', () => {
    const result = applyOverlay(
      base,
      overlay([
        { operation: 'test', path: '/quality/mutation/minimumScore', value: 60 },
        { operation: 'replace', path: '/quality/mutation/minimumScore', value: 80 },
        { operation: 'add', path: '/lint/rules/-', value: 'c' },
        { operation: 'add', path: '/lint/strict', value: true },
        { operation: 'remove', path: '/lint/rules/0' },
      ]),
    );
    assert.deepEqual(result, {
      quality: { mutation: { minimumScore: 80 } },
      lint: { rules: ['b', 'c'], strict: true },
    });
    assert.deepEqual(base.lint.rules, ['a', 'b']);
  });

  it('fails as a whole when the base is not what it was written for', () => {
    assert.throws(
      () =>
        applyOverlay(
          base,
          overlay([
            { operation: 'replace', path: '/lint/rules/0', value: 'z' },
            { operation: 'test', path: '/quality/mutation/minimumScore', value: 50 },
          ]),
        ),
      conflict(/the base holds 60, not the expected value/),
    );
    assert.throws(
      () =>
        applyOverlay(base, overlay([{ operation: 'replace', path: '/quality/coverage/minimum', value: 1 }])),
      conflict(/does not exist/),
    );
    assert.throws(
      () => applyOverlay(base, overlay([{ operation: 'remove', path: '/lint/missing' }])),
      conflict(/nothing at that path/),
    );
    assert.throws(
      () => applyOverlay(base, overlay([{ operation: 'add', path: '/lint/rules', value: [] }])),
      conflict(/already exists; use replace/),
    );
    assert.deepEqual(base, { quality: { mutation: { minimumScore: 60 } }, lint: { rules: ['a', 'b'] } });
  });

  it('must name its target, the versions it was written for and at least one change', () => {
    const invalid = (error: unknown) => error instanceof HdpError && error.code === 'invalid-config';
    assert.throws(() => overlay([]), invalid);
    assert.throws(() => overlay([{ operation: 'merge', path: '/x', value: 1 }]), invalid);
    assert.throws(() => overlay([{ operation: 'add', path: 'quality.x', value: 1 }]), invalid);
    assert.throws(
      () =>
        parseOverlay(
          {
            apiVersion: 'hdp.io/v1',
            kind: 'HarnessOverlay',
            metadata: { id: 'x' },
            changes: [{ operation: 'remove', path: '/x' }],
          },
          'o',
        ),
      invalid,
    );
  });
});

describe('policies', () => {
  const policy = (id: string, rules: Record<string, unknown>, scope: Record<string, unknown> = {}) =>
    parsePolicy(
      { apiVersion: 'hdp.io/v1', kind: 'Policy', metadata: { id, version: '1.0.0' }, scope, rules },
      id,
    );
  const entries: PolicyEntry[] = [
    {
      policy: policy('security', { protectedPaths: ['SECURITY.md'], requiredCapabilities: ['unit'] }),
      origin: 'workspace',
    },
    {
      policy: policy(
        'java-quality',
        { requiredCapabilities: ['architecture'], mutationMinimumScore: 70 },
        { languages: ['java'] },
      ),
      origin: 'pack:languages/java',
    },
    {
      policy: policy(
        'payments',
        { protectedPaths: ['ledger/**'], mutationMinimumScore: 85 },
        { repositories: ['payments'] },
      ),
      origin: 'workspace',
    },
  ];

  it('every applicable policy is kept and the strictest value of each rule applies', () => {
    const payments = effectivePolicy(entries, { repositoryId: 'payments', languages: new Set(['java']) });
    assert.deepEqual(payments.protectedPaths, ['SECURITY.md', 'ledger/**']);
    assert.deepEqual(payments.requiredCapabilities, ['architecture', 'unit']);
    assert.equal(payments.mutationMinimumScore, 85);
    assert.deepEqual(payments.sources, ['java-quality@1.0.0', 'payments@1.0.0', 'security@1.0.0']);
  });

  it('a policy applies only inside its scope', () => {
    const web = effectivePolicy(entries, { repositoryId: 'web', languages: new Set(['typescript']) });
    assert.deepEqual(web.protectedPaths, ['SECURITY.md']);
    assert.deepEqual(web.requiredCapabilities, ['unit']);
    assert.equal(web.mutationMinimumScore, undefined);
  });

  it('has no way to express an exemption', () => {
    const invalid = (error: unknown) => error instanceof HdpError && error.code === 'invalid-config';
    assert.throws(() => policy('weaker', { allow: ['SECURITY.md'] }), invalid);
    assert.throws(() => policy('weaker', { requiredCapabilities: [], exempt: true }), invalid);
    assert.throws(() => policy('weaker', { mutationMinimumScore: -1 }), invalid);
  });
});
