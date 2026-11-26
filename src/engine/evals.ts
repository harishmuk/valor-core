import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Play } from "../workspace/load.js";
import { EvalCaseFront, type EvalCaseFront as EvalCase } from "../workspace/schema.js";
import { parseFrontMatter } from "../util/frontmatter.js";
import { newId } from "../util/ids.js";
import { render } from "../util/template.js";
import { ContractError, type Engine } from "./engine.js";

export interface LoadedCase {
  front: EvalCase;
  body: string;
  file: string;
}

/** A play's eval set: plays/<id>/evals/*.md across its layers, nearest layer winning on the same id. */
export function loadEvalCases(play: Play): LoadedCase[] {
  const byId = new Map<string, LoadedCase>();
  for (const dir of play.dirs) {
    const ev = join(dir, "evals");
    if (!existsSync(ev)) continue;
    for (const n of readdirSync(ev).filter((x) => x.endsWith(".md")).sort()) {
      const file = join(ev, n);
      const { data, body } = parseFrontMatter(readFileSync(file, "utf8"));
      const front = EvalCaseFront.parse(data);
      byId.set(front.id, { front, body, file });
    }
  }
  return [...byId.values()];
}

/**
 * Starts an eval run: each case goes to the named agent as a prepare-only task marked as an eval.
 * Eval tasks never get a go-ahead, so an eval can never send or pay for real.
 */
export async function startEval(eng: Engine, playId: string, agentId: string, goalId?: string): Promise<{ batch: string; tasks: string[] }> {
  const play = eng.ws.plays.get(playId);
  if (!play) throw new ContractError(`unknown play ${playId}`, "not_found");
  eng.agent(agentId);
  const cases = loadEvalCases(play);
  if (!cases.length) throw new ContractError(`play ${playId} has no eval cases`);
  const goal = goalId ?? [...eng.ws.goals.values()].find((g) => !g.front.plays.length || g.front.plays.includes(playId))?.id;
  if (!goal) throw new ContractError("evals need a goal to run under (pass one)");
  const batch = newId("EV");
  const tasks = await eng.tx((tx) =>
    cases.map((c) => {
      const step = play.front.steps.find((s) => s.id === c.front.step);
      if (!step || step.kind !== "agent") throw new ContractError(`eval case ${c.front.id} names unknown agent step ${c.front.step}`);
      const ctx = { inputs: c.front.inputs, steps: {}, run: { id: batch }, goal: {} };
      return eng.createTaskIn(tx, {
        goal_id: goal,
        title: `[eval] ${render(step.title ?? step.id, ctx)}`,
        brief: `${render(step.brief, ctx)}\n\nThis is an eval case: prepare the result only and take no outside action.${c.body.trim() ? `\n\n${c.body.trim()}` : ""}`,
        done_when: String(render(step.done_when, ctx)),
        task_type: step.task_type,
        verify_mode: "auto",
        checks: step.checks,
        output: step.output,
        skills: step.skills,
        preferred_agent: agentId,
        inputs: { ...c.front.inputs, __eval: { batch, case: c.front.id } },
        initiator: { kind: "eval", ref: batch, trust: "high" },
        play_id: play.id,
        play_version: play.front.version,
        step_id: step.id,
        eval: true,
        created_by: "eval",
      }).id;
    }),
  );
  return { batch, tasks };
}

function fieldMatch(got: unknown, ref: Record<string, unknown>, fields?: string[]): number {
  const keys = fields ?? Object.keys(ref);
  if (!keys.length) return 1;
  const g = (got ?? {}) as Record<string, unknown>;
  return keys.filter((k) => JSON.stringify(g[k]) === JSON.stringify(ref[k])).length / keys.length;
}

export interface EvalReport {
  batch: string;
  play: string;
  agent: string;
  task_type: string;
  complete: boolean;
  score: number;
  passed: boolean;
  cases: { case: string; task_id: string; status: string; score: number }[];
}

/** Scores an eval run: half for passing the play's checks, half for matching the approved reference. */
export async function reportEval(eng: Engine, batch: string, threshold = 0.8): Promise<EvalReport> {
  const s = await eng.state();
  const tasks = [...s.tasks.values()].filter((t) => (t.inputs.__eval as any)?.batch === batch);
  if (!tasks.length) throw new ContractError(`no eval run ${batch}`, "not_found");
  const play = eng.ws.plays.get(tasks[0].play_id!)!;
  const cases = loadEvalCases(play);
  const rows = tasks.map((t) => {
    const cid = (t.inputs.__eval as any).case as string;
    const c = cases.find((x) => x.front.id === cid);
    const score = t.status === "done" && c ? 0.5 + 0.5 * fieldMatch(t.final?.deliverable, c.front.reference, c.front.compare) : 0;
    return { case: cid, task_id: t.id, status: t.status, score: Math.round(score * 1000) / 1000 };
  });
  const complete = tasks.every((t) => ["done", "failed", "cancelled"].includes(t.status));
  const score = rows.reduce((a, r) => a + r.score, 0) / rows.length;
  const agent = tasks[0].preferred_agent!;
  const report: EvalReport = { batch, play: play.id, agent, task_type: tasks[0].task_type, complete, score: Math.round(score * 1000) / 1000, passed: complete && score >= threshold, cases: rows };
  if (complete && !s.events.some((e) => e.kind === "eval.recorded" && e.data.batch === batch))
    await eng.tx((tx) => {
      eng.emit(tx, "eval.recorded", { ...report, play_version: play.front.version }, { actor: "eval" });
    });
  return report;
}
