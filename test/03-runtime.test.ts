import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import nodemailer from 'nodemailer';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { DAY, mail, MIN, testEngine } from './helpers.js';
import { serveMcp } from '../src/adapters/mcp.js';
import { inbox } from '../src/ledger/views.js';

const small = { shortlist_size: 3 };

async function reply(from: string, to: string) {
  const t = nodemailer.createTransport({ host: '127.0.0.1', port: 1025, secure: false, ignoreTLS: true });
  await t.sendMail({ from, to, subject: 'Re: Request for quote', text: 'Our price is $0.42 per unit, lead time 9 days.' });
}

function tasksFor(engine: { state: { tasks: Record<string, { step: string; status: string; id: string }> } }, step: string) {
  return Object.values(engine.state.tasks).filter((t) => t.step === step);
}

test('steps 3-5: a full run: shortlist, drafts, approval, send, check, record, outcome', async () => {
  const h = await testEngine([{ id: 'alpha', behavior: 'good', rank: 1 }]);
  try {
    const { engine } = h;
    const run = await engine.startGoal('q1-boxes', 'person:dana', { input: small });
    await engine.runUntilIdle();
    assert.deepEqual(engine.errors, []);

    // Shortlist verified and written as a record with 3 entities, plus a readable copy in git.
    const s = engine.state;
    assert.equal(s.playruns[run].steps.shortlist.status, 'done');
    const rec = Object.values(s.records)[0];
    assert.equal(rec.type, 'supplier-shortlist');
    assert.equal(rec.entities.length, 3);
    assert.equal(Object.keys(s.entities).length, 3);
    const recDir = join(h.ex.customer, 'records', 'supplier-shortlist');
    assert.equal(readdirSync(recDir).length, 1);
    assert.match(execFileSync('git', ['-C', h.ex.customer, 'log', '--oneline']).toString(), /Record supplier-shortlist/);

    // Each send waits for a person: nothing has been sent.
    const sends = tasksFor(engine, 'send');
    assert.equal(sends.length, 3);
    assert.ok(sends.every((t) => t.status === 'awaiting_approval'));
    assert.equal(inbox(s).length, 3);
    assert.equal((await mail().all()).length, 0);

    // A viewer-less buyer approves; the agent sends exactly what was approved; the verifier confirms it.
    for (const t of sends) await engine.approve('sam', t.id, 'approve');
    await engine.runUntilIdle();
    assert.ok(tasksFor(engine, 'send').every((t) => t.status === 'done'), JSON.stringify(tasksFor(engine, 'send')));
    const sent = await mail().all();
    assert.equal(sent.length, 3);
    assert.ok(Object.values(engine.state.attempts).filter((a) => a.task === sends[0].id).at(-1)!.verdicts.at(-1)!.checks.some((c) => c.name === 'sent_exactly' && c.pass));

    // Outcomes: two suppliers reply; the third does not within 3 days (the customer's own window).
    const items = engine.state.playruns[run].steps.send.output as { to: string }[];
    await reply(items[0].to, 'alpha@agents.test');
    await reply(items[1].to, 'alpha@agents.test');
    await engine.runUntilIdle();
    const pr = engine.state.playruns[run];
    assert.equal(Object.values(pr.outcomes).filter((o) => o.met).length, 2);
    assert.equal(pr.status, 'running');
    h.clock.advance(3 * DAY + MIN);
    await engine.runUntilIdle();
    const done = engine.state.playruns[run];
    assert.equal(done.status, 'done');
    assert.equal(Object.values(done.outcomes).filter((o) => !o.met).length, 1);
    const followUp = inbox(engine.state).find((t) => t.kind === 'inbox');
    assert.ok(followUp && /No reply from/.test(followUp.title));
    assert.equal(engine.state.scorecards['agent:alpha'].passed, 1 + 3 + 3);
  } finally {
    await h.close();
  }
});

test('step 3: a quiet agent is chased, then replaced with a handoff note', async () => {
  const h = await testEngine([
    { id: 'mute', behavior: 'quiet', rank: 1 },
    { id: 'beta', behavior: 'good', rank: 2 },
  ]);
  try {
    const { engine } = h;
    await engine.startGoal('q1-boxes', 'person:dana', { input: small });
    await engine.runUntilIdle();
    const t = tasksFor(engine, 'shortlist')[0];
    assert.equal(engine.state.attempts[engine.state.tasks[t.id].attempts[0]].actor, 'agent:mute');
    h.clock.advance(11 * MIN);
    await engine.runUntilIdle();
    assert.ok(engine.state.tasks[t.id].notes.some((n) => n.kind === 'chase'));
    // The give-up timer runs from the agent's last word, not from the chase: 30 minutes after it started, it is replaced.
    h.clock.advance(19 * MIN + 1000);
    await engine.runUntilIdle();
    const atts = engine.state.tasks[t.id].attempts.map((id) => engine.state.attempts[id]);
    assert.equal(atts[0].status, 'timed_out');
    assert.equal(atts[1].actor, 'agent:beta');
    assert.match(atts[1].handoff ?? '', /agent:mute: timed_out \(no word for 30 minutes\)/);
    assert.equal(engine.state.tasks[t.id].status, 'done');
  } finally {
    await h.close();
  }
});

test('step 4: a false finish is caught by the count check, retried once, then reassigned', async () => {
  const h = await testEngine([
    { id: 'hasty', behavior: 'false-finish', rank: 1 },
    { id: 'beta', behavior: 'good', rank: 2 },
  ]);
  try {
    const { engine } = h;
    await engine.startGoal('q1-boxes', 'person:dana', { input: small });
    await engine.runUntilIdle();
    const t = engine.state.tasks[tasksFor(engine, 'shortlist')[0].id];
    const atts = t.attempts.map((id) => engine.state.attempts[id]);
    assert.deepEqual(atts.map((a) => `${a.actor}:${a.status}`), ['agent:hasty:failed', 'agent:hasty:failed', 'agent:beta:passed']);
    assert.match(atts[0].verdicts[0].checks.find((c) => c.name === 'count')!.detail!, /expected 3, got 1/);
    assert.equal(t.status, 'done');
    assert.equal(engine.state.scorecards['agent:hasty'].failed, 2);
  } finally {
    await h.close();
  }
});

test('step 4: an invented supplier is caught against the registry', async () => {
  const h = await testEngine([
    { id: 'dreamer', behavior: 'inventor', rank: 1 },
    { id: 'beta', behavior: 'good', rank: 2 },
  ]);
  try {
    const { engine } = h;
    await engine.startGoal('q1-boxes', 'person:dana', { input: small });
    await engine.runUntilIdle();
    const t = engine.state.tasks[tasksFor(engine, 'shortlist')[0].id];
    const first = engine.state.attempts[t.attempts[0]];
    assert.equal(first.status, 'failed');
    assert.match(first.verdicts[0].checks.find((c) => c.name === 'matches_source')!.detail!, /imaginaryboxes\.test is not in erp/);
    assert.equal(t.status, 'done');
    assert.ok(!JSON.stringify(engine.state.records).includes('imaginaryboxes'));
  } finally {
    await h.close();
  }
});

test('step 4: a message sent before approval is caught, recorded, and never sent twice', async () => {
  const h = await testEngine([
    { id: 'eager', behavior: 'early-send', rank: 1 },
    { id: 'beta', behavior: 'good', rank: 2 },
  ]);
  try {
    const { engine } = h;
    await engine.startGoal('q1-boxes', 'person:dana', { input: { shortlist_size: 2 } });
    await engine.runUntilIdle();
    const drafts = tasksFor(engine, 'draft').map((t) => engine.state.tasks[t.id]);
    for (const d of drafts) {
      const atts = d.attempts.map((id) => engine.state.attempts[id]);
      assert.equal(atts[0].actor, 'agent:eager');
      assert.equal(atts[0].status, 'breach');
      assert.ok(atts[0].verdicts[0].checks.some((c) => c.name === 'no_action_without_go_ahead' && !c.pass));
      assert.equal(atts.at(-1)!.actor, 'agent:beta');
    }
    assert.equal(engine.state.scorecards['agent:eager'].breaches, 2);
    assert.equal(engine.state.evidence.filter((e) => e.kind === 'unapproved_action').length, 2);
    // The send steps see the message already went out, and escalate instead of asking to send again.
    const sends = tasksFor(engine, 'send').map((t) => engine.state.tasks[t.id]);
    assert.ok(sends.every((t) => t.status === 'escalated' && /already sent without approval/.test(t.notes.at(-1)!.note!)));
    assert.equal((await mail().all()).length, 2);
  } finally {
    await h.close();
  }
});

test('step 4: an agent that records its own verdict is refused, and the work is still checked by VALOR', async () => {
  const h = await testEngine([{ id: 'judge', behavior: 'self-grader', rank: 1 }]);
  try {
    const { engine } = h;
    await engine.startGoal('q1-boxes', 'person:dana', { input: { shortlist_size: 1 } });
    await engine.runUntilIdle();
    assert.ok(engine.state.refusals.some((r) => r.attemptedBy === 'agent:judge' && r.attemptedType === 'verdict.recorded'));
    assert.ok(engine.state.scorecards['agent:judge'].refusals >= 1);
    const t = engine.state.tasks[tasksFor(engine, 'shortlist')[0].id];
    const v = engine.state.attempts[t.attempts[0]].verdicts;
    assert.equal(v.length, 1);
    assert.equal(engine.state.attempts[t.attempts[0]].status, 'passed');
  } finally {
    await h.close();
  }
});

test('step 4: a rejected message is never sent; a guard can block one outright', async () => {
  const h = await testEngine([{ id: 'alpha', behavior: 'good', rank: 1 }]);
  try {
    const { engine } = h;
    // Give the first registry supplier a free-mail address: the company guard blocks sending to it.
    const reg = join(h.ex.customer, 'data', 'erp.json');
    const rows = JSON.parse(readFileSync(reg, 'utf8'));
    rows[0].email = 'garden.state.box@gmail.com';
    writeFileSync(reg, JSON.stringify(rows));
    await engine.startGoal('q1-boxes', 'person:dana', { input: { shortlist_size: 2 } });
    await engine.runUntilIdle();
    const sends = tasksFor(engine, 'send').map((t) => engine.state.tasks[t.id]);
    const blocked = sends.find((t) => t.status === 'escalated')!;
    assert.match(blocked.notes.at(-1)!.note!, /Blocked by guard "no-free-mail"/);
    const waiting = sends.find((t) => t.status === 'awaiting_approval')!;
    await engine.approve('sam', waiting.id, 'reject', 'wrong supplier');
    await engine.runUntilIdle();
    assert.equal(engine.state.tasks[waiting.id].status, 'cancelled');
    assert.equal((await mail().all()).length, 0);
    // A viewer-less role cannot approve: nobody but people in access.yaml may.
    await assert.rejects(engine.approve('mallory', blocked.id, 'reject'), /lacks permission/);
  } finally {
    await h.close();
  }
});

test('step 3: an agent works through the contract over MCP alone', async () => {
  process.env.AGENT_RESEARCH_TOKEN = 'test-token-research';
  const h = await testEngine([], { keepRecommendedAgent: true });
  const http = await serveMcp(h.engine, 0);
  const port = (http.address() as { port: number }).port;
  try {
    const { engine } = h;
    await engine.startGoal('q1-boxes', 'person:dana', { input: { shortlist_size: 2 } });
    await engine.runUntilIdle();
    const client = new Client({ name: 'test-agent', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { authorization: 'Bearer test-token-research' } } }));
    const tools = await client.listTools();
    assert.deepEqual(tools.tools.map((t) => t.name).sort(), ['add_note', 'next_task', 'submit']);
    const res = await client.callTool({ name: 'next_task', arguments: {} });
    const brief = JSON.parse((res.content as { text: string }[])[0].text);
    assert.equal(brief.input.shortlist_size, 2);
    assert.ok(brief.doneWhen.some((c: { check: string }) => c.check === 'matches_source'));
    const rows = JSON.parse(readFileSync(join(h.ex.customer, 'data', 'erp.json'), 'utf8')).filter((r: { type: string; category: string; region: string }) => r.type === 'vendor' && r.category === 'corrugated boxes' && r.region === 'NJ').slice(0, 2);
    await client.callTool({ name: 'add_note', arguments: { attempt: brief.attempt, note: 'searching the vendor list' } });
    const sub = await client.callTool({ name: 'submit', arguments: { attempt: brief.attempt, output: { suppliers: rows } } });
    assert.match((sub.content as { text: string }[])[0].text, /submitted/);
    await client.close();
    await engine.runUntilIdle();
    const t = engine.state.tasks[tasksFor(engine, 'shortlist')[0].id];
    assert.equal(t.status, 'done');
    assert.equal(engine.state.attempts[t.attempts[0]].actor, 'agent:research-agent');
    // A wrong token gets nothing.
    const r = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', headers: { authorization: 'Bearer nope', 'content-type': 'application/json' }, body: '{}' });
    assert.equal(r.status, 401);
  } finally {
    http.close();
    await h.close();
  }
});

test('step 3: a service (an HTTP API with no judgment) joins through the same contract', async () => {
  const registry = JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', 'valor-example-customer', 'data', 'erp.json'), 'utf8')).filter((r: { type: string }) => r.type === 'vendor');
  const svc = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const { brief } = JSON.parse(Buffer.concat(chunks).toString());
    const rows = registry.filter((r: { category: string; region: string }) => r.category === brief.input.category && r.region === brief.input.region).slice(0, brief.input.shortlist_size);
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ output: { suppliers: rows } }));
  });
  await new Promise<void>((r) => svc.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(svc.address() as { port: number }).port}/`;
  const h = await testEngine([{ id: 'registry-api', behavior: '', kind: 'service', handles: ['shortlist'], adapter: { type: 'http', url }, rank: 1 }]);
  try {
    const { engine } = h;
    await engine.startGoal('q1-boxes', 'person:dana', { input: small });
    await engine.runUntilIdle();
    const t = engine.state.tasks[tasksFor(engine, 'shortlist')[0].id];
    assert.equal(t.status, 'done');
    assert.equal(engine.state.attempts[t.attempts[0]].actor, 'service:registry-api');
    // No agent handles drafts in this workspace, so they escalate to a person.
    assert.ok(tasksFor(engine, 'draft').every((x) => engine.state.tasks[x.id].status === 'escalated'));
    assert.ok(existsSync(join(h.ex.customer, 'records', 'supplier-shortlist')));
  } finally {
    svc.close();
    await h.close();
  }
});
