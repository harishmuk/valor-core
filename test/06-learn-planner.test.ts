import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { testEngine } from './helpers.js';
import { Learn } from '../src/runtime/learn.js';
import { meanScore } from '../src/runtime/evals.js';

test('step 9: a correction becomes an eval case and a proposed change, which reaches the owner only if it scores better', async () => {
  const h = await testEngine([{ id: 'alpha', behavior: 'good', rank: 1 }]);
  try {
    const { engine } = h;
    await engine.startGoal('q1-boxes', 'person:dana', { input: { shortlist_size: 3 } });
    await engine.runUntilIdle();
    const shortlist = Object.values(engine.state.tasks).find((t) => t.step === 'shortlist')!;
    const registry = JSON.parse(readFileSync(join(h.ex.customer, 'data', 'erp.json'), 'utf8'));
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
