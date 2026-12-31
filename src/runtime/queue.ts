import type pg from 'pg';

export interface Claimed {
  subject: string;
  bump: number;
}

/**
 * The runtime's work queue: which runs and tasks need attention, and when.
 * Entries make a subject due now (see the gatekeeper); after working on it a
 * worker sets when it next needs a look, or removes it once it is closed.
 * Several workers share it: each claims due subjects with SKIP LOCKED and a
 * lease, so a subject is worked by one worker at a time, and a worker that dies
 * only delays its subjects until the lease runs out.
 */
export class WorkQueue {
  constructor(
    private readonly pool: pg.Pool,
    private readonly workspace: string,
    readonly worker: string,
  ) {}

  /** Add subjects that should be on the queue (at start-up), leaving ones already there alone. */
  async ensure(subjects: string[]): Promise<void> {
    if (!subjects.length) return;
    await this.pool.query(
      `INSERT INTO work_queue (workspace, subject, due_at)
       SELECT $1, s, '-infinity' FROM unnest($2::text[]) AS s
       ON CONFLICT (workspace, subject) DO NOTHING`,
      [this.workspace, subjects],
    );
  }

  /** Claim up to `limit` subjects due by `dueBy` (default: now) and not leased by another worker at `now`. */
  async claim(now: Date, limit: number, leaseMs: number, dueBy: Date = now): Promise<Claimed[]> {
    const r = await this.pool.query(
      `UPDATE work_queue q SET claimed_by = $2, claimed_until = $3
       FROM (
         SELECT subject FROM work_queue
         WHERE workspace = $1 AND due_at <= $6 AND (claimed_until IS NULL OR claimed_until < $4)
         ORDER BY due_at
         LIMIT $5
         FOR UPDATE SKIP LOCKED
       ) due
       WHERE q.workspace = $1 AND q.subject = due.subject
       RETURNING q.subject, q.bump`,
      [this.workspace, this.worker, new Date(now.getTime() + leaseMs), now, limit, dueBy],
    );
    return r.rows.map((row) => ({ subject: String(row.subject), bump: Number(row.bump) }));
  }

  /**
   * Hand a subject back. `next` is when it needs another look; null means it is
   * closed and leaves the queue. If an entry woke it while it was being worked
   * on (its bump moved), it stays due now.
   */
  async release(c: Claimed, next: Date | null): Promise<void> {
    if (next === null) {
      const r = await this.pool.query(`DELETE FROM work_queue WHERE workspace = $1 AND subject = $2 AND bump = $3`, [this.workspace, c.subject, c.bump]);
      if (r.rowCount) return;
    }
    await this.pool.query(
      `UPDATE work_queue SET claimed_by = NULL, claimed_until = NULL,
         due_at = CASE WHEN bump = $3 AND $4::timestamptz IS NOT NULL THEN $4::timestamptz ELSE due_at END
       WHERE workspace = $1 AND subject = $2 AND claimed_by = $5`,
      [this.workspace, c.subject, c.bump, next, this.worker],
    );
  }

  /** How many subjects are due now (for status and tests). */
  async dueCount(now: Date): Promise<number> {
    const r = await this.pool.query(`SELECT count(*)::int AS n FROM work_queue WHERE workspace = $1 AND due_at <= $2`, [this.workspace, now]);
    return Number(r.rows[0].n);
  }
}
