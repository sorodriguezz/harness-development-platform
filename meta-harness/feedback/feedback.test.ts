import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { type HdpError, REDACTED } from '../../core/contracts/index.ts';
import { openDatabase } from '../../core/state/index.ts';
import { FixedClock } from '../../tests/support/technology.ts';
import { IncidentStore, parseIncidentReport, redactReport } from './index.ts';

const REPORT = {
  kind: 'IncidentReport',
  id: 'PD-1042',
  source: 'pagerduty',
  title: 'Orders time out under load',
  severity: 'high',
  component: 'orders-service',
  observed: ['p99 latency 12s between 14:00 and 14:20', 'pool exhausted: 50/50 connections'],
  hypotheses: ['connections are not released when a query fails'],
  reproduction: {
    path: 'checks/pool.mjs',
    content: 'process.exit(1);\n',
    command: 'node checks/pool.mjs',
  },
};

describe('incident reports', () => {
  it('reads a report, with defaults for what it leaves out', () => {
    const report = parseIncidentReport(REPORT, 'r');
    assert.equal(report.reproduction?.provides, 'unit');
    const minimal = parseIncidentReport(
      { kind: 'IncidentReport', id: 'X-1', title: 'Broken', observed: ['it broke'] },
      'r',
    );
    assert.deepEqual([minimal.source, minimal.severity, minimal.hypotheses], ['manual', 'medium', []]);
  });

  it('refuses a report with nothing observed, an unknown key, or a check that leaves the repository', () => {
    for (const [broken, message] of [
      [{ ...REPORT, observed: [] }, /something that was observed/],
      [{ ...REPORT, deploy: true }, /root|Unrecognized/],
      [
        { ...REPORT, reproduction: { ...REPORT.reproduction, path: '../outside.mjs' } },
        /inside the repository/,
      ],
      [
        { ...REPORT, reproduction: { ...REPORT.reproduction, path: '/etc/cron.d/x' } },
        /inside the repository/,
      ],
      [
        { ...REPORT, reproduction: { ...REPORT.reproduction, file: 'check.mjs' } },
        /either `content` or `file`/,
      ],
      [{ ...REPORT, reproduction: { path: 'a.mjs', command: 'node a.mjs' } }, /either `content` or `file`/],
    ] as const)
      assert.throws(
        () => parseIncidentReport(broken, 'r'),
        (error: HdpError) =>
          error.code === 'invalid-config' &&
          message.test(((error.details?.issues as string[] | undefined) ?? []).join('|')),
        JSON.stringify(broken).slice(0, 80),
      );
  });

  it('removes what looks like a credential from what is kept, and counts it', () => {
    const clean = redactReport(
      parseIncidentReport(
        {
          ...REPORT,
          title: 'Auth fails with token=abc123def456',
          observed: ['Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345', 'status 401'],
          hypotheses: ['the key AKIAABCDEFGHIJKLMNOP was rotated'],
        },
        'r',
      ),
    );
    assert.equal(clean.redactions, 3);
    assert.equal(clean.title, `Auth fails with token=${REDACTED}`);
    assert.equal(clean.observed[1], 'status 401');
    assert.equal(JSON.stringify(clean).includes('AKIA'), false);
    assert.equal(JSON.stringify(clean).includes('abcdefghijklmnop'), false);
  });
});

describe('incidents on record', () => {
  const setup = () => new IncidentStore({ db: openDatabase(':memory:'), clock: new FixedClock() });
  const input = {
    workspaceId: 'shop',
    externalId: 'PD-1042',
    source: 'pagerduty',
    title: 'Orders time out under load',
    severity: 'high' as const,
    observed: ['pool exhausted'],
    hypotheses: [],
    redactions: 0,
    createdBy: 'user:ana',
  };

  it('keeps an incident once, however many times it is imported', () => {
    const store = setup();
    const first = store.create(input);
    const again = store.create({ ...input, title: 'Imported again' });
    assert.deepEqual([first.created, again.created], [true, false]);
    assert.equal(again.incident.title, 'Orders time out under load');
    assert.equal(store.create({ ...input, externalId: 'PD-1043' }).incident.id, 'INC-0002');
    // The same external id in another workspace is another incident.
    assert.equal(store.create({ ...input, workspaceId: 'other' }).created, true);
    assert.equal(store.list('shop').length, 2);
  });

  it('follows an incident from imported to fixed', () => {
    const store = setup();
    const { incident } = store.create(input);
    assert.equal(incident.status, 'imported');
    const reproduced = store.update('shop', incident.id, {
      status: 'reproduced',
      statusReason: 'the check ended with exit code 1',
      reproduction: {
        path: 'checks/pool.mjs',
        command: 'node checks/pool.mjs',
        digest: 'sha256:c',
        exitCode: 1,
        evidenceRef: 'sha256:e',
      },
    });
    assert.equal(reproduced.reproduction?.exitCode, 1);
    const fixed = store.update('shop', incident.id, {
      status: 'fix-verified',
      statusReason: '',
      taskId: 'TASK-0007',
      fix: { exitCode: 0, evidenceRef: 'sha256:f', treeDigest: 'sha256:t' },
    });
    assert.deepEqual(
      [fixed.status, fixed.statusReason, fixed.taskId],
      ['fix-verified', undefined, 'TASK-0007'],
    );
    // What reproduced it stays on record.
    assert.equal(store.get('shop', incident.id).reproduction?.evidenceRef, 'sha256:e');
    assert.equal(store.findByExternalId('shop', 'PD-1042')?.id, incident.id);
    assert.throws(
      () => store.get('shop', 'INC-0099'),
      (error: HdpError) => error.code === 'not-found',
    );
  });
});
