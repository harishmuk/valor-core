import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { testEngine } from './helpers.js';
import { Learn } from '../src/runtime/learn.js';
import { Planner } from '../src/runtime/planner.js';
import { meanScore } from '../src/runtime/evals.js';
import { inbox } from '../src/ledger/views.js';
import { compileWorkspace } from '../src/compiler/compile.js';

test('step 9: a correction becomes an eval case and a proposed change, which reaches the owner only if it scores better', async () => {
  const h = await testEngine([{ id: 'alpha', behavior: 'good', rank: 1 }]);
  try {
    const { engine } = h;
    await engine.startGoal('q1-boxes', 'person:dana', { input: { shortlist_size: 3 } });
    await engine.runUntilIdle();
    const shortlist = Object.values(engine.state.tasks).find((t) => t.step === 'shortlist')!;
    const registry = JSON.parse(readFileSync(join(h.ex.customer, 'data', 'suppliers.json'), 'utf8'));
    const iso = registry.filter((r: { category: string; region: string; iso9001: boolean }) => r.category === 'corrugated boxes' && r.region === 'NJ' && r.iso9001).slice(0, 3);
    // Dana: two of these are fine, one is not ISO 9001 certified. Every shortlist should require it.
    await engine.correct('dana', { task: shortlist.id, verdict: 'rework', reasonTags: ['require:iso9001=true'], note: 'Only ISO 9001 certified suppliers', reach: 'play', after: { suppliers: iso } });
    // A second correction that would make things worse.
    await engine.correct('dana', { task: shortlist.id, verdict: 'note', reasonTags: ['require:region=NY'], note: 'testing a bad rule', reach: 'play' });

    const learn = new Learn(engine);
    const proposals = await learn.run({ actor: 'agent:alpha' });
    assert.equal(proposals.length, 2);
    const [good, bad] = proposals;
    assert.equal(good.status, 'open');
    assert.ok(meanScore(good.checks!.evals) > meanScore(good.checks!.current), JSON.stringify([good.checks!.evals, good.checks!.current]));
    assert.ok(good.checks!.evals.some((e) => e.case.startsWith('correction-')), 'the correction became an eval case');
    assert.equal(learn.changes.blockers(good), null);
    assert.equal(bad.status, 'withdrawn');
    assert.match(bad.reason!, /scores .* against/);
    // Running Learn again does not propose the same thing twice.
    assert.equal((await learn.run({ actor: 'agent:alpha' })).length, 0);

    await learn.changes.approve('dana', good.id);
    const play = engine.ws.plays['vendor-rfq'].def;
    assert.equal(play.version, 2);
    const run = await engine.startGoal('q1-boxes', 'person:dana', { input: { shortlist_size: 3 } });
    await engine.runUntilIdle();
    const rows = (engine.state.playruns[run].steps.shortlist.output as { suppliers: { iso9001: unknown }[] }).suppliers;
    assert.equal(rows.length, 3);
    assert.ok(rows.every((r) => String(r.iso9001) === 'true'));
  } finally {
    await h.close();
  }
});

test('step 10: a goal with no play: the agent plans, the owner approves, reviews 3 runs, then the approach is saved as a play', async () => {
  const h = await testEngine([{ id: 'plotter', behavior: 'planner', rank: 1, handles: ['plan', 'shortlist'] }]);
  try {
    const { engine } = h;
    mkdirSync(join(h.ex.customer, 'goals', 'pallet-sourcing'), { recursive: true });
    writeFileSync(
      join(h.ex.customer, 'goals', 'pallet-sourcing', 'GOAL.md'),
      `---
id: pallet-sourcing
title: Find three certified pallet suppliers in Pennsylvania
owner: dana
input: { category: pallets, region: PA, shortlist_size: 3 }
done_when:
  - { check: count, path: suppliers, equals: 3 }
  - { check: matches_source, path: suppliers, source: supplier-registry, query: by_domain, key: domain, fields: [name, region], sample: 1 }
runs_reviewed_by_owner: 3
propose_play_after: 3
---
No play for this yet.
`,
    );
    engine.reloadDefinitions();
    assert.deepEqual(compileWorkspace(engine.ws).errors, []);
    await assert.rejects(engine.startGoal('pallet-sourcing'), /no play/);

    const planner = new Planner(engine);
    const planTask = await planner.start('pallet-sourcing', 'person:dana');
    await engine.runUntilIdle();
    const pt = engine.state.tasks[planTask];
    assert.equal(pt.status, 'awaiting_approval');
    assert.ok(engine.state.attempts[pt.attempts[0]].verdicts[0].checks.some((c) => c.name === 'plan_compiles' && c.pass));
    // A buyer cannot approve a plan; the owner can.
    await assert.rejects(engine.approve('sam', planTask, 'approve'), /lacks permission approve:plans/);
    await engine.approve('dana', planTask, 'approve');
    await engine.runUntilIdle();

    for (let i = 1; i <= 3; i++) {
      if (i > 1) await planner.start('pallet-sourcing', 'person:dana');
      await engine.runUntilIdle();
      const review = inbox(engine.state).find((t) => t.step === 'review');
      assert.ok(review, `run ${i} waits for the owner's review`);
      assert.match(review!.title, new RegExp(`Review run ${i} of 3`));
      await engine.approve('dana', review!.id, 'approve');
      await engine.runUntilIdle();
    }
    const runs = Object.values(engine.state.playruns).filter((r) => r.play === 'pallet-sourcing-plan');
    assert.equal(runs.length, 3);
    assert.ok(runs.every((r) => r.status === 'done' && r.outcomes.done_when?.met));
    assert.equal(Object.values(engine.state.tasks).filter((t) => t.kind === 'plan').length, 1, 'later runs reuse the approved plan');

    const p = planner.maybeProposePlay('pallet-sourcing')!;
    assert.ok(p);
    const checked = await planner.changes.check(p.id);
    assert.equal(checked.checks!.compile.filter((d) => d.severity === 'error').length, 0);
    assert.equal(checked.checks!.replay.runs, 3);
    assert.equal(checked.checks!.replay.newlyFailing.length, 0);
    await planner.changes.approve('dana', p.id);
    assert.equal(engine.ws.goals['pallet-sourcing'].def.play, 'pallet-sourcing-plan');
    assert.equal(engine.ws.plays['pallet-sourcing-plan'].layer, 'example-customer');

    // Now it runs as a play, with no review step.
    const run = await engine.startGoal('pallet-sourcing', 'person:dana');
    await engine.runUntilIdle();
    assert.equal(engine.state.playruns[run].status, 'done');
    assert.ok(!Object.values(engine.state.tasks).some((t) => t.playrun === run && t.step === 'review'));
  } finally {
    await h.close();
  }
});
