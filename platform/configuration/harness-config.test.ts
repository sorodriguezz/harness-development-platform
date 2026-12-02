import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { HdpError } from '../../core/contracts/index.ts';
import { parseHarnessConfig, runProvider, tierLimits } from './harness-config.ts';

describe('harness configuration', () => {
  it('the provider that runs tasks is the one named for runs, or the default one', () => {
    const parse = (raw: unknown) => parseHarnessConfig(raw).config;
    assert.equal(runProvider(parse({})), 'native-governed');
    assert.equal(runProvider(parse({ agents: { default: 'claude-code' } })), 'claude-code');
    const both = parse({ agents: { default: 'claude-code', runs: 'codex-agent' } });
    assert.deepEqual([both.agents.default, runProvider(both)], ['claude-code', 'codex-agent']);
  });

  it('defaults to strict enforcement, the deterministic provider and the tier table of spec §13.3', () => {
    const { config, notImplemented } = parseHarnessConfig({});
    assert.equal(config.resources.enforcement, 'strict');
    assert.equal(config.agents.default, 'native-governed');
    assert.deepEqual(config.agents.governance.monitoredConsent, []);
    assert.equal(config.resources.budgets.finalizationReservePercent, 15);
    assert.equal(config.tasks.classification.modelAssist, false);
    assert.deepEqual(tierLimits(config, 0), { initialTokens: 0, maxTokens: 0, maxModelCalls: 0 });
    assert.deepEqual(tierLimits(config, 1), { initialTokens: 5_000, maxTokens: 15_000, maxModelCalls: 3 });
    assert.deepEqual(tierLimits(config, 2), { initialTokens: 15_000, maxTokens: 60_000, maxModelCalls: 8 });
    assert.deepEqual(tierLimits(config, 3), { initialTokens: 50_000, maxTokens: 180_000, maxModelCalls: 15 });
    assert.deepEqual(tierLimits(config, 4), {
      initialTokens: 150_000,
      maxTokens: 500_000,
      maxModelCalls: 30,
    });
    assert.deepEqual(tierLimits(config, 5), {
      initialTokens: 300_000,
      maxTokens: 1_200_000,
      maxModelCalls: 50,
    });
    assert.deepEqual(notImplemented, []);
  });

  it('merges partial overrides with defaults', () => {
    const { config } = parseHarnessConfig({
      tasks: { tiers: { T2: { maxTokens: 30_000 } } },
      agents: { governance: { monitoredConsent: ['claude-code'] } },
    });
    assert.deepEqual(tierLimits(config, 2), { initialTokens: 15_000, maxTokens: 30_000, maxModelCalls: 8 });
    assert.deepEqual(config.agents.governance.monitoredConsent, ['claude-code']);
    assert.equal(config.agents.governance.rejectUnobservableAgents, true);
  });

  it('accepts a full v9.0 manifest but reports the sections it does not implement', () => {
    const { notImplemented } = parseHarnessConfig({
      apiVersion: 'hdp.io/v1',
      kind: 'Harness',
      metadata: { name: 'x' },
      context: { strategy: 'minimum-viable-context' },
      skills: { loading: 'progressive' },
      metaHarness: { enabled: true },
    });
    // The section exists since MVP 12; a key of it that nothing reads is still reported.
    assert.deepEqual(notImplemented, ['context.strategy', 'metaHarness.enabled', 'skills.loading']);
    // Only what the file contains is reported: defaults filled in by HDP are not.
    assert.deepEqual(
      parseHarnessConfig({ execution: { sandbox: { mode: 'process' }, scheduling: {} } }).notImplemented,
      ['execution.scheduling'],
    );
  });

  it('a key further down that nothing reads is reported too, however plausible it looks', () => {
    const { config, notImplemented } = parseHarnessConfig({
      skills: {
        optimization: {
          provider: 'reflective',
          schedule: 'nightly',
          trainingBudget: { maxTokens: 1_000, maxCostUsd: 5 },
          dataset: { seed: 'x', stratifyBy: 'repository' },
        },
      },
      context: { memory: { maxRecords: 2, embeddings: true } },
    });
    assert.deepEqual(notImplemented, [
      'context.memory.embeddings',
      'skills.optimization.dataset.stratifyBy',
      'skills.optimization.schedule',
      'skills.optimization.trainingBudget.maxCostUsd',
    ]);
    // What is read keeps its effect.
    assert.equal(config.skills.optimization.trainingBudget.maxTokens, 1_000);
  });

  it('container sandbox mode needs an image', () => {
    assert.throws(() => parseHarnessConfig({ execution: { sandbox: { mode: 'container' } } }), HdpError);
    const { config } = parseHarnessConfig({
      execution: { sandbox: { mode: 'container', image: 'node:26' } },
    });
    assert.deepEqual(
      [config.execution.sandbox.mode, config.execution.sandbox.image],
      ['container', 'node:26'],
    );
    // By default, the strongest isolation the machine can run; a boundary can be asked for by name.
    const defaults = parseHarnessConfig({}).config.execution.sandbox;
    assert.deepEqual([defaults.mode, defaults.allowLoopback, defaults.readable], ['auto', false, []]);
    const os = parseHarnessConfig({
      execution: { sandbox: { mode: 'os', allowLoopback: true, readable: ['~/.m2'] } },
    }).config.execution.sandbox;
    assert.deepEqual([os.mode, os.allowLoopback, os.readable], ['os', true, ['~/.m2']]);
    assert.throws(() => parseHarnessConfig({ execution: { sandbox: { mode: 'vm' } } }), HdpError);
  });

  it('rejects invalid values with the path of each problem', () => {
    assert.throws(
      () =>
        parseHarnessConfig({
          resources: { enforcement: 'relaxed' },
          tasks: { tiers: { T1: { initialTokens: 9, maxTokens: 1 } } },
        }),
      (error: unknown) => {
        assert.ok(error instanceof HdpError && error.code === 'invalid-config');
        const issues = (error.details.issues as string[]).join('\n');
        assert.match(issues, /resources\.enforcement/);
        assert.match(issues, /tasks\.tiers\.T1/);
        return true;
      },
    );
  });
});
