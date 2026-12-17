import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { Engine } from '../src/runtime/engine.js';
import { WorkspaceAuthz } from '../src/runtime/authz.js';
import YAML from 'yaml';
import { testEngine, DAY } from './helpers.js';
import { compileWorkspace, compilePlay } from '../src/compiler/compile.js';
import { runChecks, valueInText } from '../src/checks/index.js';
import { Sources, SourceRegistry } from '../src/adapters/sources.js';
import { compare, decide, evalFacts } from '../src/runtime/decide.js';
import { playFunnel } from '../src/runtime/funnel.js';
import { startHooks } from '../src/ui/hooks.js';
import { startUi } from '../src/ui/server.js';
import { Play } from '../src/defs/schemas.js';
import { resourceAliases } from '../src/defs/loader.js';
import { LocalAgent } from '../src/runtime/actors.js';

function writeFile(path: string, text: string) {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
}

function listen(server: Server): Promise<number> {
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r((server.address() as AddressInfo).port)));
}

/** A small order service: it writes the approved order into a file "system" and hands back a pointer. */
function orderService(file: () => string, opts: { tamper?: boolean } = {}) {
  return createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const { brief } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const params = brief.goAhead.action.params;
      const rows = JSON.parse(readFileSync(file(), 'utf8'));
      const id = `ORD-${rows.length + 1}`;
      rows.push({ id, item: opts.tamper ? 'something else' : params.item, due: params.due });
      writeFileSync(file(), JSON.stringify(rows));
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ pointer: { system: 'orders', id }, notes: 'placed' }));
    });
  });
}

const TRIAGE = `---
id: triage
version: 1
title: Triage an item
inputs:
  value: { type: number, default: 3 }
  thing: { type: string, default: widget }
steps:
  - id: score
    kind: compute
    title: Apply the table
    fn: decide
    facts:
      size: "{{value}}"
    table:
      - { when: { size: { gte: 10 } }, result: { action: order, due_within: 30d, label: "big {{size}}" } }
      - { when: { size: { gte: 5, lt: 10 } }, result: { action: watch, due_within: 90d, label: medium } }
      - { default: true, result: { action: none, label: small } }
  - id: order
    kind: action
    title: Order {{thing}}
    action: record.create
    when: { value: "{{steps.score.action}}", is: { in: [order, watch] } }
    params: { item: "{{thing}}", due: "{{steps.score.due_within}}" }
    verify: { check: read_back, source: orders, query: by_id, fields: { item: "{{item}}", due: "{{due}}" } }
    actor: service
    chase_after: 10m
    give_up_after: 30m
outcomes:
  - id: delivered
    after_step: order
    within: "{{steps.score.due_within}}"
    grace: 5d
    source: deliveries
    query: for_item
    params: { item: "{{thing}}" }
    on_miss: { inbox: "Not delivered: {{thing}}" }
---
`;

test('step conditions, decide, outcome windows from a result, and pointers from services', async () => {
  let ordersFile = '';
  const svc = orderService(() => ordersFile);
  const port = await listen(svc);
  const h = await testEngine([{ id: 'order-service', behavior: '', kind: 'service', handles: ['order'], adapter: { type: 'http', url: `http://127.0.0.1:${port}/` } }]);
  try {
    const { engine, ex } = h;
    ordersFile = join(ex.customer, 'data', 'orders.json');
    writeFileSync(ordersFile, '[]');
    writeFileSync(join(ex.customer, 'data', 'deliveries.json'), '[]');
    writeFile(join(ex.customer, 'sources', 'orders.yaml'), YAML.stringify({ id: 'orders', connector: 'file', config: { path: 'data/orders.json' }, queries: { by_id: { find: { id: '{{id}}' } } } }));
    writeFile(join(ex.customer, 'sources', 'deliveries.yaml'), YAML.stringify({ id: 'deliveries', connector: 'file', config: { path: 'data/deliveries.json' }, queries: { for_item: { filter: { item: '{{item}}' } } } }));
    writeFile(join(ex.customer, 'plays', 'triage', 'PLAY.md'), TRIAGE);
    writeFile(join(ex.customer, 'goals', 'triage-goal', 'GOAL.md'), '---\nid: triage-goal\ntitle: Triage\nowner: dana\nplay: triage\n---\n');
    engine.reloadDefinitions();
    assert.deepEqual(compileWorkspace(engine.ws).errors, []);

    // Small: the table says no action; the order step is skipped and no outcome is checked.
    const small = await engine.startGoal('triage-goal', 'person:dana', { input: { value: 3 } });
    await engine.runUntilIdle();
    let r = engine.state.playruns[small];
    assert.equal((r.steps.score.output as { action: string }).action, 'none');
    assert.equal((r.steps.score.output as { row: number }).row, 3);
    assert.equal(r.steps.order.status, 'skipped');
    assert.match(r.steps.order.reason!, /steps\.score\.action is "none"/);
    assert.equal(r.status, 'done');
    assert.deepEqual(r.outcomes, {});

    // Big: row 1; the service places exactly the approved order, VALOR reads it back by the pointer.
    const big = await engine.startGoal('triage-goal', 'person:dana', { input: { value: 12, thing: 'pump' } });
    await engine.runUntilIdle();
    r = engine.state.playruns[big];
    assert.deepEqual({ ...(r.steps.score.output as object) }, { action: 'order', due_within: '30d', label: 'big 12', row: 1, facts: { size: 12 } });
    const order = Object.values(engine.state.tasks).find((t) => t.playrun === big && t.step === 'order')!;
    assert.equal(order.status, 'done');
    const att = engine.state.attempts[order.attempts[0]];
    assert.equal(att.actor, 'service:order-service');
    assert.equal(att.submissions[0].pointer?.id, 'ORD-1');
    assert.match(att.verdicts[0].checks[0].detail!, /found ORD-1 in orders, matching what was approved/);
    assert.ok(engine.state.evidence.some((e) => e.kind === 'read_back' && e.ref === 'orders:ORD-1'));
    assert.equal((r.steps.order.output as { pointer: { id: string } }).pointer.id, 'ORD-1', 'the step output keeps the pointer for outcomes to follow');

    // The window comes from the decision (30d) plus 5d grace: still pending at 34 days, missed after 35.
    h.clock.advance(34 * DAY);
    await engine.runUntilIdle();
    assert.equal(engine.state.playruns[big].status, 'running');
    h.clock.advance(1 * DAY + 1000);
    await engine.runUntilIdle();
    r = engine.state.playruns[big];
    assert.equal(r.outcomes.delivered.met, false);
    assert.match(r.outcomes.delivered.detail!, /within 30d plus 5d/);
    assert.ok(Object.values(engine.state.tasks).some((t) => t.playrun === big && t.title === 'Not delivered: pump'));

    // Medium: 90-day window; the delivery shows up and the outcome is met.
    const mid = await engine.startGoal('triage-goal', 'person:dana', { input: { value: 7, thing: 'valve' } });
    await engine.runUntilIdle();
    writeFileSync(join(ex.customer, 'data', 'deliveries.json'), JSON.stringify([{ item: 'valve' }]));
    h.clock.advance(60 * DAY);
    await engine.runUntilIdle();
    assert.equal(engine.state.playruns[mid].outcomes.delivered.met, true);

    // The funnel reads all of it back.
    const f = playFunnel(engine.state, engine.ws.plays.triage.def, engine.now());
    assert.equal(f.started, 3);
    assert.deepEqual(f.steps.find((x) => x.id === 'order'), { id: 'order', done: 2, skipped: 1, failed: 0 });
    assert.deepEqual(f.outcomes[0], { id: 'delivered', met: 1, missed: 1, metThisWeek: 1 });
    const ui = await startUi(engine, 0);
    const html = await (await fetch(`http://127.0.0.1:${(ui.address() as AddressInfo).port}/plays/triage`)).text();
    ui.close();
    assert.match(html, /<h2>Funnel<\/h2>/);
    assert.match(html, /Decision table: score/);
    assert.match(html, /only when steps\.score\.action/);
  } finally {
    svc.close();
    await h.close();
  }
});

test('pointers from services: a record that differs from what was approved fails the read-back', async () => {
  let ordersFile = '';
  const svc = orderService(() => ordersFile, { tamper: true });
  const port = await listen(svc);
  const h = await testEngine([{ id: 'order-service', behavior: '', kind: 'service', handles: ['order'], adapter: { type: 'http', url: `http://127.0.0.1:${port}/` } }]);
  try {
    const { engine, ex } = h;
    ordersFile = join(ex.customer, 'data', 'orders.json');
    writeFileSync(ordersFile, '[]');
    writeFileSync(join(ex.customer, 'data', 'deliveries.json'), '[]');
    writeFile(join(ex.customer, 'sources', 'orders.yaml'), YAML.stringify({ id: 'orders', connector: 'file', config: { path: 'data/orders.json' }, queries: { by_id: { find: { id: '{{id}}' } } } }));
    writeFile(join(ex.customer, 'sources', 'deliveries.yaml'), YAML.stringify({ id: 'deliveries', connector: 'file', config: { path: 'data/deliveries.json' }, queries: { for_item: { filter: { item: '{{item}}' } } } }));
    writeFile(join(ex.customer, 'plays', 'triage', 'PLAY.md'), TRIAGE);
    writeFile(join(ex.customer, 'goals', 'triage-goal', 'GOAL.md'), '---\nid: triage-goal\ntitle: Triage\nowner: dana\nplay: triage\n---\n');
    engine.reloadDefinitions();
    const run = await engine.startGoal('triage-goal', 'person:dana', { input: { value: 12, thing: 'pump' } });
    await engine.runUntilIdle();
    const order = Object.values(engine.state.tasks).find((t) => t.playrun === run && t.step === 'order')!;
    const v = engine.state.attempts[order.attempts[0]].verdicts[0];
    assert.equal(v.pass, false);
    assert.match(v.checks[0].detail!, /differs from what was approved: item is "something else", expected "pump"/);
  } finally {
    svc.close();
    await h.close();
  }
});

test('decide and conditions: comparisons, facts that summarise a list, and the compiler rules', async () => {
  assert.ok(compare(7, { gte: 6, lte: 8 }));
  assert.ok(!compare(8.5, { gte: 6, lte: 8 }));
  assert.ok(compare('High', 'high'));
  assert.ok(compare('part_solid', { in: ['ground_glass', 'part_solid'] }));
  assert.ok(!compare(undefined, { gte: 1 }));
  const facts = evalFacts(
    { largest: { from: '{{items}}', max: 'size' }, n: { from: '{{items}}', count: true }, any_soft: { from: '{{items}}', any: { kind: { not_equals: 'solid' } } }, risk: '{{risk}}' },
    { items: [{ size: 4, kind: 'solid' }, { size: 7, kind: 'ground_glass' }], risk: 'low' },
  );
  assert.deepEqual(facts, { largest: 7, n: 2, any_soft: true, risk: 'low' });
  assert.deepEqual(evalFacts({ largest: { from: '{{items}}', max: 'size' } }, { items: [] }), { largest: null });
  const d = decide([{ when: { any_soft: true }, result: { action: 'review' } }, { default: true, result: { action: 'none' } }], facts);
  assert.equal(d.row, 1);

  const h = await testEngine([]);
  try {
    const base = YAML.parse(TRIAGE.split('---')[1]);
    const bad: Play = Play.parse({
      ...base,
      steps: [
        { ...base.steps[0], table: [{ when: { size: { gte: 10 } }, result: {} }, { default: true, result: {} }, { when: { colour: 'red' }, result: {} }] },
        { ...base.steps[1], when: { value: '{{steps.later.x}}', is: 'y' } },
      ],
      outcomes: [{ ...base.outcomes[0], within: 'soon' }],
    });
    const msgs = compilePlay(h.engine.ws, bad).map((x) => x.message).join('\n');
    assert.match(msgs, /no default row: a case no row covers goes to an agent/);
    assert.match(msgs, /row 2 is a default row before the end/);
    assert.match(msgs, /row 3 reads "colour", which is not one of its facts/);
    assert.match(msgs, /its condition reads "later", which is not an earlier step/);
    assert.match(msgs, /within "soon" is neither a duration/);
  } finally {
    await h.close();
  }
});

const QUOTE = `QUOTE Q-1042 FOR NORTHWIND DISTRIBUTION
ITEMS: We can supply 5000 corrugated boxes at 42 cents each (item BX-12).
We can also supply 200 pallet-wrap rolls at 18 dollars each. No other items.
TOTAL: 5000 corrugated boxes and 200 rolls, delivery in 10 days.`;

test('quote_in_source: each value must be quoted word for word from the source document', async () => {
  const sources: Sources = { has: () => true, query: async (_s, _q, p) => (p.id === 'q1' ? [{ id: 'q1', text: QUOTE }] : []) };
  const spec = { check: 'quote_in_source', path: 'items', quote: 'quote', values: ['qty', 'product'], source: 'mail', query: 'quote', params: { id: '{{quote_id}}' }, count_field: 'count' };
  const run = (work: unknown) => runChecks([spec], work, { input: { quote_id: 'q1' }, sources }).then((r) => r[0]);

  const good = { count: 2, items: [
    { qty: 5000, product: 'corrugated', quote: 'We can supply 5000 corrugated boxes at 42 cents each' },
    { qty: 200, product: 'pallet_wrap', quote: 'We can also supply 200 pallet-wrap rolls at 18 dollars each.' },
  ] };
  assert.equal((await run(good)).pass, true);
  // Line breaks and case do not matter; the words do.
  assert.equal((await run({ count: 1, items: [{ qty: 5000, product: 'corrugated', quote: 'TOTAL:  5000 CORRUGATED boxes' }] })).pass, true);
  // An invented quantity: the quote is real, but it does not say 6000.
  const invented = await run({ count: 1, items: [{ qty: 6000, product: 'corrugated', quote: 'We can supply 5000 corrugated boxes at 42 cents each' }] });
  assert.equal(invented.pass, false);
  assert.match(invented.detail!, /qty is 6000, but the quote says/);
  // An invented quote.
  assert.match((await run({ count: 1, items: [{ qty: 6000, product: 'corrugated', quote: 'We can supply 6000 corrugated boxes' }] })).detail!, /is not in the source/);
  // The count must match what was quoted.
  assert.match((await run({ count: 3, items: good.items })).detail!, /count says 3, but 2 item\(s\) were quoted/);
  // Nothing found is a valid answer: "No other items" needs no quote.
  assert.equal((await run({ count: 0, items: [] })).pass, true);
  // Numbers match as whole numbers.
  assert.ok(valueInText(7, 'a 7.0 kg carton'));
  assert.ok(!valueInText(7, 'a 17 kg carton'));
  assert.ok(!valueInText(1, 'a 1.5 kg carton'));
  assert.ok(valueInText(1.5, 'a 1.5 kg carton'));
});

test('preferred first actor: a run can name who goes first; after that, the usual order and retries', async () => {
  const h = await testEngine([
    { id: 'reliable', behavior: 'good', rank: 1, handles: ['shortlist'] },
    { id: 'sloppy', behavior: 'inventor', rank: 5, handles: ['shortlist'] },
  ]);
  try {
    const { engine } = h;
    const run = await engine.startGoal('q1-boxes', 'person:dana', { first: 'sloppy' });
    assert.equal(engine.state.playruns[run].first, 'agent:sloppy');
    await engine.runUntilIdle();
    const t = Object.values(engine.state.tasks).find((x) => x.playrun === run && x.step === 'shortlist')!;
    const actors = t.attempts.map((id) => `${engine.state.attempts[id].actor}:${engine.state.attempts[id].status}`);
    assert.deepEqual(actors, ['agent:sloppy:failed', 'agent:sloppy:failed', 'agent:reliable:passed']);
    // A run without a preference uses the ranking.
    const plain = await engine.startGoal('q1-boxes', 'person:dana');
    await engine.runUntilIdle();
    const t2 = Object.values(engine.state.tasks).find((x) => x.playrun === plain && x.step === 'shortlist')!;
    assert.equal(engine.state.attempts[t2.attempts[0]].actor, 'agent:reliable');
    await assert.rejects(engine.startGoal('q1-boxes', 'person:dana', { first: 'nobody' }), /No agent, person or service nobody/);
  } finally {
    await h.close();
  }
});

/** A small FHIR R4 server: client-credentials sign-in, a paged search, a read, and 404s. */
function fakeFhir() {
  const reports = [1, 2, 3].map((n) => ({
    resourceType: 'DiagnosticReport',
    id: `r${n}`,
    status: 'final',
    subject: { reference: `Patient/p${n}` },
    presentedForm: [{ contentType: 'text/plain', data: Buffer.from(`Report ${n}: a ${n + 4} mm finding.`).toString('base64') }],
  }));
  let signIns = 0;
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const send = (code: number, body: unknown) => res.writeHead(code, { 'content-type': 'application/fhir+json' }).end(JSON.stringify(body));
    if (url.pathname === '/oauth2/token') {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const f = new URLSearchParams(Buffer.concat(chunks).toString());
        if (f.get('client_id') !== 'valor' || f.get('client_secret') !== 's3cret') return send(401, {});
        signIns++;
        send(200, { access_token: 'tok', expires_in: 3600 });
      });
      return;
    }
    if (req.headers.authorization !== 'Bearer tok') return send(401, { resourceType: 'OperationOutcome' });
    let m;
    if ((m = /^\/fhir\/R4\/DiagnosticReport\/([\w-]+)$/.exec(url.pathname))) {
      const r = reports.find((x) => x.id === m![1]);
      return r ? send(200, r) : send(404, { resourceType: 'OperationOutcome' });
    }
    if (url.pathname === '/fhir/R4/DiagnosticReport') {
      const subject = url.searchParams.get('subject');
      const all = reports.filter((r) => r.status === url.searchParams.get('status') && (!subject || r.subject.reference === subject));
      const page = Number(url.searchParams.get('_page') ?? 0);
      const slice = all.slice(page * 2, page * 2 + 2);
      const next = page * 2 + 2 < all.length ? [{ relation: 'next', url: `http://${req.headers.host}/fhir/R4/DiagnosticReport?status=final&_page=${page + 1}` }] : [];
      return send(200, { resourceType: 'Bundle', type: 'searchset', link: next, entry: slice.map((resource) => ({ resource, search: { mode: 'match' } })) });
    }
    send(404, {});
  });
  return { server, signIns: () => signIns };
}

test('FHIR connector: signs in once, searches across pages, reads by id, and picks fields', async () => {
  const fhir = fakeFhir();
  const port = await listen(fhir.server);
  process.env.TEST_FHIR_SECRET = 's3cret';
  try {
    const def = { id: 'ehr', connector: 'fhir' as const, config: { base_url: `http://127.0.0.1:${port}/fhir/R4`, client_id: 'valor', client_secret: 'secret://TEST_FHIR_SECRET' }, queries: {
      final_reports: { search: 'DiagnosticReport?status=final', fields: { id: 'id', patient: 'subject.reference|after:/', text: 'presentedForm.0.data|base64' } },
      for_patient: { search: 'DiagnosticReport?status=final&subject={{patient}}' },
      report: { read: 'DiagnosticReport/{{id}}', fields: { id: 'id', text: 'presentedForm.0.data|base64' } },
    } };
    const reg = new SourceRegistry({ ehr: { def, layer: 'customer', path: '/x/sources/ehr.yaml', body: '' } }, '/x');
    const rows = await reg.query('ehr', 'final_reports', {});
    assert.equal(rows.length, 3, 'follows the next link');
    assert.deepEqual(rows[0], { id: 'r1', patient: 'p1', text: 'Report 1: a 5 mm finding.' });
    assert.deepEqual(await reg.query('ehr', 'report', { id: 'r2' }), [{ id: 'r2', text: 'Report 2: a 6 mm finding.' }]);
    assert.deepEqual(await reg.query('ehr', 'report', { id: 'nope' }), []);
    assert.deepEqual(await reg.query('ehr', 'report', {}), [], 'a missing parameter looks nothing up');
    // Values are encoded into the URL ("Patient/p3" keeps its slash safe).
    assert.equal((await reg.query('ehr', 'for_patient', { patient: 'Patient/p3' })).length, 1);
    assert.equal(fhir.signIns(), 1, 'the token is reused');
    // quote_in_source works straight off a FHIR report.
    const [c] = await runChecks([{ check: 'quote_in_source', path: 'n', values: ['size_mm'], source: 'ehr', query: 'report', params: { id: 'r3' } }], { n: [{ size_mm: 7, quote: 'a 7 mm finding' }] }, { input: {}, sources: reg });
    assert.equal(c.pass, true);
  } finally {
    fhir.server.close();
    delete process.env.TEST_FHIR_SECRET;
  }
});

test('push listeners: a webhook wakes the listener now; a wrong secret is refused; polling stays the fallback', async () => {
  process.env.TEST_HOOK_SECRET = 'hook-secret';
  const h = await testEngine([]);
  const hooks = await startHooks(h.engine, 0);
  const port = (hooks.address() as AddressInfo).port;
  try {
    const { engine, ex } = h;
    writeFile(join(ex.customer, 'listeners', 'new-request.yaml'), YAML.stringify({ id: 'new-request', resource: 'erp', query: 'open_requisitions', every: '1h', dedupe_key: 'id', push: { secret: 'secret://TEST_HOOK_SECRET' }, start: { goal: 'q1-boxes', input_from_item: { category: 'category' } }, enabled: true }));
    engine.reloadDefinitions();
    assert.deepEqual(compileWorkspace(engine.ws).errors, []);
    // A required input is filled by the listener that starts the goal; without that listener, it is missing.
    writeFile(join(ex.customer, 'plays', 'needs-id', 'PLAY.md'), '---\nid: needs-id\nversion: 1\ntitle: Needs an id\ninputs:\n  id: { type: string, required: true }\nsteps:\n  - { id: look, kind: call_source, title: Look, resource: erp, query: open_requisitions }\n---\n');
    writeFile(join(ex.customer, 'goals', 'by-item', 'GOAL.md'), '---\nid: by-item\ntitle: One per item\nowner: dana\nplay: needs-id\n---\n');
    engine.reloadDefinitions();
    assert.match(compileWorkspace(engine.ws).errors.map((e) => e.message).join(), /missing required input "id"/);
    writeFile(join(ex.customer, 'listeners', 'by-item.yaml'), YAML.stringify({ id: 'by-item', resource: 'erp', query: 'open_requisitions', start: { goal: 'by-item', input_from_item: { id: 'id' } }, enabled: false }));
    engine.reloadDefinitions();
    assert.deepEqual(compileWorkspace(engine.ws).errors, []);
    await engine.tick();
    assert.equal(Object.keys(engine.state.playruns).length, 1);

    const reqFile = join(ex.customer, 'data', 'erp.json');
    writeFileSync(reqFile, JSON.stringify([...JSON.parse(readFileSync(reqFile, 'utf8')), { type: 'requisition', id: 'req-9', category: 'pallets', region: 'PA', status: 'open' }]));
    await engine.tick();
    assert.equal(Object.keys(engine.state.playruns).length, 1, 'the next poll is an hour away');

    const post = (auth?: string, path = '/hooks/new-request') => fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: auth ? { authorization: auth } : {}, body: JSON.stringify({ id: 'forged' }) });
    assert.equal((await post('Bearer wrong')).status, 401);
    assert.equal((await post()).status, 401);
    assert.equal((await post('Bearer hook-secret', '/hooks/unknown')).status, 404);
    assert.equal((await post('Bearer hook-secret')).status, 202);
    for (let i = 0; i < 50 && Object.keys(engine.state.playruns).length < 2; i++) await new Promise((r) => setTimeout(r, 20));
    const keys = Object.values(engine.state.playruns).map((r) => r.trigger?.key).sort();
    assert.deepEqual(keys, ['req-1', 'req-9'], 'the push started the new item, and the forged body put nothing in a run');
  } finally {
    hooks.close();
    await h.close();
    delete process.env.TEST_HOOK_SECRET;
  }
});

test('a run keeps its version across a restart: after v2 is committed, a fresh engine finds v1 in git history', async () => {
  const h = await testEngine([]);
  const git = (...args: string[]) => execFileSync('git', ['-C', h.ex.customer, '-c', 'user.name=t', '-c', 'user.email=t@t.test', ...args], { stdio: 'ignore' });
  try {
    const play = (version: number, title: string) => `---\nid: hold\nversion: ${version}\ntitle: Hold\nsteps:\n  - { id: wait, kind: inbox, title: "${title}", chase_after: 1d, give_up_after: 3d }\n---\n`;
    writeFile(join(h.ex.customer, 'plays', 'hold', 'PLAY.md'), play(1, 'Wait (v1)'));
    writeFile(join(h.ex.customer, 'goals', 'hold-goal', 'GOAL.md'), '---\nid: hold-goal\ntitle: Hold\nowner: dana\nplay: hold\n---\n');
    git('init', '-q');
    git('add', '-A');
    git('commit', '-q', '-m', 'v1');
    h.engine.reloadDefinitions();
    const run = await h.engine.startGoal('hold-goal', 'person:dana');
    await h.engine.runUntilIdle();
    assert.equal(h.engine.state.playruns[run].playVersion, 1);

    // v2 goes live and is committed, as an approved change would be.
    writeFile(join(h.ex.customer, 'plays', 'hold', 'PLAY.md'), play(2, 'Wait (v2)'));
    git('commit', '-q', '-am', 'v2');

    // A restart: a new engine over the same ledger, which only loads v2 from disk.
    const restarted = new Engine({ workspaceDir: h.ex.customer, ledger: h.ledger, workspaceId: h.engine.workspace, authz: new WorkspaceAuthz() });
    await restarted.init();
    assert.equal(restarted.ws.plays.hold.def.version, 2);
    const p = restarted.playOf(restarted.state.playruns[run]);
    assert.equal(p.version, 1);
    assert.equal(p.steps[0].title, 'Wait (v1)');
    const wait = Object.values(restarted.state.tasks).find((t) => t.playrun === run && t.step === 'wait')!;
    await restarted.approve('dana', wait.id, 'approve');
    await restarted.runUntilIdle();
    assert.equal(restarted.state.playruns[run].status, 'done');
    await restarted.stop();
  } finally {
    await h.close();
  }
});

test('a resource may be named the old way or the new way: `resource:` and `source:`, `call_resource` and `call_source` load the same', () => {
  const now = { kind: 'call_resource', resource: 'mail', query: 'sent', done_checks: [{ check: 'matches_source', resource: 'registry' }] };
  const old = { kind: 'call_source', source: 'mail', query: 'sent', done_checks: [{ check: 'matches_source', source: 'registry' }] };
  assert.deepEqual(resourceAliases(now), old);
  assert.deepEqual(resourceAliases(old), old);
  // Where both are given, the definition's own `source` wins and `resource` is kept as written.
  assert.deepEqual(resourceAliases({ source: 'a', resource: 'b' }), { source: 'a', resource: 'b' });
});

test('excludes: a field must not mention any of the listed words (case and spacing ignored)', async () => {
  const spec = { check: 'excludes', field: 'body', any: ['Northwind', 'trial drug'] };
  const [ok] = await runChecks([spec], { body: 'Please arrange pulmonary function tests.' }, { input: {}, sources: undefined as never });
  assert.equal(ok.pass, true);
  const [bad] = await runChecks([spec], { body: 'Consider the  TRIAL drug from northwind.' }, { input: {}, sources: undefined as never });
  assert.equal(bad.pass, false);
  assert.match(bad.detail ?? '', /Northwind, trial drug/);
});

test('a play file starts with the play in plain words, written by VALOR; rewriting it leaves the definition as it was', async () => {
  const { withSummary, playSummary } = await import('../src/defs/summary.js');
  const { readPlayText } = await import('../src/defs/history.js');
  const { playFile } = await import('../src/runtime/changes.js');
  const { readFileSync } = await import('node:fs');
  const text = readFileSync(new URL('../../valor-example-company/plays/vendor-rfq/PLAY.md', import.meta.url), 'utf8');
  const once = withSummary(text);
  assert.equal(withSummary(once), once, 'writing it again changes nothing');
  assert.deepEqual(readPlayText(once).play, readPlayText(text).play, 'the definition is untouched');
  assert.equal(readPlayText(once).body, readPlayText(text).body);
  const { play, body } = readPlayText(text);
  assert.match(playFile(play, body), /^---\n# ---- In plain words/);
  const lines = playSummary(play).join('\n');
  assert.match(lines, /1\. An agent: Shortlist \[shortlist size\] \[category\] suppliers in \[region\]/);
  assert.match(lines, /Action message\.send: .*VALOR then confirms it with sent_exactly/);
});
