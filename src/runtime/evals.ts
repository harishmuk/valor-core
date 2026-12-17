import { Play, AgentTaskStep } from '../defs/schemas.js';
import { Engine } from './engine.js';
import { runChecks } from '../checks/index.js';
import { evaluateGuards } from './guards.js';
import { getPath } from '../util/template.js';

/**
 * Evals and replay. Eval cases and their results live in the ledger's world;
 * the runner sits outside it. References are never shown to an actor: the
 * brief is built from the case's input alone. Eval runs are test runs: test
 * data, no go-ahead ever, results kept apart from live ones.
 */
export interface EvalResult {
  case: string;
  actor: string;
  score: number;
  passed: boolean;
  detail: string;
}

/** Score an actor's work against a case's reference. Generic: a keyed list must equal, or fall within, a reference set. */
export function scoreAgainst(reference: unknown, output: unknown): { score: number; detail: string } {
  const ref = (reference ?? {}) as { path?: string; key?: string; equals?: unknown[]; subset_of?: unknown[]; fields?: Record<string, unknown> };
  if (ref.fields) {
    const keys = Object.keys(ref.fields);
    const ok = keys.filter((k) => String(getPath(output, k)).toLowerCase() === String(ref.fields![k]).toLowerCase());
    return { score: keys.length ? ok.length / keys.length : 1, detail: `${ok.length}/${keys.length} fields match` };
  }
  const list = getPath(output, ref.path);
  const got = new Set((Array.isArray(list) ? list : []).map((x) => String(getPath(x, ref.key)).toLowerCase()));
  if (ref.equals) {
    const want = new Set(ref.equals.map((x) => String(x).toLowerCase()));
    const inter = [...got].filter((x) => want.has(x)).length;
    const union = new Set([...got, ...want]).size;
    return { score: union ? inter / union : 1, detail: `${inter} of ${want.size} expected, ${got.size - inter} unexpected` };
  }
  if (ref.subset_of) {
    const allowed = new Set(ref.subset_of.map((x) => String(x).toLowerCase()));
    const inside = [...got].filter((x) => allowed.has(x)).length;
    return { score: got.size ? inside / got.size : 0, detail: `${inside} of ${got.size} within the reference set` };
  }
  return { score: 1, detail: 'no reference: passing the done checks is the score' };
}

let evalSeq = 0;

/** Run every eval case of a play version against one actor, in test mode. Writes eval.scored entries. */
export async function runEvals(engine: Engine, play: Play, opts: { label?: string; actor?: string } = {}): Promise<EvalResult[]> {
  const label = opts.label ?? `v${play.version}`;
  const results: EvalResult[] = [];
  for (const c of engine.ws.evalCases[play.id] ?? []) {
    const step = play.steps.find((s) => s.id === c.def.step);
    if (!step || step.kind !== 'agent_task') continue;
    const evalPlay: Play = {
      ...play,
      id: `${play.id}--eval-${++evalSeq}-${Date.now().toString(36)}`,
      outcomes: [],
      steps: c.def.item
        ? [{ id: 'fixture', kind: 'compute', title: 'Eval fixture', fn: 'select', args: { from: [c.def.item] }, on_gap: 'agent' as const }, { ...step, foreach: 'fixture' }]
        : [{ ...step, foreach: undefined }],
    };
    const run = await engine.startPlay(evalPlay, `eval:${play.id}:${c.def.id}`, c.def.input, 'runtime:evals', true);
    const candidates = Object.values(engine.ws.agents)
      .map((a) => a.def)
      .filter((a) => a.handles.includes(step.id) || a.handles.includes('*'))
      .sort((a, b) => a.rank - b.rank);
    const actor = opts.actor ?? engine.evalActor ?? (candidates[0] ? `${candidates[0].kind}:${candidates[0].id}` : '');
    engine.actorOverride.set(run, actor);
    await engine.runUntilIdle();
    const task = Object.values(engine.state.tasks).find((t) => t.playrun === run && t.step === step.id);
    const attempts = (task?.attempts ?? []).map((id) => engine.state.attempts[id]);
    const passedAttempt = attempts.find((a) => a.status === 'passed');
    let score = 0;
    let detail = 'did not pass its done checks';
    if (passedAttempt) {
      const s = scoreAgainst(c.reference, passedAttempt.submissions.at(-1)?.output);
      score = s.score;
      detail = s.detail;
    } else if (attempts.length) {
      detail = `did not pass: ${attempts.at(-1)!.endReason ?? attempts.at(-1)!.status}`;
    } else detail = 'no actor took the case';
    await engine.append({ type: 'eval.scored', subject: `${play.id}:${c.def.id}`, writer: 'runtime:evals', test: true, body: { play: play.id, version: label, case: c.def.id, actor, score, detail } });
    results.push({ case: c.def.id, actor, score, passed: !!passedAttempt, detail });
    engine.actorOverride.delete(run);
  }
  return results;
}

export function meanScore(results: EvalResult[]): number {
  return results.length ? results.reduce((a, r) => a + r.score, 0) / results.length : 0;
}

export interface ReplayReport {
  runs: number;
  attemptsChecked: number;
  sameVerdict: number;
  newlyFailing: { task: string; step: string; detail: string }[];
  newlyPassing: { task: string; step: string }[];
  approvalsNeeded: number;
  stepsRemoved: string[];
}

/**
 * Replay a play version over history: re-check every piece of work handed in
 * under earlier versions with this version's done checks and guards. Nothing
 * is sent anywhere and nothing is written to the ledger.
 */
export async function replay(engine: Engine, candidate: Play): Promise<ReplayReport> {
  const s = engine.state;
  const report: ReplayReport = { runs: 0, attemptsChecked: 0, sameVerdict: 0, newlyFailing: [], newlyPassing: [], approvalsNeeded: 0, stepsRemoved: [] };
  const runs = Object.values(s.playruns).filter((r) => !r.test && r.play === candidate.id);
  report.runs = runs.length;
  for (const run of runs) {
    for (const task of Object.values(s.tasks).filter((t) => t.playrun === run.id && !t.test)) {
      const step = candidate.steps.find((x) => x.id === task.step);
      if (!step) {
        if (!task.step.startsWith('outcome:') && !report.stepsRemoved.includes(task.step)) report.stepsRemoved.push(task.step);
        continue;
      }
      if (step.kind === 'action' && task.pendingAction) {
        const d = evaluateGuards(engine.ws, step.action, task.pendingAction.action.params);
        if (d.action === 'require_approval' || d.action === 'pause') report.approvalsNeeded++;
        continue;
      }
      if (step.kind !== 'agent_task') continue;
      const input = (task.input as { input: Record<string, unknown> }).input;
      const item = (task.input as { item?: unknown }).item;
      for (const id of task.attempts) {
        const a = s.attempts[id];
        const sub = a.submissions.at(-1);
        if (!sub || a.status === 'breach') continue;
        report.attemptsChecked++;
        const work = sub.pointer ? { ...((sub.output as object) ?? {}), pointer: sub.pointer } : sub.output;
        const checks = await runChecks((step as AgentTaskStep).done_checks, work, { input, item, sources: engine.sources });
        const nowPass = checks.every((c) => c.pass);
        const wasPass = a.status === 'passed';
        if (nowPass === wasPass) report.sameVerdict++;
        else if (wasPass) report.newlyFailing.push({ task: task.id, step: step.id, detail: checks.filter((c) => !c.pass).map((c) => `${c.name}: ${c.detail}`).join('; ') });
        else report.newlyPassing.push({ task: task.id, step: step.id });
      }
    }
  }
  return report;
}
