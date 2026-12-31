import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testEngine } from './helpers.js';
import { Engine } from '../src/runtime/engine.js';
import { WorkspaceAuthz } from '../src/runtime/authz.js';
import { VIEWS_VERSION } from '../src/ledger/snapshots.js';

const json = (x: unknown) => JSON.parse(JSON.stringify(x));

test('start-up from a snapshot plus the entries after it gives the same views as reading everything', async () => {
  const h = await testEngine([{ id: 'alpha', behavior: 'good', rank: 1 }]);
  const open = (snapshots: boolean) =>
    new Engine({ workspaceDir: h.ex.customer, ledger: h.ledger, workspaceId: h.engine.workspace, authz: new WorkspaceAuthz(), snapshots }).init();
  try {
    const { engine } = h;
    await engine.startGoal('q1-boxes', 'person:dana', { input: { shortlist_size: 3 } });
    await engine.runUntilIdle();
    assert.equal(await engine.maybeSnapshot(true), true);
    const snapSeq = engine.state.lastSeq;

    // More history after the snapshot: approvals, sends, a second run.
    for (const t of Object.values(engine.state.tasks).filter((x) => x.status === 'awaiting_approval')) await engine.approve('sam', t.id, 'approve');
    await engine.startGoal('q1-boxes', 'person:dana', { input: { shortlist_size: 3 } });
    await engine.runUntilIdle();
    assert.ok(engine.state.lastSeq > snapSeq);

    const fromSnapshot = await open(true);
    const fromScratch = await open(false);
    assert.deepEqual(json(fromSnapshot.state), json(fromScratch.state));
    assert.deepEqual(json(fromSnapshot.state), json(engine.state));

    // A snapshot made by a different version of the fold is never used.
    await h.ledger.pool.query(`INSERT INTO view_snapshots (workspace, seq, version, state) VALUES ($1, $2, 'other', $3)`, [
      engine.workspace,
      engine.state.lastSeq + 1000,
      JSON.stringify({ ...engine.state, tasks: {} }),
    ]);
    const ignoringOther = await open(true);
    assert.deepEqual(json(ignoringOther.state), json(engine.state));
    assert.notEqual(VIEWS_VERSION, 'unknown');
  } finally {
    await h.close();
  }
});
