import { newId } from "../util/ids.js";
import type { Engine } from "./engine.js";

const MIN_MS = 10 * 60e3;
const MAX_MS = 8 * 3600e3;

/**
 * Learn: reads what happened and changes four things. Routing is automatic (scorecards are computed from events).
 * Timing is tuned automatically within limits. Instruction and check changes are never applied silently:
 * corrections become proposed eval cases, and repeated ad-hoc work becomes a proposed play, both in the inbox.
 */
export async function learn(eng: Engine): Promise<{ timing: number; proposals: number }> {
  return eng.tx((tx) => {
    const s = tx.s;
    let timing = 0;
    let proposals = 0;
    // Timing: nudge and lease per agent from how long it really takes (p75 of claim-to-submit, x1.5).
    const durations = new Map<string, number[]>();
    for (const r of s.runs.values()) {
      const sub = r.submissions[0];
      if (!sub || !r.claimed_at) continue;
      durations.set(r.agent, [...(durations.get(r.agent) ?? []), new Date(sub.at).getTime() - new Date(r.claimed_at).getTime()]);
    }
    for (const [agent, ds] of durations) {
      if (ds.length < 5) continue;
      const sorted = ds.sort((a, b) => a - b);
      const p75 = sorted[Math.floor(sorted.length * 0.75)];
      const lease = Math.min(MAX_MS, Math.max(MIN_MS, Math.round(p75 * 1.5)));
      const nudge = Math.min(MAX_MS, Math.max(MIN_MS, Math.round(p75 * 0.75)));
      const cur = s.timing.get(agent);
      if (!cur || Math.abs((cur.lease_ms ?? 0) - lease) > 60e3) {
        eng.emit(tx, "agent.timing", { agent, lease_ms: lease, nudge_ms: nudge, samples: ds.length }, { actor: "learn" });
        timing++;
      }
    }
    // Corrections the owner made on records and tasks become proposed eval cases, so the same mistake is tested from then on.
    const proposed = new Set(s.events.filter((e) => e.kind === "learn.proposed").map((e) => e.data.source_correction));
    for (const [cid, c] of s.corrections) {
      if (!c.valid || proposed.has(cid) || c.def.after === undefined) continue;
      const task = c.def.about.kind === "task" ? s.tasks.get(c.def.about.id) : undefined;
      if (!task?.play_id || !task.step_id) continue;
      const id = newId("EC", tx.now.getTime()).toLowerCase();
      const evalCase = {
        play: task.play_id,
        id,
        front: { id, step: task.step_id, inputs: task.inputs, reference: c.def.after, source: "correction", added_at: tx.now.toISOString() },
        body: `From correction ${cid}${c.def.text ? `: ${c.def.text}` : ""}`,
      };
      eng.emit(tx, "learn.proposed", { kind: "eval_case", source_correction: cid, eval_case: evalCase }, { task, actor: "learn" });
      eng.openInbox(tx, { kind: "proposal", goal_id: task.goal_id, ask: `Add an eval case to ${task.play_id} from your correction on "${task.title}"`, priority: -1, data: { proposal: "eval_case", eval_case: evalCase } }, { actor: "learn" });
      proposals++;
    }
    // Structure grows from use: after N successful ad-hoc runs of one task type, propose saving the approach as a play.
    const n = eng.policy().coldStartRuns || 3;
    const adhoc = new Map<string, string[]>();
    for (const t of s.tasks.values()) if (!t.play_id && t.status === "done" && !t.eval) adhoc.set(t.task_type, [...(adhoc.get(t.task_type) ?? []), t.id]);
    const already = new Set(s.events.filter((e) => e.kind === "learn.proposed" && e.data.kind === "play").map((e) => e.data.task_type));
    for (const [tt, ids] of adhoc) {
      if (ids.length < n || already.has(tt)) continue;
      eng.emit(tx, "learn.proposed", { kind: "play", task_type: tt, from_tasks: ids }, { actor: "learn" });
      eng.openInbox(tx, { kind: "proposal", ask: `${ids.length} "${tt}" tasks passed without a play: save the approach as a play? (traces: ${ids.slice(0, 3).join(", ")})`, priority: -1, data: { proposal: "play", task_type: tt, from_tasks: ids } }, { actor: "learn" });
      proposals++;
    }
    return { timing, proposals };
  });
}
