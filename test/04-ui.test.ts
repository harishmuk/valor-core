import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testEngine } from './helpers.js';
import { startUi } from '../src/ui/server.js';

async function waitFor<T>(fn: () => Promise<T | undefined | false>, ms = 20000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 150));
  }
}

test('step 6: a full run is driven and followed from the UI alone; entries stream onto the ledger page as written', async () => {
  const h = await testEngine([{ id: 'alpha', behavior: 'good', rank: 1 }]);
  await h.engine.start();
  const ui = await startUi(h.engine, 0);
  const base = `http://127.0.0.1:${(ui.address() as { port: number }).port}`;
  const as = (p: string) => ({ cookie: `valor_as=${p}` });
  const get = async (path: string, who = 'dana') => (await fetch(base + path, { headers: as(who) })).text();
  const post = (path: string, form: Record<string, string>, who = 'dana') =>
    fetch(base + path, { method: 'POST', headers: { ...as(who), 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString(), redirect: 'manual' });
  try {
    // Open the live ledger stream before anything happens.
    const firstSeq = h.engine.state.lastSeq;
    const ctrl = new AbortController();
    const stream = await fetch(`${base}/ledger/stream?after=${firstSeq}`, { signal: ctrl.signal });
    const reader = stream.body!.getReader();
    let streamed = '';
    const pump = (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          streamed += new TextDecoder().decode(value);
        }
      } catch {
        /* aborted */
      }
    })();

    // Start the goal from the Runs page.
    assert.match(await get('/runs'), /Quotes for corrugated boxes in New Jersey/);
    const started = await post('/goals/q1-boxes/start', { 'in.shortlist_size': '2', 'in.category': 'corrugated boxes', 'in.region': 'NJ' });
    assert.equal(started.status, 303);
    const runPath = started.headers.get('location')!;

    // The inbox fills with two approvals.
    const inboxHtml = await waitFor(async () => {
      const html = await get('/');
      return (html.match(/Approve and send/g) ?? []).length === 2 && html;
    });
    const ids = [...inboxHtml.matchAll(/\/tasks\/(task_\w+)\/decide/g)].map((m) => m[1]);
    assert.equal(ids.length, 2);

    // A forged identity is refused by the gatekeeper, not just hidden by the UI.
    const forged = await post(`/tasks/${ids[0]}/decide`, { decision: 'approve' }, 'mallory');
    assert.match(await forged.text(), /Refused by the gatekeeper/);

    for (const id of ids) assert.equal((await post(`/tasks/${id}/decide`, { decision: 'approve', back: '/' }, 'sam')).status, 303);
    await waitFor(async () => (await get(runPath)).match(/Outcomes/) && Object.values(h.engine.state.tasks).filter((t) => t.step === 'send' && t.status === 'done').length === 2);

    // The trace shows what the verifier checked.
    const trace = await get(`/tasks/${ids[0]}`);
    assert.match(trace, /sent_exactly: message .* matches what was approved/);
    assert.match(trace, /approval.given/);

    // A correction from the task page lands in the ledger, and on the live stream.
    const shortlistTask = Object.values(h.engine.state.tasks).find((t) => t.step === 'shortlist')!;
    await post(`/tasks/${shortlistTask.id}/correct`, { verdict: 'rework', tags: 'missing_phone', note: 'need a phone number', reach: 'play' });
    await waitFor(async () => streamed.includes('correction.made'));
    for (const t of ['playrun.started', 'task.created', 'attempt.submitted', 'verdict.recorded', 'approval.given', 'record.written']) assert.ok(streamed.includes(t), `stream has ${t}`);

    const ledger = await get('/ledger');
    assert.match(ledger, /refuses any UPDATE or DELETE/);
    assert.match(ledger, /correction.made/);
    assert.match(await get('/agents'), /agent:alpha/);
    assert.match(await get('/plays/vendor-rfq'), /copy of <b>example-company<\/b> v1/);
    ctrl.abort();
    await pump;
  } finally {
    ui.close();
    await h.close();
  }
});
