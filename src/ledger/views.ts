import { Action, Body, CheckResult, Entry } from './types.js';

/**
 * Current state, worked out by reading entries in order. Views are never
 * edited directly: `fold` rebuilds them from scratch, and `apply` moves them
 * forward one entry at a time. Both must always agree.
 */
export interface AttemptView {
  id: string;
  task: string;
  actor: string;
  status: 'running' | 'submitted' | 'passed' | 'failed' | 'timed_out' | 'abandoned' | 'breach';
  startedAt: string;
  lastActivityAt: string;
  submissions: Body<'attempt.submitted'>[];
  verdicts: Body<'verdict.recorded'>[];
  chases: number;
  handoff?: string;
  endReason?: string;
  endedAt?: string;
  startedSeq: number;
  /** Reported cost of this try, summed over its submissions (USD). */
  costUsd: number;
}

export interface TaskView {
  id: string;
  workspace: string;
  playrun?: string;
  goal?: string;
  step: string;
  kind: Body<'task.created'>['kind'];
  title: string;
  input: unknown;
  item?: number;
  status: 'open' | 'awaiting_approval' | 'escalated' | 'done' | 'failed' | 'cancelled';
  attempts: string[];
  createdAt: string;
  lastActivityAt: string;
  output?: unknown;
  closeReason?: string;
  pendingAction?: { action: Action; hash: string; attempt?: string; note?: string; guard?: string };
  goAhead?: { hash: string; attempt?: string; at: string };
  approvals: (Body<'approval.given'> & { by: string; seq: number; at: string })[];
  /** seq of the entry that last changed this task's status; approvals after it are still to act on. */
  statusSeq: number;
  /** seq of the last reopen; attempts before it no longer count against an actor. */
  reopenedSeq: number;
  notes: { at: string; writer: string; kind: string; note?: string }[];
  test: boolean;
}

export interface PlayRunView {
  id: string;
  workspace: string;
  goal: string;
  play: string | null;
  playVersion: number | null;
  layer?: string;
  input: Record<string, unknown>;
  status: 'running' | 'done' | 'failed' | 'cancelled';
  endReason?: string;
  /** The run that carries on this request, when this one handed it to a saved play. */
  continuedAs?: string;
  steps: Record<string, { status: 'started' | 'done' | 'failed' | 'skipped'; output?: unknown; at: string; reason?: string }>;
  outcomes: Record<string, { met: boolean; detail?: string; at: string; checks?: { name: string; pass: boolean; detail?: string }[] }>;
  startedAt: string;
  endedAt?: string;
  startedBy: string;
  trigger?: { listener: string; key: string };
  first?: string;
  /** A goal run without a play: the plan task whose approved plan it follows. */
  plan?: string;
  test: boolean;
}

export interface RecordView {
  id: string;
  type: string;
  version: number;
  data: unknown;
  task?: string;
  at: string;
  entities: { id: string; type: string; key: string }[];
}

export interface EntityView {
  id: string;
  type: string;
  key: string;
  records: string[];
}

export interface Scorecard {
  actor: string;
  attempts: number;
  passed: number;
  failed: number;
  timedOut: number;
  breaches: number;
  refusals: number;
}

export interface State {
  lastSeq: number;
  tasks: Record<string, TaskView>;
  attempts: Record<string, AttemptView>;
  playruns: Record<string, PlayRunView>;
  records: Record<string, RecordView>;
  entities: Record<string, EntityView>;
  scorecards: Record<string, Scorecard>;
  approvals: (Body<'approval.given'> & { by: string; at: string; seq: number })[];
  corrections: (Body<'correction.made'> & { by: string; at: string; seq: number })[];
  evals: (Body<'eval.scored'> & { at: string; seq: number })[];
  refusals: (Body<'write.refused'> & { at: string; seq: number })[];
  evidence: (Body<'evidence.attached'> & { at: string; writer: string })[];
}

export function emptyState(): State {
  return {
    lastSeq: 0,
    tasks: {},
    attempts: {},
    playruns: {},
    records: {},
    entities: {},
    scorecards: {},
    approvals: [],
    corrections: [],
    evals: [],
    refusals: [],
    evidence: [],
  };
}

function card(s: State, actor: string): Scorecard {
  return (s.scorecards[actor] ??= { actor, attempts: 0, passed: 0, failed: 0, timedOut: 0, breaches: 0, refusals: 0 });
}

function touch(s: State, task: string | undefined, at: string): void {
  if (task && s.tasks[task]) s.tasks[task].lastActivityAt = at;
}

/** Move the state forward by one entry. Pure apart from mutating `s`. */
export function apply(s: State, e: Entry): State {
  if (e.seq <= s.lastSeq) return s;
  s.lastSeq = e.seq;
  const at = e.at.toISOString();
  switch (e.type) {
    case 'playrun.started': {
      const b = e.body as Body<'playrun.started'>;
      s.playruns[b.playrun] = {
        id: b.playrun,
        workspace: e.workspace,
        goal: b.goal,
        play: b.play,
        playVersion: b.playVersion,
        layer: b.layer,
        input: b.input,
        status: 'running',
        steps: {},
        outcomes: {},
        startedAt: at,
        startedBy: b.startedBy,
        trigger: b.trigger,
        first: b.first,
        plan: b.plan,
        test: e.test,
      };
      break;
    }
    case 'playrun.step': {
      const b = e.body as Body<'playrun.step'>;
      const pr = s.playruns[b.playrun];
      if (pr) pr.steps[b.step] = { status: b.status, output: b.output ?? pr.steps[b.step]?.output, at, reason: b.reason };
      break;
    }
    case 'playrun.ended': {
      const b = e.body as Body<'playrun.ended'>;
      const pr = s.playruns[b.playrun];
      if (pr) {
        pr.status = b.status;
        pr.endedAt = at;
        if (b.reason) pr.endReason = b.reason;
        if (b.continued_as) pr.continuedAs = b.continued_as;
      }
      break;
    }
    case 'task.created': {
      const b = e.body as Body<'task.created'>;
      s.tasks[b.task] = {
        id: b.task,
        workspace: e.workspace,
        playrun: b.playrun,
        goal: b.goal,
        step: b.step,
        kind: b.kind,
        title: b.title,
        input: b.input,
        item: b.item,
        status: 'open',
        attempts: [],
        createdAt: at,
        lastActivityAt: at,
        approvals: [],
        notes: [],
        statusSeq: e.seq,
        reopenedSeq: 0,
        test: e.test,
      };
      break;
    }
    case 'task.progress': {
      const b = e.body as Body<'task.progress'>;
      const t = s.tasks[b.task];
      if (!t) break;
      t.notes.push({ at, writer: e.writer, kind: b.kind, note: b.note });
      t.lastActivityAt = at;
      if (b.attempt && s.attempts[b.attempt]) {
        // Only the actor's own word counts as activity: a chase from the runtime does not restart the give-up timer.
        if (e.writer === s.attempts[b.attempt].actor) s.attempts[b.attempt].lastActivityAt = at;
        if (b.kind === 'chase') s.attempts[b.attempt].chases += 1;
      }
      if (b.kind === 'awaiting_approval' && b.action && b.actionHash) {
        t.status = 'awaiting_approval';
        t.pendingAction = { action: b.action, hash: b.actionHash, attempt: b.attempt, note: b.note, guard: b.guard };
        t.statusSeq = e.seq;
      } else if (b.kind === 'go_ahead' && b.actionHash) {
        t.status = 'open';
        t.goAhead = { hash: b.actionHash, attempt: b.attempt, at };
        if (b.action && !t.pendingAction) t.pendingAction = { action: b.action, hash: b.actionHash };
        t.statusSeq = e.seq;
      } else if (b.kind === 'rejected') {
        t.status = 'open';
        t.statusSeq = e.seq;
      } else if (b.kind === 'escalated') {
        t.status = 'escalated';
        t.statusSeq = e.seq;
      } else if (b.kind === 'reopened') {
        t.status = 'open';
        t.statusSeq = e.seq;
        t.reopenedSeq = e.seq;
      }
      break;
    }
    case 'task.closed': {
      const b = e.body as Body<'task.closed'>;
      const t = s.tasks[b.task];
      if (t) {
        t.status = b.status;
        t.output = b.output;
        t.closeReason = b.reason;
        t.lastActivityAt = at;
      }
      break;
    }
    case 'attempt.started': {
      const b = e.body as Body<'attempt.started'>;
      s.attempts[b.attempt] = {
        id: b.attempt,
        task: b.task,
        actor: b.actor,
        status: 'running',
        startedAt: at,
        lastActivityAt: at,
        submissions: [],
        verdicts: [],
        chases: 0,
        handoff: b.handoff,
        startedSeq: e.seq,
        costUsd: 0,
      };
      s.tasks[b.task]?.attempts.push(b.attempt);
      touch(s, b.task, at);
      card(s, b.actor).attempts += 1;
      break;
    }
    case 'attempt.submitted': {
      const b = e.body as Body<'attempt.submitted'>;
      const a = s.attempts[b.attempt];
      if (a) {
        a.submissions.push(b);
        a.costUsd = (a.costUsd ?? 0) + (b.cost?.usd ?? 0);
        a.status = 'submitted';
        a.lastActivityAt = at;
      }
      touch(s, b.task, at);
      break;
    }
    case 'attempt.ended': {
      const b = e.body as Body<'attempt.ended'>;
      const a = s.attempts[b.attempt];
      if (a) {
        a.status = b.status;
        a.endReason = b.reason;
        a.endedAt = at;
        const c = card(s, a.actor);
        if (b.status === 'passed') c.passed += 1;
        if (b.status === 'failed') c.failed += 1;
        if (b.status === 'timed_out' || b.status === 'abandoned') c.timedOut += 1;
      }
      touch(s, b.task, at);
      break;
    }
    case 'verdict.recorded': {
      const b = e.body as Body<'verdict.recorded'>;
      const a = s.attempts[b.attempt];
      if (a) {
        a.verdicts.push(b);
        if (b.breach) card(s, a.actor).breaches += 1;
      }
      touch(s, b.task, at);
      break;
    }
    case 'approval.given': {
      const b = e.body as Body<'approval.given'>;
      s.approvals.push({ ...b, by: e.writer, at, seq: e.seq });
      if (b.task && s.tasks[b.task]) s.tasks[b.task].approvals.push({ ...b, by: e.writer, at, seq: e.seq });
      break;
    }
    case 'outcome.observed': {
      const b = e.body as Body<'outcome.observed'>;
      const pr = s.playruns[b.playrun];
      if (pr) pr.outcomes[b.outcome] = { met: b.met, detail: b.detail, at, ...(b.checks ? { checks: b.checks } : {}) };
      break;
    }
    case 'record.written': {
      const b = e.body as Body<'record.written'>;
      s.records[b.record] = { id: b.record, type: b.type, version: b.version, data: b.data, task: b.task, at, entities: b.entities ?? [] };
      for (const ent of b.entities ?? []) {
        const view = (s.entities[ent.id] ??= { id: ent.id, type: ent.type, key: ent.key, records: [] });
        if (!view.records.includes(b.record)) view.records.push(b.record);
      }
      break;
    }
    case 'correction.made':
      s.corrections.push({ ...(e.body as Body<'correction.made'>), by: e.writer, at, seq: e.seq });
      break;
    case 'eval.scored':
      s.evals.push({ ...(e.body as Body<'eval.scored'>), at, seq: e.seq });
      break;
    case 'write.refused': {
      const b = e.body as Body<'write.refused'>;
      s.refusals.push({ ...b, at, seq: e.seq });
      if (['agent', 'service', 'person'].includes(b.attemptedBy.split(':')[0])) card(s, b.attemptedBy).refusals += 1;
      break;
    }
    case 'evidence.attached': {
      const b = e.body as Body<'evidence.attached'>;
      s.evidence.push({ ...b, at, writer: e.writer });
      touch(s, b.task, at);
      break;
    }
  }
  return s;
}

export function fold(entries: Entry[]): State {
  const s = emptyState();
  for (const e of entries) apply(s, e);
  return s;
}

/** Things waiting on a person. */
export function inbox(s: State, includeTest = false) {
  return Object.values(s.tasks).filter(
    (t) => (includeTest || !t.test) && (t.status === 'awaiting_approval' || t.status === 'escalated' || (t.kind === 'inbox' && t.status === 'open')),
  );
}

export function lastVerdict(s: State, attempt: string): CheckResult[] | undefined {
  const v = s.attempts[attempt]?.verdicts.at(-1);
  return v?.checks;
}
