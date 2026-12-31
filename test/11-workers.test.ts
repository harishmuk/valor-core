import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { testEngine, testLedger } from './helpers.js';
import { ConflictError } from '../src/ledger/gatekeeper.js';
import { Engine } from '../src/runtime/engine.js';
import { WorkspaceAuthz } from '../src/runtime/authz.js';
import { makeTestAgents } from '../src/adapters/testAgents.js';

test('ledger: a write decided on stale history for its subject is a conflict, not a refusal', async () => {
  const t = await testLedger();
  try {
    const base = { workspace: t.workspace, writer: 'runtime:loop' } as const;
    const first = await t.ledger.append({ ...base, type: 'task.progress', subject: 'tsk-1', body: { task: 'tsk-1', kind: 'note', note: 'one' } });
    // Decided on history up to `first`: fine.
    await t.ledger.append({ ...base, type: 'task.progress', subject: 'tsk-1', expect: first.seq, body: { task: 'tsk-1', kind: 'note', note: 'two' } });
    // Decided on history before `first`: someone else wrote since.
    await assert.rejects(
      t.ledger.append({ ...base, type: 'task.progress', subject: 'tsk-1', expect: first.seq - 1, body: { task: 'tsk-1', kind: 'note', note: 'stale' } }),
      ConflictError,
    );
    // Another subject is unaffected by that history.
    await t.ledger.append({ ...base, type: 'task.progress', subject: 'tsk-2', expect: 0, body: { task: 'tsk-2', kind: 'note', note: 'other' } });
    const all = await t.ledger.read(t.workspace, { includeTest: true });
    assert.equal(all.filter((e) => e.type === 'write.refused').length, 0, 'a conflict is not recorded as a refusal');
    assert.equal(all.filter((e) => e.subject === 'tsk-1').length, 2);
  } finally {
    await t.close();
  }
});

test('ledger: a listener item starts at most one run, however many writers try', async () => {
  const t = await testLedger();
  try {
    const started = (id: string) =>
      t.ledger.append({
        workspace: t.workspace,
        type: 'playrun.started',
        subject: id,
        writer: 'runtime:listeners',
        body: { playrun: id, goal: 'g', play: 'p', playVersion: 1, input: {}, startedBy: 'runtime:listeners', trigger: { listener: 'inbox', key: 'msg-42' } },
      });
    const results = await Promise.allSettled([started('run-a'), started('run-b'), started('run-c')]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    assert.ok(results.filter((r) => r.status === 'rejected').every((r) => (r as PromiseRejectedResult).reason instanceof ConflictError));
  } finally {
    await t.close();
  }
});

test('two workers on one workspace: every step runs once and every task is tried once', async () => {
  const h = await testEngine([{ id: 'alpha', behavior: 'good', rank: 1 }]);
  const authz = new WorkspaceAuthz();
  const second = new Engine({
    workspaceDir: h.ex.customer,
    ledger: h.ledger,
    workspaceId: h.engine.workspace,
    authz,
    localAgents: makeTestAgents({ registryPath: join(h.ex.customer, 'data', 'erp.json') }),
  });
  await second.init();
  try {
    const runs: string[] = [];
    for (let i = 0; i < 8; i++) runs.push(await h.engine.startGoal('q1-boxes', 'person:dana', { input: { shortlist_size: 3 } }));
    // Both workers tick the same history at the same time until neither has work left.
    for (let round = 0; round < 3; round++) await Promise.all([h.engine.runUntilIdle(), second.runUntilIdle()]);
    assert.deepEqual(h.engine.errors, []);
    assert.deepEqual(second.errors, []);

    const entries = await h.ledger.read(h.engine.workspace, { includeTest: true });
    const stepStarts = new Map<string, number>();
    for (const e of entries.filter((x) => x.type === 'playrun.step' && (x.body as { status: string }).status === 'started')) {
      const b = e.body as { playrun: string; step: string };
      const k = `${b.playrun}/${b.step}`;
      stepStarts.set(k, (stepStarts.get(k) ?? 0) + 1);
    }
    assert.ok([...stepStarts.values()].every((n) => n === 1), `a step started twice: ${JSON.stringify([...stepStarts].filter(([, n]) => n > 1))}`);

    const created = new Map<string, number>();
    for (const e of entries.filter((x) => x.type === 'task.created')) {
      const b = e.body as { playrun?: string; step: string; title: string };
      const k = `${b.playrun}/${b.step}/${b.title}`;
      created.set(k, (created.get(k) ?? 0) + 1);
    }
    const dup = [...created].filter(([, n]) => n > 1).map(([k]) => k);
    assert.ok(!dup.length, `a task created twice: ${JSON.stringify(entries.filter((e) => e.type === 'task.created' && dup.includes(`${(e.body as { playrun: string }).playrun}/${(e.body as { step: string }).step}/${(e.body as { title: string }).title}`)).map((e) => [e.seq, e.subject, String(e.at)]))} steps ${JSON.stringify(entries.filter((e) => e.type === 'playrun.step' && dup.some((d) => d.startsWith((e.body as { playrun: string }).playrun))).map((e) => [e.seq, (e.body as {step: string}).step, (e.body as {status: string}).status, String(e.at)]))}`);

    const attempts = new Map<string, number>();
    for (const e of entries.filter((x) => x.type === 'attempt.started')) {
      const task = (e.body as { task: string }).task;
      attempts.set(task, (attempts.get(task) ?? 0) + 1);
    }
    assert.ok([...attempts.values()].every((n) => n === 1), `a task tried twice: ${JSON.stringify([...attempts].filter(([, n]) => n > 1))}`);

    // The same result as one worker: every run is waiting for the buyer to approve its three sends.
    await h.engine.refresh();
    const queueRows = (await h.ledger.pool.query('SELECT subject, due_at::text, bump, claimed_by, claimed_until::text FROM work_queue WHERE workspace=$1', [h.engine.workspace])).rows;
    for (const run of runs) {
      const sends = Object.values(h.engine.state.tasks).filter((t) => t.playrun === run && t.step === 'send');
      assert.equal(sends.length, 3, `run ${run}: ${JSON.stringify(h.engine.state.playruns[run].steps)} ${JSON.stringify(Object.values(h.engine.state.tasks).filter((t) => t.playrun === run).map((t) => [t.step, t.status]))} queue ${JSON.stringify(queueRows.filter((r) => Object.values(h.engine.state.tasks).some((t) => t.playrun === run && t.id === r.subject) || r.subject === run))} now ${new Date(h.engine.now()).toISOString()} conflicts ${h.engine.conflicts}/${second.conflicts} entries ${JSON.stringify(entries.filter((e) => Object.values(h.engine.state.tasks).some((t) => t.playrun === run && t.id === e.subject) || e.subject === run).map((e) => [e.seq, e.type, (e.body as {status?: string; kind?: string}).status ?? (e.body as {kind?: string}).kind]))}`);
      assert.ok(sends.every((t) => t.status === 'awaiting_approval'));
    }
    assert.ok(h.engine.worked > 0 && second.worked > 0, `both workers took work from the queue (${h.engine.worked}/${second.worked})`);
  } finally {
    await second.stop();
    await h.close();
  }
});

test('work queue: due times, wake-ups, leases and closing', async () => {
  const h = await testEngine([{ id: 'alpha', behavior: 'good', rank: 1 }]);
  try {
    const { engine } = h;
    const q = engine.queue;
    const now = () => new Date(engine.now());
    const row = async (subject: string) =>
      (await h.ledger.pool.query('SELECT due_at <= $3 AS due, bump, claimed_by FROM work_queue WHERE workspace=$1 AND subject=$2', [engine.workspace, subject, now()])).rows[0];

    // Starting a goal writes an entry, which puts its run on the queue, due now.
    const run = await engine.startGoal('q1-boxes', 'person:dana', { input: { shortlist_size: 3 } });
    assert.ok((await row(run)).due);

    // A worker claims it; a second worker can't while the lease holds.
    const claimed = await q.claim(now(), 10, 60_000);
    assert.deepEqual(claimed.map((c) => c.subject), [run]);
    const { WorkQueue } = await import('../src/runtime/queue.js');
    const other = new WorkQueue(h.ledger.pool, engine.workspace, 'wrk_other');
    assert.deepEqual(await other.claim(now(), 10, 60_000), []);

    // Released with a re-look time: not due until then.
    await q.release(claimed[0], new Date(engine.now() + 10 * 60_000));
    assert.deepEqual(await other.claim(now(), 10, 60_000), []);
    h.clock.advance(11 * 60_000);
    const later = await other.claim(now(), 10, 60_000);
    assert.deepEqual(later.map((c) => c.subject), [run]);

    // An entry written while it is claimed wakes it again: the re-look time is not applied.
    await engine.append({ type: 'task.progress', subject: run, writer: 'runtime:loop', body: { task: run, kind: 'note', note: 'poke' } });
    await other.release(later[0], new Date(engine.now() + 60 * 60_000));
    assert.ok((await row(run)).due, 'still due now');

    // A closed subject leaves the queue.
    const again = await q.claim(now(), 10, 60_000);
    await q.release(again[0], null);
    assert.equal(await row(run), undefined);

    // A lease that runs out (a worker died) frees the subject for another worker.
    await engine.append({ type: 'task.progress', subject: run, writer: 'runtime:loop', body: { task: run, kind: 'note', note: 'poke' } });
    assert.equal((await q.claim(now(), 10, 60_000)).length, 1);
    assert.deepEqual(await other.claim(now(), 10, 60_000), []);
    h.clock.advance(2 * 60_000);
    assert.equal((await other.claim(now(), 10, 60_000)).length, 1);
  } finally {
    await h.close();
  }
});

test('a running worker only looks at what is due', async () => {
  const h = await testEngine([{ id: 'alpha', behavior: 'good', rank: 1 }]);
  try {
    const { engine } = h;
    for (let i = 0; i < 3; i++) await engine.startGoal('q1-boxes', 'person:dana', { input: { shortlist_size: 3 } });
    await engine.runUntilIdle(); // every run now waits for approvals: nothing is due
    const before = engine.worked;
    await engine.tick();
    assert.equal(engine.worked, before, 'a tick with nothing due works on nothing');
    // An approval is an entry: it wakes just that task (and its run).
    const send = Object.values(engine.state.tasks).find((t) => t.step === 'send' && t.status === 'awaiting_approval')!;
    await engine.approve('sam', send.id, 'approve');
    await engine.tick();
    assert.equal(engine.worked - before, 2, 'the approved task and its run');
  } finally {
    await h.close();
  }
});
