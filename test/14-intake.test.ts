import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testEngine } from './helpers.js';
import { startApi } from '../src/api/server.js';

process.env.VALOR_TEST_API_TOKEN = 'test-token-123';
const auth = { authorization: 'Bearer test-token-123', 'content-type': 'application/json' };

test('request API: starts a play goal with documents, is idempotent by key, and reports the run', async () => {
  const h = await testEngine([{ id: 'alpha', behavior: 'good', rank: 1 }]);
  const server = await startApi(h.engine, { port: 0, token: 'secret://VALOR_TEST_API_TOKEN' });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    assert.equal((await fetch(`${base}/v1/requests`, { method: 'POST', body: '{}' })).status, 401);
    assert.equal((await fetch(`${base}/v1/health`)).status, 200);

    const body = {
      goal: 'q1-boxes',
      key: 'rfq-2026-0042',
      input: { shortlist_size: 3 },
      documents: [{ name: 'rfq.txt', type: 'text/plain', content_base64: Buffer.from('5,000 corrugated boxes, NJ').toString('base64') }],
    };
    const r1 = await fetch(`${base}/v1/requests`, { method: 'POST', headers: auth, body: JSON.stringify(body) });
    assert.equal(r1.status, 201, JSON.stringify(h.engine.errors));
    const { run } = (await r1.json()) as { run: string };

    // The same key again: the same run, not a second one.
    const r2 = await fetch(`${base}/v1/requests`, { method: 'POST', headers: auth, body: JSON.stringify(body) });
    assert.equal(r2.status, 200);
    assert.equal(((await r2.json()) as { run: string; duplicate: boolean }).run, run);

    // The run has the request's input and a link to the document, which serves the bytes as sent.
    await h.engine.refresh();
    const docs = h.engine.state.playruns[run].input.documents as { id: string; url: string; name: string }[];
    assert.equal(docs.length, 1);
    assert.equal(docs[0].name, 'rfq.txt');
    const got = await fetch(docs[0].url.replace(/^http:\/\/[^/]+/, base), { headers: auth });
    assert.equal(await got.text(), '5,000 corrugated boxes, NJ');
    assert.equal((await fetch(docs[0].url.replace(/^http:\/\/[^/]+/, base))).status, 401, 'documents need the token too');

    await h.engine.runUntilIdle();
    const status = (await (await fetch(`${base}/v1/runs/${run}`, { headers: auth })).json()) as { status: string; steps: Record<string, { status: string }>; tasks: { step: string; status: string }[] };
    assert.equal(status.status, 'running');
    assert.equal(status.steps.shortlist.status, 'done');
    assert.equal(status.tasks.filter((t) => t.step === 'send' && t.status === 'awaiting_approval').length, 3);

    assert.equal((await fetch(`${base}/v1/requests`, { method: 'POST', headers: auth, body: JSON.stringify({ goal: 'nope' }) })).status, 404);
    assert.deepEqual(h.engine.errors, []);
  } finally {
    server.close();
    await h.close();
  }
});

test('requests for a goal with no play: each is planned on its own input; only a plan with a new kind of action waits for the owner', async () => {
  const h = await testEngine([{ id: 'pursuer', behavior: 'pursuer', rank: 1, handles: ['plan', 'pursue'] }]);
  try {
    const { engine } = h;
    const a = await engine.startRequest('box-quotes', { note: 'first buyer' }, 'api', { listener: 'api', key: 'a' });
    const b = await engine.startRequest('box-quotes', { note: 'second buyer' }, 'api', { listener: 'api', key: 'b' });
    await engine.runUntilIdle();
    const planOf = (run: string) => engine.state.tasks[engine.state.playruns[run].plan!];
    assert.notEqual(planOf(a).id, planOf(b).id, 'a plan per request');
    assert.equal((planOf(a).input as { input: { note: string } }).input.note, 'first buyer', 'the planner sees its own request');
    // No plan was approved yet: both wait for the owner, and no turn starts.
    assert.equal(planOf(a).status, 'awaiting_approval');
    assert.equal(planOf(b).status, 'awaiting_approval');
    assert.equal(Object.values(engine.state.tasks).filter((t) => (t.playrun === a || t.playrun === b) && t.step.startsWith('turn-')).length, 0);

    // The owner approves the first; the second still waits (it was asked before any approval).
    await engine.approve('dana', planOf(a).id, 'approve');
    await engine.runUntilIdle();
    assert.ok(Object.values(engine.state.tasks).some((t) => t.playrun === a && t.step === 'turn-1'));

    // A later request whose plan has no new kind of outside action goes ahead without asking.
    const c = await engine.startRequest('box-quotes', { note: 'third buyer' }, 'api', { listener: 'api', key: 'c' });
    await engine.runUntilIdle();
    assert.equal(planOf(c).status, 'done');
    assert.match(planOf(c).notes.map((n) => n.note).join(), /Approved without asking/);
    assert.ok(Object.values(engine.state.tasks).some((t) => t.playrun === c && t.step === 'turn-1'));

    // With plan_approval: every, each plan goes to the owner.
    const p = join(h.ex.customer, 'goals', 'box-quotes', 'GOAL.md');
    writeFileSync(p, readFileSync(p, 'utf8').replace(/^---\n/, '---\nplan_approval: every\n'));
    engine.reloadDefinitions();
    const d = await engine.startRequest('box-quotes', { note: 'fourth buyer' }, 'api', { listener: 'api', key: 'd' });
    await engine.runUntilIdle();
    assert.equal(planOf(d).status, 'awaiting_approval');
  } finally {
    await h.close();
  }
});
