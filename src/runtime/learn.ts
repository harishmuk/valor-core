import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import { AgentTaskStep, CheckSpec, Play } from '../defs/schemas.js';
import { Engine } from './engine.js';
import { Changes, commit, Proposal, setPath } from './changes.js';

/**
 * Learn turns corrections into proposed changes. A correction that reaches
 * the play becomes (1) an eval case, built from what the person said the
 * result should have been, and (2) a proposed change to the play. The change
 * reaches the owner only if it scores better on the eval cases, the new one
 * included; otherwise Learn withdraws it.
 *
 * Drafting rules here are the core's deterministic ones: a reason tag
 * `require:<field>=<value>` adds a check that every row has that value, and
 * that the value matches the source. Corrections without a rule wait for a
 * person (or a model-backed drafter) to propose the change.
 */
export class Learn {
  readonly changes: Changes;
  constructor(private readonly engine: Engine) {
    this.changes = new Changes(engine);
  }

  async run(opts: { actor?: string } = {}): Promise<Proposal[]> {
    const e = this.engine;
    await e.refresh();
    const handled = new Set(this.changes.list().flatMap((p) => p.corrections ?? []));
    const out: Proposal[] = [];
    for (const corr of e.state.corrections) {
      if (corr.reach !== 'play' || !corr.task || handled.has(corr.seq)) continue;
      const task = e.state.tasks[corr.task];
      const run = task?.playrun ? e.state.playruns[task.playrun] : undefined;
      if (!run?.play || !e.ws.plays[run.play]) continue;
      const reqs = corr.reasonTags.map((t) => /^require:([\w.-]+)=(.+)$/.exec(t)).filter((m): m is RegExpExecArray => !!m);
      if (!reqs.length) continue;

      // Changes go into this layer's own copy.
      if (e.ws.plays[run.play].layer !== e.ws.name) this.changes.copyPlay(run.play);
      let cand: Play = structuredClone(e.ws.plays[run.play].def);
      const step = cand.steps.find((s) => s.id === task.step) as AgentTaskStep | undefined;
      if (!step || step.kind !== 'agent_task') continue;
      const listPath = step.output.entity?.path ?? step.output.fields?.[0] ?? '';
      const checks: CheckSpec[] = step.done_checks.map((c) =>
        c.check === 'matches_source' ? { ...c, fields: [...new Set([...((c.fields as string[]) ?? []), ...reqs.map((r) => r[1])])] } : c,
      );
      for (const r of reqs) checks.push({ check: 'each_equals', path: listPath, field: r[1], value: r[2] });
      cand = setPath(cand, `steps.${step.id}.done_checks`, checks);

      // The correction becomes an eval case: the input as it was, the result as the person said it should be.
      if (corr.after !== undefined) {
        const dir = join(e.ws.dir, 'plays', run.play, 'evals', `correction-${corr.seq}`);
        mkdirSync(dir, { recursive: true });
        const key = step.output.entity?.key ?? 'id';
        const list = (corr.after as Record<string, unknown>)[listPath];
        writeFileSync(join(dir, 'case.yaml'), YAML.stringify({ step: step.id, input: (task.input as { input: unknown }).input }));
        writeFileSync(
          join(dir, 'reference.yaml'),
          `# From a correction by ${corr.by}: ${corr.note ?? ''}\n${YAML.stringify({ path: listPath, key, equals: Array.isArray(list) ? list.map((x) => (x as Record<string, unknown>)[key]) : [] })}`,
        );
        commit(e.ws.dir, [dir], `Eval case from correction ${corr.seq}`);
        e.reloadDefinitions();
      }

      const title = `Require ${reqs.map((r) => `${r[1]} = ${r[2]}`).join(', ')} in ${step.id}`;
      const p = this.changes.propose('learn', cand, title, `From ${corr.by}'s correction: ${corr.note ?? corr.reasonTags.join(', ')}`, [corr.seq]);
      const checked = await this.changes.check(p.id, opts);
      const why = this.changes.blockers(checked);
      out.push(why ? this.changes.withdraw(p.id, why) : checked);
    }
    return out;
  }
}
