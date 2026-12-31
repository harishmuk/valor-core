import pg from 'pg';
import { bodySchemas, ENTRY_TYPES, Entry, EntryType, NewEntry, writerKind } from './types.js';
import { Clock } from '../util/clock.js';

/** What the gatekeeper needs to know about people: whether one may do something. */
export interface Authz {
  /** permission: approve:<guard>, approve:plans, approve:definitions, approve:escalations, review, correct */
  personMay(workspace: string, person: string, permission: string): boolean;
}

export class RefusedError extends Error {
  constructor(public readonly reason: string, public readonly entry: NewEntry) {
    super(`Refused ${entry.type} by ${entry.writer}: ${reason}`);
  }
}

/**
 * Another writer got there first: the history for this subject moved on since
 * the writer last read it. Not a refusal (nothing is recorded): re-read and retry.
 */
export class ConflictError extends Error {
  constructor(public readonly reason: string, public readonly entry: NewEntry) {
    super(`Conflict on ${entry.type} for ${entry.subject}: ${reason}`);
  }
}

const RUNTIME_WRITERS: Partial<Record<EntryType, string[]>> = {
  'playrun.started': ['runtime:loop', 'runtime:listeners', 'runtime:evals', 'runtime:intake'],
  'playrun.step': ['runtime:loop'],
  'playrun.ended': ['runtime:loop'],
  'task.created': ['runtime:loop'],
  'task.progress': ['runtime:loop'],
  'task.closed': ['runtime:loop'],
  'attempt.started': ['runtime:loop'],
  'attempt.ended': ['runtime:loop'],
  'evidence.attached': ['runtime:verifier'],
  'verdict.recorded': ['runtime:verifier'],
  'outcome.observed': ['runtime:verifier'],
  'record.written': ['runtime:records'],
  'eval.scored': ['runtime:evals'],
  'write.refused': ['gatekeeper'],
};

function approvalPermission(body: { target: string; guard?: string }): string {
  switch (body.target) {
    case 'action':
      return `approve:${body.guard ?? '*'}`;
    case 'plan':
      return 'approve:plans';
    case 'escalation':
      return 'approve:escalations';
    default:
      return 'approve:definitions';
  }
}

/**
 * The ledger: the only way to write history. Every write is checked for shape
 * and for whether this writer may write it, then appended, in one transaction.
 * A refused write is itself recorded (as write.refused), so an actor that
 * tries to grade its own work shows up in the history.
 */
export class Ledger {
  constructor(
    public readonly pool: pg.Pool,
    private readonly authz: Authz,
    public readonly clock: Clock = new Clock(),
  ) {}

  async append<T extends EntryType>(e: NewEntry<T>): Promise<Entry<T>> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await this.serialize(client, e.workspace);
      const reason = await this.check(client, e);
      if (reason) {
        await client.query('ROLLBACK');
        await this.recordRefusal(e, reason);
        throw new RefusedError(reason, e);
      }
      const conflict = await this.conflict(client, e);
      if (conflict) {
        await client.query('ROLLBACK');
        throw new ConflictError(conflict, e);
      }
      const entry = await this.insert(client, e);
      await client.query('COMMIT');
      return entry as Entry<T>;
    } catch (err) {
      if (!(err instanceof RefusedError) && !(err instanceof ConflictError)) await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  private async insert(client: pg.PoolClient, e: NewEntry): Promise<Entry> {
    const at = this.clock.now();
    const res = await client.query(
      `INSERT INTO entries (at, workspace, type, subject, writer, test, body)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING seq`,
      [at, e.workspace, e.type, e.subject, e.writer, e.test ?? false, JSON.stringify(e.body)],
    );
    const seq = Number(res.rows[0].seq);
    await this.wake(client, e);
    await client.query(`SELECT pg_notify('valor_entries', $1)`, [`${e.workspace}:${seq}`]);
    return { seq, at, workspace: e.workspace, type: e.type, subject: e.subject, writer: e.writer, test: e.test ?? false, body: e.body };
  }

  /**
   * An entry about a run or a task makes it (and the run a task belongs to) due now
   * for the runtime, in the same transaction, so no event is ever missed.
   */
  private async wake(client: pg.PoolClient, e: NewEntry): Promise<void> {
    const b = e.body as { playrun?: unknown; task?: unknown };
    const subjects = [...new Set([e.subject, b.playrun, b.task].filter((x): x is string => typeof x === 'string' && /^(run|task)_/.test(x)))];
    if (!subjects.length) return;
    // A task's entries also wake the run it belongs to.
    const tasks = subjects.filter((x) => x.startsWith('task_'));
    if (tasks.length) {
      const r = await client.query(
        `SELECT DISTINCT body->>'playrun' AS run FROM entries WHERE workspace=$1 AND subject = ANY($2::text[]) AND type='task.created' AND body->>'playrun' IS NOT NULL`,
        [e.workspace, tasks],
      );
      for (const row of r.rows) if (!subjects.includes(row.run)) subjects.push(row.run);
    }
    await client.query(
      `INSERT INTO work_queue (workspace, subject, due_at)
       SELECT $1, s, '-infinity' FROM unnest($2::text[]) AS s
       ON CONFLICT (workspace, subject) DO UPDATE SET due_at = '-infinity', bump = work_queue.bump + 1`,
      [e.workspace, subjects],
    );
  }

  /**
   * Coordination between writers that run side by side (several runtime workers):
   * a write made on stale history for its subject, or a second run started for
   * the same listener item. Serialized per key with transaction-scoped locks.
   */
  private async conflict(client: pg.PoolClient, e: NewEntry): Promise<string | null> {
    if (e.expect !== undefined) {
      const r = await client.query('SELECT max(seq) AS seq FROM entries WHERE workspace=$1 AND subject=$2', [e.workspace, e.subject]);
      const last = r.rows[0]?.seq == null ? 0 : Number(r.rows[0].seq);
      if (last > e.expect) return `history for ${e.subject} moved on (entry ${last} is newer than ${e.expect})`;
    }
    const trigger = e.type === 'playrun.started' ? (e.body as { trigger?: { listener: string; key: string } }).trigger : undefined;
    if (trigger) {
      const r = await client.query(
        `SELECT 1 FROM entries WHERE workspace=$1 AND type='playrun.started' AND body->'trigger'->>'listener'=$2 AND body->'trigger'->>'key'=$3 LIMIT 1`,
        [e.workspace, trigger.listener, trigger.key],
      );
      if (r.rowCount) return `listener ${trigger.listener} already started a run for ${trigger.key}`;
    }
    return null;
  }

  /**
   * Writes to one workspace go one at a time, so entries commit in seq order and a
   * reader that reads "everything after seq N" never skips one that committed late.
   */
  private async serialize(client: pg.PoolClient, workspace: string): Promise<void> {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`valor-ws:${workspace}`]);
  }

  private async recordRefusal(e: NewEntry, reason: string): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await this.serialize(client, e.workspace);
      await this.insert(client, {
        workspace: e.workspace,
        type: 'write.refused',
        subject: e.subject,
        writer: 'gatekeeper',
        test: e.test,
        body: { attemptedType: String(e.type), attemptedBy: e.writer, subject: e.subject, reason },
      });
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  private async attemptActor(client: pg.PoolClient, workspace: string, attempt: string | undefined): Promise<string | null> {
    if (!attempt) return null;
    const r = await client.query(
      `SELECT body->>'actor' AS actor FROM entries WHERE workspace=$1 AND type='attempt.started' AND body->>'attempt'=$2 LIMIT 1`,
      [workspace, attempt],
    );
    return r.rows[0]?.actor ?? null;
  }

  /** Returns a reason when the write is not allowed, or null. */
  private async check(client: pg.PoolClient, e: NewEntry): Promise<string | null> {
    if (!ENTRY_TYPES.includes(e.type)) return `unknown entry type ${String(e.type)}`;
    if (e.type === 'write.refused') return 'only the gatekeeper records refusals';
    const parsed = bodySchemas[e.type].safeParse(e.body);
    if (!parsed.success) return `wrong shape: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`;
    (e as { body: unknown }).body = parsed.data;
    const body = parsed.data as Record<string, unknown>;
    const w = e.writer;
    const kind = writerKind(w);
    const runtimeOk = RUNTIME_WRITERS[e.type]?.includes(w) ?? false;
    const attempt = body.attempt as string | undefined;

    switch (e.type) {
      case 'attempt.submitted': {
        const actor = await this.attemptActor(client, e.workspace, attempt);
        if (!actor) return 'no such attempt';
        return actor === w ? null : `only the attempt's actor (${actor}) may submit for it`;
      }
      case 'task.progress': {
        if (runtimeOk) return null;
        const actor = await this.attemptActor(client, e.workspace, attempt);
        if (actor && actor === w && ['note', 'need'].includes(String(body.kind))) return null;
        return 'actors may only add notes or needs to their own attempt';
      }
      case 'evidence.attached': {
        if (runtimeOk) return null;
        const actor = await this.attemptActor(client, e.workspace, attempt);
        return actor && actor === w ? null : 'only the verifier or the attempt\'s actor may attach evidence';
      }
      case 'approval.given': {
        if (kind !== 'person') return 'only a person may give an approval';
        const actor = await this.attemptActor(client, e.workspace, attempt);
        if (actor && actor === w) return 'an actor may not approve its own work';
        const perm = approvalPermission(body as { target: string; guard?: string });
        return this.authz.personMay(e.workspace, w.slice('person:'.length), perm) ? null : `person lacks permission ${perm}`;
      }
      case 'verdict.recorded': {
        const actor = await this.attemptActor(client, e.workspace, attempt);
        if (actor && actor === w) return 'an actor may not record a verdict on its own attempt';
        if (runtimeOk) return null;
        if (kind === 'person' && this.authz.personMay(e.workspace, w.slice(7), 'review')) return null;
        return 'only the verifier or a reviewer may record a verdict';
      }
      case 'correction.made':
        return kind === 'person' && this.authz.personMay(e.workspace, w.slice(7), 'correct')
          ? null
          : 'only a person with the correct permission may record a correction';
      case 'playrun.started':
        if (runtimeOk) return null;
        return kind === 'person' && this.authz.personMay(e.workspace, w.slice(7), 'start') ? null : 'not allowed to start play runs';
      default:
        return runtimeOk ? null : `${w} may not write ${e.type}`;
    }
  }

  async read(workspace: string, opts: { sinceSeq?: number; subject?: string; includeTest?: boolean; limit?: number } = {}): Promise<Entry[]> {
    const where = ['workspace = $1'];
    const args: unknown[] = [workspace];
    if (opts.sinceSeq !== undefined) {
      args.push(opts.sinceSeq);
      where.push(`seq > $${args.length}`);
    }
    if (opts.subject) {
      args.push(opts.subject);
      where.push(`subject = $${args.length}`);
    }
    if (!opts.includeTest) where.push('test = false');
    const limit = opts.limit ? `LIMIT ${Number(opts.limit)}` : '';
    const r = await this.pool.query(`SELECT * FROM entries WHERE ${where.join(' AND ')} ORDER BY seq ${limit}`, args);
    return r.rows.map(rowToEntry);
  }

  async readAll(workspace: string, includeTest = true): Promise<Entry[]> {
    return this.read(workspace, { includeTest });
  }

  /** Calls back on every new entry (Postgres LISTEN/NOTIFY). Returns a stop function. */
  async listen(onEntry: (workspace: string, seq: number) => void): Promise<() => Promise<void>> {
    const client = await this.pool.connect();
    await client.query('LISTEN valor_entries');
    const handler = (msg: pg.Notification) => {
      const [ws, seq] = String(msg.payload).split(':');
      onEntry(ws, Number(seq));
    };
    client.on('notification', handler);
    return async () => {
      client.off('notification', handler);
      await client.query('UNLISTEN valor_entries').catch(() => {});
      client.release();
    };
  }
}

export function rowToEntry(r: Record<string, unknown>): Entry {
  return {
    seq: Number(r.seq),
    at: new Date(r.at as string),
    workspace: r.workspace as string,
    type: r.type as EntryType,
    subject: r.subject as string,
    writer: r.writer as string,
    test: Boolean(r.test),
    body: r.body as never,
  };
}
