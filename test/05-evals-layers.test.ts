import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { testEngine } from './helpers.js';
import { runEvals, replay, meanScore } from '../src/runtime/evals.js';
import { Changes, setPath } from '../src/runtime/changes.js';
import { inbox } from '../src/ledger/views.js';
import { Play } from '../src/defs/schemas.js';
import { RefusedError } from '../src/ledger/gatekeeper.js';

const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]).toString();

test('step 7: eval cases score an actor in test mode; references never reach the actor', async () => {
  const seen: unknown[] = [];
  const h = await testEngine([{ id: 'alpha', behavior: 'good', rank: 1 }, { id: 'dreamer', behavior: 'inventor', rank: 2 }], {
    extraAgents: {},
  });
  try {
    const { engine } = h;
    // Wrap the good agent to capture every brief it gets.
    const play = engine.ws.plays['vendor-rfq'].def;
    const good = await runEvals(engine, play, { actor: 'agent:alpha' });
    assert.equal(good.length, 2);
    assert.ok(good.every((r) => r.score === 1 && r.passed), JSON.stringify(good));
    const bad = await runEvals(engine, play, { actor: 'agent:dreamer', label: 'v1-dreamer' });
    assert.ok(bad.every((r) => r.score === 0 && !r.passed));

    // Test mode: entries are marked test, nothing reaches the inbox, no record files, no go-ahead.
    const s = engine.state;
    assert.ok(Object.values(s.playruns).every((r) => r.test));
    assert.equal(inbox(s).length, 0);
    assert.equal(s.evals.length, 4);
    // The briefs the actor got carry the case input, never the reference.
    for (const t of Object.values(s.tasks)) {
      const brief = JSON.stringify(engine.brief(t, 'x'));
      seen.push(brief);
      assert.ok(!brief.includes('subset_of') && !brief.includes('equals: [keystone'), 'reference leaked');
      assert.ok(!brief.includes('alleghenyskids.test') || t.step === 'shortlist');
    }
    const ledgerRows = await engine.ledger.read(engine.workspace, { includeTest: false });
    assert.equal(ledgerRows.length, 0, 'live history stays empty: eval entries are test entries');
  } finally {
    await h.close();
  }
});

test('step 7: a change is scored and replayed on history before it can be approved', async () => {
  const h = await testEngine([{ id: 'alpha', behavior: 'good', rank: 1 }]);
  try {
    const { engine } = h;
    // History: one real run's shortlist.
    await engine.startGoal('q1-boxes', 'person:dana', { input: { shortlist_size: 2 } });
    await engine.runUntilIdle();

    const changes = new Changes(engine);
    const current = engine.ws.plays['vendor-rfq'].def;
    // A stricter shortlist: every supplier also needs a phone number (the registry has none).
    const shortlist = current.steps.find((s) => s.id === 'shortlist')!;
    const stricter = setPath(current, 'steps.shortlist.done_checks', [
      ...(shortlist as { done_checks: unknown[] }).done_checks,
      { check: 'required_fields', path: 'suppliers', fields: ['phone'] },
    ]) as Play;
    const p = changes.propose('local', stricter, 'Require a phone number for every supplier');
    await assert.rejects(changes.approve('dana', p.id), /must be compiled, scored on its eval cases and replayed/);

    const checked = await changes.check(p.id, { actor: 'agent:alpha' });
    assert.equal(checked.checks!.replay.runs, 1);
    assert.equal(checked.checks!.replay.newlyFailing.length, 1);
    assert.match(checked.checks!.replay.newlyFailing[0].detail, /missing phone/);
    // It would also fail every eval case, so it scores worse than the current version and cannot go in.
    assert.equal(meanScore(checked.checks!.evals), 0);
    await assert.rejects(changes.approve('dana', p.id), /scores 0\.00 .* against 1\.00/);

    // A harmless change (a longer chase timer) scores the same and can be approved, by the owner only.
    const calmer = setPath(current, 'steps.shortlist.chase_after', '20m') as Play;
    const q = changes.propose('local', calmer, 'Chase after 20 minutes');
    await changes.check(q.id, { actor: 'agent:alpha' });
    await assert.rejects(changes.approve('sam', q.id), RefusedError);
    await changes.approve('dana', q.id);
    assert.equal(engine.ws.plays['vendor-rfq'].def.version, 2);
    assert.equal((engine.ws.plays['vendor-rfq'].def.steps[0] as { chase_after: string }).chase_after, '20m');
    assert.ok(engine.state.approvals.some((a) => a.target === 'definition_change' && a.change === q.id && a.by === 'person:dana'));
  } finally {
    await h.close();
  }
});

test('step 8: copy and own: bring in one company change, leave another out, check, replay, approve', async () => {
  const h = await testEngine([{ id: 'alpha', behavior: 'good', rank: 1 }]);
  try {
    const { engine, ex } = h;
    // The company layer is a git repo at v1; then it ships v2 with two changes.
    execFileSync('git', ['init', '-q', ex.company]);
    git(ex.company, 'add', '-A');
    git(ex.company, 'commit', '-q', '-m', 'v1');
    const cp = join(ex.company, 'plays', 'vendor-rfq', 'PLAY.md');
    writeFileSync(
      cp,
      readFileSync(cp, 'utf8')
        .replace('version: 1', 'version: 2')
        .replace('      - { check: contains, field: body, all: ["{{category}}", "{{quantity}}"] }', '      - { check: contains, field: body, all: ["{{category}}", "{{quantity}}", "lead time"] }')
        .replace('    within: 5d', '    within: 7d'),
    );
    git(ex.company, 'commit', '-q', '-am', 'v2: drafts must ask for lead time; wait 7 days for replies');
    engine.reloadDefinitions();

    const changes = new Changes(engine);
    const up = changes.companyUpdate('vendor-rfq')!;
    assert.equal(up.fromVersion, 1);
    assert.equal(up.toVersion, 2);
    const byPath = Object.fromEntries(up.changes.map((c) => [c.path, c]));
    assert.deepEqual(Object.keys(byPath).sort(), ['outcomes.reply_received.within', 'steps.draft.done_checks']);
    // The customer had changed the reply window to 3 days: the company's 7 days clashes with it.
    assert.equal(byPath['outcomes.reply_received.within'].conflict, true);
    assert.equal(byPath['outcomes.reply_received.within'].local, '3d');
    assert.equal(byPath['steps.draft.done_checks'].conflict, false);

    // The proposal brings in the clean change and leaves the clash out.
    const p = changes.proposeCompanyUpdate('vendor-rfq');
    assert.deepEqual(p.company!.selected, ['steps.draft.done_checks']);
    const cand = changes.candidate(p.id);
    assert.equal(cand.outcomes[0].within, '3d');
    assert.equal(cand.origin!.version, 2);
    assert.deepEqual(cand.left_out, ['outcomes.reply_received.within']);

    await assert.rejects(changes.approve('dana', p.id), /must be compiled/);
    const checked = await changes.check(p.id, { actor: 'agent:alpha' });
    assert.equal(meanScore(checked.checks!.evals), 1);
    await changes.approve('dana', p.id);

    const live = engine.ws.plays['vendor-rfq'].def;
    assert.equal(live.version, 2);
    assert.equal(live.origin!.version, 2);
    assert.equal(live.outcomes[0].within, '3d');
    assert.ok(JSON.stringify(live.steps.find((s) => s.id === 'draft')).includes('lead time'));
    assert.match(git(ex.customer, 'log', '--oneline'), /vendor-rfq v2: example-company vendor-rfq v2 \(approved by dana\)/);
    // Nothing newer to bring in now.
    assert.equal(changes.companyUpdate('vendor-rfq'), null);

    // New runs use v2; the drafts are checked for "lead time".
    const run = await engine.startGoal('q1-boxes', 'person:dana', { input: { shortlist_size: 1 } });
    await engine.runUntilIdle();
    assert.equal(engine.state.playruns[run].playVersion, 2);
    const draft = Object.values(engine.state.tasks).find((t) => t.playrun === run && t.step === 'draft')!;
    assert.equal(draft.status, 'done');
  } finally {
    await h.close();
  }
});
