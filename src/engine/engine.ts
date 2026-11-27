import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import YAML from "yaml";
import type { Workspace } from "../workspace/load.js";
import { CorrectionDef, type AgentDef, type AgentStepDef } from "../workspace/schema.js";
import { ConcurrencyError, type EventStore, type NewEvent, type VEvent } from "../ledger/events.js";
import { apply, emptyState, OPEN_TASK, type Evidence, type InboxItem, type Initiator, type LedgerState, type Run, type Submission, type Task } from "../ledger/state.js";
import { newId, newSpanId, newToken, newTraceId, sha256 } from "../util/ids.js";
import { ms } from "../util/duration.js";
import { render } from "../util/template.js";
import { stringifyFrontMatter } from "../util/frontmatter.js";
import { DefaultAuthenticator, type Authenticator } from "./auth.js";
import { PullBinding, type AgentBinding, type WakeContext } from "./bindings.js";
import { buildPack, type ContextPack } from "./context.js";
import { decide, decidePlay } from "./permissions.js";
import { builtinConnectors, mask, type Connector } from "./sources.js";
import { builtinActuators, type Actuator, type ActResult } from "./actuators.js";
import type { SecretStore } from "../adapters/secrets.js";
import { EnvSecretStore } from "../adapters/secrets.js";
import type { ObjectStore } from "../adapters/objects.js";
import type { CheckEnv } from "./checks.js";
import { GitPort, NoGit } from "../adapters/git.js";

export interface EngineOptions {
  ws: Workspace;
  store: EventStore;
  now?: () => Date;
  /** keyed by agent id, or by reach kind ("email", "mcp", "fixture") */
  bindings?: Record<string, AgentBinding>;
  auth?: Authenticator;
  secrets?: SecretStore;
  objects?: ObjectStore;
  connectors?: Record<string, Connector>;
  actuators?: Record<string, Actuator>;
  rubric?: CheckEnv["rubric"];
  git?: GitPort;
}

export class Tx {
  out: NewEvent[] = [];
  effects: (() => Promise<void>)[] = [];
  constructor(public s: LedgerState, public now: Date) {}
}

export interface EmitIds {
  actor?: string;
  task?: Task;
  run?: Run | string;
  playRunId?: string;
  goalId?: string;
}

export class ContractError extends Error {
  constructor(message: string, public code: "not_found" | "forbidden" | "conflict" | "invalid" = "invalid") {
    super(message);
  }
}

export interface NewTaskSpec {
  goal_id: string;
  title: string;
  brief: string;
  done_when: string;
  task_type: string;
  verify_mode?: Task["verify_mode"];
  checks?: Task["checks"];
  output?: Task["output"];
  approval?: Task["approval"];
  risk?: Task["risk"];
  skills?: string[];
  requires_acts_as?: string[];
  preferred_agent?: string;
  priority?: number;
  due?: string;
  depends_on?: string[];
  inputs?: Record<string, unknown>;
  initiator?: Initiator;
  expected_duration?: string | number;
  budget?: { cost_usd?: number; time?: string | number };
  response_time?: Task["response_time"];
  play_id?: string;
  play_version?: number;
  play_run_id?: string;
  step_id?: string;
  review_of?: Task["review_of"];
  eval?: boolean;
  created_by?: string;
  status?: "draft" | "ready";
  trace_id?: string;
  parent_span_id?: string;
}

export const OWNER_INITIATOR: Initiator = { kind: "owner", ref: "owner", trust: "owner" };

export class Engine {
  readonly ws: Workspace;
  readonly store: EventStore;
  readonly now: () => Date;
  readonly auth: Authenticator;
  readonly secrets: SecretStore;
  readonly objects?: ObjectStore;
  readonly connectors: Record<string, Connector>;
  readonly actuators: Record<string, Actuator>;
  readonly rubric?: CheckEnv["rubric"];
  readonly git: GitPort;
  private bindings: Record<string, AgentBinding>;
  private cache: LedgerState = emptyState();
  private defaultBinding = new PullBinding();

  constructor(o: EngineOptions) {
    this.ws = o.ws;
    this.store = o.store;
    this.now = o.now ?? (() => new Date());
    this.auth = o.auth ?? new DefaultAuthenticator();
    this.secrets = o.secrets ?? new EnvSecretStore();
    this.objects = o.objects;
    this.connectors = { ...builtinConnectors, ...(o.connectors ?? {}) };
    this.actuators = { ...builtinActuators, ...(o.actuators ?? {}) };
    this.rubric = o.rubric;
    this.git = o.git ?? new NoGit();
    this.bindings = o.bindings ?? {};
  }

  // ---------------------------------------------------------------- state and transactions

  async state(): Promise<LedgerState> {
    const fresh = await this.store.read(this.cache.lastSeq);
    for (const e of fresh) apply(this.cache, e);
    return this.cache;
  }

  private async reload(): Promise<LedgerState> {
    this.cache = emptyState();
    return this.state();
  }

  /**
   * Runs `fn` against current state, appends what it emitted atomically (refusing if the log moved),
   * then runs side effects such as waking an agent. On a race the whole step is recomputed.
   */
  async tx<T>(fn: (tx: Tx) => Promise<T> | T): Promise<T> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const s = attempt === 0 ? await this.state() : await this.reload();
      const before = s.lastSeq;
      const eventsBefore = s.events.length;
      const tx = new Tx(s, this.now());
      let result: T;
      try {
        result = await fn(tx);
      } catch (err) {
        await this.reload();
        throw err;
      }
      if (tx.out.length) {
        try {
          const stored = await this.store.append(tx.out, before);
          s.events.splice(eventsBefore, stored.length, ...stored);
          s.lastSeq = stored[stored.length - 1].seq;
        } catch (err) {
          if (err instanceof ConcurrencyError) continue;
          await this.reload();
          throw err;
        }
      }
      for (const eff of tx.effects) await eff();
      return result;
    }
    throw new Error("could not commit after 5 attempts: the event log keeps moving");
  }

  emit(tx: Tx, kind: string, data: unknown, ids: EmitIds = {}): VEvent {
    const task = ids.task;
    const runId = typeof ids.run === "string" ? ids.run : ids.run?.id;
    const pr = ids.playRunId ? tx.s.playRuns.get(ids.playRunId) : task?.play_run_id ? tx.s.playRuns.get(task.play_run_id) : undefined;
    const ne: NewEvent = {
      kind,
      actor: ids.actor ?? "valor",
      trace_id: task?.trace_id ?? pr?.trace_id ?? (data as any)?.run?.trace_id ?? (data as any)?.task?.trace_id ?? newTraceId(),
      span_id: newSpanId(),
      parent_span_id: task?.span_id ?? pr?.span_id,
      goal_id: ids.goalId ?? task?.goal_id ?? pr?.goal_id,
      task_id: task?.id ?? (data as any)?.task?.id,
      run_id: runId,
      play_run_id: ids.playRunId ?? task?.play_run_id,
      data,
      at: tx.now.toISOString(),
    };
    for (const k of Object.keys(ne) as (keyof NewEvent)[]) if (ne[k] === undefined) delete ne[k];
    tx.out.push(ne);
    const ev = { ...ne, seq: tx.s.lastSeq + 1, id: "pending", at: ne.at! } as VEvent;
    apply(tx.s, ev);
    return ev;
  }

  // ---------------------------------------------------------------- helpers used by the loop

  agent(id: string): AgentDef {
    const a = this.ws.agents.get(id);
    if (!a) throw new ContractError(`unknown agent ${id}`, "not_found");
    return a;
  }

  binding(agentId: string): AgentBinding {
    const a = this.ws.agents.get(agentId);
    return this.bindings[agentId] ?? (a && this.bindings[a.reach.kind]) ?? this.defaultBinding;
  }

  wakeContext(s: LedgerState, task: Task, run: Run, reasons?: string[]): WakeContext {
    const agent = this.agent(run.agent);
    const mb = this.ws.config.mailbox;
    return {
      task,
      run,
      agent,
      pack: buildPack(this.ws, s, task, run.agent, this.now()),
      reasons,
      reply_to: mb ? `${mb.address.split("@")[0]}+${task.id}-${run.token}@${mb.domain}` : undefined,
    };
  }

  policy() {
    const l = this.ws.config.loop;
    return {
      nudge: ms(l.nudge_after),
      lease: ms(l.lease),
      reinvokes: l.reinvokes,
      reworkRounds: l.rework_rounds,
      agentsBeforeEscalate: l.agents_before_escalate,
      recheckRate: l.recheck_rate,
      coldStartRuns: l.cold_start_runs,
      stale: ms(l.stale_after),
      noProgressWakes: l.no_progress_wakes,
    };
  }

  // ---------------------------------------------------------------- tasks

  createTaskIn(tx: Tx, spec: NewTaskSpec): Task {
    const goal = this.ws.goals.get(spec.goal_id);
    if (!goal) throw new ContractError(`unknown goal ${spec.goal_id}`, "not_found");
    if (!spec.done_when?.trim()) throw new ContractError("a task needs a done-when before it can leave Draft");
    const id = newId("T", tx.now.getTime());
    const p = this.policy();
    // Cold start: a task type with few approved runs and no passing eval runs with the owner checking each result.
    const approved = tx.s.approvedByType.get(spec.task_type) ?? 0;
    const evalPassed = [...tx.s.evalStatus.values()].some((m) => m.get(spec.task_type)?.passed);
    const coldStart = !spec.eval && !spec.review_of && approved < p.coldStartRuns && !evalPassed && (spec.verify_mode ?? "auto") !== "owner";
    const task: Task = {
      id,
      goal_id: spec.goal_id,
      play_id: spec.play_id,
      play_version: spec.play_version,
      play_run_id: spec.play_run_id,
      step_id: spec.step_id,
      task_type: spec.task_type,
      title: spec.title,
      brief: spec.brief,
      done_when: spec.done_when,
      verify_mode: spec.verify_mode ?? "auto",
      checks: spec.checks ?? [],
      output: spec.output ?? { kind: "deliverable" },
      approval: spec.approval,
      risk: spec.risk ?? "low",
      skills: spec.skills ?? [],
      requires_acts_as: spec.requires_acts_as ?? [],
      preferred_agent: spec.preferred_agent,
      priority: spec.priority ?? goal.front.priority,
      due: spec.due,
      depends_on: spec.depends_on ?? [],
      inputs: spec.inputs ?? {},
      initiator: spec.initiator ?? OWNER_INITIATOR,
      expected_ms: spec.expected_duration !== undefined ? ms(spec.expected_duration) : undefined,
      budget: spec.budget ? { cost_usd: spec.budget.cost_usd, time_ms: spec.budget.time !== undefined ? ms(spec.budget.time) : undefined } : undefined,
      response_time: spec.response_time,
      review_of: spec.review_of,
      eval: spec.eval,
      created_at: tx.now.toISOString(),
      created_by: spec.created_by ?? "owner",
      trace_id: spec.trace_id ?? newTraceId(),
      span_id: newSpanId(),
      status: spec.status ?? "ready",
      runs: [],
      agents_tried: [],
      rework_rounds: 0,
      plan_approval: coldStart || undefined,
      cost_usd: 0,
      wakes_without_progress: 0,
    };
    this.emit(tx, "task.created", { task }, { task, actor: spec.created_by ? spec.created_by : "owner" });
    return tx.s.tasks.get(id)!;
  }

  async createTask(spec: NewTaskSpec): Promise<string> {
    return this.tx((tx) => this.createTaskIn(tx, spec).id);
  }

  openInbox(tx: Tx, item: Omit<InboxItem, "id" | "opened_at"> & { id?: string }, ids: EmitIds = {}): InboxItem {
    const id = item.id ?? newId("I", tx.now.getTime());
    // one open item per ask: re-opening the same ask is a no-op
    for (const it of tx.s.inbox.values())
      if (!it.closed_at && it.kind === item.kind && it.task_id === item.task_id && it.play_run_id === item.play_run_id && it.step_id === item.step_id && it.ask === item.ask) return it;
    this.emit(tx, "inbox.opened", { item: { ...item, id } }, { ...ids, goalId: item.goal_id });
    return tx.s.inbox.get(id)!;
  }

  closeInbox(tx: Tx, itemId: string, resolution: string, ids: EmitIds = {}, correctionId?: string) {
    const it = tx.s.inbox.get(itemId);
    if (!it || it.closed_at) return;
    this.emit(tx, "inbox.closed", { item_id: itemId, resolution, correction_id: correctionId }, { ...ids, goalId: it.goal_id });
  }

  // ---------------------------------------------------------------- the agent contract

  /** Ready tasks this agent is allowed and suited to take, highest priority first. */
  async listTasks(agentId: string, filter: { goal?: string } = {}) {
    const s = await this.state();
    const a = this.agent(agentId);
    return [...s.tasks.values()]
      .filter((t) => t.status === "ready" && !t.current_run && (!filter.goal || t.goal_id === filter.goal))
      .filter((t) => a.task_types.includes(t.task_type) && t.requires_acts_as.every((x) => a.acts_as.includes(x)))
      .filter((t) => t.depends_on.every((d) => s.tasks.get(d)?.status === "done"))
      .sort((x, y) => y.priority - x.priority || (x.due ?? "~").localeCompare(y.due ?? "~"))
      .map((t) => ({ id: t.id, title: t.title, goal_id: t.goal_id, task_type: t.task_type, due: t.due, priority: t.priority }));
  }

  private currentRun(s: LedgerState, agentId: string, taskId: string): { task: Task; run: Run } {
    const task = s.tasks.get(taskId);
    if (!task) throw new ContractError(`unknown task ${taskId}`, "not_found");
    const run = task.current_run ? s.runs.get(task.current_run) : undefined;
    if (!run || run.agent !== agentId || run.status === "closed")
      throw new ContractError(`${agentId} holds no current run on ${taskId}: a late result from an earlier run is recorded but not accepted`, "conflict");
    return { task, run };
  }

  /**
   * Claim is atomic: an agent pulling a task and the loop assigning it cannot both win,
   * because the append refuses if the log moved.
   */
  async claim(agentId: string, taskId: string): Promise<{ run_id: string; lease_until: string; context: ContextPack }> {
    return this.tx((tx) => {
      const s = tx.s;
      const task = s.tasks.get(taskId);
      if (!task) throw new ContractError(`unknown task ${taskId}`, "not_found");
      const a = this.agent(agentId);
      const p = this.policy();
      const leaseMs = s.timing.get(agentId)?.lease_ms ?? task.expected_ms ?? p.lease;
      let run = task.current_run ? s.runs.get(task.current_run) : undefined;
      if (run && run.agent !== agentId) throw new ContractError(`${taskId} is assigned to another agent`, "conflict");
      if (!run) {
        if (task.status !== "ready") throw new ContractError(`${taskId} is ${task.status}, not ready`, "conflict");
        if (!a.task_types.includes(task.task_type)) throw new ContractError(`${agentId} does not handle ${task.task_type}`, "forbidden");
        run = this.startRun(tx, task, agentId, leaseMs);
      }
      if (run.status === "invoked") this.emit(tx, "run.claimed", { lease_until: new Date(tx.now.getTime() + leaseMs).toISOString() }, { task, run, actor: `agent:${agentId}` });
      return { run_id: run.id, lease_until: s.runs.get(run.id)!.lease_until, context: buildPack(this.ws, s, task, agentId, tx.now) };
    });
  }

  startRun(tx: Tx, task: Task, agentId: string, leaseMs: number): Run {
    const run: Run = {
      id: newId("R", tx.now.getTime()),
      task_id: task.id,
      agent: agentId,
      phase: task.approval || task.eval ? "draft" : "work",
      status: "invoked",
      token: newToken(),
      invoked_at: tx.now.toISOString(),
      last_signal_at: tx.now.toISOString(),
      lease_until: new Date(tx.now.getTime() + leaseMs).toISOString(),
      reinvokes: 0,
      submissions: [],
      play_version: task.play_version,
      cost_usd: 0,
    };
    const newAgent = !task.agents_tried.includes(agentId);
    this.emit(tx, "run.invoked", { run, reset_rework: newAgent }, { task, run: run.id });
    return tx.s.runs.get(run.id)!;
  }

  async getContext(agentId: string, taskId: string): Promise<ContextPack> {
    const s = await this.state();
    const { task } = this.currentRun(s, agentId, taskId);
    return buildPack(this.ws, s, task, agentId, this.now());
  }

  async heartbeat(agentId: string, taskId: string, note = "") {
    return this.tx((tx) => {
      const { task, run } = this.currentRun(tx.s, agentId, taskId);
      const leaseMs = tx.s.timing.get(agentId)?.lease_ms ?? task.expected_ms ?? this.policy().lease;
      this.emit(tx, "run.heartbeat", { note, lease_until: new Date(tx.now.getTime() + leaseMs).toISOString() }, { task, run, actor: `agent:${agentId}` });
      return { lease_until: tx.s.runs.get(run.id)!.lease_until };
    });
  }

  /** A checkpoint updates the task's state record, tasks/<id>/STATE.md, so any agent can resume after a handoff. */
  async checkpoint(agentId: string, taskId: string, state: { plan?: string; done?: string[]; next?: string[]; open_questions?: string[]; decisions?: string[]; partial_output?: string }, note = "") {
    return this.tx((tx) => {
      const { task, run } = this.currentRun(tx.s, agentId, taskId);
      const leaseMs = tx.s.timing.get(agentId)?.lease_ms ?? task.expected_ms ?? this.policy().lease;
      this.emit(tx, "run.checkpoint", { state, note, lease_until: new Date(tx.now.getTime() + leaseMs).toISOString() }, { task, run, actor: `agent:${agentId}` });
      tx.effects.push(async () => this.writeStateFile(task.id, state));
    });
  }

  private writeStateFile(taskId: string, state: Record<string, unknown>) {
    const dir = join(this.ws.root, "tasks", taskId);
    mkdirSync(dir, { recursive: true });
    const list = (k: string) => ((state[k] as string[] | undefined) ?? []).map((x) => `- ${x}`).join("\n") || "- (none)";
    const body = `# State of ${taskId}\n\n## Plan\n\n${state.plan ?? "(none)"}\n\n## Done\n\n${list("done")}\n\n## Next\n\n${list("next")}\n\n## Open questions\n\n${list("open_questions")}\n\n## Decisions\n\n${list("decisions")}\n${state.partial_output ? `\n## Partial output\n\n${state.partial_output}\n` : ""}`;
    writeFileSync(join(dir, "STATE.md"), stringifyFrontMatter({ task: taskId, updated: this.now().toISOString() }, body));
  }

  /** The agent needs an answer, access or approval: the task is Blocked and the owner gets one inbox item. */
  async ask(agentId: string, taskId: string, question: string, needs: "answer" | "access" | "approval" = "answer") {
    return this.tx((tx) => {
      const { task, run } = this.currentRun(tx.s, agentId, taskId);
      this.emit(tx, "run.question", { question, needs }, { task, run, actor: `agent:${agentId}` });
      this.emit(tx, "task.status", { status: "blocked", reason: question }, { task, run });
      const item = this.openInbox(tx, { kind: "question", goal_id: task.goal_id, task_id: task.id, run_id: run.id, ask: `${agentId} asks: ${question}`, priority: task.priority + 1, data: { needs } }, { task, run });
      return { inbox_id: item.id };
    });
  }

  async submit(agentId: string, taskId: string, sub: Omit<Submission, "at" | "phase"> & { phase?: Submission["phase"] }) {
    return this.tx((tx) => {
      const { task, run } = this.currentRun(tx.s, agentId, taskId);
      if (!sub.summary?.trim()) throw new ContractError("a submit needs a summary of what was done and what is left");
      if (typeof sub.cost_usd !== "number") throw new ContractError("a submit must report cost (tokens or dollars) so agents can be compared");
      if (!["claimed", "rework"].includes(task.status) && !(task.status === "ready" && run.status === "invoked"))
        throw new ContractError(`${taskId} is ${task.status}; nothing to submit`, "conflict");
      if (run.status === "invoked") this.emit(tx, "run.claimed", { lease_until: run.lease_until }, { task, run, actor: `agent:${agentId}` });
      const submission: Submission = { ...sub, phase: run.phase, at: tx.now.toISOString(), evidence: sub.evidence ?? [] };
      this.emit(tx, "run.submitted", { submission }, { task, run, actor: `agent:${agentId}` });
      for (const e of sub.earnings ?? []) {
        this.emit(tx, "earning.reported", { ...e, confirmed: false, agent: agentId }, { task, run, actor: `agent:${agentId}` });
        this.openInbox(tx, { kind: "earning", goal_id: task.goal_id, task_id: task.id, ask: `${agentId} reports ${e.direction} ${e.amount} ${e.currency}: confirm from a source`, priority: 0 }, { task });
      }
      return { status: "submitted" };
    });
  }

  /** New work an agent spotted goes in as a Draft the owner approves; agents never create work on their own. */
  async proposeTask(agentId: string, spec: { goal_id: string; title: string; brief: string; done_when: string; task_type: string }) {
    return this.tx((tx) => {
      const t = this.createTaskIn(tx, { ...spec, status: "draft", created_by: `agent:${agentId}`, initiator: { kind: "agent", ref: agentId, trust: "high" } });
      this.openInbox(tx, { kind: "proposal", goal_id: t.goal_id, task_id: t.id, ask: `${agentId} proposes a task: ${t.title}`, priority: 0, data: { proposal: "task" } }, { task: t });
      return { task_id: t.id };
    });
  }

  async proposeContext(agentId: string, change: { path: string; content: string; reason: string }) {
    return this.tx((tx) => {
      const item = this.openInbox(tx, { kind: "proposal", ask: `${agentId} proposes a context change to ${change.path}: ${change.reason}`, priority: 0, data: { proposal: "context", ...change, agent: agentId } });
      return { inbox_id: item.id };
    });
  }

  /** Runs a named query for an agent on a task, after the agent-and-initiator permission check. Every decision is logged. */
  async fetch(agentId: string | null, taskId: string | null, sourceId: string, query: string, params: Record<string, unknown> = {}, initiatorIn?: Initiator, goalIdIn?: string) {
    const s = await this.state();
    const task = taskId ? s.tasks.get(taskId) : undefined;
    if (agentId && taskId) this.currentRun(s, agentId, taskId);
    const initiator = task?.initiator ?? initiatorIn ?? OWNER_INITIATOR;
    const goalId = task?.goal_id ?? goalIdIn;
    const src = this.ws.sources.get(sourceId);
    if (!src || !src.queries[query]) throw new ContractError(`unknown source query ${sourceId}.${query}`, "not_found");
    const resource = `source:${sourceId}#${query}`;
    const d = decide(this.ws.grants, agentId, initiator, resource, "query", goalId, this.now());
    if (task && agentId && !(this.ws.plays.get(task.play_id ?? "")?.front.scope.sources.includes(sourceId) ?? true))
      Object.assign(d, { allowed: false, reason: `play scope does not include ${sourceId}` });
    const cost = src.queries[query].cost_usd ?? 0;
    if (d.allowed && task && src.budget_per_task_usd !== undefined) {
      const spent = s.events.filter((e) => e.task_id === task.id && e.kind === "source.queried" && e.data.source === sourceId).reduce((a, e) => a + (e.data.cost_usd ?? 0), 0);
      if (spent + cost > src.budget_per_task_usd) Object.assign(d, { allowed: false, reason: `spend budget for ${sourceId} on this task is used up` });
    }
    await this.tx((tx) => {
      this.emit(tx, "permission.decided", { agent: agentId, initiator, resource, allowed: d.allowed, reason: d.reason, agent_grant: d.agent_grant, initiator_grant: d.initiator_grant }, { task, actor: agentId ? `agent:${agentId}` : "valor", goalId });
    });
    if (!d.allowed) throw new ContractError(d.reason, "forbidden");
    const conn = this.connectors[src.connector.type];
    if (!conn) throw new ContractError(`no connector for type ${src.connector.type}`, "invalid");
    const rows = mask(await conn.query(src, query, params, { secrets: this.secrets, root: this.ws.root }), src.masked_fields);
    await this.tx((tx) => {
      this.emit(tx, "source.queried", { source: sourceId, query, params, rows: rows.length, cost_usd: cost }, { task, actor: agentId ? `agent:${agentId}` : "valor", goalId });
    });
    return rows;
  }

  /**
   * Acts on a company resource with the credential in VALOR's vault. `agentId` null is VALOR itself, carrying out an
   * owner-approved action (approval.act); an agent needs an act grant on resource:<id>#<action> and, for actions that
   * need an owner approval, a go-ahead on this task, whose idempotency key is used. Each key acts once: a repeat
   * returns the first result. Rehearsal mode never acts. Every attempt is in the ledger.
   */
  async act(agentId: string | null, taskId: string, resourceId: string, action: string, params: Record<string, unknown>, opts: { key?: string } = {}): Promise<ActResult & { key: string; repeated?: boolean }> {
    const s = await this.state();
    const task = s.tasks.get(taskId);
    if (!task) throw new ContractError(`unknown task ${taskId}`, "not_found");
    const res = this.ws.resources.get(resourceId);
    if (!res || !res.actions[action]) throw new ContractError(`unknown resource action ${resourceId}.${action}`, "not_found");
    const refuse = async (reason: string, code: "forbidden" | "conflict" = "forbidden") => {
      await this.tx((tx) => {
        this.emit(tx, "resource.refused", { resource: resourceId, action, agent: agentId, reason }, { task, actor: agentId ? `agent:${agentId}` : "valor" });
      });
      throw new ContractError(reason, code);
    };
    if (res.status !== "active") return refuse(`resource ${resourceId} is paused`);
    if (this.ws.config.mode === "rehearsal") return refuse("workspace is in rehearsal mode: nothing acts");
    let key = opts.key;
    if (agentId) {
      const { run } = this.currentRun(s, agentId, taskId);
      const d = decide(this.ws.grants, agentId, task.initiator, `resource:${resourceId}#${action}`, "act", task.goal_id, this.now());
      if (!d.allowed) return refuse(d.reason);
      if (res.actions[action].requires === "owner_approval") {
        if (!run.goahead?.issued_at || run.phase !== "act") return refuse(`${resourceId}.${action} needs the owner's approval and a go-ahead on ${taskId}`);
        key = run.goahead.key;
      }
    }
    key ??= `${taskId}:${resourceId}:${action}`;
    const prior = s.events.find((e) => e.kind === "resource.acted" && e.data.key === key);
    if (prior) return { ...(prior.data.result as ActResult), key, repeated: true };
    const act = this.actuators[String(res.actuator.type)];
    if (!act) return refuse(`no actuator for type ${res.actuator.type}`);
    const result = await act.act(res, action, params, { secrets: this.secrets, root: this.ws.root, key, now: this.now() });
    const at = this.now().toISOString();
    result.evidence = result.evidence.map((e) => ({ ...e, idempotency_key: key, acted_at: at }));
    await this.tx((tx) => {
      this.emit(tx, "resource.acted", { resource: resourceId, action, agent: agentId, key, params_sha256: sha256(Buffer.from(JSON.stringify(params))), result }, { task, actor: agentId ? `agent:${agentId}` : "valor" });
    });
    return { ...result, key };
  }

  /**
   * VALOR acts for a play's code step (start a mailbox's warmup, pause a sequence): only actions marked
   * `requires: grant`, only with an act grant to `play:<id>`, never in rehearsal, each key once. A refusal or failure
   * is recorded and raised to the owner as an alert; it never fails the play run.
   */
  async actForPlay(playRunId: string, stepId: string, resourceId: string, action: string, params: Record<string, unknown>, key: string): Promise<void> {
    const s = await this.state();
    const pr = s.playRuns.get(playRunId);
    if (!pr) return;
    const note = (kind: "resource.refused" | "resource.failed", reason: string, alert: boolean) =>
      this.tx((tx) => {
        this.emit(tx, kind, { resource: resourceId, action, agent: null, play: pr.play_id, step: stepId, key, reason }, { playRunId });
        if (alert) this.openInbox(tx, { kind: "alert", goal_id: pr.goal_id, play_run_id: playRunId, step_id: stepId, ask: `VALOR could not ${action} through ${resourceId} for ${pr.play_id}: ${reason}`, priority: 2 }, { playRunId });
      });
    const res = this.ws.resources.get(resourceId);
    if (!res || !res.actions[action]) return note("resource.refused", `unknown resource action ${resourceId}.${action}`, true);
    if (res.actions[action].requires !== "grant") return note("resource.refused", `${resourceId}.${action} needs the owner's approval, so a code step cannot ask for it`, true);
    if (res.status !== "active") return note("resource.refused", `resource ${resourceId} is paused`, false);
    if (this.ws.config.mode === "rehearsal") return note("resource.refused", "workspace is in rehearsal mode: nothing acts", false);
    const d = decidePlay(this.ws.grants, pr.play_id, `resource:${resourceId}#${action}`, pr.goal_id, this.now());
    if (!d.allowed) return note("resource.refused", d.reason, true);
    if (s.events.some((e) => e.kind === "resource.acted" && e.data.key === key)) return;
    const act = this.actuators[String(res.actuator.type)];
    if (!act) return note("resource.refused", `no actuator for type ${res.actuator.type}`, true);
    try {
      const result = await act.act(res, action, params, { secrets: this.secrets, root: this.ws.root, key, now: this.now() });
      await this.tx((tx) => {
        this.emit(tx, "resource.acted", { resource: resourceId, action, agent: null, play: pr.play_id, step: stepId, key, params_sha256: sha256(Buffer.from(JSON.stringify(params))), result }, { playRunId });
      });
    } catch (err: any) {
      await note("resource.failed", String(err?.message ?? err), true);
    }
  }

  /** VALOR hands in the result of an action it performed itself, so the act-phase checks verify it like any other. */
  async submitAsValor(taskId: string, sub: Omit<Submission, "at" | "phase">) {
    return this.tx((tx) => {
      const task = tx.s.tasks.get(taskId);
      const run = task?.current_run ? tx.s.runs.get(task.current_run) : undefined;
      if (!task || !run) throw new ContractError(`no current run on ${taskId}`, "conflict");
      this.emit(tx, "run.submitted", { submission: { ...sub, phase: run.phase, at: tx.now.toISOString() } }, { task, run, actor: "valor" });
    });
  }

  /** Searches the knowledge an agent may read for this task (the context pack's sections). */
  async searchContext(agentId: string, taskId: string, q: string) {
    const pack = await this.getContext(agentId, taskId);
    const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
    return pack.sections
      .map((sec) => ({ sec, score: terms.reduce((a, t) => a + (sec.body.toLowerCase().split(t).length - 1) + (sec.title.toLowerCase().includes(t) ? 2 : 0), 0) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 10)
      .map((x) => ({ title: x.sec.title, ref: x.sec.ref, excerpt: x.sec.body.slice(0, 1200) }));
  }

  // ---------------------------------------------------------------- corrections: the owner's verdicts

  /** Writes a correction file (append-only, schema-checked). It counts only once authenticated as the owner. */
  writeCorrection(c: Omit<CorrectionDef, "id" | "at"> & { id?: string; at?: string }): { id: string; file: string } {
    const at = c.at ?? this.now().toISOString();
    const id = c.id ?? newId("C", new Date(at).getTime());
    const def = CorrectionDef.parse({ ...c, id, at });
    const dir = join(this.ws.root, "corrections");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${at.slice(0, 10)}-${id}.yaml`);
    if (existsSync(file)) throw new Error(`correction ${id} exists: corrections are append-only`);
    writeFileSync(file, YAML.stringify(def));
    return { id, file };
  }

  /** Finds correction files the ledger has not recorded yet, authenticates them and applies their verdicts. */
  async ingestCorrections(): Promise<{ applied: string[]; pending: string[]; rejected: string[] }> {
    const dir = join(this.ws.root, "corrections");
    const res = { applied: [] as string[], pending: [] as string[], rejected: [] as string[] };
    if (!existsSync(dir)) return res;
    const s0 = await this.state();
    for (const name of readdirSync(dir).filter((n) => n.endsWith(".yaml") || n.endsWith(".yml")).sort()) {
      const file = join(dir, name);
      const text = readFileSync(file, "utf8");
      const parsed = CorrectionDef.safeParse(YAML.parse(text));
      if (!parsed.success) {
        res.rejected.push(name);
        continue;
      }
      const def = parsed.data;
      if (s0.corrections.has(def.id)) continue;
      const auth = await this.auth.verify(def, file, this.ws.root, this.ws.config);
      if (auth.status === "pending") {
        res.pending.push(def.id);
        continue;
      }
      await this.tx(async (tx) => {
        if (tx.s.corrections.has(def.id)) return;
        let principal = auth.status === "verified" ? auth.principal : null;
        let reason = auth.status === "rejected" ? auth.reason : undefined;
        const ownerOf = this.ownerFor(tx.s, def);
        if (principal && ownerOf && ownerOf !== principal) {
          reason = `${principal} is not the owner of this goal (${ownerOf}); only the goal owner's verdicts count`;
          principal = null;
        }
        this.emit(tx, "correction.recorded", { correction: def, principal, valid: !!principal, reason, file: relative(this.ws.root, file), sha256: sha256(text) }, { actor: principal ? `owner:${principal}` : "unverified", goalId: this.goalOf(tx.s, def) });
        if (principal) await this.applyCorrection(tx, def, principal);
      });
      (auth.status === "verified" ? res.applied : res.rejected).push(def.id);
    }
    return res;
  }

  private goalOf(s: LedgerState, def: CorrectionDef): string | undefined {
    const a = def.about;
    if (a.kind === "task") return s.tasks.get(a.id)?.goal_id;
    if (a.kind === "run") return s.tasks.get(s.runs.get(a.id)?.task_id ?? "")?.goal_id;
    if (a.kind === "inbox") return s.inbox.get(a.id)?.goal_id ?? [...s.inbox.values()].find((i) => i.batch_key === a.id)?.goal_id;
    if (a.kind === "playrun") return s.playRuns.get(a.id)?.goal_id;
    if (a.kind === "record") return s.tasks.get(s.records.get(a.id)?.task_id ?? "")?.goal_id;
    return undefined;
  }

  private ownerFor(s: LedgerState, def: CorrectionDef): string | undefined {
    const g = this.goalOf(s, def);
    return g ? this.ws.goals.get(g)?.front.owner : undefined;
  }

  /** Applies a verified verdict. Implemented in the loop module; wired at construction to avoid a cycle. */
  applyCorrection: (tx: Tx, def: CorrectionDef, principal: string) => Promise<void> = async () => {};

  // ---------------------------------------------------------------- inbound events and listeners

  /** Delivers an outside event (an email, a webhook, a data change, a clock tick) from a source. Listeners decide what happens. */
  ingestEvent: (source: string, event: Record<string, unknown>, opts?: { name?: string }) => Promise<{ listener: string; outcome: string; play_run_id?: string }[]> = async () => [];

  // ---------------------------------------------------------------- evidence helpers

  async storeAttachment(data: Buffer, name: string): Promise<Evidence> {
    if (!this.objects) return { kind: "file", value: `${name} (sha256:${sha256(data)})` };
    const { ref, sha256: h } = await this.objects.put(data);
    return { kind: "file", value: `${ref} ${name} sha256:${h}` };
  }

  /** Agents' open tasks across all states, for concurrency limits. */
  openRunsFor(s: LedgerState, agentId: string): number {
    return [...s.tasks.values()].filter((t) => OPEN_TASK.includes(t.status) && t.current_run && s.runs.get(t.current_run)?.agent === agentId).length;
  }

  stepSpecFor(step: AgentStepDef, ctx: unknown) {
    return {
      title: render(step.title ?? step.id, ctx) as string,
      brief: render(step.brief, ctx) as string,
      done_when: render(step.done_when, ctx) as string,
    };
  }
}
