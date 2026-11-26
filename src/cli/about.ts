import type { LedgerState } from "../ledger/state.js";
import type { CorrectionDef } from "../workspace/schema.js";

/** Works out what an id names, so `valor approve <id>` takes any id the inbox shows. */
export function aboutFor(s: LedgerState, id: string): CorrectionDef["about"] {
  if (s.tasks.has(id)) return { kind: "task", id };
  if (s.runs.has(id)) return { kind: "run", id };
  if (s.inbox.has(id) || [...s.inbox.values()].some((i) => i.batch_key === id)) return { kind: "inbox", id };
  if (s.playRuns.has(id)) return { kind: "playrun", id };
  if (s.corrections.has(id)) return { kind: "correction", id };
  if (s.records.has(id)) return { kind: "record", id };
  throw new Error(`unknown id ${id}`);
}
