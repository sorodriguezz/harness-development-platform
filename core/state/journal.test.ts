import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { systemClock } from '../contracts/index.ts';
import { EventJournal, GENESIS_HASH, openDatabase, parseAnchor, verifyJournalChain } from './index.ts';
import { eventHash, MIGRATIONS } from './migrations.ts';

const run = promisify(execFile);

function journalWith(events: number) {
  const db = openDatabase(':memory:');
  const journal = new EventJournal(db, systemClock);
  for (let n = 0; n < events; n += 1)
    journal.append({ type: 'task.created', workspaceId: 'ws', principalId: 'user:ana', payload: { n } });
  return { db, journal };
}

/** Rewrites history as the owner of the file could: without the triggers in the way. */
function withoutTriggers(db: DatabaseSync, change: () => void) {
  db.exec('DROP TRIGGER events_no_update; DROP TRIGGER events_no_delete;');
  change();
}

describe('the journal is a chain of hashes', () => {
  it('chains every event to the one before it, from a fixed start', () => {
    const { db, journal } = journalWith(3);
    const rows = db.prepare('SELECT sequence, prev_hash, hash FROM events ORDER BY sequence').all() as {
      sequence: number;
      prev_hash: string;
      hash: string;
    }[];
    assert.equal(rows[0]?.prev_hash, GENESIS_HASH);
    assert.equal(rows[1]?.prev_hash, rows[0]?.hash);
    assert.equal(rows[2]?.prev_hash, rows[1]?.hash);
    assert.equal(new Set(rows.map((row) => row.hash)).size, 3);
    const status = journal.verify();
    assert.deepEqual([status.events, status.intact], [3, true]);
    assert.deepEqual(status.head, { sequence: 3, hash: rows[2]?.hash });
    assert.deepEqual(journal.head(), status.head);
    assert.equal(journal.hashAt(2), rows[1]?.hash);
    assert.equal(journal.hashAt(9), undefined);
  });

  it('an empty journal is intact and has no head', () => {
    const { journal } = journalWith(0);
    assert.deepEqual(journal.verify(), { events: 0, intact: true });
    assert.equal(journal.head(), undefined);
  });

  it('shows an event whose content was changed, even with its own hash recomputed', () => {
    const { db, journal } = journalWith(4);
    withoutTriggers(db, () =>
      db.prepare(`UPDATE events SET principal_id = 'user:other' WHERE sequence = 2`).run(),
    );
    const changed = journal.verify();
    assert.deepEqual([changed.intact, changed.brokenAt], [false, 2]);
    assert.match(changed.reason ?? '', /not what was recorded/);

    // Recomputing the hash of that event moves the break to the next one.
    const row = db.prepare('SELECT * FROM events WHERE sequence = 2').get() as unknown as Parameters<
      typeof eventHash
    >[1] & { prev_hash: string };
    db.prepare('UPDATE events SET hash = ? WHERE sequence = 2').run(eventHash(row.prev_hash, row));
    const moved = journal.verify();
    assert.deepEqual([moved.intact, moved.brokenAt], [false, 3]);
    assert.match(moved.reason ?? '', /does not follow/);
  });

  it('shows an event that was removed, at the end or in the middle, and one written around it', () => {
    const middle = journalWith(4);
    withoutTriggers(middle.db, () => middle.db.exec('DELETE FROM events WHERE sequence = 2'));
    assert.deepEqual([middle.journal.verify().intact, middle.journal.verify().brokenAt], [false, 3]);

    const inserted = journalWith(2);
    inserted.db
      .prepare(
        `INSERT INTO events (event_id, schema_version, occurred_at, type, workspace_id, principal_id, payload_json)
         VALUES ('forged', 1, '2026-01-01T00:00:00.000Z', 'budget.expanded', 'ws', 'user:ana', '{}')`,
      )
      .run();
    const status = inserted.journal.verify();
    assert.deepEqual([status.intact, status.brokenAt], [false, 3]);
    assert.match(status.reason ?? '', /not chained/);

    // Removing the last events leaves a chain that is whole: only a point of it kept
    // somewhere else shows that it used to be longer.
    const tail = journalWith(4);
    const anchor = tail.journal.head();
    withoutTriggers(tail.db, () => tail.db.exec('DELETE FROM events WHERE sequence > 2'));
    assert.equal(tail.journal.verify().intact, true);
    assert.equal(tail.journal.hashAt(anchor?.sequence ?? 0), undefined);
  });

  it('a journal rewritten from an event on is whole, and is not the one an anchor names', () => {
    const { db, journal } = journalWith(4);
    const anchor = journal.head();
    assert.ok(anchor);
    withoutTriggers(db, () => {
      db.prepare(`UPDATE events SET payload_json = '{"n":99}' WHERE sequence = 2`).run();
      let previous = (db.prepare('SELECT hash FROM events WHERE sequence = 1').get() as { hash: string })
        .hash;
      const update = db.prepare('UPDATE events SET prev_hash = ?, hash = ? WHERE sequence = ?');
      for (const row of db
        .prepare('SELECT * FROM events WHERE sequence >= 2 ORDER BY sequence')
        .all() as unknown as (Parameters<typeof eventHash>[1] & { sequence: number })[]) {
        const hash = eventHash(previous, row);
        update.run(previous, hash, row.sequence);
        previous = hash;
      }
    });
    assert.equal(journal.verify().intact, true);
    assert.notEqual(journal.hashAt(anchor.sequence), anchor.hash);
  });

  it('reads an anchor as it is printed and nothing else', () => {
    const hash = `sha256:${'a'.repeat(64)}`;
    assert.deepEqual(parseAnchor(`12:${hash}`), { sequence: 12, hash });
    assert.deepEqual(parseAnchor(` 12:${hash}\n`), { sequence: 12, hash });
    for (const text of ['', '12', hash, `x:${hash}`, `12:sha256:${'a'.repeat(63)}`, `12:${hash}0`])
      assert.equal(parseAnchor(text), undefined, text);
  });

  it('chains the events of a state written before the chain existed', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hdp-journal-'));
    try {
      const path = join(dir, 'hdp.sqlite');
      const old = new DatabaseSync(path);
      for (const migration of MIGRATIONS.filter((item) => item.version < 13)) old.exec(migration.sql);
      old.exec('PRAGMA user_version = 12');
      const insert = old.prepare(
        `INSERT INTO events (event_id, schema_version, occurred_at, type, workspace_id, principal_id, payload_json)
         VALUES (?, 1, '2026-01-01T00:00:00.000Z', 'task.created', 'ws', 'user:ana', ?)`,
      );
      for (let n = 0; n < 3; n += 1) insert.run(`old-${n}`, JSON.stringify({ n }));
      old.close();

      const db = openDatabase(path);
      const journal = new EventJournal(db, systemClock);
      assert.deepEqual([journal.verify().events, journal.verify().intact], [3, true]);
      journal.append({ type: 'task.created', workspaceId: 'ws', principalId: 'user:ana', payload: {} });
      assert.deepEqual([journal.verify().events, journal.verify().intact], [4, true]);
      // The migration put the trigger back: history is still not rewritten through SQL.
      assert.throws(() => db.exec(`UPDATE events SET type = 'x' WHERE sequence = 1`), /append-only/);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('stays one chain when several processes write at once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hdp-journal-'));
    try {
      const path = join(dir, 'hdp.sqlite');
      openDatabase(path).close();
      const module = fileURLToPath(new URL('./index.ts', import.meta.url));
      const script = `
        import { EventJournal, openDatabase } from ${JSON.stringify(module)};
        const db = openDatabase(${JSON.stringify(path)});
        const journal = new EventJournal(db, { now: () => new Date() });
        for (let n = 0; n < 25; n += 1)
          journal.append({ type: 'task.created', workspaceId: 'ws', principalId: 'user:' + process.pid, payload: { n } });
        db.close();
      `;
      await Promise.all(
        Array.from({ length: 6 }, () => run(process.execPath, ['--input-type=module', '-e', script])),
      );
      const db = new DatabaseSync(path, { readOnly: true });
      const status = verifyJournalChain(db);
      db.close();
      assert.deepEqual([status.events, status.intact], [150, true]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
