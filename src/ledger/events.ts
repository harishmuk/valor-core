/**
 * The event log is the backbone: every action is written once, in order, and never edited.
 * Ledger state, scorecards, learning signals, the inbox and traces are all computed from it.
 */
export interface VEvent<D = any> {
  seq: number;
  id: string;
  at: string;
  kind: string;
  /** "valor", "agent:<id>", "owner:<id>", "listener:<id>", "code:<play>/<step>" */
  actor: string;
  trace_id: string;
  span_id: string;
  parent_span_id?: string;
  goal_id?: string;
  task_id?: string;
  run_id?: string;
  play_run_id?: string;
  data: D;
}

export type NewEvent<D = any> = Omit<VEvent<D>, "seq" | "id" | "at"> & { at?: string };

export class ConcurrencyError extends Error {
  constructor(public expected: number, public actual: number) {
    super(`event log moved: expected last seq ${expected}, found ${actual}`);
  }
}

/** Port: where events are kept. Adapters: file (JSONL), Postgres, in-memory. */
export interface EventStore {
  read(afterSeq?: number): Promise<VEvent[]>;
  /**
   * Appends atomically. With `expectedLastSeq`, refuses if anything was appended since,
   * which makes claims and go-aheads atomic across concurrent writers.
   */
  append(events: NewEvent[], expectedLastSeq?: number): Promise<VEvent[]>;
  lastSeq(): Promise<number>;
  close?(): Promise<void>;
}
