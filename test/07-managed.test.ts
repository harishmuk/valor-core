import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testEngine, MIN } from './helpers.js';
import { ManagedApi, ManagedConfig, ManagedEvent } from '../src/adapters/managed.js';
import { secret } from '../src/util/vault.js';

/** A stand-in for the Managed Agents API: each session answers from a script. */
class FakeManaged implements ManagedApi {
  sessions = new Map<string, { text: string; events: ManagedEvent[]; messages: string[]; results: string[] }>();
  constructor(private readonly answer: (text: string) => Record<string, unknown> | null) {}
  async ensureAgent(_c: ManagedConfig, id: string) {
    return `agent_${id}`;
  }
  async ensureEnvironment() {
    return 'env_1';
  }
  async createSession(p: { text: string }) {
    const id = `sesn_${this.sessions.size + 1}`;
    const out = this.answer(p.text);
    const events: ManagedEvent[] = [{ id: `${id}_1`, type: 'agent.message', content: [{ type: 'text', text: 'Working on it.' }] }];
    if (out) events.push({ id: `${id}_2`, type: 'agent.custom_tool_use', name: 'submit_result', input: out });
    this.sessions.set(id, { text: p.text, events, messages: [], results: [] });
    return id;
  }
  async events(s: string) {
    return this.sessions.get(s)!.events;
  }
  async sendMessage(s: string, text: string) {
    this.sessions.get(s)!.messages.push(text);
  }
  async sendToolResult(s: string, _id: string, text: string) {
    this.sessions.get(s)!.results.push(text);
    this.sessions.get(s)!.events.push({ id: `${s}_idle`, type: 'session.status_idle', stop_reason: { type: 'end_turn' } });
  }
  async interrupt() {}
}

const managedAgent = { id: 'claude-researcher', behavior: '', rank: 1, handles: ['shortlist'], adapter: { type: 'managed', model: 'claude-sonnet-5-5' } };

test('managed agents: the brief carries the context pack; submit_result becomes the agent\'s submission, checked by VALOR', async () => {
  // The fake "agent" copies rows from the material in its brief, like a real one would.
  const fake = new FakeManaged((text) => {
    const m = /### registry_matches\n([\s\S]*?)(\n\n|$)/.exec(text);
    const rows = JSON.parse(m![1]).slice(0, 3);
    return { output: { suppliers: rows }, notes: 'Took the first three registry matches.' };
  });
  const h = await testEngine([managedAgent]);
  (h.engine as unknown as { opts: { managedApi: ManagedApi; managedPollMs: number } }).opts.managedApi = fake;
  (h.engine as unknown as { opts: { managedPollMs: number } }).opts.managedPollMs = 10;
  try {
    const { engine } = h;
    await engine.startGoal('q1-boxes', 'person:dana', { input: { shortlist_size: 3 } });
    await engine.runUntilIdle();
    const t = Object.values(engine.state.tasks).find((x) => x.step === 'shortlist')!;
    const a = engine.state.attempts[t.attempts[0]];
    assert.equal(a.actor, 'agent:claude-researcher');
    assert.equal(a.status, 'passed');
    assert.equal(t.status, 'done');
    const s = fake.sessions.get('sesn_1')!;
    assert.match(s.text, /## Done when \(VALOR checks these\)/);
    assert.match(s.text, /registry_matches/);
    assert.match(s.results[0], /Submitted/);
    assert.ok(t.notes.some((n) => /Managed Agents session sesn_1/.test(n.note ?? '')));
  } finally {
    await h.close();
  }
});

test('managed agents: a chase is a message into the same session, not a new one', async () => {
  const fake = new FakeManaged(() => null); // never hands in
  const h = await testEngine([managedAgent]);
  (h.engine as unknown as { opts: { managedApi: ManagedApi; managedPollMs: number } }).opts.managedApi = fake;
  (h.engine as unknown as { opts: { managedPollMs: number } }).opts.managedPollMs = 10;
  try {
    const { engine } = h;
    await engine.startGoal('q1-boxes', 'person:dana', { input: { shortlist_size: 3 } });
    // The adapter watches the session in the background; tick without waiting for it.
    for (let i = 0; i < 5; i++) await engine.tick();
    await new Promise((r) => setTimeout(r, 200));
    h.clock.advance(11 * MIN);
    await engine.tick();
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(fake.sessions.size, 1);
    assert.equal(fake.sessions.get('sesn_1')!.messages.length, 1);
    assert.match(fake.sessions.get('sesn_1')!.messages[0], /no result yet/);
  } finally {
    // Stop the background watch: the fake session never ends on its own.
    fake.sessions.get('sesn_1')?.events.push({ id: 'end', type: 'session.status_terminated' });
    await h.close();
  }
});

test('managed agents: a real Claude agent does a real shortlist task (needs ANTHROPIC_API_KEY and VALOR_LIVE=1)', { skip: !(process.env.VALOR_LIVE && secret('ANTHROPIC_API_KEY')) }, async () => {
  const h = await testEngine([managedAgent]);
  (h.engine as unknown as { opts: { managedPollMs: number } }).opts.managedPollMs = 4000;
  try {
    const { engine } = h;
    await engine.startGoal('q1-boxes', 'person:dana', { input: { shortlist_size: 4 } });
    await engine.runUntilIdle(400);
    const t = Object.values(engine.state.tasks).find((x) => x.step === 'shortlist')!;
    const atts = t.attempts.map((id) => engine.state.attempts[id]);
    for (const a of atts) {
      console.log(`attempt ${a.id} by ${a.actor}: ${a.status}${a.endReason ? ` (${a.endReason})` : ''}`);
      for (const c of a.verdicts.at(-1)?.checks ?? []) console.log(`   ${c.pass ? 'pass' : 'FAIL'} ${c.name}${c.detail ? `: ${c.detail}` : ''}`);
    }
    console.log('notes:', t.notes.map((n) => n.note).join(' | '));
    assert.equal(t.status, 'done', `shortlist ended ${t.status}`);
  } finally {
    await h.close();
  }
});
