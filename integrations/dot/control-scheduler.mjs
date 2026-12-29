// Standalone Control uses the operations ledger as its durable queue. The integrated
// installation supplies the Bridge scheduler instead. Both use the same Host driver.
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { driveTurn } from './control-driver.mjs';
import { fresh } from './control-store.mjs';
import { reject } from './control-contract.mjs';

// Hold an OS-backed write lock on a separate empty file. Process death releases it.
export async function acquireWriterLease(root) {
  const db = new DatabaseSync(join(root, 'control-writer.sqlite'), { timeout: 0 });
  try {
    db.exec('BEGIN IMMEDIATE');
  } catch {
    db.close();
    reject('ALREADY_RUNNING');
  }
  return {
    assertOwned() {
      if (!db.isOpen || !db.isTransaction) reject('DISABLED');
    },
    async close() {
      db.close();
    },
  };
}

export function createScheduler({ lease, store, host, authorize, workshop }) {
  let running,
    closing = false;
  // A pending native submission blocks the affected conversation until its receipt is reconciled.
  function fail(row, uncertain, code = 'DOWNSTREAM_REJECTED') {
    store.atomic(() => {
      const current = store.get(row.op);
      if (current.thread)
        store.run('UPDATE sessions SET blocked=1 WHERE ref=? AND principal IS ?', current.thread, current.principal);
      store.update(
        row.op,
        uncertain ? 'unknown' : 'failed',
        uncertain ? 'unknown' : 'done',
        uncertain ? 'RECONCILE_REQUIRED' : code
      );
    });
  }
  async function pump() {
    while (!closing) {
      lease.assertOwned();
      const row = store.one(
        "SELECT * FROM operations WHERE route='codex' AND phase='scheduled' ORDER BY rowid LIMIT 1"
      );
      if (!row) return;
      let project;
      try {
        project = authorize(row);
      } catch (e) {
        fail(row, false, e.controlCode ?? 'FORBIDDEN');
        continue;
      }
      if (store.one("SELECT 1 FROM operations WHERE project=? AND route='codex' AND phase='unknown'", row.project)) {
        fail(row, false, 'RECONCILE_REQUIRED');
        continue;
      }
      const confirm = () => {
        lease.assertOwned();
        if (store.get(row.op).phase !== 'sending') reject('RECONCILE_REQUIRED');
      };
      await driveTurn({
        row,
        workspace: project.cwd,
        store,
        host,
        authorize,
        workshop,
        ownsAttempt: () => store.get(row.op)?.phase === 'scheduled',
        sink: confirm,
        accept: confirm,
        settleCancellation: confirm,
        fail: (uncertain, code) => fail(row, uncertain, code),
      });
    }
  }
  function start() {
    if (running || closing) return;
    running = Promise.resolve()
      .then(pump)
      .catch(() => {
        closing = true;
      })
      .finally(() => {
        running = undefined;
        if (!closing && store.one("SELECT 1 FROM operations WHERE phase='scheduled'")) start();
      });
  }
  return {
    schedule(row) {
      if (closing) reject('DISABLED');
      authorize(row);
      store.atomic(() => {
        if (
          row.thread &&
          !store.run(
            'UPDATE sessions SET revision=? WHERE ref=? AND revision=? AND blocked=0 AND principal IS ?',
            fresh(),
            row.thread,
            row.revision,
            row.principal
          ).changes
        )
          reject('STALE_TARGET');
        store.update(row.op, 'queued', 'scheduled');
      });
      start();
    },
    async recover() {
      for (const row of store.rows("SELECT * FROM operations WHERE route='codex' AND phase='sending'"))
        fail(row, true);
      start();
    },
    async drain() {
      closing = true;
      await running;
    },
  };
}
