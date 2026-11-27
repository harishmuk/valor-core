import type { CheckDef, CorrectionDef, OutputDef, VerifyMode } from "../workspace/schema.js";
import type { VEvent } from "./events.js";

export type TaskStatus =
  | "draft"
  | "ready"
  | "claimed"
  | "blocked"
  | "awaiting_approval"
  | "submitted"
  | "in_review"
  | "rework"
  | "done"
  | "failed"
  | "cancelled";

export const OPEN_TASK: TaskStatus[] = ["ready", "claimed", "blocked", "awaiting_approval", "submitted", "in_review", "rework"];

export type Trust = "owner" | "high" | "low";
export interface Initiator {
  kind: "owner" | "listener" | "agent" | "play" | "eval";
  ref: string;
  trust: Trust;
}

export interface Evidence {
  kind: string;
  value: string;
  /** set by VALOR when it confirmed the evidence from a source */
  checked?: boolean;
  /** for actions: when the agent says it acted, used to catch actions taken before the go-ahead */
  acted_at?: string;
  idempotency_key?: string;
}

export interface Task {
  id: string;
  goal_id: string;
  play_id?: string;
  play_version?: number;
  play_run_id?: string;
  step_id?: string;
  task_type: string;
  title: string;
  brief: string;
  done_when: string;
  verify_mode: VerifyMode;
  checks: CheckDef[];
  output: OutputDef;
  approval?: { action: string; idempotency_key: string; paced: boolean; act?: { resource: string; action: string; params: Record<string, unknown> } };
  risk: "low" | "medium" | "high";
  skills: string[];
  requires_acts_as: string[];
  preferred_agent?: string;
  priority: number;
  due?: string;
  depends_on: string[];
  inputs: Record<string, unknown>;
  initiator: Initiator;
  expected_ms?: number;
  budget?: { cost_usd?: number; time_ms?: number };
  response_time?: { claim_ms?: number; done_ms?: number };
  /** peer review: the task whose run this one reviews */
  review_of?: { task_id: string; run_id: string };
  eval?: boolean;
  created_at: string;
  created_by: string;
  trace_id: string;
  span_id: string;
  // ---- mutable state, set by the reducer
  status: TaskStatus;
  current_run?: string;
  runs: string[];
  agents_tried: string[];
  rework_rounds: number;
  plan_approval?: boolean;
  approved_by?: { correction_id: string; principal: string; standing_id?: string };
  cost_usd: number;
  wakes_without_progress: number;
  last_progress_at?: string;
  state_record?: Record<string, unknown>;
  final?: { deliverable?: unknown; pointer?: unknown; evidence: Evidence[]; run_id: string };
  record?: { type: string; id: string; version: number };
  missed_response?: boolean;
  closed_at?: string;
}

export interface Run {
  id: string;
  task_id: string;
  agent: string;
  /** work: the whole job; draft: prepare only, no outside action; act: act after the go-ahead */
  phase: "work" | "draft" | "act";
  status: "invoked" | "claimed" | "submitted" | "closed";
  token: string;
  invoked_at: string;
  claimed_at?: string;
  last_signal_at: string;
  lease_until: string;
  nudged?: boolean;
  reinvokes: number;
  submissions: Submission[];
  outcome?: "accepted" | "rework" | "rejected" | "timed_out" | "abandoned" | "superseded" | "failed";
  goahead?: { token: string; key: string; valid_from: string; valid_to: string; issued_at?: string; slot?: string; held_at?: string; waiting_on?: string };
  play_version?: number;
  cost_usd: number;
}

export interface Submission {
  at: string;
  phase: Run["phase"];
  summary: string;
  evidence: Evidence[];
  deliverable?: unknown;
  pointer?: { system: string; id: string; url?: string; thread_id?: string };
  cost_usd: number;
  time_ms?: number;
  earnings?: { amount: number; currency: string; direction: "in" | "saved" | "spent" }[];
}

export type InboxKind = "question" | "approval" | "proposal" | "miss" | "failure" | "earning" | "alert" | "recheck" | "plan";

export interface InboxItem {
  id: string;
  kind: InboxKind;
  goal_id?: string;
  task_id?: string;
  run_id?: string;
  play_run_id?: string;
  step_id?: string;
  ask: string;
  due?: string;
  /** applied when the due time passes; never a send or a payment */
  default_action?: "hold" | "retry_tomorrow" | "cancel" | "decline";
  priority: number;
  /** items with the same key are shown as one batch */
  batch_key?: string;
  data?: Record<string, unknown>;
  opened_at: string;
  closed_at?: string;
  resolution?: string;
}

export interface StepState {
  status: "pending" | "running" | "waiting" | "done" | "failed" | "skipped";
  started_at?: string;
  wake_at?: string;
  output?: unknown;
  task_id?: string;
  inbox_id?: string;
  children?: string[];
  error?: string;
}

export interface PlayRun {
  id: string;
  play_id: string;
  play_version: number;
  goal_id: string;
  inputs: Record<string, unknown>;
  initiator: Initiator;
  parent?: { run_id: string; step_id: string; item_index?: number };
  status: "running" | "done" | "failed" | "cancelled";
  steps: Record<string, StepState>;
  started_at: string;
  finished_at?: string;
  trace_id: string;
  span_id: string;
  preferred_agent?: string;
  response_time?: { claim_ms?: number; done_ms?: number };
}

export interface OutcomeCheck {
  id: string;
  goal_id: string;
  play_run_id?: string;
  task_id?: string;
  kind: string;
  source: string;
  query: string;
  params: Record<string, unknown>;
  next_at: string;
  every_ms: number;
  window_end: string;
  status: "pending" | "final";
  result?: unknown;
}

export interface StandingApproval {
  correction_id: string;
  principal: string;
  play: string;
  step: string;
  standing_id?: string;
  limits: { per_day?: number; total?: number; until?: string };
  used: string[]; // task ids, with day from the approval event
  used_by_day: Record<string, number>;
  withdrawn: boolean;
}

export interface LedgerState {
  lastSeq: number;
  tasks: Map<string, Task>;
  runs: Map<string, Run>;
  inbox: Map<string, InboxItem>;
  playRuns: Map<string, PlayRun>;
  outcomes: Map<string, OutcomeCheck>;
  corrections: Map<string, { def: CorrectionDef; principal: string | null; valid: boolean; reason?: string }>;
  standing: Map<string, StandingApproval>;
  tokens: Map<string, string>; // reply token -> run id
  dedupe: Set<string>;
  /** "<source>:<row key>" already delivered to listeners by `valor poll` */
  polled: Set<string>;
  lists: Map<string, Set<string>>;
  /** listener id -> timestamps of runs it started, for rate limits */
  listenerStarts: Map<string, string[]>;
  /** pacing key -> day -> slots used */
  pacing: Map<string, Map<string, number>>;
  records: Map<string, { type: string; id: string; version: number; path: string; task_id: string }>;
  evalStatus: Map<string, Map<string, { score: number; passed: boolean; at: string }>>;
  timing: Map<string, { nudge_ms?: number; lease_ms?: number }>;
  /** play ids that ran to Done with no owner corrections, per task type, for cold start */
  approvedByType: Map<string, number>;
  events: VEvent[];
}

export function emptyState(): LedgerState {
  return {
    lastSeq: 0,
    tasks: new Map(),
    runs: new Map(),
    inbox: new Map(),
    playRuns: new Map(),
    outcomes: new Map(),
    corrections: new Map(),
    standing: new Map(),
    tokens: new Map(),
    dedupe: new Set(),
    polled: new Set(),
    lists: new Map(),
    listenerStarts: new Map(),
    pacing: new Map(),
    records: new Map(),
    evalStatus: new Map(),
    timing: new Map(),
    approvedByType: new Map(),
    events: [],
  };
}

/** Current state is the log replayed, so the ledger and the log can never disagree. */
export function replay(events: VEvent[], state = emptyState()): LedgerState {
  for (const e of events) apply(state, e);
  return state;
}

export function apply(s: LedgerState, e: VEvent): void {
  s.lastSeq = e.seq;
  s.events.push(e);
  const d = e.data;
  const task = e.task_id ? s.tasks.get(e.task_id) : undefined;
  const run = e.run_id ? s.runs.get(e.run_id) : undefined;
  switch (e.kind) {
    case "task.created":
      s.tasks.set(d.task.id, { ...d.task });
      break;
    case "task.status":
      if (task) {
        task.status = d.status;
        if (["done", "failed", "cancelled"].includes(d.status)) task.closed_at = e.at;
        if (d.status === "rework") task.rework_rounds += 1;
        if (d.plan_approval !== undefined) task.plan_approval = d.plan_approval;
        if (d.final) task.final = d.final;
        if (d.status === "done" && !task.eval && task.task_type)
          s.approvedByType.set(task.task_type, (s.approvedByType.get(task.task_type) ?? 0) + 1);
      }
      break;
    case "task.missed_response":
      if (task) task.missed_response = true;
      break;
    case "run.invoked": {
      s.runs.set(d.run.id, { ...d.run, submissions: [], cost_usd: 0 });
      s.tokens.set(d.run.token, d.run.id);
      if (task) {
        task.current_run = d.run.id;
        task.runs.push(d.run.id);
        if (!task.agents_tried.includes(d.run.agent)) task.agents_tried.push(d.run.agent);
        if (d.reset_rework) task.rework_rounds = 0;
      }
      break;
    }
    case "run.claimed":
      if (run) {
        run.status = "claimed";
        run.claimed_at = e.at;
        run.last_signal_at = e.at;
        run.lease_until = d.lease_until;
      }
      if (task && ["ready", "rework"].includes(task.status)) task.status = "claimed";
      break;
    case "run.heartbeat":
    case "run.checkpoint":
      if (run) {
        run.last_signal_at = e.at;
        run.nudged = false;
        if (d.lease_until) run.lease_until = d.lease_until;
      }
      if (task && e.kind === "run.checkpoint") {
        const changed = JSON.stringify(task.state_record ?? {}) !== JSON.stringify(d.state ?? {});
        task.state_record = d.state;
        task.wakes_without_progress = changed ? 0 : task.wakes_without_progress + 1;
        if (changed) task.last_progress_at = e.at;
      }
      break;
    case "run.nudged":
      if (run) run.nudged = true;
      break;
    case "run.reinvoked":
      if (run) {
        run.reinvokes += 1;
        run.nudged = false;
        run.last_signal_at = e.at;
        run.lease_until = d.lease_until;
      }
      break;
    case "run.phase":
      if (run) {
        run.phase = d.phase;
        run.status = "claimed";
        run.last_signal_at = e.at;
        run.lease_until = d.lease_until;
      }
      break;
    case "run.submitted":
      if (run) {
        run.status = "submitted";
        run.last_signal_at = e.at;
        run.submissions.push(d.submission);
        run.cost_usd += d.submission.cost_usd ?? 0;
      }
      if (task) {
        task.cost_usd += d.submission.cost_usd ?? 0;
        task.status = "submitted";
      }
      break;
    case "run.closed":
      if (run) {
        run.status = "closed";
        run.outcome = d.outcome;
        if (s.tokens.get(run.token) === run.id) s.tokens.delete(run.token);
      }
      if (task && task.current_run === e.run_id) task.current_run = undefined;
      break;
    case "approval.granted":
      if (task) task.approved_by = { correction_id: d.correction_id, principal: d.principal, standing_id: d.standing_id };
      if (d.standing_key) {
        const st = s.standing.get(d.standing_key);
        if (st) {
          st.used.push(e.task_id!);
          const day = e.at.slice(0, 10);
          st.used_by_day[day] = (st.used_by_day[day] ?? 0) + 1;
        }
      }
      break;
    case "goahead.scheduled":
      if (run) run.goahead = { token: d.token, key: d.key, valid_from: d.valid_from, valid_to: d.valid_to, slot: d.slot };
      if (d.pacing_key && d.day) {
        const m = s.pacing.get(d.pacing_key) ?? new Map();
        m.set(d.day, (m.get(d.day) ?? 0) + 1);
        s.pacing.set(d.pacing_key, m);
      }
      break;
    case "goahead.issued":
      if (run?.goahead) run.goahead.issued_at = e.at;
      break;
    case "source.polled":
      for (const k of d.keys ?? []) s.polled.add(`${d.source}:${k}`);
      break;
    case "goahead.held":
      if (run?.goahead) run.goahead.held_at = e.at;
      break;
    case "goahead.waiting":
      if (run?.goahead) run.goahead.waiting_on = d.guard;
      break;
    case "inbox.opened":
      s.inbox.set(d.item.id, { ...d.item, opened_at: e.at });
      break;
    case "inbox.closed": {
      const it = s.inbox.get(d.item_id);
      if (it) {
        it.closed_at = e.at;
        it.resolution = d.resolution;
      }
      break;
    }
    case "correction.recorded": {
      s.corrections.set(d.correction.id, { def: d.correction, principal: d.principal, valid: d.valid, reason: d.reason });
      const c = d.correction as CorrectionDef;
      if (d.valid && c.reach === "standing" && c.verdict === "approve" && c.covers)
        s.standing.set(c.id, { correction_id: c.id, principal: d.principal, play: c.covers.play, step: c.covers.step, standing_id: c.covers.standing_id, limits: c.covers.limits ?? {}, used: [], used_by_day: {}, withdrawn: false });
      if (d.valid && c.verdict === "withdraw" && c.about.kind === "correction") {
        const st = s.standing.get(c.about.id);
        if (st) st.withdrawn = true;
      }
      break;
    }
    case "playrun.started":
      s.playRuns.set(d.run.id, { ...d.run });
      break;
    case "playrun.step": {
      const pr = s.playRuns.get(e.play_run_id!);
      if (pr) pr.steps[d.step] = { ...pr.steps[d.step], ...d.patch };
      break;
    }
    case "playrun.finished": {
      const pr = s.playRuns.get(e.play_run_id!);
      if (pr) {
        pr.status = d.status;
        pr.finished_at = e.at;
      }
      break;
    }
    case "outcome.scheduled":
      s.outcomes.set(d.outcome.id, { ...d.outcome });
      break;
    case "outcome.observed": {
      const o = s.outcomes.get(d.outcome_id);
      if (o) {
        o.result = d.result;
        o.next_at = d.next_at ?? o.next_at;
        if (d.final) o.status = "final";
      }
      break;
    }
    case "listener.event":
      if (d.dedupe_key && d.matched && !d.deduped) s.dedupe.add(d.dedupe_key);
      if (d.started) {
        const arr = s.listenerStarts.get(d.listener) ?? [];
        arr.push(e.at);
        s.listenerStarts.set(d.listener, arr);
      }
      break;
    case "list.appended": {
      const l = s.lists.get(d.list) ?? new Set<string>();
      l.add(String(d.value).toLowerCase());
      s.lists.set(d.list, l);
      break;
    }
    case "list.removed":
      s.lists.get(d.list)?.delete(String(d.value).toLowerCase());
      break;
    case "record.written":
      s.records.set(`${d.type}/${d.id}`, { type: d.type, id: d.id, version: d.version, path: d.path, task_id: e.task_id! });
      if (task) task.record = { type: d.type, id: d.id, version: d.version };
      break;
    case "eval.recorded": {
      const m = s.evalStatus.get(d.agent) ?? new Map();
      m.set(d.task_type, { score: d.score, passed: d.passed, at: e.at });
      s.evalStatus.set(d.agent, m);
      break;
    }
    case "agent.timing":
      s.timing.set(d.agent, { nudge_ms: d.nudge_ms, lease_ms: d.lease_ms });
      break;
    default:
      // review.recorded, contract.breach, goahead.blocked, permission.decided, source.queried,
      // learn.proposed, earning.reported, feedback.recorded and the rest are read by queries, not projected.
      break;
  }
}
