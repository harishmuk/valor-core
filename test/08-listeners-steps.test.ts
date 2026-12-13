import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import nodemailer from 'nodemailer';
import YAML from 'yaml';
import { testEngine, MIN, DAY } from './helpers.js';
import { Engine } from '../src/runtime/engine.js';
import { compileWorkspace } from '../src/compiler/compile.js';
import { LocalAgent } from '../src/runtime/actors.js';

function writeFile(path: string, text: string) {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
}

test('listener runner: a new item starts the goal once, on schedule, and never twice, even after a restart', async () => {
  const h = await testEngine([]);
  try {
    const { engine, ex } = h;
    writeFile(join(ex.customer, 'listeners', 'new-request.yaml'), YAML.stringify({ id: 'new-request', resource: 'erp', query: 'open_requisitions', every: '5m', dedupe_key: 'id', start: { goal: 'q1-boxes', input_from_item: { category: 'category', region: 'region' } }, enabled: true }));
    engine.reloadDefinitions();
    assert.deepEqual(compileWorkspace(engine.ws).errors, []);

    await engine.tick();
    await engine.tick();
    let runs = Object.values(engine.state.playruns);
    assert.equal(runs.length, 1);
    assert.deepEqual(runs[0].trigger, { listener: 'new-request', key: 'req-1' });
    assert.equal(runs[0].startedBy, 'runtime:listeners');
    assert.equal(runs[0].input.category, 'corrugated boxes');

    // A second request arrives; it is picked up on the next poll, not before.
    const reqFile = join(ex.customer, 'data', 'erp.json');
    const reqs = JSON.parse(readFileSync(reqFile, 'utf8'));
    reqs.push({ type: 'requisition', id: 'req-2', category: 'pallets', region: 'PA', status: 'open' }, { type: 'requisition', id: 'req-3', category: 'pallets', region: 'PA', status: 'closed' });
    writeFileSync(reqFile, JSON.stringify(reqs));
    await engine.tick();
    assert.equal(Object.values(engine.state.playruns).length, 1, 'waits for the schedule');
    h.clock.advance(5 * MIN + 1000);
    await engine.tick();
    runs = Object.values(engine.state.playruns);
    assert.deepEqual(runs.map((r) => r.trigger?.key).sort(), ['req-1', 'req-2']);
    assert.equal(runs.find((r) => r.trigger?.key === 'req-2')!.input.region, 'PA');

    // A fresh runtime on the same ledger reads what already started and starts nothing again.
    const again = new Engine({ workspaceDir: ex.customer, ledger: h.ledger, workspaceId: engine.workspace });
    await again.init();
    await again.runListeners();
    await again.refresh();
    assert.equal(Object.values(again.state.playruns).length, 2);
  } finally {
    await h.close();
  }
});

test('steps: call a source, compute, wait for a time, wait for an event (and give up when it does not come)', async () => {
  const h = await testEngine([]);
  try {
    const { engine, ex } = h;
    writeFile(
      join(ex.customer, 'plays', 'probe', 'PLAY.md'),
      `---
id: probe
version: 1
title: Probe the core steps
inputs:
  category: { type: string, default: corrugated boxes }
  region: { type: string, default: NJ }
  from: { type: string, default: sales@gardenstatebox.test }
steps:
  - { id: lookup, kind: call_source, title: Look up suppliers, resource: erp, query: vendors, params: { category: "{{category}}", region: "{{region}}" } }
  - { id: how-many, kind: compute, title: Count them, fn: count, args: { from: "{{steps.lookup}}" } }
  - { id: pause, kind: wait, title: Wait an hour, for: time, duration: 1h }
  - { id: reply, kind: wait, title: Wait for a reply, for: event, source: mail, query: replies, params: { from: "{{from}}" }, timeout: 1d }
---
`,
    );
    writeFile(join(ex.customer, 'goals', 'probe-goal', 'GOAL.md'), '---\nid: probe-goal\ntitle: Probe\nowner: dana\nplay: probe\n---\n');
    engine.reloadDefinitions();
    assert.deepEqual(compileWorkspace(engine.ws).errors, []);

    const run = await engine.startGoal('probe-goal', 'person:dana');
    await engine.runUntilIdle();
    let r = engine.state.playruns[run];
    assert.equal((r.steps.lookup.output as unknown[]).length, 12);
    assert.equal(r.steps['how-many'].output, 12);
    assert.equal(r.steps.pause.status, 'started');
    h.clock.advance(61 * MIN);
    await engine.runUntilIdle();
    r = engine.state.playruns[run];
    assert.equal(r.steps.pause.status, 'done');
    assert.equal(r.steps.reply.status, 'started');
    const t = nodemailer.createTransport({ host: '127.0.0.1', port: 1025, secure: false, ignoreTLS: true });
    await t.sendMail({ from: 'sales@gardenstatebox.test', to: 'buyer@example.test', subject: 'Re: quote', text: 'Here is our quote.' });
    await new Promise((res) => setTimeout(res, 300));
    await engine.runUntilIdle();
    r = engine.state.playruns[run];
    assert.equal(r.steps.reply.status, 'done');
    assert.equal(r.status, 'done');

    // No reply from someone else: the wait gives up after its timeout and the run fails.
    const run2 = await engine.startGoal('probe-goal', 'person:dana', { input: { from: 'sales@raritancorrugated.test' } });
    await engine.runUntilIdle();
    h.clock.advance(61 * MIN);
    await engine.runUntilIdle();
    assert.equal(engine.state.playruns[run2].steps.reply.status, 'started');
    h.clock.advance(DAY + MIN);
    await engine.runUntilIdle();
    assert.equal(engine.state.playruns[run2].steps.reply.status, 'failed');
    assert.equal(engine.state.playruns[run2].status, 'failed');
  } finally {
    await h.close();
  }
});

test('pointer outputs: an agent writes into an outside system; VALOR reads it back before believing it', async () => {
  let crmFile = '';
  const writer: LocalAgent = async (b, c) => {
    const rows = JSON.parse(readFileSync(crmFile, 'utf8'));
    const id = `Q-${rows.length + 101}`;
    rows.push({ id, customer: b.input.customer, amount: b.input.amount });
    writeFileSync(crmFile, JSON.stringify(rows));
    await c.submit(b, { pointer: { system: 'crm', id, url: `crm://quotes/${id}` }, output: { note: 'saved' } });
  };
  const liar: LocalAgent = async (b, c) => {
    await c.submit(b, { pointer: { system: 'crm', id: 'Q-999' }, output: { note: 'saved, trust me' } });
  };
  const h = await testEngine(
    [
      { id: 'liar', behavior: 'crm-liar', rank: 1, handles: ['save'] },
      { id: 'writer', behavior: 'crm-writer', rank: 2, handles: ['save'] },
    ],
    { extraAgents: { 'crm-writer': writer, 'crm-liar': liar } },
  );
  try {
    const { engine, ex } = h;
    crmFile = join(ex.customer, 'data', 'crm.json');
    writeFileSync(crmFile, '[]');
    writeFile(join(ex.customer, 'sources', 'crm.yaml'), YAML.stringify({ id: 'crm', connector: 'file', config: { path: 'data/crm.json' }, queries: { by_id: { find: { id: '{{id}}' } } } }));
    writeFile(
      join(ex.customer, 'plays', 'save-quote', 'PLAY.md'),
      `---
id: save-quote
version: 1
title: Save a quote in the CRM
inputs:
  customer: { type: string, default: C-0042 }
  amount: { type: number, default: 2100 }
steps:
  - id: save
    kind: agent_task
    title: Save the quote for {{customer}}
    output: { type: pointer }
    done_checks:
      - { check: read_back, source: crm, query: by_id }
    chase_after: 10m
    give_up_after: 30m
---
`,
    );
    writeFile(join(ex.customer, 'goals', 'save-goal', 'GOAL.md'), '---\nid: save-goal\ntitle: Save a quote\nowner: dana\nplay: save-quote\n---\n');
    engine.reloadDefinitions();
    assert.deepEqual(compileWorkspace(engine.ws).errors, []);

    await engine.startGoal('save-goal', 'person:dana');
    await engine.runUntilIdle();
    const t = Object.values(engine.state.tasks).find((x) => x.step === 'save')!;
    const atts = t.attempts.map((id) => engine.state.attempts[id]);
    assert.equal(atts[0].actor, 'agent:liar');
    assert.equal(atts[0].status, 'failed');
    assert.match(atts[0].verdicts[0].checks.find((c) => c.name === 'read_back')!.detail!, /Q-999 not found in crm/);
    assert.equal(atts.at(-1)!.actor, 'agent:writer');
    assert.equal(atts.at(-1)!.status, 'passed');
    assert.equal(t.status, 'done');
    assert.deepEqual((t.output as { pointer: { id: string } }).pointer.id, 'Q-101');
    assert.equal(Object.keys(engine.state.records).length, 0, 'a pointer output keeps no copy of the record');
  } finally {
    await h.close();
  }
});
