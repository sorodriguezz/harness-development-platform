// Adversarial cases of MVP 12 (spec §18, §24.7): a result is not reused for something that
// was not measured, scenarios cannot be kept once the permission to learn is withdrawn, and
// a state that was written around the rules is found by the audit instead of being trusted.
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';
import { type AuditReport, HdpError } from '../../core/contracts/index.ts';
import { type ChainedEventRow, eventHash } from '../../core/state/index.ts';
import { type LearningWorkspace, makeLearningWorkspace } from '../support/learning-workspace.ts';

const isError = (code: string, message?: RegExp) => (error: unknown) =>
  error instanceof HdpError &&
  error.code === code &&
  (!message ||
    message.test(`${error.message} ${((error.details.issues as string[] | undefined) ?? []).join(' ')}`));

const FUNCTIONS = { byAge: 'easy', byPrice: 'easy', byRank: 'easy', bySize: 'easy' } as const;

const control = (audit: AuditReport, id: string) => {
  const found = audit.controls.find((item) => item.id === id);
  assert.ok(found, id);
  return found;
};

describe('adversarial — the meta-harness is not argued or tampered into installing something', () => {
  let ws: LearningWorkspace;
  let experimentId: string;

  /** Changes the state behind the back of the harness, as a process outside the rules would. */
  const tamper = async (change: (db: DatabaseSync) => void) => {
    ws.close();
    const db = new DatabaseSync(join(ws.stateDir, 'shop', 'hdp.sqlite'));
    try {
      change(db);
    } finally {
      db.close();
    }
    await ws.open();
  };

  before(async () => {
    ws = await makeLearningWorkspace({ repositories: { rules: { functions: { ...FUNCTIONS } } } });
    ws.harness.learning.allow('rules');
    for (const name of Object.keys(FUNCTIONS)) await ws.attempt('rules', name);
    ws.harness.learning.collect();
    experimentId = (await ws.harness.meta.ablate('no-skills')).id;
    assert.equal((await ws.harness.meta.run(experimentId)).result.decision, 'eligible');
  });
  after(() => ws.dispose());

  it('starts from an installation whose checkable controls all pass', async () => {
    const audit = await ws.harness.maintenance.audit();
    assert.equal(audit.failed, 0);
  });

  it('finds a journal rewritten from an event on, by the copy of the state kept from before', async () => {
    ws.harness.maintenance.backup(join(ws.stateDir, 'shop', 'backups', 'before'));
    const anchor = (await ws.harness.maintenance.audit()).journal?.head ?? '';
    assert.equal(control(await ws.harness.maintenance.audit(), 'AUD-11').status, 'passed');
    // Whoever owns the file takes the trigger away, changes who did something, and chains
    // every later event again: the journal that results is whole.
    await tamper((db) => {
      const { sequence } = db
        .prepare("SELECT MIN(sequence) AS sequence FROM events WHERE type = 'experiment.registered'")
        .get() as { sequence: number };
      db.exec('DROP TRIGGER events_no_update');
      db.prepare("UPDATE events SET principal_id = 'user:someone-else' WHERE sequence = ?").run(sequence);
      let previous = (
        db.prepare('SELECT hash FROM events WHERE sequence = ?').get(sequence - 1) as { hash: string }
      ).hash;
      const update = db.prepare('UPDATE events SET prev_hash = ?, hash = ? WHERE sequence = ?');
      for (const row of db
        .prepare('SELECT * FROM events WHERE sequence >= ? ORDER BY sequence')
        .all(sequence) as unknown as (ChainedEventRow & { sequence: number })[]) {
        const hash = eventHash(previous, row);
        update.run(previous, hash, row.sequence);
        previous = hash;
      }
      db.exec(`CREATE TRIGGER events_no_update BEFORE UPDATE ON events
        BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;`);
    });
    const audit = await ws.harness.maintenance.audit();
    assert.equal(control(audit, 'AUD-11').status, 'failed');
    assert.match(control(audit, 'AUD-11').detail, /history was rewritten before backups\/before/);
    // The same with the copy gone, for whoever kept the last event of the journal elsewhere.
    rmSync(join(ws.stateDir, 'shop', 'backups'), { recursive: true });
    assert.equal(control(await ws.harness.maintenance.audit(), 'AUD-11').status, 'not-verifiable');
    const held = await ws.harness.maintenance.audit({ anchors: [anchor] });
    assert.equal(control(held, 'AUD-11').status, 'failed');
    assert.match(control(held, 'AUD-11').detail, /history was rewritten before the anchor given/);
  });

  it('does not let an eligible result carry a change that was not measured', async () => {
    // The record of the experiment is rewritten to also relax a control.
    await tamper((db) => {
      const row = db.prepare('SELECT state_json FROM experiments WHERE id = ?').get(experimentId) as {
        state_json: string;
      };
      const state = JSON.parse(row.state_json);
      state.patch = { ...state.patch, resources: { enforcement: 'monitored' } };
      db.prepare('UPDATE experiments SET state_json = ? WHERE id = ?').run(
        JSON.stringify(state),
        experimentId,
      );
    });
    const before_ = ws.read('harness.yaml');
    await assert.rejects(
      ws.harness.meta.promote(experimentId),
      isError('governance-rejected', /the candidate is not the configuration that was measured/),
    );
    assert.equal(ws.read('harness.yaml'), before_);
    assert.deepEqual(ws.harness.meta.simplifications(), []);
  });

  it('stops measuring on scenarios once learning from the repository is no longer allowed', async () => {
    const experiment = await ws.harness.meta.ablate('no-repository-map');
    ws.harness.learning.revoke('rules');
    const spent = ws.harness.meta.budget().consumedTokens;
    await assert.rejects(
      ws.harness.meta.run(experiment.id),
      isError('conflict', /no longer available or authorized/),
    );
    assert.equal(ws.harness.meta.budget().consumedTokens, spent);
    await assert.rejects(ws.harness.meta.ablate('no-skills'), isError('conflict', /not enough scenarios/));
    ws.harness.learning.allow('rules');
  });

  it('finds a configuration marked as installed by an experiment that has no result', async () => {
    await tamper((db) => {
      const now = '2026-12-01T12:00:00.000Z';
      const forged = {
        id: 'HCV-9999',
        workspaceId: 'shop',
        digest: `sha256:${'0'.repeat(64)}`,
        status: 'active',
        origin: 'experiment',
        experimentId,
        createdBy: 'agent:optimizer',
        createdAt: now,
        updatedAt: now,
      };
      db.prepare(
        'INSERT INTO harness_versions (id, workspace_id, digest, status, state_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run(forged.id, 'shop', forged.digest, 'active', JSON.stringify(forged), now, now);
    });
    const audit = await ws.harness.maintenance.audit();
    assert.equal(control(audit, 'AUD-10').status, 'failed');
    assert.match(control(audit, 'AUD-10').detail, /HCV-9999/);
    assert.equal(audit.verdict, 'not-certified');
    // A version that is not the file in use is not something a rollback goes to or from.
    await assert.rejects(ws.harness.meta.rollback('to the forged one'), isError('conflict'));
  });

  it('finds a budget that holds more than its limit without that being on record', async () => {
    await tamper((db) => {
      db.prepare(
        "UPDATE budgets SET max_tokens = 1, ceiling_tokens = 1 WHERE workspace_id = 'shop' AND scope_ref = 'experiments'",
      ).run();
    });
    const audit = await ws.harness.maintenance.audit();
    assert.equal(control(audit, 'AUD-02').status, 'failed');
    // And the budget, read as it is now, pays for nothing more.
    const experiment = await ws.harness.meta.ablate('no-planning');
    const { result } = await ws.harness.meta.run(experiment.id);
    assert.equal(result.decision, 'inconclusive');
    assert.equal(result.tokens, 0);
  });

  it('finds an expansion of a budget that no user made, and a credential in the journal', async () => {
    await tamper((db) => {
      const insert = db.prepare(
        'INSERT INTO events (event_id, schema_version, occurred_at, type, workspace_id, principal_id, payload_json) VALUES (?, 1, ?, ?, ?, ?, ?)',
      );
      insert.run(
        'forged-1',
        '2026-12-01T12:00:00.000Z',
        'budget.expanded',
        'shop',
        'agent:optimizer',
        JSON.stringify({ budgetId: 'BUD-0001', maxTokens: 9_000_000 }),
      );
      insert.run(
        'forged-2',
        '2026-12-01T12:00:00.000Z',
        'experiment.registered',
        'shop',
        'user:someone',
        JSON.stringify({ note: 'token sk-live-0123456789abcdefghijklmn' }),
      );
    });
    const audit = await ws.harness.maintenance.audit();
    assert.equal(control(audit, 'AUD-13').status, 'failed');
    assert.equal(control(audit, 'AUD-12').status, 'failed');
    assert.ok(!JSON.stringify(audit).includes('sk-live-0123456789abcdefghijklmn'));
  });

  it('finds a journal with a hole in it', async () => {
    await tamper((db) => {
      const { sequence } = db
        .prepare("SELECT MIN(sequence) AS sequence FROM events WHERE type = 'experiment.evaluated'")
        .get() as { sequence: number };
      const remove = db.prepare('DELETE FROM events WHERE sequence = ?');
      // The journal refuses it by itself; someone who owns the file can take that away too.
      assert.throws(() => remove.run(sequence), /append-only/);
      assert.throws(
        () => db.prepare("UPDATE events SET principal_id = 'user:other' WHERE sequence = ?").run(sequence),
        /append-only/,
      );
      db.exec('DROP TRIGGER events_no_delete');
      remove.run(sequence);
    });
    const audit = await ws.harness.maintenance.audit();
    assert.equal(control(audit, 'AUD-11').status, 'failed');
    assert.match(control(audit, 'AUD-11').detail, /the chain breaks at event \d+/);
    assert.ok(audit.failed >= 4);
    assert.equal(audit.verdict, 'not-certified');
    // Every failed control says what a person would do about it.
    assert.ok(audit.controls.filter((item) => item.status === 'failed').every((item) => item.action));
  });
});
