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
    const norm = (v: unknown) => (v !== null && typeof v === 'object' ? JSON.stringify(v) : String(v)).toLowerCase().trim();
    const ok = keys.filter((k) => norm(getPath(output, k)) === norm(ref.fields![k]));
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
  // Cases from files, plus cases from people's reviews of this play's live work.
  const fromReviews = reviewCases(engine)
    .filter((r) => r.play === play.id && r.step)
    .map((r) => ({ def: { id: r.id, step: r.step!, input: r.input, item: r.item }, reference: r.reference }));
  for (const c of [...(engine.ws.evalCases[play.id] ?? []), ...fromReviews]) {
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

/** A case learned from a person's review: what they approved, or what they corrected work to. */
export interface ReviewCase {
  id: string;
  goal?: string;
  play?: string;
  /** The play step whose work it judges; absent for goal-led work, judged on its first turn. */
  step?: string;
  input: Record<string, unknown>;
  item?: unknown;
  reference: { fields: Record<string, unknown>; action?: string; result?: unknown };
  from: 'approval' | 'correction';
  task: string;
}

const fieldsOf = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([, x]) => x !== undefined)) : { value: v };

/**
 * Eval cases from reviews. Every action a person approves is a case: the work that
 * produced it should produce it again. Every correction is a case with the person's
 * fix as the right answer. Test work is never a case. Later corrections of the same
 * task replace earlier ones.
 */
export function reviewCases(engine: Engine): ReviewCase[] {
  const s = engine.state;
  const out = new Map<string, ReviewCase>();
  const caseFor = (taskId: string, reference: ReviewCase['reference'], from: ReviewCase['from'], id: string) => {
    const t = s.tasks[taskId];
    if (!t || t.test) return;
    const run = t.playrun ? s.playruns[t.playrun] : undefined;
    if (!run || run.test) return;
    if (run.play) {
      // In a play, an approved action judges the agent step its parameters came from.
      let step = t.step;
      let source = t;
      if (t.kind === 'action') {
        const def = engine.playOf(run).steps.find((x) => x.id === t.step) as { params_from?: string } | undefined;
        if (!def?.params_from) return;
        step = def.params_from;
        source = Object.values(s.tasks).find((x) => x.playrun === run.id && x.step === step && x.item === t.item) ?? t;
      }
      const input = (source.input as { input?: Record<string, unknown> }).input ?? run.input;
      out.set(`${run.id}/${step}/${source.item ?? '-'}`, { id, goal: run.goal, play: run.play, step, input, item: (source.input as { item?: unknown }).item, reference, from, task: taskId });
    } else {
      // Goal-led: judged on what the agent asks for from the request's input, and the result it had then.
      const input = Object.fromEntries(Object.entries(run.input).filter(([k]) => !k.startsWith('__')));
      const turnStep = /^(turn-\d+)\.\d+$/.exec(t.step)?.[1];
      const turn = turnStep ? Object.values(s.tasks).find((x) => x.playrun === run.id && x.step === turnStep) : undefined;
      const result = (turn?.output as { result?: unknown } | undefined)?.result;
      out.set(`${run.id}/${t.step}`, { id, goal: run.goal, input, reference: result === undefined ? reference : { ...reference, result }, from, task: taskId });
    }
  };
  for (const a of s.approvals) {
    const t = a.task ? s.tasks[a.task] : undefined;
    if (!a.task || a.decision !== 'approve' || a.target !== 'action' || !t?.pendingAction || t.kind !== 'action') continue;
    caseFor(a.task, { fields: fieldsOf(t.pendingAction.action.params), action: t.pendingAction.action.kind }, 'approval', `review-${a.seq}`);
  }
  for (const c of s.corrections) {
    if (!c.task || c.after === undefined) continue;
    const t = s.tasks[c.task];
    caseFor(c.task, { fields: fieldsOf(c.after), action: t?.pendingAction?.action.kind }, 'correction', `review-${c.seq}`);
  }
  return [...out.values()];
}

/** Every value at a path, following lists: lines.unit_cost gives each line's. */
function valuesAt(v: unknown, path: string): unknown[] {
  let cur: unknown[] = [v];
  for (const part of path.split('.')) cur = cur.flatMap((x) => (Array.isArray(x) ? x : [x])).map((x) => (x && typeof x === 'object' ? (x as Record<string, unknown>)[part] : undefined));
  return cur.flatMap((x) => (Array.isArray(x) ? x : [x])).filter((x) => x !== undefined);
}
const normValue = (v: unknown) => (v !== null && typeof v === 'object' ? JSON.stringify(v) : String(v)).toLowerCase().replace(/\s+/g, ' ').trim();

/**
 * Score goal-led work against the cases from its reviews. For each, a test run on the
 * case's input (nothing is sent; actions no guard blocks count as taken) goes on until
 * the agent asks to hand the result over, or would wait on the outside world. Its last
 * request of the case's kind is compared with what the person approved or corrected it
 * to: the goal's chosen fields as values, free text for meaning (by a model), and the
 * result must pass the goal's checks. Writes eval.scored.
 */
export async function runGoalEvals(engine: Engine, goalId: string, opts: { label?: string; actor?: string } = {}): Promise<EvalResult[]> {
  const goal = engine.ws.goals[goalId]?.def;
  if (!goal) throw new Error(`No goal ${goalId}`);
  // Each case is planned like a request; a plan from a person's approval is reused so the eval asks no one.
  const plan = Object.values(engine.state.tasks).filter((t) => t.kind === 'plan' && t.step === 'plan' && t.goal === goalId && t.status === 'done' && (t.output as { plan?: unknown } | undefined)?.plan).at(-1);
  if (!plan) throw new Error(`${goalId} has no approved plan to evaluate against`);
  const results: EvalResult[] = [];
  for (const c of reviewCases(engine).filter((r) => r.goal === goalId && !r.step)) {
    const run = await engine.startGoalRun(goalId, plan.id, 'runtime:evals', { ...c.input, __eval: c.id, ...(c.reference.action ? { __eval_action: c.reference.action } : {}) }, undefined, true);
    if (opts.actor) engine.actorOverride.set(run, opts.actor);
    await engine.runUntilIdle();
    engine.actorOverride.delete(run);
    const turns = Object.values(engine.state.tasks)
      .filter((t) => t.playrun === run && /^turn-\d+$/.test(t.step))
      .sort((a, b) => Number(a.step.slice(5)) - Number(b.step.slice(5)));
    type Out = { result?: unknown; requests?: { type: string; action?: { kind: string; params: Record<string, unknown> } }[] };
    const asked = turns.flatMap((t) => ((t.output as Out | undefined)?.requests ?? []).filter((r) => r.type === 'action' && r.action && (!c.reference.action || r.action.kind === c.reference.action)).map((r) => ({ action: r.action!, result: (t.output as Out).result })));
    const last = asked.at(-1);
    const actor = turns.flatMap((t) => t.attempts.map((id) => engine.state.attempts[id])).find((a) => a.status === 'passed')?.actor ?? opts.actor ?? '';
    let score = 0;
    let detail = turns.length ? `asked for no ${c.reference.action ?? 'action'} in ${turns.length} turn(s)` : 'no turn passed';
    if (last) {
      const parts: { name: string; pass: boolean; detail?: string }[] = [];
      const ref = { ...c.reference.fields, result: c.reference.result };
      const got = { ...last.action.params, result: last.result };
      const cfg = goal.evals;
      const compare = cfg ? cfg.compare : Object.keys(c.reference.fields).filter((k) => normValue(c.reference.fields[k]).length <= 200);
      const judged = cfg ? cfg.judge : Object.keys(c.reference.fields).filter((k) => normValue(c.reference.fields[k]).length > 200);
      for (const f of compare) {
        const want = valuesAt(ref, f).map(normValue);
        const have = valuesAt(got, f).map(normValue);
        parts.push({ name: f, pass: want.length > 0 && JSON.stringify(want) === JSON.stringify(have), detail: `${have.join(', ') || 'missing'} vs ${want.join(', ') || 'missing'}` });
      }
      for (const f of judged) {
        const want = valuesAt(ref, f).map(String).join('\n');
        const have = valuesAt(got, f).map(String).join('\n');
        if (!engine.judge) {
          parts.push({ name: f, pass: normValue(want) === normValue(have), detail: 'no model: compared word for word' });
          continue;
        }
        const r = await engine.judge.rubric(`Says the same as this reference in substance: the same numbers, dates, items, commitments and terms; wording may differ. Reference:\n${want}`, have);
        parts.push({ name: f, pass: r.pass, detail: r.reason });
      }
      // And the work behind it must pass the goal's own checks (all but those that need the hand-over done).
      if (last.result !== undefined) {
        const checks = await runChecks(goal.done_when.filter((x) => !x.after_delivery), last.result, { input: c.input, sources: engine.sources, judge: engine.judge });
        const bad = checks.filter((x) => !x.pass);
        parts.push({ name: "goal's checks", pass: !bad.length, detail: bad.map((x) => `${x.name}: ${x.detail}`).join('; ') || `${checks.length} passed` });
      }
      score = parts.length ? parts.filter((p) => p.pass).length / parts.length : 1;
      detail = parts.map((p) => `${p.pass ? 'ok' : 'off'} ${p.name}${p.pass ? '' : ` (${p.detail})`}`).join('; ');
    }
    await engine.append({ type: 'eval.scored', subject: `goal:${goalId}:${c.id}`, writer: 'runtime:evals', test: true, body: { play: `goal:${goalId}`, version: opts.label ?? 'current', case: c.id, actor, score, detail: `${c.from}: ${detail}` } });
    results.push({ case: c.id, actor, score, passed: score === 1, detail });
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
