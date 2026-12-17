import { Engine, GoalPlan } from './engine.js';
import { Changes, Proposal } from './changes.js';
import { newId } from '../util/ids.js';

/**
 * Starting without a play. A goal with a checkable done_when, and no play:
 * an agent plans in words (the approach, and the outside actions it expects),
 * the owner approves the plan, and the agent does the work in turns with its
 * own tools while VALOR checks the goal against the real systems. The owner
 * reviews the first runs. After enough runs that met the goal, an agent
 * writes the approach down as a play, proposed to the owner like any change.
 */
export class Planner {
  readonly changes: Changes;
  constructor(private readonly engine: Engine) {
    this.changes = new Changes(engine);
  }

  /** This goal's latest approved plan, with the plan task that holds it. */
  approvedPlan(goalId: string): { task: string; plan: GoalPlan } | undefined {
    const t = Object.values(this.engine.state.tasks)
      .filter((x) => x.kind === 'plan' && x.step === 'plan' && x.goal === goalId && x.status === 'done')
      .at(-1);
    const plan = (t?.output as { plan?: GoalPlan } | undefined)?.plan;
    return t && plan ? { task: t.id, plan } : undefined;
  }

  /** Start the goal: with its play, with its approved plan, or by asking an agent to plan. Returns a run or a plan task id. */
  async start(goalId: string, by = 'runtime:loop'): Promise<string> {
    const e = this.engine;
    await e.refresh();
    const goal = e.ws.goals[goalId]?.def;
    if (!goal) throw new Error(`No goal ${goalId}`);
    if (goal.play) return e.startGoal(goalId, by);
    if (!goal.done_when.length) throw new Error(`${goalId} has no play and no done_when: say what done means first`);
    const approved = this.approvedPlan(goalId);
    if (approved) return e.startGoalRun(goalId, approved.task, by);
    const task = newId('task');
    await e.append({ type: 'task.created', subject: task, writer: 'runtime:loop', body: { task, goal: goalId, step: 'plan', kind: 'plan', title: `Plan: ${goal.title}`, input: { input: goal.input } } });
    return task;
  }

  /** The play VALOR proposed from this goal's runs, once an agent has written it (see the engine's write-play task). */
  proposedPlay(goalId: string): Proposal | null {
    return this.changes.list().find((p) => p.source === 'new' && p.goal === goalId && p.status !== 'rejected' && p.status !== 'withdrawn') ?? null;
  }
}
