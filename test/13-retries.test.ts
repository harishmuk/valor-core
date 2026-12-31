import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MIN, testEngine } from './helpers.js';

test('an actor that errors ends its try at once; the retry waits out the backoff; each try has its own key', async () => {
  // A service that fails twice, then works. It records the idempotency key of every call.
  const keys: string[] = [];
  let calls = 0;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      calls++;
      keys.push(String(req.headers['idempotency-key']));
      if (calls <= 2) {
        res.writeHead(503).end();
        return;
      }
      const { brief } = JSON.parse(body);
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ output: { shortlist: brief.task }, notes: 'ok' }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;

  const h = await testEngine([
    { id: 'flaky', behavior: 'good', kind: 'service', handles: ['shortlist'], adapter: { type: 'http', url: `http://127.0.0.1:${port}/` }, rank: 0 },
    { id: 'alpha', behavior: 'good', rank: 1 },
  ]);
  try {
    // The shortlist step gets three tries per actor and a one-minute backoff.
    const playFile = join(h.ex.customer, 'plays', 'vendor-rfq', 'PLAY.md');
    writeFileSync(playFile, readFileSync(playFile, 'utf8').replace(/\n {2}- id: shortlist\n/, '\n  - id: shortlist\n    tries_per_actor: 3\n    retry_backoff: 1m\n'));
    h.engine.reloadDefinitions();

    const run = await h.engine.startGoal('q1-boxes', 'person:dana', { input: { shortlist_size: 3 } });
    await h.engine.runUntilIdle();
    const task = () => Object.values(h.engine.state.tasks).find((t) => t.playrun === run && t.step === 'shortlist')!;
    const tries = () => task().attempts.map((id) => h.engine.state.attempts[id]);

    // First try failed straight away (no 30-minute wait), and the second waits for the backoff.
    assert.equal(calls, 1);
    assert.equal(tries()[0].status, 'failed');
    assert.match(tries()[0].endReason ?? '', /actor error: service answered HTTP 503/);
    assert.equal(tries().length, 1, 'no new try before the backoff');

    h.clock.advance(MIN + 1000);
    await h.engine.runUntilIdle();
    assert.equal(calls, 2);
    assert.equal(tries().length, 2);
    h.clock.advance(MIN + 1000);
    await h.engine.runUntilIdle();
    assert.equal(tries().length, 2, 'the backoff doubled: two minutes now');
    h.clock.advance(MIN + 1000);
    await h.engine.runUntilIdle();
    assert.equal(calls, 3);
    assert.deepEqual(h.engine.errors, []);
    // Every try of agent work has its own key; never empty.
    assert.equal(new Set(keys).size, 3);
    assert.ok(keys.every((k) => k.startsWith('idem_')));
  } finally {
    server.close();
    await h.close();
  }
});

test('an approved action keeps one idempotency key across tries', async () => {
  const h = await testEngine([{ id: 'alpha', behavior: 'good', rank: 1 }]);
  try {
    const { engine } = h;
    await engine.startGoal('q1-boxes', 'person:dana', { input: { shortlist_size: 3 } });
    await engine.runUntilIdle();
    const send = Object.values(engine.state.tasks).find((t) => t.step === 'send' && t.status === 'awaiting_approval')!;
    await engine.approve('sam', send.id, 'approve');
    await engine.refresh();
    const k1 = engine.brief(engine.state.tasks[send.id], 'att_one').idempotencyKey;
    const k2 = engine.brief(engine.state.tasks[send.id], 'att_two').idempotencyKey;
    assert.equal(k1, k2);
    const other = Object.values(engine.state.tasks).find((t) => t.step === 'draft')!;
    assert.notEqual(engine.brief(other, 'att_one').idempotencyKey, engine.brief(other, 'att_two').idempotencyKey);
  } finally {
    await h.close();
  }
});
