import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import nodemailer from 'nodemailer';
import { testEngine, mail, DAY } from './helpers.js';
import { LocalAgent } from '../src/runtime/actors.js';
import { Changes } from '../src/runtime/changes.js';
import { runGoalEvals } from '../src/runtime/evals.js';
import { runChecks } from '../src/checks/index.js';
import { startApi } from '../src/api/server.js';
import { secret } from '../src/util/vault.js';
import { Engine } from '../src/runtime/engine.js';

process.env.VALOR_TEST_API_TOKEN = 'test-token-17';
const auth = { authorization: 'Bearer test-token-17', 'content-type': 'application/json' };

/** A goal whose result is handed over by one email: the offer. */
const OFFER_GOAL = `---
id: offer
title: An offer sent to the buyer
owner: dana
input: {}
done_when:
  - { check: count, path: lines, min: 1 }
  - { check: computes, path: lines, field: total, expr: "qty * unit" }
  - { check: dates, path: valid_until, not_after: lines.hold_until }
  - { check: matches_source, path: sent, source: mail, query: sent, key: to, sample: 1, after_delivery: true }
delivered_by: { action: message.send, params: { purpose: offer } }
runs_reviewed_by_owner: 0
learn_after: 2
evals: { compare: [to, purpose, result.lines.unit, result.valid_until], judge: [] }
---
An offer for what the buyer asked, sent once its numbers and dates hold.
`;

type Turn = { requests: { kind: string; status: string; corrected_to?: { after: Record<string, string> } }[] };

/** A scripted agent: misreads the hold date on its first try at the 'first' request; learns the wording from lessons. */
function offerer(sends: { count: number }): LocalAgent {
  const smtp = new URL(secret('VALOR_MAIL_SMTP') ?? 'smtp://127.0.0.1:1025');
  const t = nodemailer.createTransport({ host: smtp.hostname, port: Number(smtp.port || 1025), secure: false, ignoreTLS: true });
  return async (b, c) => {
    if (b.kind === 'plan') return c.submit(b, { output: { approach: 'Price it, check the dates, send the offer.', actions: ['message.send'] } });
    if (b.goAhead) {
      const p = b.goAhead.action.params as Record<string, string>;
      await t.sendMail({ from: 'offerer@agents.test', to: p.to, subject: p.subject, text: p.body });
      sends.count++;
      return c.submit(b, { phase: 'done' });
    }
    if (b.output?.fields?.includes('skill')) {
      const m = b.material as { corrections: { note?: string }[] };
      return c.submit(b, { output: { skill: 'offer-wording', name: 'Offer wording', description: 'How offers are worded', body: `# Offer wording\n\nState payment terms in every offer: Net 30.\n\nFrom ${m.corrections.length} corrections.`, why: 'Both corrections added payment terms.' } });
    }
    const m = (b.material ?? {}) as { turns?: Turn[]; lessons?: { changed?: Record<string, { now: unknown }> }[] };
    const turns = m.turns ?? [];
    const buyer = String(b.input.buyer);
    const asks = turns.flatMap((x) => x.requests.filter((r) => r.kind === 'action'));
    const misread = b.input.note === 'first' && turns.length === 0;
    const result = { buyer, lines: [{ item: 'widget', qty: 10, unit: 2.5, total: 25, hold_until: '2027-02-01' }], valid_until: misread ? '2027-03-01' : '2027-01-20' };
    if (asks.some((r) => r.status === 'done')) return c.submit(b, { output: { note: 'sent', result: { ...result, sent: [{ to: buyer }] } } });
    const corrected = asks.map((r) => r.corrected_to?.after).filter(Boolean).at(-1);
    const learned = m.lessons?.map((l) => l.changed?.body?.now).find(Boolean) as string | undefined;
    const params = corrected ?? { to: buyer, subject: 'Offer: 10 widgets', body: learned ?? 'Offer: 10 widgets at $2.50, total $25.00. Valid until Jan 20, 2027.', purpose: 'offer' };
    return c.submit(b, { output: { note: 'offer ready', result, requests: [{ type: 'action', title: `Send the offer to ${buyer}`, action: { kind: 'message.send', params: { ...params, purpose: 'offer' } }, verify: { check: 'sent_exactly', source: 'mail', query: 'sent' } }] } });
  };
}

const tasksOf = (e: Engine, run: string) => Object.values(e.state.tasks).filter((t) => t.playrun === run);
const offerTask = (e: Engine, run: string) => tasksOf(e, run).find((t) => t.kind === 'action' && t.status === 'awaiting_approval');

test('dates: a date no later than the earliest of a list, no earlier than another', async () => {
  const work = { valid_until: '2027-01-12', lines: [{ hold_until: '2027-01-14' }, { hold_until: '2027-01-12' }] };
  const ctx = { input: { needed_by: '2027-01-10' }, sources: {} as never };
  const [ok] = await runChecks([{ check: 'dates', path: 'valid_until', not_after: 'lines.hold_until' }], work, ctx);
  assert.equal(ok.pass, true, ok.detail);
  const [late] = await runChecks([{ check: 'dates', path: 'valid_until', not_after: 'lines.hold_until' }], { ...work, valid_until: '2027-01-13' }, ctx);
  assert.equal(late.pass, false);
  assert.match(late.detail!, /later than lines.hold_until 2027-01-12/);
  const [early] = await runChecks([{ check: 'dates', path: 'valid_until', not_before: 'input.needed_by' }], { valid_until: '2027-01-09' }, ctx);
  assert.equal(early.pass, false);
  const [junk] = await runChecks([{ check: 'dates', path: 'valid_until', not_after: '2027-01-01' }], { valid_until: 'soon' }, ctx);
  assert.match(junk.detail!, /not a date/);
});

test('handing the result over waits on the goal; corrections reach the next request, then a skill; evals score the whole run on chosen fields; agents open request files by signed link', async () => {
  const sends = { count: 0 };
  const h = await testEngine([{ id: 'offerer', behavior: 'offerer', rank: 1, handles: ['*'] }], { extraAgents: { offerer: offerer(sends) } });
  const { engine } = h;
  mkdirSync(join(h.ex.customer, 'goals', 'offer'), { recursive: true });
  writeFileSync(join(h.ex.customer, 'goals', 'offer', 'GOAL.md'), OFFER_GOAL);
  engine.reloadDefinitions();
  await mail().clear();
  const api = await startApi(engine, { port: 18217, token: 'secret://VALOR_TEST_API_TOKEN' });
  const base = 'http://127.0.0.1:18217';
  try {
    // ---- 1. Request A: the first try misreads a hold date. VALOR holds it back; nobody sees it.
    const reqA = await (await fetch(`${base}/v1/requests`, { method: 'POST', headers: auth, body: JSON.stringify({ goal: 'offer', input: { buyer: 'ana@buyer.test', note: 'first' }, documents: [{ name: 'rfq.txt', type: 'text/plain', content_base64: Buffer.from('10 widgets please').toString('base64') }] }) })).json();
    const a = reqA.run as string;
    await engine.runUntilIdle();
    const planA = engine.state.tasks[engine.state.playruns[a].plan!];
    assert.equal(planA.status, 'awaiting_approval', 'the first plan for a goal goes to its owner');

    // Agents get a signed link to the request's file; it opens without the API token, and only as signed.
    const brief = engine.brief(planA, 'att_x');
    const doc = (brief.input.documents as { url: string }[])[0];
    assert.match(doc.url, /\/v1\/documents\/doc_[0-9a-f]{16}\?exp=\d+&sig=/);
    assert.equal(await (await fetch(doc.url)).text(), '10 widgets please');
    assert.equal((await fetch(doc.url.replace(/sig=./, 'sig=x'))).status, 401);
    assert.equal((await fetch(doc.url.split('?')[0])).status, 401);

    await engine.approve('dana', planA.id, 'approve');
    await engine.runUntilIdle();
    const heldA = engine.state.playruns[a].outcomes['checked:turn-1'];
    assert.equal(heldA.met, false);
    assert.match(heldA.detail!, /dates: valid_until 2027-03-01 is later than lines.hold_until 2027-02-01/);
    assert.ok(!tasksOf(engine, a).some((t) => t.step === 'turn-1.1'), 'the bad offer never became a task');
    assert.match(((tasksOf(engine, a).find((t) => t.step === 'turn-2')!.input as { failed: string[] }).failed).join(), /not put to a person/);

    // Turn 2's offer passes the checks; the review shows them.
    const offerA = offerTask(engine, a)!;
    const reviews = (await (await fetch(`${base}/v1/reviews`, { headers: auth })).json()).reviews as { task: string; checks?: { name: string; pass: boolean }[] }[];
    const shown = reviews.find((r) => r.task === offerA.id)!;
    assert.deepEqual(shown.checks!.map((c) => [c.name, c.pass]), [['count', true], ['computes', true], ['dates', true]]);

    // Sam edits the wording and sends it back; then approves his version.
    const paramsA = offerA.pendingAction!.action.params;
    const withTerms = (p: Record<string, unknown>) => ({ ...p, body: `${p.body} Payment terms: Net 30.` });
    await engine.correct('sam', { task: offerA.id, verdict: 'rework', before: paramsA, after: withTerms(paramsA), note: 'always state payment terms' });
    await engine.approve('sam', offerA.id, 'reject', 'use my version');
    await engine.runUntilIdle();
    const againA = offerTask(engine, a)!;
    assert.match(String(againA.pendingAction!.action.params.body), /Net 30/);
    await engine.approve('sam', againA.id, 'approve');
    await engine.runUntilIdle();
    assert.equal(engine.state.playruns[a].status, 'done', engine.state.playruns[a].endReason);
    assert.equal(sends.count, 1);

    // ---- 2. Request B: its plan needs nothing new, so it goes ahead; Sam's correction reaches it as a lesson.
    const b = await engine.startRequest('offer', { buyer: 'bo@buyer.test', note: 'second' }, 'api');
    await engine.runUntilIdle();
    const planB = engine.state.tasks[engine.state.playruns[b].plan!];
    assert.equal(planB.status, 'done', 'no new kind of action: no need to ask');
    const lessons = (await engine.material(planB)) as { lessons: { note: string; changed: Record<string, unknown> }[] };
    assert.equal(lessons.lessons[0].note, 'always state payment terms');
    assert.ok(lessons.lessons[0].changed.body, 'what changed, field by field');
    const offerB = offerTask(engine, b)!;
    assert.match(String(offerB.pendingAction!.action.params.body), /Net 30/, 'the agent did it Sam\'s way the first time');

    // Another correction, and the goal has enough to learn from: an agent drafts a skill for Dana.
    await engine.correct('sam', { task: offerB.id, verdict: 'rework', before: offerB.pendingAction!.action.params, after: { ...offerB.pendingAction!.action.params, subject: 'Offer: 10 widgets, Net 30' }, note: 'terms in the subject too' });
    await engine.approve('sam', offerB.id, 'reject', 'use my version');
    await engine.runUntilIdle();
    await engine.approve('sam', offerTask(engine, b)!.id, 'approve');
    await engine.runUntilIdle();
    assert.equal(engine.state.playruns[b].status, 'done');
    const write = Object.values(engine.state.tasks).find((t) => t.step === 'write-skill')!;
    assert.equal(write.status, 'done');
    const changes = new Changes(engine);
    const prop = changes.list().find((p) => p.source === 'skill')!;
    assert.equal(prop.skill!.id, 'offer-wording');
    assert.equal(prop.corrections!.length, 2);
    const listed = (await (await fetch(`${base}/v1/proposals`, { headers: auth })).json()).proposals as { id: string; corrections: unknown[] }[];
    assert.equal(listed.find((p) => p.id === prop.id)!.corrections.length, 2);
    assert.equal((await fetch(`${base}/v1/proposals/${prop.id}/decision`, { method: 'POST', headers: auth, body: JSON.stringify({ by: 'sam', decision: 'approve' }) })).status, 403, 'a buyer may not change the skills');
    const ok = await fetch(`${base}/v1/proposals/${prop.id}/decision`, { method: 'POST', headers: auth, body: JSON.stringify({ by: 'dana', decision: 'approve' }) });
    assert.equal(ok.status, 200);
    assert.ok(existsSync(join(h.ex.customer, 'skills', 'offer-wording', 'SKILL.md')));
    assert.match(readFileSync(join(h.ex.customer, 'skills', 'offer-wording', 'SKILL.md'), 'utf8'), /Net 30/);
    assert.deepEqual(engine.ws.goals.offer.def.skills, ['offer-wording']);

    // ---- 3. Evals: each review case runs to the hand-over, nothing is sent, and chosen fields are compared.
    const before = sends.count;
    const results = await runGoalEvals(engine, 'offer');
    assert.equal(sends.count, before, 'evals send nothing');
    assert.ok(results.length >= 4, `cases from approvals and corrections: ${results.length}`);
    assert.ok(results.every((r) => r.score === 1), results.map((r) => r.detail).join(' | '));
    // Request A's cases run like A did: the misread first offer is held back, and the second is scored.
    const evalRuns = Object.values(engine.state.playruns).filter((r) => r.test && r.goal === 'offer');
    assert.ok(evalRuns.some((r) => r.outcomes['checked:turn-1']?.met === false && Object.values(engine.state.tasks).some((t) => t.playrun === r.id && t.step === 'turn-2')), 'an eval goes past the first turn');
    assert.ok(evalRuns.every((r) => r.status === 'done'));

    // A link from an old brief stops working when it expires.
    h.clock.advance(8 * DAY);
    assert.equal((await fetch(doc.url)).status, 401);
  } finally {
    api.close();
    await h.close();
  }
});
