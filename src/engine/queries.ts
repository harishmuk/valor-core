import type { Workspace } from "../workspace/load.js";
import type { InboxItem, LedgerState, TaskStatus } from "../ledger/state.js";
import type { VEvent } from "../ledger/events.js";

const LOW_VALUE = new Set(["proposal", "recheck", "earning"]);

export interface InboxEntry {
  id: string;
  kind: InboxItem["kind"] | "batch";
  ask: string;
  goal_id?: string;
  task_id?: string;
  due?: string;
  priority: number;
  count: number;
  items: InboxItem[];
  /** beyond the daily budget, or low value: goes into the daily digest instead of interrupting */
  digest: boolean;
}

/**
 * The inbox is a query over open items, not a place. Drafts of one kind from one step arrive as one batch.
 * Sorted by due time, then priority. Low-value items and anything past the daily budget go to the digest.
 */
export function inbox(s: LedgerState, ws: Workspace, now: Date): InboxEntry[] {
  const open = [...s.inbox.values()].filter((i) => !i.closed_at);
  const entries: InboxEntry[] = [];
  const batches = new Map<string, InboxItem[]>();
  for (const i of open) {
    if (i.batch_key) batches.set(i.batch_key, [...(batches.get(i.batch_key) ?? []), i]);
    else entries.push({ id: i.id, kind: i.kind, ask: i.ask, goal_id: i.goal_id, task_id: i.task_id, due: i.due, priority: i.priority, count: 1, items: [i], digest: LOW_VALUE.has(i.kind) });
  }
  for (const [key, items] of batches) {
    if (items.length === 1) {
      const i = items[0];
      entries.push({ id: i.id, kind: i.kind, ask: i.ask, goal_id: i.goal_id, task_id: i.task_id, due: i.due, priority: i.priority, count: 1, items, digest: false });
    } else
      entries.push({ id: key, kind: "batch", ask: `${items.length} drafts to approve: ${items[0].ask}`, goal_id: items[0].goal_id, due: items.map((i) => i.due).filter(Boolean).sort()[0], priority: Math.max(...items.map((i) => i.priority)), count: items.length, items, digest: false });
  }
  entries.sort((a, b) => (a.due ?? "~").localeCompare(b.due ?? "~") || b.priority - a.priority || a.id.localeCompare(b.id));
  let budget = ws.config.inbox.daily_budget;
  for (const e of entries) {
    if (e.digest) continue;
    if (budget > 0) budget--;
    else e.digest = true;
  }
  void now;
  return entries;
}

export function goalStatus(s: LedgerState, ws: Workspace, goalId: string) {
  const g = ws.goals.get(goalId);
  const tasks = [...s.tasks.values()].filter((t) => t.goal_id === goalId && !t.eval);
  const by: Partial<Record<TaskStatus, number>> = {};
  for (const t of tasks) by[t.status] = (by[t.status] ?? 0) + 1;
  const runs = [...s.playRuns.values()].filter((r) => r.goal_id === goalId);
  const outcomes = [...s.outcomes.values()].filter((o) => o.goal_id === goalId);
  const lastMove = s.events.filter((e) => e.goal_id === goalId).at(-1)?.at;
  return {
    goal: g?.front,
    tasks: { total: tasks.length, by_status: by, verified_done: by.done ?? 0 },
    play_runs: { running: runs.filter((r) => r.status === "running").length, done: runs.filter((r) => r.status === "done").length, failed: runs.filter((r) => r.status === "failed").length },
    outcomes: {
      pending: outcomes.filter((o) => o.status === "pending").length,
      final: outcomes.filter((o) => o.status === "final").map((o) => ({ kind: (o.result as any)?.kind, play_run_id: o.play_run_id })),
    },
    open_inbox: [...s.inbox.values()].filter((i) => !i.closed_at && i.goal_id === goalId).length,
    last_activity: lastMove,
  };
}

/** Every event of one task's (or play run's) trace, in order: the whole story end to end. */
export function trace(s: LedgerState, id: string): VEvent[] {
  const t = s.tasks.get(id);
  const pr = s.playRuns.get(id);
  const traceId = t?.trace_id ?? pr?.trace_id ?? id;
  return s.events.filter((e) => e.trace_id === traceId);
}

export function formatTrace(events: VEvent[]): string {
  if (!events.length) return "(no events)";
  const t0 = new Date(events[0].at).getTime();
  return events
    .map((e) => {
      const dt = ((new Date(e.at).getTime() - t0) / 1000).toFixed(0).padStart(7);
      const what = [e.task_id, e.run_id].filter(Boolean).join(" ");
      const d = e.data ?? {};
      const detail =
        d.status ?? d.verdict ?? d.reason ?? d.question ?? d.patch?.status ?? d.submission?.summary ?? d.item?.ask ?? (d.allowed !== undefined ? `${d.allowed ? "allow" : "deny"} ${d.resource}` : "");
      return `+${dt}s  ${e.kind.padEnd(20)} ${e.actor.padEnd(16)} ${what}  ${typeof detail === "string" ? detail : JSON.stringify(detail)}`.trimEnd();
    })
    .join("\n");
}

export interface Scorecard {
  agent: string;
  task_type: string;
  tasks: number;
  first_pass_rate: number;
  eval_score?: number;
  median_minutes_to_submit?: number;
  timeouts: number;
  breaches: number;
  cost_usd: number;
  owner_corrections: number;
}

/** Scorecards are computed from events, never stored. Routing reads them. */
export function scorecards(s: LedgerState): Scorecard[] {
  const m = new Map<string, Scorecard & { times: number[]; first: number }>();
  const get = (agent: string, tt: string) => {
    const k = `${agent}|${tt}`;
    if (!m.has(k)) m.set(k, { agent, task_type: tt, tasks: 0, first_pass_rate: 0, timeouts: 0, breaches: 0, cost_usd: 0, owner_corrections: 0, times: [], first: 0 });
    return m.get(k)!;
  };
  for (const t of s.tasks.values()) {
    if (t.eval) continue;
    for (const rid of t.runs) {
      const r = s.runs.get(rid)!;
      const sc = get(r.agent, t.task_type);
      sc.cost_usd += r.cost_usd;
      if (r.outcome === "timed_out") sc.timeouts++;
      const first = r.submissions[0];
      if (first) sc.times.push((new Date(first.at).getTime() - new Date(r.invoked_at).getTime()) / 60000);
    }
    if (["done", "failed"].includes(t.status) && t.runs.length) {
      const agents = new Set(t.runs.map((r) => s.runs.get(r)!.agent));
      for (const a of agents) get(a, t.task_type).tasks++;
      const only = s.runs.get(t.runs[0])!;
      if (t.status === "done" && t.runs.length === 1 && only.outcome === "accepted") get(only.agent, t.task_type).first++;
    }
  }
  for (const e of s.events) {
    if (e.kind === "contract.breach") get(e.data.agent, s.tasks.get(e.task_id!)?.task_type ?? "?").breaches++;
    if (e.kind === "review.recorded" && String(e.data.reviewer).startsWith("owner:") && e.data.verdict !== "pass" && e.run_id) {
      const r = s.runs.get(e.run_id);
      if (r) get(r.agent, s.tasks.get(r.task_id)?.task_type ?? "?").owner_corrections++;
    }
  }
  for (const [agent, types] of s.evalStatus) for (const [tt, v] of types) get(agent, tt).eval_score = v.score;
  return [...m.values()].map(({ times, first, ...sc }) => {
    const sorted = times.sort((a, b) => a - b);
    return { ...sc, first_pass_rate: sc.tasks ? first / sc.tasks : 0, median_minutes_to_submit: sorted.length ? Math.round(sorted[Math.floor(sorted.length / 2)] * 10) / 10 : undefined };
  });
}
