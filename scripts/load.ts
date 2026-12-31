/**
 * Load check: several workers on one workspace, many runs at once.
 *
 *   npx tsx scripts/load.ts [runs=500] [workers=3]
 *
 * Starts `runs` runs of the example vendor-rfq goal with the scripted good agent,
 * lets `workers` engines tick them side by side until nothing is left to do, then
 * checks that no step started twice, no task was created twice and no task was
 * tried twice, and prints throughput. Uses the test database.
 */
import { join } from 'node:path';
import { testEngine } from '../test/helpers.js';
import { Engine } from '../src/runtime/engine.js';
import { WorkspaceAuthz } from '../src/runtime/authz.js';
import { makeTestAgents } from '../src/adapters/testAgents.js';

const runs = Number(process.argv[2] ?? 500);
const workers = Number(process.argv[3] ?? 3);

const h = await testEngine([{ id: 'alpha', behavior: 'good', rank: 1 }]);
// Plenty of room: the check is the runtime, not the agent's concurrency limit.
const engines = [h.engine];
for (let i = 1; i < workers; i++) {
  const e = new Engine({
    workspaceDir: h.ex.customer,
    ledger: h.ledger,
    workspaceId: h.engine.workspace,
    authz: new WorkspaceAuthz(),
    localAgents: makeTestAgents({ registryPath: join(h.ex.customer, 'data', 'erp.json') }),
  });
  await e.init();
  engines.push(e);
}
const t0 = Date.now();
for (let i = 0; i < runs; i++) await h.engine.startGoal('q1-boxes', 'person:dana', { input: { shortlist_size: 3 } });
const t1 = Date.now();
for (let round = 0; round < 5; round++) await Promise.all(engines.map((e) => e.runUntilIdle(5000)));
const t2 = Date.now();

const entries = await h.ledger.read(h.engine.workspace, { includeTest: true });
const count = (keys: string[]) => {
  const m = new Map<string, number>();
  for (const k of keys) m.set(k, (m.get(k) ?? 0) + 1);
  return [...m.values()].filter((n) => n > 1).length;
};
const b = (e: (typeof entries)[number]) => e.body as Record<string, unknown>;
const stepTwice = count(entries.filter((e) => e.type === 'playrun.step' && b(e).status === 'started').map((e) => `${b(e).playrun}/${b(e).step}`));
const taskTwice = count(entries.filter((e) => e.type === 'task.created').map((e) => `${b(e).playrun}/${b(e).step}/${b(e).item ?? '-'}`));
const triedTwice = count(entries.filter((e) => e.type === 'attempt.started').map((e) => String(b(e).task)));
await h.engine.refresh();
const waiting = Object.values(h.engine.state.tasks).filter((t) => t.step === 'send' && t.status === 'awaiting_approval').length;
const errors = engines.flatMap((e) => e.errors);

console.log(JSON.stringify({
  runs,
  workers,
  entries: entries.length,
  startSeconds: (t1 - t0) / 1000,
  workSeconds: (t2 - t1) / 1000,
  entriesPerSecond: Math.round(entries.length / ((t2 - t1) / 1000)),
  sendsWaitingForApproval: `${waiting} of ${runs * 3}`,
  workedPerWorker: engines.map((e) => e.worked),
  conflicts: engines.map((e) => e.conflicts),
  stepStartedTwice: stepTwice,
  taskCreatedTwice: taskTwice,
  taskTriedTwice: triedTwice,
  errors: errors.slice(0, 5),
}, null, 2));
const ok = !stepTwice && !taskTwice && !triedTwice && waiting === runs * 3 && !errors.length;
for (const e of engines.slice(1)) await e.stop();
await h.close();
process.exit(ok ? 0 : 1);
