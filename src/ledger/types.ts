import { z } from 'zod';

/**
 * Entry types: "what actually happened". Each type has a body schema; the
 * gatekeeper rejects any entry whose body does not match.
 */
const Json = z.record(z.string(), z.unknown());

export const ActionSchema = z.object({
  kind: z.string(), // e.g. message.send, money.out, publish, delete
  params: Json,
});
export type Action = z.infer<typeof ActionSchema>;

export const CheckResultSchema = z.object({
  name: z.string(),
  pass: z.boolean(),
  detail: z.string().optional(),
});
export type CheckResult = z.infer<typeof CheckResultSchema>;

export const bodySchemas = {
  'playrun.started': z.object({
    playrun: z.string(),
    goal: z.string(),
    play: z.string().nullable(), // null when a goal runs without a play
    playVersion: z.number().nullable(),
    layer: z.string().optional(),
    input: Json,
    startedBy: z.string(),
    /** When a listener started the run: which listener, and the item's dedupe key. */
    trigger: z.object({ listener: z.string(), key: z.string() }).optional(),
    /** An actor to try first on the steps it handles (after that, the usual ranking applies). */
    first: z.string().optional(),
    /** A goal run without a play: the plan task whose approved plan it follows. */
    plan: z.string().optional(),
  }),
  'playrun.step': z.object({
    playrun: z.string(),
    step: z.string(),
    status: z.enum(['started', 'done', 'failed', 'skipped']),
    output: z.unknown().optional(),
    reason: z.string().optional(),
  }),
  'playrun.ended': z.object({
    playrun: z.string(),
    status: z.enum(['done', 'failed', 'cancelled']),
    reason: z.string().optional(),
    /** The run that carries on this request (a saved play its plan chose). */
    continued_as: z.string().optional(),
  }),
  'task.created': z.object({
    task: z.string(),
    playrun: z.string().optional(),
    goal: z.string().optional(),
    step: z.string(),
    kind: z.enum(['agent_task', 'action', 'inbox', 'plan']),
    title: z.string(),
    input: z.unknown(),
    item: z.number().optional(),
  }),
  'task.progress': z.object({
    task: z.string(),
    kind: z.enum(['note', 'need', 'chase', 'awaiting_approval', 'go_ahead', 'escalated', 'handoff', 'rejected', 'reopened']),
    attempt: z.string().optional(),
    guard: z.string().optional(),
    note: z.string().optional(),
    action: ActionSchema.optional(),
    actionHash: z.string().optional(),
  }),
  'task.closed': z.object({
    task: z.string(),
    status: z.enum(['done', 'failed', 'cancelled']),
    output: z.unknown().optional(),
    reason: z.string().optional(),
  }),
  'attempt.started': z.object({
    task: z.string(),
    attempt: z.string(),
    actor: z.string(), // writer id of the actor, e.g. agent:researcher-a
    handoff: z.string().optional(),
  }),
  'attempt.submitted': z.object({
    task: z.string(),
    attempt: z.string(),
    phase: z.enum(['result', 'proposal', 'done']),
    output: z.unknown().optional(),
    action: ActionSchema.optional(),
    pointer: z.object({ system: z.string(), id: z.string(), url: z.string().optional() }).optional(),
    notes: z.string().optional(),
    /** What the work cost the actor, as it reports it (model tokens, paid services). */
    cost: z.object({ usd: z.number().nonnegative(), tokens: z.number().int().nonnegative().optional() }).optional(),
  }),
  'attempt.ended': z.object({
    task: z.string(),
    attempt: z.string(),
    status: z.enum(['passed', 'failed', 'timed_out', 'abandoned', 'breach']),
    reason: z.string().optional(),
  }),
  'evidence.attached': z.object({
    task: z.string(),
    attempt: z.string().optional(),
    kind: z.string(),
    ref: z.string(),
    data: z.unknown().optional(),
  }),
  'approval.given': z.object({
    target: z.enum(['action', 'plan', 'definition_change', 'proposed_change', 'escalation']),
    task: z.string().optional(),
    attempt: z.string().optional(),
    actionHash: z.string().optional(),
    change: z.string().optional(), // id of a definition change
    decision: z.enum(['approve', 'reject']),
    guard: z.string().optional(),
    note: z.string().optional(),
  }),
  'verdict.recorded': z.object({
    task: z.string(),
    attempt: z.string(),
    pass: z.boolean(),
    checks: z.array(CheckResultSchema),
    breach: z.boolean().optional(),
  }),
  'outcome.observed': z.object({
    playrun: z.string(),
    outcome: z.string(),
    met: z.boolean(),
    detail: z.string().optional(),
    /** The checks behind it, when there were several (for a person reviewing the work). */
    checks: z.array(z.object({ name: z.string(), pass: z.boolean(), detail: z.string().optional() })).optional(),
  }),
  'record.written': z.object({
    record: z.string(),
    type: z.string(),
    version: z.number(),
    data: z.unknown(),
    task: z.string().optional(),
    entities: z.array(z.object({ id: z.string(), type: z.string(), key: z.string() })).optional(),
  }),
  'correction.made': z.object({
    task: z.string().optional(),
    record: z.string().optional(),
    verdict: z.enum(['approve', 'rework', 'reject', 'note']),
    reasonTags: z.array(z.string()).default([]),
    note: z.string().optional(),
    before: z.unknown().optional(),
    after: z.unknown().optional(),
    reach: z.enum(['item', 'play', 'person']).default('item'),
  }),
  'eval.scored': z.object({
    play: z.string(),
    version: z.string(), // play version or a candidate id
    case: z.string(),
    actor: z.string(),
    score: z.number(),
    detail: z.string().optional(),
  }),
  'write.refused': z.object({
    attemptedType: z.string(),
    attemptedBy: z.string(),
    subject: z.string(),
    reason: z.string(),
  }),
} as const;

export type EntryType = keyof typeof bodySchemas;
export const ENTRY_TYPES = Object.keys(bodySchemas) as EntryType[];
export type Body<T extends EntryType> = z.infer<(typeof bodySchemas)[T]>;

export interface Entry<T extends EntryType = EntryType> {
  seq: number;
  at: Date;
  workspace: string;
  type: T;
  subject: string;
  writer: string;
  test: boolean;
  body: Body<T>;
}

export interface NewEntry<T extends EntryType = EntryType> {
  workspace: string;
  type: T;
  subject: string;
  writer: string;
  test?: boolean;
  body: Body<T>;
  /**
   * Optional concurrency guard: the writer decided on history up to this seq.
   * If any entry for the same subject was written after it (by someone else),
   * the write is refused with a ConflictError and nothing is recorded.
   */
  expect?: number;
}

/** Writer ids: runtime:<part>, agent:<id>, service:<id>, person:<id>, gatekeeper. */
export function writerKind(writer: string): string {
  return writer.split(':')[0];
}
export function isActor(writer: string): boolean {
  return ['agent', 'service', 'person'].includes(writerKind(writer));
}
