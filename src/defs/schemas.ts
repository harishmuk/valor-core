import { z } from 'zod';

/**
 * Schemas for definition files: "what you want". Every file is checked
 * against these when a workspace loads.
 */
const Duration = z.union([z.string().regex(/^\d+(\.\d+)?\s*(ms|s|m|h|d)$/), z.number()]);
const Json = z.record(z.string(), z.unknown());

export const CheckSpec = z
  .object({ check: z.string() })
  .catchall(z.unknown());
export type CheckSpec = z.infer<typeof CheckSpec>;

/** A comparison on a value: equals, in, ranges. Used by step conditions and decision tables. */
export const Compare = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
  z
    .object({
      equals: z.unknown().optional(),
      not_equals: z.unknown().optional(),
      in: z.array(z.unknown()).optional(),
      not_in: z.array(z.unknown()).optional(),
      gt: z.number().optional(),
      gte: z.number().optional(),
      lt: z.number().optional(),
      lte: z.number().optional(),
      exists: z.boolean().optional(),
    })
    .strict(),
]);
export type Compare = z.infer<typeof Compare>;

/** A step condition: the value (usually "{{steps.x.field}}" or "{{input}}") compared as in a table row. */
export const Condition = z.object({ value: z.unknown(), is: Compare });
export type Condition = z.infer<typeof Condition>;

const StepBase = z.object({
  id: z.string().regex(/^[a-z0-9_-]+$/),
  title: z.string(),
  foreach: z.string().optional(),
  /** Run the step only when every condition holds; otherwise it is recorded as skipped. */
  when: z.union([Condition, z.array(Condition)]).optional(),
});

const Waits = {
  chase_after: Duration.optional(),
  give_up_after: Duration.optional(),
  /** How many tries one actor gets after failed checks before the next actor is tried (default 2). */
  tries_per_actor: z.number().int().min(1).max(10).optional(),
  /** Wait before the next try after one fails or times out; doubles with each try, up to an hour (default: none). */
  retry_backoff: Duration.optional(),
};

export const AgentTaskStep = StepBase.extend({
  kind: z.literal('agent_task'),
  skill: z.string().optional(),
  instructions: z.string().optional(),
  actor: z.enum(['agent', 'service', 'person', 'any']).default('any'),
  /** Source queries VALOR runs (read-only) and puts in the brief as material for the actor. */
  context: z.array(z.object({ source: z.string(), query: z.string(), params: Json.default({}), as: z.string().optional() })).default([]),
  output: z.object({
    type: z.enum(['record', 'pointer', 'draft']),
    record_type: z.string().optional(),
    entity: z.object({ type: z.string(), key: z.string(), path: z.string() }).optional(),
    fields: z.array(z.string()).optional(),
  }),
  done_checks: z.array(CheckSpec).default([]),
  ...Waits,
});

export const ActionStep = StepBase.extend({
  kind: z.literal('action'),
  action: z.string(), // message.send, money.out, publish, delete, ...
  params_from: z.string().optional(), // a step whose output becomes the action's params
  params: Json.optional(),
  verify: CheckSpec, // how the verifier confirms exactly the approved thing happened
  actor: z.enum(['agent', 'service', 'person', 'any']).default('any'),
  ...Waits,
});

export const CallSourceStep = StepBase.extend({
  kind: z.literal('call_source'),
  source: z.string(),
  query: z.string(),
  params: Json.default({}),
});

/** A row of a decision table: conditions on facts, and the result when they all hold. The last row is the default. */
export const DecisionRow = z.object({
  when: z.record(z.string(), Compare).optional(),
  default: z.boolean().optional(),
  result: Json,
  note: z.string().optional(),
});
export type DecisionRow = z.infer<typeof DecisionRow>;

/** A fact for a decision: a value or template, or a summary of a list (max, min, count, any). */
export const Fact = z.union([
  z.object({ from: z.unknown(), max: z.string() }).strict(),
  z.object({ from: z.unknown(), min: z.string() }).strict(),
  z.object({ from: z.unknown(), count: z.literal(true) }).strict(),
  z.object({ from: z.unknown(), any: z.record(z.string(), Compare) }).strict(),
  z.unknown(),
]);

export const ComputeStep = StepBase.extend({
  kind: z.literal('compute'),
  fn: z.string(), // select, count, merge, decide
  args: Json.default({}),
  /** decide: the facts the table reads, by name. */
  facts: z.record(z.string(), Fact).optional(),
  /** decide: rows read in order; the first that matches wins. */
  table: z.array(DecisionRow).optional(),
  /** decide: a case no row covers goes to an agent (the default), or to a person. */
  on_gap: z.enum(['agent', 'person']).default('agent'),
});
export type ComputeStep = z.infer<typeof ComputeStep>;

export const WaitStep = StepBase.extend({
  kind: z.literal('wait'),
  for: z.enum(['time', 'event']),
  duration: Duration.optional(),
  source: z.string().optional(),
  query: z.string().optional(),
  params: Json.default({}),
  timeout: Duration.optional(),
});

export const InboxStep = StepBase.extend({
  kind: z.literal('inbox'),
  role: z.string().optional(),
  question: z.string().optional(),
  ...Waits,
});

export const Step = z.discriminatedUnion('kind', [AgentTaskStep, ActionStep, CallSourceStep, ComputeStep, WaitStep, InboxStep]);
export type Step = z.infer<typeof Step>;
export type AgentTaskStep = z.infer<typeof AgentTaskStep>;
export type ActionStep = z.infer<typeof ActionStep>;

export const STEP_KINDS = ['agent_task', 'action', 'call_source', 'compute', 'wait', 'inbox'] as const;

export const Outcome = z.object({
  id: z.string(),
  after_step: z.string(),
  /** A duration, or a template that reads one from an earlier step (for example a decision's due window). */
  within: z.union([Duration, z.string()]),
  /** Extra time after the window before the outcome counts as missed. */
  grace: Duration.optional(),
  source: z.string(),
  query: z.string(),
  params: Json.default({}),
  foreach_item: z.boolean().default(false), // check once per item of after_step
  on_miss: z.object({ inbox: z.string() }).optional(),
});
export type Outcome = z.infer<typeof Outcome>;

export const InputSpec = z.object({
  type: z.enum(['string', 'number', 'boolean', 'list']),
  required: z.boolean().default(false),
  default: z.unknown().optional(),
  description: z.string().optional(),
});

export const Play = z.object({
  id: z.string().regex(/^[a-z0-9_-]+$/),
  version: z.number().int().positive(),
  title: z.string(),
  origin: z.object({ layer: z.string(), play: z.string(), version: z.number() }).optional(),
  left_out: z.array(z.string()).optional(), // company changes this layer chose not to bring in
  inputs: z.record(z.string(), InputSpec).default({}),
  steps: z.array(Step).min(1),
  outcomes: z.array(Outcome).default([]),
  first_runs_reviewed: z.number().int().nonnegative().default(0),
  /** For a play saved under a goal: which requests it fits, in plain words. A request's planner picks it only when it applies. */
  applies_when: z.string().optional(),
});
export type Play = z.infer<typeof Play>;

export const Goal = z.object({
  id: z.string().regex(/^[a-z0-9_-]+$/),
  title: z.string(),
  template: z.boolean().default(false),
  owner: z.string().optional(),
  /** One play every request runs. */
  play: z.string().optional(),
  /** Saved plays for some kinds of request (each says when it applies); a request no saved play fits is planned on its own. */
  plays: z.array(z.string()).default([]),
  /**
   * Who approves a request's plan: "every" plan goes to the owner, or only plans with a
   * kind of outside action no approved plan for this goal had ("new_actions", the
   * default). Every action still waits on its own guards.
   */
  plan_approval: z.enum(['every', 'new_actions']).default('new_actions'),
  /** After this many corrections on requests planned one by one, an agent drafts the lesson into a skill for the owner to approve. */
  learn_after: z.number().int().positive().default(3),
  /**
   * How requests planned one by one are scored against people's reviews: fields compared
   * as values (action params by name, the result as result.<path>), and fields compared
   * for meaning by a model (free text such as an email body). Unset: every short param is
   * compared and long text is judged.
   */
  evals: z.object({ compare: z.array(z.string()).default([]), judge: z.array(z.string()).default([]) }).optional(),
  input: Json.default({}),
  done_when: z.array(CheckSpec).default([]),
  metric: z.string().optional(),
  runs_reviewed_by_owner: z.number().int().nonnegative().default(3),
  propose_play_after: z.number().int().positive().default(3),
  /** Goal-led work (no play): how many turns an agent gets before the owner is asked to step in. */
  max_turns: z.number().int().positive().default(10),
  /**
   * Spending limits, from the costs actors report. Over per_run_usd, a run's next
   * try waits for a person; over per_day_usd (UTC day, all runs of this goal),
   * new tries wait until the next day.
   */
  budget: z.object({ per_run_usd: z.number().positive().optional(), per_day_usd: z.number().positive().optional() }).optional(),
  /** Skills every agent working on this goal without a play gets: the plan, every turn, every task it hands out. */
  skills: z.array(z.string()).default([]),
  /**
   * The action that hands the result over (the email with the quote, say): its kind and
   * the params that mark it. When a turn asks for it, VALOR first runs the goal's
   * done_when on the turn's result, all but the checks marked after_delivery; it goes to
   * a person for approval only if they pass. Other actions (a question, a request to a
   * supplier) go out mid-work as usual.
   */
  delivered_by: z.object({ action: z.string(), params: z.record(z.string(), z.unknown()).default({}) }).optional(),
});
export type Goal = z.infer<typeof Goal>;

export const Guard = z.object({
  id: z.string(),
  title: z.string(),
  applies_to: z.object({ actions: z.array(z.string()) }),
  when: z.array(z.object({ param: z.string(), op: z.enum(['equals', 'not_equals', 'in', 'not_in', 'ends_with', 'not_ends_with', 'gt', 'lt']), value: z.unknown() })).default([]),
  action: z.enum(['block', 'require_approval', 'pause']),
  approver: z.string().default('*'), // a role allowed to approve
  loosened_by: z.string().optional(), // person who approved loosening a lower layer's guard
});
export type Guard = z.infer<typeof Guard>;

export const Access = z.object({
  roles: z.record(z.string(), z.object({ may: z.array(z.string()) })).default({}),
  people: z
    .array(z.object({ id: z.string(), name: z.string(), roles: z.array(z.string()), email: z.string().optional() }))
    .default([]),
});
export type Access = z.infer<typeof Access>;

export const Agent = z.object({
  id: z.string(),
  kind: z.enum(['agent', 'service', 'person']).default('agent'),
  title: z.string().optional(),
  handles: z.array(z.string()), // step ids, or "*"
  /** What it can do, in words, for goal-led work: an agent can hand a piece of work to a capability by name. */
  can: z.array(z.object({ name: z.string().regex(/^[a-z0-9_-]+$/), description: z.string() })).default([]),
  adapter: z.discriminatedUnion('type', [
    z.object({ type: z.literal('mcp'), token: z.string().optional() }),
    z.object({ type: z.literal('http'), url: z.string() }),
    z.object({ type: z.literal('local'), name: z.string() }),
    // Claude Managed Agents: VALOR starts one session per attempt; the agent hands in with a submit_result tool.
    z.object({
      type: z.literal('managed'),
      model: z.string().default('claude-sonnet-5-5'),
      agent_id: z.string().optional(),
      environment_id: z.string().optional(),
      toolset: z.boolean().default(true),
      /**
       * The network the agent's sandbox gets when VALOR creates its environment (no
       * environment_id): "unrestricted", or the hosts it may reach. With limited
       * networking the hosts also bound web search and fetch, so an agent that reads
       * the open web needs "unrestricted" or its sites listed.
       */
      networking: z
        .union([z.literal('unrestricted'), z.object({ allowed_hosts: z.array(z.string()).default([]), allow_package_managers: z.boolean().default(false), allow_mcp_servers: z.boolean().default(false) })])
        .optional(),
    }),
    z.object({ type: z.literal('inbox') }),
  ]),
  rank: z.number().default(10), // lower goes first
  limits: z.object({ concurrent: z.number().default(5) }).default({ concurrent: 5 }),
  test_setup: Json.optional(), // e.g. { mail_from: ... } — where its actions go during tests
});
export type Agent = z.infer<typeof Agent>;

export const Source = z.object({
  id: z.string(),
  connector: z.enum(['file', 'mailpit', 'http', 'fhir', 'imap', 'web']),
  config: Json.default({}),
  queries: z.record(z.string(), Json).default({}),
});
export type Source = z.infer<typeof Source>;

export const Listener = z.object({
  id: z.string(),
  source: z.string(),
  query: z.string(),
  params: Json.default({}),
  every: Duration.default('1m'),
  dedupe_key: z.string().default('id'),
  /** Woken by a webhook at /hooks/<id> (with this bearer secret) as well as on its schedule. */
  push: z.object({ secret: z.string() }).optional(),
  start: z.object({ goal: z.string(), input_from_item: z.record(z.string(), z.string()).default({}) }),
  enabled: z.boolean().default(true),
});
export type Listener = z.infer<typeof Listener>;

export const EvalCase = z.object({
  id: z.string(),
  step: z.string(),
  input: Json,
  item: Json.optional(),
});
export type EvalCase = z.infer<typeof EvalCase>;

export const WorkspaceConfig = z.object({
  workspace: z.string(),
  layer: z.enum(['company', 'customer']),
  extends: z.array(z.object({ name: z.string(), path: z.string() })).default([]),
});
