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

const StepBase = z.object({
  id: z.string().regex(/^[a-z0-9_-]+$/),
  title: z.string(),
  foreach: z.string().optional(),
});

const Waits = {
  chase_after: Duration.optional(),
  give_up_after: Duration.optional(),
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

export const ComputeStep = StepBase.extend({
  kind: z.literal('compute'),
  fn: z.string(),
  args: Json.default({}),
});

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
  within: Duration,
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
});
export type Play = z.infer<typeof Play>;

export const Goal = z.object({
  id: z.string().regex(/^[a-z0-9_-]+$/),
  title: z.string(),
  template: z.boolean().default(false),
  owner: z.string().optional(),
  play: z.string().optional(),
  input: Json.default({}),
  done_when: z.array(CheckSpec).default([]),
  metric: z.string().optional(),
  runs_reviewed_by_owner: z.number().int().nonnegative().default(3),
  propose_play_after: z.number().int().positive().default(3),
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
  adapter: z.discriminatedUnion('type', [
    z.object({ type: z.literal('mcp'), token: z.string().optional() }),
    z.object({ type: z.literal('http'), url: z.string() }),
    z.object({ type: z.literal('local'), name: z.string() }),
    // Claude Managed Agents: VALOR starts one session per attempt; the agent hands in with a submit_result tool.
    z.object({ type: z.literal('managed'), model: z.string().default('claude-sonnet-5-5'), agent_id: z.string().optional(), environment_id: z.string().optional(), toolset: z.boolean().default(true) }),
    z.object({ type: z.literal('inbox') }),
  ]),
  rank: z.number().default(10), // lower goes first
  limits: z.object({ concurrent: z.number().default(5) }).default({ concurrent: 5 }),
  test_setup: Json.optional(), // e.g. { mail_from: ... } — where its actions go during tests
});
export type Agent = z.infer<typeof Agent>;

export const Source = z.object({
  id: z.string(),
  connector: z.enum(['file', 'mailpit', 'http']),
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
