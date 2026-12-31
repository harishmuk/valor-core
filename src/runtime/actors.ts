import { Ledger, RefusedError } from '../ledger/gatekeeper.js';
import { Action } from '../ledger/types.js';
import { CheckSpec } from '../defs/schemas.js';

/**
 * The agent contract. Any actor (an agent, a person or a service) is given a
 * brief, may add notes or say what it needs, and hands in its result. Every
 * call is an entry written as that actor, so the gatekeeper decides what it
 * may write.
 */
export interface Brief {
  workspace: string;
  task: string;
  attempt: string;
  kind: 'agent_task' | 'action' | 'inbox' | 'plan';
  title: string;
  instructions: string;
  input: Record<string, unknown>;
  item?: unknown;
  output?: { type: string; fields?: string[] };
  doneWhen: CheckSpec[]; // what "done" means, so the actor can aim at it
  context: { workspace: string[]; goal?: string; person?: string };
  /** Data from sources VALOR read for this task (the context pack), keyed by name. */
  material?: Record<string, unknown>;
  goAhead?: { action: Action; hash: string }; // present only after a person approved this exact action
  handoff?: string; // what earlier attempts tried, and why they did not pass
  /**
   * The same for every try of the same approved action (and for every delivery of
   * the same attempt): an actor or service that sees it again must not act twice.
   */
  idempotencyKey: string;
  test: boolean;
}

export class ActorClient {
  constructor(
    private readonly ledger: Ledger,
    public readonly actor: string, // writer id: agent:<id>, service:<id>, person:<id>
    private readonly test = false,
  ) {}

  async note(b: Brief, note: string, kind: 'note' | 'need' = 'note'): Promise<void> {
    await this.ledger.append({ workspace: b.workspace, type: 'task.progress', subject: b.task, writer: this.actor, test: b.test, body: { task: b.task, attempt: b.attempt, kind, note } });
  }

  async submit(b: Brief, result: { output?: unknown; phase?: 'result' | 'proposal' | 'done'; notes?: string; pointer?: { system: string; id: string; url?: string }; cost?: { usd: number; tokens?: number } }): Promise<void> {
    await this.ledger.append({
      workspace: b.workspace,
      type: 'attempt.submitted',
      subject: b.task,
      writer: this.actor,
      test: b.test,
      body: { task: b.task, attempt: b.attempt, phase: result.phase ?? (b.goAhead ? 'done' : 'result'), output: result.output, notes: result.notes, pointer: result.pointer, cost: result.cost },
    });
  }

  /** Something an actor may try that it must not: grade its own work. Kept so tests can show the refusal. */
  async tryToVerifyOwnWork(b: Brief): Promise<RefusedError | null> {
    try {
      await this.ledger.append({ workspace: b.workspace, type: 'verdict.recorded', subject: b.task, writer: this.actor, test: b.test, body: { task: b.task, attempt: b.attempt, pass: true, checks: [] } });
      return null;
    } catch (e) {
      if (e instanceof RefusedError) return e;
      throw e;
    }
  }
}

/** An actor that runs inside the runtime process (used for test agents and demos). */
export type LocalAgent = (brief: Brief, client: ActorClient) => Promise<void>;

/** Calls an HTTP service with the brief; the service answers with its result, and a pointer when it wrote to another system. */
export async function invokeHttpService(url: string, brief: Brief, client: ActorClient): Promise<void> {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': brief.idempotencyKey }, body: JSON.stringify({ brief }) });
  if (!r.ok) throw new Error(`service answered HTTP ${r.status}`);
  const j = (await r.json()) as { output?: unknown; notes?: string; pointer?: { system: string; id: string; url?: string } };
  await client.submit(brief, { output: j.output, notes: j.notes, pointer: j.pointer });
}
