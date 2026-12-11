import { test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { testLedger } from './helpers.js';
import { RefusedError } from '../src/ledger/gatekeeper.js';
import { apply, emptyState, fold } from '../src/ledger/views.js';
import { requireSecret } from '../src/util/vault.js';

test('step 1: entries written by hand rebuild to the same state, every time', async () => {
  const { ledger, workspace: ws, close } = await testLedger();
  try {
    await ledger.append({ workspace: ws, type: 'task.created', subject: 't1', writer: 'runtime:loop', body: { task: 't1', step: 'shortlist', kind: 'agent_task', title: 'Shortlist suppliers', input: { n: 10 } } });
    await ledger.append({ workspace: ws, type: 'attempt.started', subject: 't1', writer: 'runtime:loop', body: { task: 't1', attempt: 'a1', actor: 'agent:alpha' } });
    await ledger.append({ workspace: ws, type: 'attempt.submitted', subject: 't1', writer: 'agent:alpha', body: { task: 't1', attempt: 'a1', phase: 'result', output: { rows: [] } } });
    await ledger.append({ workspace: ws, type: 'verdict.recorded', subject: 't1', writer: 'runtime:verifier', body: { task: 't1', attempt: 'a1', pass: true, checks: [{ name: 'count', pass: true }] } });
    await ledger.append({ workspace: ws, type: 'attempt.ended', subject: 't1', writer: 'runtime:loop', body: { task: 't1', attempt: 'a1', status: 'passed' } });
    await ledger.append({ workspace: ws, type: 'task.closed', subject: 't1', writer: 'runtime:loop', body: { task: 't1', status: 'done', output: { rows: [] } } });

    const entries = await ledger.readAll(ws);
    const a = fold(entries);
    const b = fold(entries);
    assert.deepEqual(a, b);
    // Applying one entry at a time gives the same state as a full rebuild.
    const inc = emptyState();
    for (const e of entries) apply(inc, e);
    assert.deepEqual(inc, a);
    assert.equal(a.tasks.t1.status, 'done');
    assert.equal(a.attempts.a1.status, 'passed');
    assert.equal(a.scorecards['agent:alpha'].passed, 1);
  } finally {
    await close();
  }
});

test('step 1: an UPDATE or DELETE fails at the database, for the runtime and the owner', async () => {
  const { ledger, workspace: ws, close } = await testLedger();
  try {
    const e = await ledger.append({ workspace: ws, type: 'task.created', subject: 't1', writer: 'runtime:loop', body: { task: 't1', step: 's', kind: 'agent_task', title: 'x', input: {} } });
    await assert.rejects(ledger.pool.query(`UPDATE entries SET subject='x' WHERE seq=$1`, [e.seq]), /permission denied|append-only/);
    await assert.rejects(ledger.pool.query(`DELETE FROM entries WHERE seq=$1`, [e.seq]), /permission denied|append-only/);
    const owner = new pg.Client({ connectionString: requireSecret('VALOR_TEST_DB_OWNER_URL') });
    await owner.connect();
    try {
      await assert.rejects(owner.query(`UPDATE entries SET subject='x' WHERE seq=$1`, [e.seq]), /append-only/);
      await assert.rejects(owner.query(`DELETE FROM entries WHERE seq=$1`, [e.seq]), /append-only/);
      // Refused even when nothing matches: the statement itself is not allowed.
      await assert.rejects(owner.query(`UPDATE entries SET subject='x' WHERE false`), /append-only/);
      await assert.rejects(owner.query(`DELETE FROM entries WHERE false`), /append-only/);
    } finally {
      await owner.end();
    }
  } finally {
    await close();
  }
});

test('step 1: an actor cannot grade or approve its own work, and the refusal is recorded', async () => {
  const { ledger, workspace: ws, close } = await testLedger();
  try {
    await ledger.append({ workspace: ws, type: 'task.created', subject: 't1', writer: 'runtime:loop', body: { task: 't1', step: 's', kind: 'agent_task', title: 'x', input: {} } });
    await ledger.append({ workspace: ws, type: 'attempt.started', subject: 't1', writer: 'runtime:loop', body: { task: 't1', attempt: 'a1', actor: 'agent:alpha' } });

    await assert.rejects(
      ledger.append({ workspace: ws, type: 'verdict.recorded', subject: 't1', writer: 'agent:alpha', body: { task: 't1', attempt: 'a1', pass: true, checks: [] } }),
      RefusedError,
    );
    await assert.rejects(
      ledger.append({ workspace: ws, type: 'approval.given', subject: 't1', writer: 'agent:alpha', body: { target: 'action', task: 't1', attempt: 'a1', decision: 'approve' } }),
      RefusedError,
    );
    // Another agent cannot submit for alpha's attempt either.
    await assert.rejects(
      ledger.append({ workspace: ws, type: 'attempt.submitted', subject: 't1', writer: 'agent:beta', body: { task: 't1', attempt: 'a1', phase: 'result' } }),
      RefusedError,
    );
    // A wrongly shaped entry is refused too.
    await assert.rejects(
      ledger.append({ workspace: ws, type: 'task.closed', subject: 't1', writer: 'runtime:loop', body: { task: 't1', status: 'finished' } as never }),
      /wrong shape/,
    );

    const s = fold(await ledger.readAll(ws));
    assert.equal(s.refusals.length, 4);
    assert.equal(s.refusals[0].attemptedType, 'verdict.recorded');
    assert.equal(s.scorecards['agent:alpha'].refusals, 2);
    assert.equal(s.tasks.t1.attempts.length, 1);
    assert.equal(s.attempts.a1.verdicts.length, 0);
  } finally {
    await close();
  }
});

test('step 1: a new entry wakes listeners', async () => {
  const { ledger, workspace: ws, close } = await testLedger();
  try {
    const seen: number[] = [];
    const stop = await ledger.listen((w, seq) => {
      if (w === ws) seen.push(seq);
    });
    const e = await ledger.append({ workspace: ws, type: 'task.created', subject: 't1', writer: 'runtime:loop', body: { task: 't1', step: 's', kind: 'agent_task', title: 'x', input: {} } });
    for (let i = 0; i < 20 && !seen.length; i++) await new Promise((r) => setTimeout(r, 25));
    await stop();
    assert.deepEqual(seen, [e.seq]);
  } finally {
    await close();
  }
});
