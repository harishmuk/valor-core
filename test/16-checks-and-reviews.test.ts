import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { CHECKS, valueInText } from '../src/checks/index.js';
import { evaluate } from '../src/checks/expr.js';
import { testEngine } from './helpers.js';
import { startApi } from '../src/api/server.js';
import { fetchPage } from '../src/adapters/sources.js';

const run = (name: string, spec: Record<string, unknown>, work: unknown, ctx: Record<string, unknown> = {}) =>
  CHECKS[name].run({ check: name, ...spec }, work, { input: {}, sources: ctx.sources as never, ...ctx } as never);

test('computes and range: numbers are recomputed in code, never taken on trust', async () => {
  const quote = {
    lines: [
      { quantity: 40, unit_cost: 12.48, extended_cost: 499.2 },
      { quantity: 1, unit_cost: '1,186.00', extended_cost: 1186 },
    ],
    cost_total: 1685.2,
    price_total: 1900,
    margin: 0.1131,
  };
  assert.equal((await run('computes', { path: 'lines', field: 'extended_cost', expr: 'quantity * unit_cost' }, quote)).pass, true);
  assert.equal((await run('computes', { field: 'cost_total', expr: 'sum(lines.extended_cost)' }, quote)).pass, true);
  assert.equal((await run('computes', { field: 'margin', expr: '(price_total - cost_total) / price_total', tolerance: 0.001 }, quote)).pass, true);
  const wrong = await run('computes', { field: 'cost_total', expr: 'sum(lines.extended_cost)' }, { ...quote, cost_total: 1600 });
  assert.equal(wrong.pass, false);
  assert.match(wrong.detail ?? '', /cost_total is 1600, but sum\(lines.extended_cost\) = 1685.2/);
  assert.equal((await run('range', { path: 'margin', min: 0.08 }, quote)).pass, true);
  assert.equal((await run('range', { path: 'margin', min: 0.12 }, quote)).pass, false);
  assert.equal((await run('range', { expr: 'count(lines)', min: 1, max: 2 }, quote)).pass, true);
  // The expression language runs arithmetic only.
  assert.throws(() => evaluate('process.exit(1)', () => 1));
  assert.throws(() => evaluate('constructor', () => undefined));
  assert.equal(evaluate('2 * (3 + 4) - -1', () => 0), 15);
});

test('prices are found in text however they are written', () => {
  assert.ok(valueInText(1249, 'now $1,249.00 each'));
  assert.ok(valueInText(1249.5, 'total 1,249.50'));
  assert.ok(!valueInText(1249, 'part 12490'));
  assert.ok(!valueInText(7, 'qty 17'));
});

test('quote_in_source per item: each line is checked against its own page or email', async () => {
  const server = createServer((req, res) => {
    if (req.url === '/qo130') return void res.writeHead(200, { 'content-type': 'text/html' }).end('<html><head><title>QO130</title><script>var x=1</script></head><body><h1>Square D QO130</h1><p>Price: <b>$12.48</b> each &amp; ships in 5 days</p></body></html>');
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const page = await fetchPage(`${base}/qo130`);
    assert.equal(page.title, 'QO130');
    assert.match(String(page.text), /Price: \$12\.48 each & ships in 5 days/);
    assert.doesNotMatch(String(page.text), /var x/);

    const emails: Record<string, string> = { '<rfq-1@freight.example>': 'LTL Newark to Albany, total $186.00, held until Jan 7.' };
    const sources = {
      has: () => true,
      query: async (source: string, _q: string, params: Record<string, unknown>) =>
        source === 'web' ? [await fetchPage(String(params.url))] : emails[String(params.id)] ? [{ text: emails[String(params.id)] }] : [],
    };
    const spec = {
      path: 'lines',
      quote: 'evidence.quote',
      values: ['unit_cost'],
      by: 'evidence.kind',
      sources: {
        web: { source: 'web', query: 'page', params: { url: '{{evidence.ref}}' } },
        email: { source: 'mail', query: 'by_id', params: { id: '{{evidence.ref}}' } },
      },
    };
    const good = {
      lines: [
        { unit_cost: 12.48, evidence: { kind: 'web', ref: `${base}/qo130`, quote: 'Price: $12.48 each' } },
        { unit_cost: 186, evidence: { kind: 'email', ref: '<rfq-1@freight.example>', quote: 'total $186.00' } },
      ],
    };
    assert.equal((await run('quote_in_source', spec, good, { sources })).pass, true);
    const madeUp = structuredClone(good);
    madeUp.lines[0].unit_cost = 11.99;
    const r1 = await run('quote_in_source', spec, madeUp, { sources });
    assert.equal(r1.pass, false);
    assert.match(r1.detail ?? '', /item 1: unit_cost is 11.99/);
    const notOnPage = structuredClone(good);
    notOnPage.lines[1].evidence.quote = 'total $150.00';
    assert.match((await run('quote_in_source', spec, notOnPage, { sources })).detail ?? '', /item 2: "total \$150.00" is not in the source/);
    const unknownKind = structuredClone(good);
    unknownKind.lines[0].evidence.kind = 'phone';
    assert.match((await run('quote_in_source', spec, unknownKind, { sources })).detail ?? '', /is "phone", which is not one of web, email/);
  } finally {
    server.close();
  }
});

test('review API: what waits on a person, with the work behind it; decisions and corrections as that person', async () => {
  process.env.VALOR_TEST_API_TOKEN = 'test-token-123';
  const h = await testEngine([{ id: 'alpha', behavior: 'good', rank: 1 }]);
  const server = await startApi(h.engine, { port: 0, token: 'secret://VALOR_TEST_API_TOKEN' });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const headers = { authorization: 'Bearer test-token-123', 'content-type': 'application/json' };
  const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
  try {
    await h.engine.startGoal('q1-boxes', 'person:dana', { input: { shortlist_size: 3 } });
    await h.engine.runUntilIdle();
    const { reviews } = (await (await fetch(`${base}/v1/reviews`, { headers })).json()) as { reviews: { task: string; status: string; action?: { kind: string; params: Record<string, unknown> }; request: unknown }[] };
    const sends = reviews.filter((r) => r.status === 'awaiting_approval');
    assert.equal(sends.length, 3);
    assert.equal(sends[0].action?.kind, 'message.send');
    assert.ok(sends[0].request);

    assert.equal((await post(`/v1/tasks/${sends[0].task}/decision`, { by: 'nobody', decision: 'approve' })).status, 400);
    const ok = await post(`/v1/tasks/${sends[0].task}/decision`, { by: 'sam', decision: 'approve', note: 'fine' });
    assert.equal(ok.status, 200);
    const fix = await post(`/v1/tasks/${sends[1].task}/correction`, { by: 'sam', after: { ...sends[1].action!.params, subject: 'RFQ: 5,000 boxes' }, note: 'clearer subject' });
    assert.equal(fix.status, 200);
    await h.engine.refresh();
    assert.equal(h.engine.state.approvals.filter((a) => a.task === sends[0].task && a.by === 'person:sam').length, 1);
    const c = h.engine.state.corrections.find((x) => x.task === sends[1].task)!;
    assert.equal(c.by, 'person:sam');
    assert.equal((c.after as { subject: string }).subject, 'RFQ: 5,000 boxes');
    assert.equal((c.before as { subject: string }).subject, sends[1].action!.params.subject);
    const after = (await (await fetch(`${base}/v1/reviews`, { headers })).json()) as { reviews: { task: string; corrections: unknown[] }[] };
    assert.equal(after.reviews.find((r) => r.task === sends[1].task)?.corrections.length, 1);
  } finally {
    server.close();
    await h.close();
  }
});
