import { z } from "zod";

/**
 * Schemas for every file a workspace holds. `valor validate` and every loader parse through these,
 * so a malformed file is refused the same way whether it was written by hand, by the CLI or by a session.
 */

const duration = z.union([z.string().regex(/^(\d+(\.\d+)?\s*[smhdw]\s*)+$/), z.number()]);

export const Condition = z.object({ field: z.string(), op: z.enum(["eq", "neq", "in", "contains", "ends_with", "starts_with", "matches", "exists"]), value: z.unknown().optional() });
/** Code-only test over a context object: every `all` condition holds and, if any are listed, at least one `any`. */
export const ConditionSet = z.object({ all: z.array(Condition).default([]), any: z.array(Condition).default([]) });
export type ConditionSet = z.infer<typeof ConditionSet>;

export const VerifyMode = z.enum(["auto", "peer", "owner", "outcome"]);
export type VerifyMode = z.infer<typeof VerifyMode>;

export const CheckDef = z.object({
  id: z.string(),
  kind: z.enum(["schema", "code", "evidence", "rubric", "read_back"]),
  /** code: path to an .mjs module, relative to the play folder, default export (deliverable, ctx) => {pass, reasons} */
  run: z.string().optional(),
  /** evidence: which evidence kinds count (default: any kind other than "text") */
  kinds: z.array(z.string()).optional(),
  /** rubric: the question a reviewer or model answers about the deliverable */
  rubric: z.string().optional(),
  /**
   * For steps with draft, approve, then go: "draft" checks the draft, "act" checks what the agent reports after
   * acting, "both" checks each. Default: read_back and evidence checks run after acting, the rest on the draft.
   * Steps without an approval run every check once.
   */
  phase: z.enum(["draft", "act", "both"]).optional(),
});
export type CheckDef = z.infer<typeof CheckDef>;

export const OutputDef = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("record"), type: z.string(), schema: z.string().optional(), id_field: z.string().default("id") }),
  z.object({
    kind: z.literal("pointer"),
    system: z.string(),
    read_back: z.object({ source: z.string(), query: z.string(), params: z.record(z.string(), z.unknown()).default({}) }),
  }),
  z.object({ kind: z.literal("deliverable") }),
]);
export type OutputDef = z.infer<typeof OutputDef>;

const base = {
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]*$/),
  title: z.string().optional(),
  /** Steps start after these steps finish. Default: the previous step. [] starts with the run. */
  after: z.array(z.string()).optional(),
  /**
   * Code-only condition over the run (inputs, steps.<id>.output, goal). False: the step is skipped.
   * A step whose predecessors were all skipped is skipped too, so one condition can end a branch.
   */
  when: ConditionSet.optional(),
};

export const AgentStep = z.object({
  ...base,
  kind: z.literal("agent"),
  task_type: z.string(),
  brief: z.string(),
  done_when: z.string(),
  skills: z.array(z.string()).default([]),
  requires_acts_as: z.array(z.string()).default([]),
  verify: z.object({ mode: VerifyMode.default("auto") }).default({ mode: "auto" }),
  checks: z.array(CheckDef).default([]),
  output: OutputDef.default({ kind: "deliverable" }),
  /** Draft, approve, then go: the agent prepares, the owner approves, VALOR sends the go-ahead. */
  approval: z
    .object({
      action: z.string(),
      idempotency_key: z.string().default("{{task.id}}"),
      paced: z.boolean().default(false),
      /**
       * VALOR performs the approved action itself, through a company resource in its vault, instead of sending the agent
       * a go-ahead. The agent only drafts; it never holds the credential. Templates see inputs, task and draft (the
       * approved deliverable), e.g. { resource: "{{inputs.lane}}", action: send, params: { to: "{{draft.to}}" } }.
       */
      act: z.object({ resource: z.string(), action: z.string(), params: z.record(z.string(), z.unknown()).default({}) }).optional(),
    })
    .optional(),
  risk: z.enum(["low", "medium", "high"]).default("low"),
  expected_duration: duration.optional(),
  preferred_agent: z.string().optional(),
  priority: z.number().default(0),
  milestones: z.array(z.object({ id: z.string(), done_when: z.string() })).default([]),
  budget: z.object({ cost_usd: z.number().optional(), time: duration.optional() }).optional(),
});
export const CodeStep = z.object({ ...base, kind: z.literal("code"), run: z.string() });
export const WaitStep = z.object({ ...base, kind: z.literal("wait"), for: duration.optional(), until: z.string().optional() });
export const EventStep = z.object({
  ...base,
  kind: z.literal("wait_event"),
  event: z.string(),
  match: z.record(z.string(), z.unknown()).default({}),
  timeout: duration.optional(),
});
export const ApprovalStep = z.object({ ...base, kind: z.literal("approval"), ask: z.string(), due: duration.optional() });
export const ChildrenStep = z.object({
  ...base,
  kind: z.literal("children"),
  play: z.string(),
  for_each: z.string().optional(),
  inputs: z.record(z.string(), z.unknown()).default({}),
  wait: z.enum(["all", "any", "none"]).default("all"),
  on_child_failed: z.string().optional(),
});
export const StepDef = z.discriminatedUnion("kind", [AgentStep, CodeStep, WaitStep, EventStep, ApprovalStep, ChildrenStep]);
export type StepDef = z.infer<typeof StepDef>;
export type AgentStepDef = z.infer<typeof AgentStep>;
export type ChildrenStepDef = z.infer<typeof ChildrenStep>;

export const PacingDef = z.object({
  key: z.string().default("default"),
  /** play: the cap counts this play's go-aheads only; workspace: every play using the same key shares it (one mailbox, many plays and goals) */
  scope: z.enum(["play", "workspace"]).default("play"),
  /** a number, or a template such as "{{inputs.sender_daily_cap}}" so each sending lane carries its own cap */
  daily_cap: z.union([z.number().int().positive(), z.string()]).optional(),
  windows: z
    .array(z.object({ days: z.array(z.number().int().min(0).max(6)).default([1, 2, 3, 4, 5]), from: z.string(), to: z.string() }))
    .default([]),
  /** IANA zone for windows, may be a template such as "{{inputs.tz}}" */
  tz: z.string().default("UTC"),
  freeze: z.array(z.object({ from: z.string(), to: z.string() })).default([]),
});
export type PacingDef = z.infer<typeof PacingDef>;

export const PlayFront = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]*$/),
  version: z.number().int().positive(),
  title: z.string(),
  description: z.string().optional(),
  /** true: deep-merge over the same play from a lower layer instead of replacing it */
  override: z.boolean().default(false),
  inputs: z.object({ required: z.array(z.string()).default([]) }).default({ required: [] }),
  scope: z.object({ sources: z.array(z.string()).default([]), collections: z.array(z.string()).default([]) }).default({ sources: [], collections: [] }),
  budget: z.object({ cost_usd: z.number().optional(), time: duration.optional() }).optional(),
  steps: z.array(StepDef).min(1),
  outcome: z
    .object({
      kind: z.string(),
      source: z.string(),
      query: z.string(),
      params: z.record(z.string(), z.unknown()).default({}),
      window: duration,
      every: duration.default("1d"),
    })
    .optional(),
  standing_approvals: z.array(z.object({ id: z.string(), step: z.string(), description: z.string() })).default([]),
  pacing: PacingDef.optional(),
  guards: z.array(z.string()).default([]),
});
export type PlayFront = z.infer<typeof PlayFront>;

/** Standard SKILL.md: name and description only. VALOR adds no fields to skills. */
export const SkillFront = z.object({ name: z.string(), description: z.string() }).passthrough();

export const GoalFront = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]*$/),
  title: z.string(),
  owner: z.string(),
  why: z.string().optional(),
  done_when: z.string(),
  metric: z
    .object({ name: z.string(), source: z.string(), query: z.string(), params: z.record(z.string(), z.unknown()).default({}), target: z.number(), direction: z.enum(["up", "down"]).default("up") })
    .optional(),
  target_date: z.string().optional(),
  status: z.enum(["proposed", "active", "paused", "done", "retired"]).default("active"),
  priority: z.number().default(0),
  labels: z.array(z.string()).default([]),
  plays: z.array(z.string()).default([]),
  parent: z.string().optional(),
});
export type GoalFront = z.infer<typeof GoalFront>;

export const AgentDef = z.object({
  id: z.string(),
  name: z.string(),
  builder: z.string().optional(),
  version: z.string().optional(),
  task_types: z.array(z.string()),
  reach: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("email"), address: z.string(), sending_domain: z.string() }),
    z.object({ kind: z.literal("mcp"), token_secret: z.string().optional() }),
    z.object({ kind: z.literal("fixture"), script: z.string().optional() }),
  ]),
  acts_as: z.array(z.string()).default([]),
  does_on_own: z.array(z.string()).default([]),
  data_access: z.array(z.string()).default([]),
  limits: z.object({ concurrency: z.number().int().positive().default(3), cost_per_run_usd: z.number().default(0) }).default({ concurrency: 3, cost_per_run_usd: 0 }),
  status: z.enum(["active", "paused"]).default("active"),
});
export type AgentDef = z.infer<typeof AgentDef>;

export const SourceDef = z.object({
  id: z.string(),
  name: z.string().optional(),
  kind: z.string(),
  connector: z.object({ type: z.string() }).passthrough(),
  /** secret://name reference; the value lives only in the secret store */
  credentials: z.string().regex(/^secret:\/\//).optional(),
  description: z.string().optional(),
  masked_fields: z.array(z.string()).default([]),
  budget_per_task_usd: z.number().optional(),
  queries: z.record(
    z.string(),
    z.object({ description: z.string().optional(), params: z.array(z.string()).default([]), cost_usd: z.number().default(0) }).passthrough(),
  ),
  collection: z.string().optional(),
});
export type SourceDef = z.infer<typeof SourceDef>;

/**
 * A company resource VALOR holds in its vault and lends out: a mailbox, a calendar, a CRM, a bank feed.
 * The credential lives only in the secret store. VALOR performs actions on it through an actuator, either itself
 * after an owner approval (approval.act) or for an agent whose grant names the resource and action.
 */
export const ResourceDef = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]*$/),
  name: z.string().optional(),
  kind: z.string(),
  description: z.string().optional(),
  /** how VALOR acts on it: { type: gmail, mailbox: a@b } or { type: fixture, data: file } */
  actuator: z.object({ type: z.string() }).passthrough(),
  /** secret://name holding the company's grant for this resource (e.g. an OAuth refresh token with send scope) */
  credentials: z.string().regex(/^secret:\/\//).optional(),
  actions: z.record(
    z.string(),
    z.object({
      description: z.string().optional(),
      params: z.array(z.string()).default([]),
      /** owner: only after an owner approval's go-ahead (the default); grant: whenever the agent's grant allows */
      requires: z.enum(["owner_approval", "grant"]).default("owner_approval"),
    }),
  ),
  status: z.enum(["active", "paused"]).default("active"),
});
export type ResourceDef = z.infer<typeof ResourceDef>;

export const ListenerDef = z.object({
  id: z.string(),
  source: z.string(),
  /** code-only filter: every condition must hold. Judgment belongs in the first agent task of the run. */
  filter: ConditionSet.default({ all: [], any: [] }),
  dedupe_key: z.string(),
  action: z.discriminatedUnion("kind", [
    z.object({
      kind: z.literal("start_play"),
      play: z.string(),
      /** the goal to start under; with `follows`, only the fallback when no originating run is found */
      goal: z.string().optional(),
      /**
       * A follow-up event (a reply, a bounce) joins the work it follows: the newest run of `play` whose inputs match
       * gives the goal, and its inputs are available to templates as {{origin.<field>}}. With no match and no `goal`,
       * the event is recorded and nothing starts.
       */
      follows: z.object({ play: z.string(), match: z.record(z.string(), z.string()) }).optional(),
      inputs: z.record(z.string(), z.unknown()).default({}),
    }),
    z.object({ kind: z.literal("append_list"), list: z.string(), value: z.string() }),
  ]),
  route: z.object({ preferred_agent: z.string().optional() }).default({}),
  response_time: z.object({ claim: duration.optional(), done: duration.optional() }).default({}),
  window: z.object({ from: z.string().optional(), to: z.string().optional() }).default({}),
  limits: z.object({ per_hour: z.number().int().positive().optional(), per_day: z.number().int().positive().optional() }).default({}),
  trust: z.enum(["low", "high"]).default("low"),
  status: z.enum(["proposed", "active", "paused", "expired"]).default("active"),
});
export type ListenerDef = z.infer<typeof ListenerDef>;

export const GrantDef = z.object({
  id: z.string(),
  /** "agent:<id>" or "initiator:trust:low" / "initiator:trust:high" */
  principal: z.string().regex(/^(agent:[\w-]+|initiator:trust:(low|high)|play:[\w-]+)$/),
  /** "collection:<id>", "source:<id>", "source:<id>#<query>", "resource:<id>" or "resource:<id>#<action>" */
  resource: z.string().regex(/^(collection:[\w-]+|source:[\w-]+(#[\w-]+)?|resource:[\w-]+(#[\w-]+)?)$/),
  /** act: use a company resource through VALOR (resource:... only) */
  role: z.enum(["reader", "query", "proposer", "act", "none"]),
  conditions: z.object({ goals: z.array(z.string()).optional(), until: z.string().optional() }).default({}),
  granted_by: z.string(),
  reason: z.string().optional(),
});
export type GrantDef = z.infer<typeof GrantDef>;

export const GuardFront = z.object({
  id: z.string(),
  description: z.string(),
  applies_to: z.object({ labels: z.array(z.string()).optional(), plays: z.array(z.string()).optional() }).default({}),
  /** block: the task stops and the owner is told; hold: the go-ahead waits, re-checked every tick, and goes when the guard passes; alert: it goes, the owner is told */
  on_trip: z.enum(["block", "pause_play", "alert", "hold"]).default("block"),
  approved_by: z.string(),
  version: z.number().int().positive().default(1),
});
export type GuardFront = z.infer<typeof GuardFront>;

export const Identity = z.object({
  email: z.string().optional(),
  signing_keys: z.array(z.string()).default([]),
  github: z.string().optional(),
  chat_ids: z.array(z.string()).default([]),
});

export const WorkspaceConfig = z.object({
  name: z.string(),
  /**
   * rehearsal: every play runs for real up to the go-ahead (agents draft, checks and guards run, the owner approves),
   * but no go-ahead is ever released, so nothing acts in the world. live: go-aheads are released.
   * Switching to live is a change to this file, so it is reviewed like any other change.
   */
  mode: z.enum(["rehearsal", "live"]).default("live"),
  /** Accountable people. A goal's owner is one of these and is the only one whose approvals count for it. */
  owners: z.record(z.string(), Identity),
  auth: z
    .object({
      methods: z.array(z.enum(["git-signature", "local-cli", "chat"])).default(["git-signature"]),
      /** Opt-in: approvals written by `valor` on this machine count as this owner (single-user workstations). */
      local_cli_principal: z.string().optional(),
    })
    .default({ methods: ["git-signature"] }),
  /** Playbook layers this workspace runs, by path. Each may extend another; the workspace is always the last layer. */
  playbooks: z.array(z.string()).default([]),
  collections: z.record(z.string(), z.object({ paths: z.array(z.string()), sensitivity: z.enum(["public", "private", "restricted"]).default("private") })).default({}),
  mailbox: z.object({ address: z.string(), domain: z.string() }).optional(),
  adapters: z
    .object({
      events: z.object({ kind: z.string() }).passthrough().default({ kind: "file", path: ".valor/ledger/events.jsonl" }),
      secrets: z.object({ kind: z.string() }).passthrough().default({ kind: "env" }),
      objects: z.object({ kind: z.string() }).passthrough().default({ kind: "local", path: ".valor/objects" }),
      /** VALOR's own mail to email agents: outbox (files for a sender to deliver) or gmail { credentials: secret://... } */
      mail: z.object({ kind: z.string() }).passthrough().default({ kind: "outbox" }),
    })
    .default({ events: { kind: "file", path: ".valor/ledger/events.jsonl" }, secrets: { kind: "env" }, objects: { kind: "local", path: ".valor/objects" }, mail: { kind: "outbox" } }),
  loop: z
    .object({
      nudge_after: duration.default("30m"),
      lease: duration.default("2h"),
      reinvokes: z.number().int().min(0).default(1),
      rework_rounds: z.number().int().min(0).default(2),
      agents_before_escalate: z.number().int().min(1).default(2),
      recheck_rate: z.number().min(0).max(1).default(0.1),
      cold_start_runs: z.number().int().min(0).default(3),
      stale_after: duration.default("3d"),
      no_progress_wakes: z.number().int().min(1).default(3),
    })
    .default({ nudge_after: "30m", lease: "2h", reinvokes: 1, rework_rounds: 2, agents_before_escalate: 2, recheck_rate: 0.1, cold_start_runs: 3, stale_after: "3d", no_progress_wakes: 3 }),
  inbox: z.object({ daily_budget: z.number().int().positive().default(10) }).default({ daily_budget: 10 }),
});
export type WorkspaceConfig = z.infer<typeof WorkspaceConfig>;

export const CorrectionDef = z.object({
  id: z.string(),
  about: z.object({ kind: z.enum(["task", "run", "record", "inbox", "play", "playrun", "correction"]), id: z.string() }),
  verdict: z.enum(["approve", "rework", "reject", "note", "answer", "withdraw", "cancel"]),
  before: z.unknown().optional(),
  after: z.unknown().optional(),
  reason_tags: z.array(z.string()).default([]),
  text: z.string().optional(),
  author: z.string(),
  authenticated_by: z.object({ method: z.enum(["git-signature", "local-cli", "chat", "none"]), ref: z.string().optional() }),
  surface: z.enum(["cli", "mcp", "chat", "pr", "file", "email"]).default("file"),
  at: z.string(),
  /** item: this item only; standing: a standing approval for a play step; rule: proposed as a rule for Learn */
  reach: z.enum(["item", "standing", "rule"]).default("item"),
  covers: z
    .object({ play: z.string(), step: z.string(), standing_id: z.string().optional(), limits: z.object({ per_day: z.number().int().positive().optional(), total: z.number().int().positive().optional(), until: z.string().optional() }).default({}) })
    .optional(),
  /** batch approvals: ids inside the batch this verdict leaves out */
  except: z.array(z.string()).default([]),
});
export type CorrectionDef = z.infer<typeof CorrectionDef>;

export const EvalCaseFront = z.object({
  id: z.string(),
  step: z.string(),
  inputs: z.record(z.string(), z.unknown()).default({}),
  /** the approved result; compared field by field with the candidate's deliverable */
  reference: z.record(z.string(), z.unknown()),
  compare: z.array(z.string()).optional(),
  source: z.enum(["approved_task", "correction", "hand_written"]).default("hand_written"),
  added_at: z.string().optional(),
});
export type EvalCaseFront = z.infer<typeof EvalCaseFront>;
