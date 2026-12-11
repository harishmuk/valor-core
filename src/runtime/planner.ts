import { Play } from '../defs/schemas.js';
import { Engine } from './engine.js';
import { Changes, Proposal } from './changes.js';
import { newId } from '../util/ids.js';

/**
 * Starting without a play. A goal with a checkable done_when, and no play:
 * an agent plans the steps, the compiler checks the plan, the owner approves
 * it, and the owner reviews the first runs. After enough successful runs,
 * VALOR proposes saving the approach as a play in this layer.
 */
export class Planner {
  readonly changes: Changes;
  constructor(private readonly engine: Engine) {
    this.changes = new Changes(engine);
  }

  /** The play adopted from this goal's latest approved plan, if any. */
  approvedPlan(goalId: string): Play | undefined {
    const t = Object.values(this.engine.state.tasks)
      .filter((x) => x.kind === 'plan' && x.goal === goalId && x.status === 'done')
      .at(-1);
    return (t?.output as { play?: Play } | undefined)?.play;
  }

  /** Start the goal: with its play, with its approved plan, or by asking an agent to plan. Returns a run or a plan task id. */
  async start(goalId: string, by = 'runtime:loop'): Promise<string> {
    const e = this.engine;
    await e.refresh();
    const goal = e.ws.goals[goalId]?.def;
    if (!goal) throw new Error(`No goal ${goalId}`);
    if (goal.play) return e.startGoal(goalId, by);
    if (!goal.done_when.length) throw new Error(`${goalId} has no play and no done_when: say what done means first`);
    const plan = this.approvedPlan(goalId);
    if (plan) return e.startPlay(plan, goalId, goal.input, by);
    const task = newId('task');
    await e.append({ type: 'task.created', subject: task, writer: 'runtime:loop', body: { task, goal: goalId, step: 'plan', kind: 'plan', title: `Plan: ${goal.title}`, input: { input: goal.input } } });
    return task;
  }

  /** After enough reviewed, successful runs of a plan, propose saving it as a play in this layer. */
  maybeProposePlay(goalId: string): Proposal | null {
    const e = this.engine;
    const goal = e.ws.goals[goalId]?.def;
    const plan = this.approvedPlan(goalId);
    if (!goal || !plan || goal.play) return null;
    const runs = Object.values(e.state.playruns).filter((r) => !r.test && r.play === plan.id && r.status === 'done');
    if (runs.length < goal.propose_play_after) return null;
    if (this.changes.list().some((p) => p.source === 'new' && p.play === plan.id && p.status !== 'rejected' && p.status !== 'withdrawn')) return null;
    return this.changes.proposeNew(
      { ...plan, first_runs_reviewed: 0 },
      `Save the approach for "${goal.title}" as a play`,
      `${runs.length} runs of the approved plan met the goal and were accepted by the owner.`,
      goalId,
    );
  }
}
