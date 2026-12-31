import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import { testEngine } from './helpers.js';
import { catalog } from '../src/runtime/engine.js';
import { makeTestAgents } from '../src/adapters/testAgents.js';
import { reviewCases, runEvals } from '../src/runtime/evals.js';
import type { LocalAgent } from '../src/runtime/actors.js';

test('catalog: what agents and services can do, by capability, and work routed to a capability', async () => {
  const h = await testEngine([{ id: 'alpha', behavior: 'good', rank: 1 }]);
  try {
    const agents = join(h.ex.customer, 'agents');
    writeFileSync(
      join(agents, 'freight-desk.yaml'),
      YAML.stringify({ id: 'freight-desk', kind: 'service', handles: [], can: [{ name: 'freight-quote', description: 'LTL and FTL freight quotes in the US' }], adapter: { type: 'http', url: 'http://127.0.0.1:9/' } }),
    );
    writeFileSync(
      join(agents, 'broker.yaml'),
      YAML.stringify({ id: 'broker', kind: 'agent', handles: [], can: [{ name: 'freight-quote', description: 'LTL and FTL freight quotes in the US' }, { name: 'insurance-quote', description: 'Cargo insurance quotes' }], adapter: { type: 'local', name: 'good' }, rank: 1 }),
    );
    h.engine.reloadDefinitions();
    const c = catalog(h.engine.ws);
    assert.deepEqual(
      c.map((x) => [x.capability, x.actors.sort()]),
      [
        ['freight-quote', ['agent:broker', 'service:freight-desk']],
        ['insurance-quote', ['agent:broker']],
      ],
    );
    // Work routed to a capability goes to whoever can do it, best rank first.
    const candidates = (h.engine as unknown as { candidates: (t: unknown, s: unknown) => string[] }).candidates.bind(h.engine);
    const task = { id: 'task_x', step: 'x', kind: 'agent_task', input: { adhoc: { route: 'freight-quote' } } };
    assert.deepEqual(candidates(task, undefined), ['agent:broker', 'service:freight-desk']);
  } finally {
    await h.close();
  }
});

test('budgets: reported costs add up per run; over the budget, the next try waits for a person', async () => {
  let good: LocalAgent | undefined;
  const h = await testEngine([{ id: 'pricey', behavior: 'pricey', rank: 1 }], {
    extraAgents: {
      // The good agent, reporting $0.40 for every hand-in.
      pricey: ((b, c) => good!(b, Object.assign(Object.create(Object.getPrototypeOf(c)), c, { submit: (bb: never, r: Record<string, unknown>) => c.submit(bb, { ...r, cost: { usd: 0.4, tokens: 1200 } }) }))) as LocalAgent,
    },
  });
  good = makeTestAgents({ registryPath: join(h.ex.customer, 'data', 'erp.json') }).good;
  try {
    const goalFile = join(h.ex.customer, 'goals', 'q1-boxes', 'GOAL.md');
    writeFileSync(goalFile, readFileSync(goalFile, 'utf8').replace(/^---\n/, '---\nbudget: { per_run_usd: 1.0 }\n'));
    h.engine.reloadDefinitions();
    const run = await h.engine.startGoal('q1-boxes', 'person:dana', { input: { shortlist_size: 3 } });
    await h.engine.runUntilIdle();
    // Shortlist and three drafts ran (the drafts at the same time, each started under the budget): $1.60.
    assert.ok(Math.abs(h.engine.runCost(run) - 1.6) < 1e-9, String(h.engine.runCost(run)));
    // Now over $1.00: an approved send does not start a new try; it waits for a person.
    const send = Object.values(h.engine.state.tasks).find((t) => t.playrun === run && t.step === 'send' && t.status === 'awaiting_approval')!;
    await h.engine.approve('sam', send.id, 'approve');
    await h.engine.runUntilIdle();
    const waiting = h.engine.state.tasks[send.id];
    assert.equal(waiting.status, 'escalated');
    assert.equal(waiting.attempts.length, 0);
    assert.match(JSON.stringify(waiting), /Budget reached for this run: \$1\.60 of \$1\.00/);
    assert.ok(Math.abs(h.engine.goalCostOn('q1-boxes') - 1.6) < 1e-9);
  } finally {
    await h.close();
  }
});

test('reviews become eval cases: an approved action judges the step that wrote it, a correction sets the right answer', async () => {
  const h = await testEngine([{ id: 'alpha', behavior: 'good', rank: 1 }]);
  try {
    const { engine } = h;
    await engine.startGoal('q1-boxes', 'person:dana', { input: { shortlist_size: 3 } });
    await engine.runUntilIdle();
    const sends = Object.values(engine.state.tasks).filter((t) => t.step === 'send' && t.status === 'awaiting_approval');
    await engine.approve('sam', sends[0].id, 'approve');
    await engine.approve('sam', sends[1].id, 'approve');
    // The third draft was wrong: the person fixes the subject line.
    const third = Object.values(engine.state.tasks).find((t) => t.step === 'draft' && t.item === sends[2].item)!;
    const out = third.output as Record<string, unknown>;
    await engine.correct('sam', { task: third.id, verdict: 'rework', before: out, after: { ...out, subject: 'RFQ: 5,000 corrugated boxes' } });
    await engine.refresh();

    const cases = reviewCases(engine);
    assert.equal(cases.length, 3);
    assert.ok(cases.every((c) => c.play === 'vendor-rfq' && c.step === 'draft'));
    assert.deepEqual(cases.map((c) => c.from).sort(), ['approval', 'approval', 'correction']);
    assert.equal(cases.find((c) => c.from === 'correction')!.reference.fields.subject, 'RFQ: 5,000 corrugated boxes');

    // The play's evals now include them: the good agent repeats what was approved, and misses the correction.
    const results = await runEvals(engine, engine.ws.plays['vendor-rfq'].def, { actor: 'agent:alpha', label: 'with-reviews' });
    const fromReviews = results.filter((r) => r.case.startsWith('review-'));
    assert.equal(fromReviews.length, 3);
    assert.equal(fromReviews.filter((r) => r.score === 1).length, 2);
    assert.ok(fromReviews.some((r) => r.score < 1));
  } finally {
    await h.close();
  }
});
