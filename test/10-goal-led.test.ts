import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import nodemailer from 'nodemailer';
import { testEngine, DAY } from './helpers.js';
import { Planner } from '../src/runtime/planner.js';
import { inbox, TaskView } from '../src/ledger/views.js';
import { compileWorkspace } from '../src/compiler/compile.js';
import { makeTestAgents } from '../src/adapters/testAgents.js';
import { LocalAgent } from '../src/runtime/actors.js';
import { secret } from '../src/util/vault.js';
import { Engine } from '../src/runtime/engine.js';

/** A supplier answers a request for quote: mail from the supplier to the agent that asked. */
async function reply(from: string, to: string, price: string) {
  const url = new URL(secret('VALOR_MAIL_SMTP') ?? 'smtp://127.0.0.1:1025');
  const t = nodemailer.createTransport({ host: url.hostname, port: Number(url.port || 1025), secure: false, ignoreTLS: true });
  await t.sendMail({ from, to, subject: 'Re: Request for quote: corrugated boxes', text: `Our price: ${price} per unit, lead time two weeks.` });
}

const tasksOf = (engine: Engine, run: string) => Object.values(engine.state.tasks).filter((t) => t.playrun === run);
const turn = (engine: Engine, run: string, n: number) => tasksOf(engine, run).find((t) => t.step === `turn-${n}`);

/** Edit the example goal in this test's copy of the workspace. */
function setGoal(dir: string, change: (text: string) => string) {
  const p = join(dir, 'goals', 'box-quotes', 'GOAL.md');
  writeFileSync(p, change(readFileSync(p, 'utf8')));
}

test('goal-led work: the agent plans in words, the owner approves, the agent works in turns, evidence closes the goal, and the approach becomes a play', async () => {
  const h = await testEngine([{ id: 'pursuer', behavior: 'pursuer', rank: 1, handles: ['plan', 'pursue'] }]);
  try {
    const { engine } = h;
    setGoal(h.ex.customer, (t) => t.replace('runs_reviewed_by_owner: 3', 'runs_reviewed_by_owner: 1').replace('propose_play_after: 3', 'propose_play_after: 1'));
    engine.reloadDefinitions();
    assert.deepEqual(compileWorkspace(engine.ws).errors, []);
    await assert.rejects(engine.startGoal('box-quotes'), /no play/);

    // The plan: an approach in words, and the outside actions it expects, with the guards on each.
    const planner = new Planner(engine);
    const planTask = await planner.start('box-quotes', 'person:dana');
    await engine.runUntilIdle();
    const pt = engine.state.tasks[planTask];
    assert.equal(pt.status, 'awaiting_approval');
    const planChecks = engine.state.attempts[pt.attempts[0]].verdicts[0].checks;
    assert.match(planChecks.find((c) => c.name === 'guards')!.detail!, /message\.send: .*need approval/);
    await assert.rejects(engine.approve('sam', planTask, 'approve'), /lacks permission approve:plans/);
    await engine.approve('dana', planTask, 'approve');
    await engine.runUntilIdle();

    // Turn 1: the agent asks for three emails (each waits on a person) and asks the buyer something.
    const run = Object.values(engine.state.playruns).find((r) => r.goal === 'box-quotes')!;
    assert.equal(run.play, null);
    assert.equal(turn(engine, run.id, 1)!.status, 'done');
    const sends = tasksOf(engine, run.id).filter((t) => t.kind === 'action');
    assert.equal(sends.length, 3);
    assert.ok(sends.every((t) => t.status === 'awaiting_approval'), 'no email goes out before a person approves it');
    const ask = tasksOf(engine, run.id).find((t) => t.kind === 'inbox' && t.step.startsWith('turn-1.'))!;
    assert.equal((ask.input as { role: string }).role, 'buyer');
    for (const t of sends) await engine.approve('sam', t.id, 'approve');
    await engine.approve('sam', ask.id, 'approve', 'Ship to the Newark warehouse');
    await engine.runUntilIdle();
    for (const t of sends) assert.equal(engine.state.tasks[t.id].status, 'done', `${t.title}: sent by the agent that asked, checked in the mailbox`);
    assert.ok(sends.every((t) => engine.state.tasks[t.id].attempts.every((a) => engine.state.attempts[a].actor === 'agent:pursuer')));

    // Waiting on the outside world: no new turn until next_turn_after.
    assert.equal(turn(engine, run.id, 2), undefined);
    const asked = sends.map((t) => String(t.pendingAction!.action.params.to));
    await reply(asked[0], 'pursuer@agents.test', '$0.82');
    await reply(asked[1], 'pursuer@agents.test', '$0.79');
    h.clock.advance(2 * DAY + 60_000);
    await engine.runUntilIdle();

    // Turn 2 hands in two quotes and waits for the third.
    assert.equal(turn(engine, run.id, 2)!.status, 'done');
    assert.equal(turn(engine, run.id, 3), undefined);
    await reply(asked[2], 'pursuer@agents.test', '$0.85');
    h.clock.advance(2 * DAY + 60_000);
    await engine.runUntilIdle();

    // Two quotes did not meet the goal (the evidence said so, and turn 3 was told why); turn 3 hands in three real replies.
    const t3 = turn(engine, run.id, 3)!;
    assert.match(((t3.input as { failed: string[] }).failed ?? []).join(), /count: expected at least 3, got 2/);

    // Three real replies: met. Dana reviews this first run; then it is done.
    assert.equal(engine.state.playruns[run.id].outcomes.done_when?.met, true);
    const review = inbox(engine.state).find((t) => t.playrun === run.id && t.step === 'review')!;
    assert.match(review.title, /Review run 1 of 1/);
    await engine.approve('dana', review.id, 'approve');
    await engine.runUntilIdle();
    assert.equal(engine.state.playruns[run.id].status, 'done');

    // The memory belongs to the work: the history a turn sees comes from the ledger.
    const history = engine.goalHistory(engine.state.playruns[run.id]) as { turns: { requests: unknown[] }[] };
    assert.equal(history.turns.length, 3);
    assert.equal(history.turns[0].requests.length, 4);

    // After enough met runs, an agent writes the approach as a play, proposed to Dana like any change.
    const writing = Object.values(engine.state.tasks).find((t) => t.step === 'write-play')!;
    assert.equal(writing.status, 'done');
    const p = planner.proposedPlay('box-quotes')!;
    assert.ok(p, 'a proposed play');
    const checked = await planner.changes.check(p.id);
    assert.equal(checked.checks!.compile.filter((d) => d.severity === 'error').length, 0);
    await planner.changes.approve('dana', p.id);
    // Saved for the requests it fits, not every request: the goal keeps planning each one.
    assert.equal(engine.ws.goals['box-quotes'].def.play, undefined);
    assert.deepEqual(engine.ws.goals['box-quotes'].def.plays, ['box-quotes-play']);
    assert.match(engine.ws.plays['box-quotes-play'].def.applies_when ?? '', /category in a region/);

    // The next request's plan picks the saved play, and the request carries on as a run of it.
    const next = await engine.startRequest('box-quotes', {}, 'api');
    await engine.runUntilIdle();
    const handed = engine.state.playruns[next];
    assert.equal(engine.state.tasks[handed.plan!].output && (engine.state.tasks[handed.plan!].output as { play?: string }).play, 'box-quotes-play');
    assert.equal(handed.status, 'cancelled');
    assert.equal(engine.state.playruns[handed.continuedAs!].play, 'box-quotes-play');
  } finally {
    await h.close();
  }
});

test('goal-led work: the agent saying it is done never closes the goal; a quote the mailbox does not hold is caught', async () => {
  const opts = { registryPath: '' };
  let pursuer: LocalAgent;
  // Hands in a made-up quote on its second turn.
  const bluffer: LocalAgent = async (b, c) => {
    const turns = (b.material as { turns?: unknown[] } | undefined)?.turns;
    if (!turns || turns.length < 1) return pursuer(b, c);
    await c.submit(b, { output: { note: 'All three quotes in.', result: { quotes: [{ from: 'sales@imaginaryboxes.test', text: '$0.10' }, { from: 'a@x.test', text: '1' }, { from: 'b@x.test', text: '2' }] } } });
  };
  const h = await testEngine([{ id: 'bluffer', behavior: 'bluffer', rank: 1, handles: ['plan', 'pursue'] }], { extraAgents: { bluffer: (b, c) => bluffer(b, c) } });
  try {
    const { engine } = h;
    opts.registryPath = join(h.ex.customer, 'data', 'erp.json');
    pursuer = makeTestAgents(opts).pursuer;
    const planner = new Planner(engine);
    const planTask = await planner.start('box-quotes', 'person:dana');
    await engine.runUntilIdle();
    await engine.approve('dana', planTask, 'approve');
    await engine.runUntilIdle();
    const run = Object.values(engine.state.playruns).find((r) => r.goal === 'box-quotes')!;
    for (const t of tasksOf(engine, run.id).filter((x) => x.status === 'awaiting_approval' || x.kind === 'inbox')) await engine.approve('sam', t.id, 'approve');
    await engine.runUntilIdle();
    h.clock.advance(2 * DAY + 60_000);
    await engine.runUntilIdle();
    assert.equal(turn(engine, run.id, 2)!.status, 'done');
    assert.notEqual(engine.state.playruns[run.id].outcomes.done_when?.met, true, 'not met');
    assert.match(((turn(engine, run.id, 3)!.input as { failed: string[] }).failed ?? []).join(), /matches_source: from sales@imaginaryboxes\.test is not in mail/);
  } finally {
    await h.close();
  }
});

test('goal-led work: an action outside the approved plan is refused, and work can go to another agent', async () => {
  const opts = { registryPath: '' };
  const seen: TaskView[] = [];
  const asker: LocalAgent = async (b, c) => {
    if (b.kind === 'plan') return c.submit(b, { output: { approach: 'Ask the analyst agent to compare the quotes.', actions: [] } });
    const turns = (b.material as { turns?: { requests: { output?: unknown }[] }[] } | undefined)?.turns ?? [];
    if (!turns.length && !b.handoff) return c.submit(b, { output: { note: 'Place an order.', requests: [{ type: 'action', action: { kind: 'order.place', params: { qty: 5000 } }, verify: { check: 'read_back', source: 'erp', query: 'open_requisitions' } }] } });
    if (!turns.length) return c.submit(b, { output: { note: 'Ask the analyst.', requests: [{ type: 'task', for: 'agent', title: 'Compare the quotes', instructions: 'Rank the quotes by price.', done_checks: [{ check: 'required_fields', fields: ['ranking'] }] }] } });
    const ranking = (turns[0].requests[0].output as { ranking?: string } | undefined)?.ranking;
    return c.submit(b, { output: { note: 'Done.', result: { quotes: [], ranking } } });
  };
  const analyst: LocalAgent = async (b, c) => {
    seen.push({ title: b.title } as TaskView);
    await c.submit(b, { output: { ranking: 'Palisades, Garden State, Raritan' } });
  };
  const h = await testEngine(
    [
      { id: 'asker', behavior: 'asker', rank: 1, handles: ['plan', 'pursue'] },
      { id: 'analyst', behavior: 'analyst', rank: 2, handles: ['pursue'] },
    ],
    { extraAgents: { asker, analyst } },
  );
  try {
    const { engine } = h;
    opts.registryPath = join(h.ex.customer, 'data', 'erp.json');
    setGoal(h.ex.customer, (t) => t.replace('max_turns: 8', 'max_turns: 2'));
    engine.reloadDefinitions();
    const planner = new Planner(engine);
    const planTask = await planner.start('box-quotes', 'person:dana');
    await engine.runUntilIdle();
    await engine.approve('dana', planTask, 'approve');
    await engine.runUntilIdle();
    const run = Object.values(engine.state.playruns).find((r) => r.goal === 'box-quotes')!;
    const t1 = turn(engine, run.id, 1)!;
    const firstTry = engine.state.attempts[t1.attempts[0]];
    assert.equal(firstTry.status, 'failed');
    assert.match(firstTry.verdicts[0].checks.find((c) => c.name === 'turn_shape')!.detail!, /order\.place is not in the approved plan/);
    // Its retry asked another agent; the analyst did it, and the asker saw the result on its next turn.
    assert.equal(seen.length, 1);
    assert.equal(seen[0].title, 'Compare the quotes');
    const t2 = turn(engine, run.id, 2)!;
    assert.equal(((t2.output as { result: { ranking: string } }).result).ranking, 'Palisades, Garden State, Raritan');
    // Still no quotes after the turns allowed: the owner is told, and the run ends.
    assert.equal(engine.state.playruns[run.id].status, 'failed');
    assert.ok(inbox(engine.state).some((t) => t.playrun === run.id && /Goal not met after 2 turns/.test(t.title)));
  } finally {
    await h.close();
  }
});

/** A play whose table leaves a case uncovered (no default row). */
function gapPlay(dir: string, onGap?: 'person') {
  mkdirSync(join(dir, 'plays', 'triage'), { recursive: true });
  writeFileSync(
    join(dir, 'plays', 'triage', 'PLAY.md'),
    `---
id: triage
version: 1
title: Triage a supplier
inputs: { score: { type: number, required: true } }
steps:
  - id: decide
    title: Apply the triage rules
    kind: compute
    fn: decide
${onGap ? `    on_gap: ${onGap}\n` : ''}    facts: { score: "{{score}}" }
    table:
      - { when: { score: { gte: 80 } }, result: { action: approve, why: strong } }
      - { when: { score: { lt: 40 } }, result: { action: reject, why: weak } }
first_runs_reviewed: 0
---
`,
  );
  mkdirSync(join(dir, 'goals', 'triage'), { recursive: true });
  writeFileSync(join(dir, 'goals', 'triage', 'GOAL.md'), `---\nid: triage\ntitle: Triage suppliers\nowner: dana\nplay: triage\ninput: { score: 60 }\n---\n`);
}

test('a gap in a play goes to an agent by default: no rule covers the case, an agent decides it with the same fields a rule returns', async () => {
  const decider: LocalAgent = async (b, c) => c.submit(b, { output: { action: 'review', why: 'borderline', reason: `Score ${JSON.stringify((b.input as { score: number }).score)} sits between the rules` } });
  const h = await testEngine([{ id: 'decider', behavior: 'decider', rank: 1, handles: ['gap'] }], { extraAgents: { decider } });
  try {
    const { engine } = h;
    gapPlay(h.ex.customer);
    engine.reloadDefinitions();
    const diags = compileWorkspace(engine.ws);
    assert.deepEqual(diags.errors, []);
    assert.ok(diags.warnings.some((w) => /no default row: a case no row covers goes to an agent/.test(w.message)));
    const run = await engine.startGoal('triage', 'person:dana');
    await engine.runUntilIdle();
    const r = engine.state.playruns[run];
    assert.equal(r.status, 'done');
    assert.equal((r.steps.decide.output as { action: string }).action, 'review');
    const gap = tasksOf(engine, run).find((t) => t.step === 'decide')!;
    assert.match(gap.title, /No rule covers this case/);

    // A rule that covers the case: no agent is asked.
    const covered = await engine.startGoal('triage', 'person:dana', { input: { score: 90 } });
    await engine.runUntilIdle();
    assert.equal((engine.state.playruns[covered].steps.decide.output as { action: string }).action, 'approve');
    assert.equal(tasksOf(engine, covered).length, 0);
  } finally {
    await h.close();
  }
});

test('a play can send its gaps to a person instead', async () => {
  const h = await testEngine([]);
  try {
    const { engine } = h;
    gapPlay(h.ex.customer, 'person');
    engine.reloadDefinitions();
    const run = await engine.startGoal('triage', 'person:dana');
    await engine.runUntilIdle();
    const gap = inbox(engine.state).find((t) => t.playrun === run)!;
    assert.match(gap.title, /No rule covers this case/);
    await engine.approve('dana', gap.id, 'approve', 'Review it by hand');
    await engine.runUntilIdle();
    assert.equal(engine.state.playruns[run].status, 'done');
  } finally {
    await h.close();
  }
});
