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

  /**
   * Start the goal once: with its play (returns the run), or as a request that is
   * planned first (returns the request's plan task; the run waits on it).
   */
  async start(goalId: string, by = 'runtime:loop'): Promise<string> {
    const e = this.engine;
    await e.refresh();
    const goal = e.ws.goals[goalId]?.def;
    if (!goal) throw new Error(`No goal ${goalId}`);
    if (goal.play) return e.startGoal(goalId, by);
    const run = await e.startRequest(goalId, {}, by);
    return e.state.playruns[run].plan!;
  }

  /** The play VALOR proposed from this goal's runs, once an agent has written it (see the engine's write-play task). */
  proposedPlay(goalId: string): Proposal | null {
    return this.changes.list().find((p) => p.source === 'new' && p.goal === goalId && p.status !== 'rejected' && p.status !== 'withdrawn') ?? null;
  }
}
