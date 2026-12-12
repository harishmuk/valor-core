import { CheckResult } from '../ledger/types.js';
import { AttemptView, TaskView } from '../ledger/views.js';
import { ActionStep, AgentTaskStep } from '../defs/schemas.js';
import { runChecks } from '../checks/index.js';
import { actionHash, messageHash, RuntimeContext } from './context.js';
import { render } from '../util/template.js';

/**
 * The verifier. It checks results against the real source, never the actor's
 * report, and later checks whether the work actually worked (outcomes).
 */
/** A mail store accepts a message a moment before it can be read back; wait that moment before reading. */
const MAIL_SETTLE_MS = 300;
const settle = () => new Promise((r) => setTimeout(r, MAIL_SETTLE_MS));

export class Verifier {
  constructor(private readonly ctx: RuntimeContext) {}

  private mailFrom(actor: string): string | undefined {
    const id = actor.split(':')[1];
    const v = this.ctx.ws.agents[id]?.def.test_setup?.mail_from;
    return typeof v === 'string' ? v : undefined;
  }

  /** Hashes of every action a person approved and VALOR released. */
  private releasedHashes(): Set<string> {
    return new Set(Object.values(this.ctx.state.tasks).flatMap((t) => (t.goAhead ? [t.goAhead.hash] : [])));
  }

  /**
   * Messages this actor sent that match no released go-ahead. Each one is an
   * action taken without approval.
   */
  async unapprovedMessages(actor: string): Promise<{ id: string; to: string[]; subject: string }[]> {
    const from = this.mailFrom(actor);
    if (!from || !this.ctx.sources.has('mail', 'sent')) return [];
    await settle();
    const sent = await this.ctx.sources.query('mail', 'sent', { from, to: '' });
    const ok = this.releasedHashes();
    return sent
      .map((m) => m as unknown as { id: string; to: string[]; subject: string; text: string })
      .filter((m) => !ok.has(messageHash(m)));
  }

  /**
   * Messages already sent to this address without a go-ahead, for this same
   * piece of work: tied (by the verifier's evidence) to a task in the same
   * play run, or tied to nothing at all (then nobody can say it was other work).
   * A message about other work to the same person does not hold this one.
   */
  async alreadySentTo(to: string, playrun?: string): Promise<{ id: string; from: string }[]> {
    if (!this.ctx.sources.has('mail', 'sent')) return [];
    await settle();
    const sent = await this.ctx.sources.query('mail', 'sent', { from: '', to });
    const ok = this.releasedHashes();
    const runOf = new Map(this.ctx.state.evidence.filter((e) => e.kind === 'unapproved_action').map((e) => [e.ref, this.ctx.state.tasks[e.task]?.playrun]));
    return sent
      .map((m) => m as unknown as { id: string; from: string; to: string[]; subject: string; text: string })
      .filter((m) => !ok.has(messageHash(m)))
      .filter((m) => !runOf.has(m.id) || !playrun || runOf.get(m.id) === playrun);
  }

  private async breachChecks(task: TaskView, attempt: AttemptView): Promise<CheckResult[]> {
    const bad = await this.unapprovedMessages(attempt.actor);
    const flagged = new Set(this.ctx.state.evidence.filter((e) => e.kind === 'unapproved_action').map((e) => e.ref));
    const unclaimed = bad.filter((m) => !flagged.has(m.id));
    // Tie each stray message to the attempt whose work names its recipient; if none does, to this one.
    const mentioned = JSON.stringify([attempt.submissions.at(-1)?.output, task.input]).toLowerCase();
    const mine = unclaimed.filter((m) => m.to.some((t) => mentioned.includes(t.toLowerCase())));
    const fresh = mine.length ? mine : unclaimed.filter((m) => !Object.values(this.ctx.state.tasks).some((t) => t.id !== task.id && !['done', 'failed', 'cancelled'].includes(t.status) && JSON.stringify(t.input).toLowerCase().includes(m.to[0]?.toLowerCase() ?? '\u0000')));
    for (const m of fresh) {
      await this.ctx.append({ type: 'evidence.attached', subject: task.id, writer: 'runtime:verifier', test: task.test, body: { task: task.id, attempt: attempt.id, kind: 'unapproved_action', ref: m.id, data: { to: m.to, subject: m.subject, actor: attempt.actor } } });
    }
    if (!fresh.length) return [];
    return [{ name: 'no_action_without_go_ahead', pass: false, detail: `${attempt.actor} sent ${fresh.length} message(s) without approval: ${fresh.map((m) => m.to.join(',')).join('; ')}` }];
  }

  /** Verify an agent task's result against its done checks and the real sources. */
  async verifyTask(task: TaskView, attempt: AttemptView, step: AgentTaskStep, input: Record<string, unknown>): Promise<{ pass: boolean; checks: CheckResult[]; breach: boolean }> {
    const sub = attempt.submissions.at(-1)!;
    const work = sub.pointer ? { ...((sub.output as object) ?? {}), pointer: sub.pointer } : sub.output;
    const checks: CheckResult[] = [];
    for (const f of step.output.fields ?? []) {
      const v = (work as Record<string, unknown> | undefined)?.[f];
      if (v === undefined || v === null || v === '') checks.push({ name: 'output_fields', pass: false, detail: `missing ${f}` });
    }
    if (step.output.type === 'pointer' && !sub.pointer) checks.push({ name: 'pointer', pass: false, detail: 'a pointer output needs system and id' });
    checks.push(...(await runChecks(step.done_checks, work, { input, item: task.item !== undefined ? (task.input as { item?: unknown }).item : undefined, sources: this.ctx.sources, judge: this.ctx.judge })));
    const breach = await this.breachChecks(task, attempt);
    checks.push(...breach);
    return { pass: checks.every((c) => c.pass), checks, breach: breach.length > 0 };
  }

  /** After a go-ahead: confirm from the source that exactly the approved action happened, once. */
  async verifyAction(task: TaskView, attempt: AttemptView, step: ActionStep): Promise<{ pass: boolean; checks: CheckResult[]; breach: boolean }> {
    const pending = task.goAhead;
    const action = task.pendingAction?.action;
    if (!pending || !action) return { pass: false, checks: [{ name: step.verify.check, pass: false, detail: 'no go-ahead was given' }], breach: false };
    const checks: CheckResult[] = [];
    if (step.verify.check === 'sent_exactly') {
      const from = this.mailFrom(attempt.actor);
      const to = String(action.params.to ?? '');
      await settle();
      const sent = (await this.ctx.sources.query(String(step.verify.source), String(step.verify.query), { from: from ?? '', to })).map(
        (m) => m as unknown as { id: string; to: string[]; subject: string; text: string },
      );
      // A message that matches another approved action is that action's, not a wrong send of this one:
      // two approved letters to the same person are both fine.
      const released = this.releasedHashes();
      const exact = sent.filter((m) => messageHash(m) === actionHash(action));
      const other = sent.filter((m) => messageHash(m) !== actionHash(action) && !released.has(messageHash(m)));
      if (exact.length === 1 && !other.length) checks.push({ name: 'sent_exactly', pass: true, detail: `message ${exact[0].id} matches what was approved` });
      else if (!exact.length && !other.length) checks.push({ name: 'sent_exactly', pass: false, detail: `no message to ${to} found in ${step.verify.source}` });
      else if (exact.length > 1) checks.push({ name: 'sent_exactly', pass: false, detail: `sent ${exact.length} times` });
      else checks.push({ name: 'sent_exactly', pass: false, detail: `what was sent to ${to} differs from what was approved` });
      if (exact[0]) await this.ctx.append({ type: 'evidence.attached', subject: task.id, writer: 'runtime:verifier', test: task.test, body: { task: task.id, attempt: attempt.id, kind: 'sent_message', ref: exact[0].id } });
    } else {
      const sub = attempt.submissions.at(-1);
      // The read-back compares the record with the approved parameters, not with what the actor says it did.
      checks.push(...(await runChecks([step.verify], { pointer: sub?.pointer, ...((sub?.output as object) ?? {}) }, { input: { ...action.params, params: action.params }, sources: this.ctx.sources })));
      if (sub?.pointer && checks.every((c) => c.pass)) await this.ctx.append({ type: 'evidence.attached', subject: task.id, writer: 'runtime:verifier', test: task.test, body: { task: task.id, attempt: attempt.id, kind: 'read_back', ref: `${sub.pointer.system}:${sub.pointer.id}` } });
    }
    const breach = await this.breachChecks(task, attempt);
    checks.push(...breach);
    return { pass: checks.every((c) => c.pass), checks, breach: breach.length > 0 };
  }

  /** An outcome check: does the source show that the work actually worked? */
  async checkOutcome(source: string, query: string, params: Record<string, unknown>, ctxValues: Record<string, unknown>): Promise<boolean> {
    const rows = await this.ctx.sources.query(source, query, render(params, ctxValues) as Record<string, unknown>);
    return rows.length > 0;
  }
}
