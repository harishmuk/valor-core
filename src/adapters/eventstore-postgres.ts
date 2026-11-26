import pg from "pg";
import { newId } from "../util/ids.js";
import { ConcurrencyError, type EventStore, type NewEvent, type VEvent } from "../ledger/events.js";

/**
 * Reference store for deployments. One insert-only table; `valor` connects with a role that has
 * INSERT and SELECT only, so history cannot be edited even by a bug.
 */
export const POSTGRES_SCHEMA = `
CREATE TABLE IF NOT EXISTS valor_events (
  seq BIGINT PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  at TIMESTAMPTZ NOT NULL,
  kind TEXT NOT NULL,
  actor TEXT NOT NULL,
  trace_id TEXT NOT NULL,
  span_id TEXT NOT NULL,
  parent_span_id TEXT,
  goal_id TEXT, task_id TEXT, run_id TEXT, play_run_id TEXT,
  data JSONB NOT NULL
);
CREATE INDEX IF NOT EXISTS valor_events_task ON valor_events (task_id);
CREATE INDEX IF NOT EXISTS valor_events_trace ON valor_events (trace_id);
CREATE OR REPLACE FUNCTION valor_events_immutable() RETURNS trigger AS $$
BEGIN RAISE EXCEPTION 'valor_events is append-only'; END; $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS valor_events_no_change ON valor_events;
CREATE TRIGGER valor_events_no_change BEFORE UPDATE OR DELETE ON valor_events
  FOR EACH ROW EXECUTE FUNCTION valor_events_immutable();
`;

export class PostgresEventStore implements EventStore {
  private pool: pg.Pool;
  constructor(connectionString: string, private now: () => Date = () => new Date()) {
    this.pool = new pg.Pool({ connectionString });
  }
  async migrate() {
    await this.pool.query(POSTGRES_SCHEMA);
  }
  async read(afterSeq = 0): Promise<VEvent[]> {
    const r = await this.pool.query("SELECT * FROM valor_events WHERE seq > $1 ORDER BY seq", [afterSeq]);
    return r.rows.map((row) => {
      const e: any = { ...row, seq: Number(row.seq), at: new Date(row.at).toISOString() };
      for (const k of ["parent_span_id", "goal_id", "task_id", "run_id", "play_run_id"]) if (e[k] == null) delete e[k];
      return e as VEvent;
    });
  }
  async lastSeq() {
    const r = await this.pool.query("SELECT COALESCE(MAX(seq),0) AS s FROM valor_events");
    return Number(r.rows[0].s);
  }
  async append(evs: NewEvent[], expected?: number) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("LOCK TABLE valor_events IN EXCLUSIVE MODE");
      const r = await client.query("SELECT COALESCE(MAX(seq),0) AS s FROM valor_events");
      const last = Number(r.rows[0].s);
      if (expected !== undefined && expected !== last) throw new ConcurrencyError(expected, last);
      const at = this.now().toISOString();
      const out: VEvent[] = [];
      for (const [i, e] of evs.entries()) {
        const ev = { ...e, seq: last + i + 1, id: newId("E"), at: e.at ?? at } as VEvent;
        await client.query(
          `INSERT INTO valor_events (seq,id,at,kind,actor,trace_id,span_id,parent_span_id,goal_id,task_id,run_id,play_run_id,data)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
          [ev.seq, ev.id, ev.at, ev.kind, ev.actor, ev.trace_id, ev.span_id, ev.parent_span_id ?? null, ev.goal_id ?? null, ev.task_id ?? null, ev.run_id ?? null, ev.play_run_id ?? null, JSON.stringify(ev.data ?? {})],
        );
        out.push(ev);
      }
      await client.query("COMMIT");
      return out;
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }
  async close() {
    await this.pool.end();
  }
}
