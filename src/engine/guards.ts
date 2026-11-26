import { pathToFileURL } from "node:url";
import { join } from "node:path";
import type { Guard, Workspace } from "../workspace/load.js";

export interface GuardContext {
  action: string;
  idempotency_key: string;
  task: { id: string; goal_id: string; play_id?: string; inputs: Record<string, unknown> };
  goal_labels: string[];
  deliverable: unknown;
  /** read-only lists kept in the ledger, such as a suppression list fed by a listener */
  list(name: string): ReadonlySet<string>;
  /** go-aheads already issued today for this play, for send caps */
  issued_today: number;
}
export type GuardResult = { ok: true } | { ok: false; reason: string; guard: string; on_trip: Guard["front"]["on_trip"] };

export function applicableGuards(ws: Workspace, playId: string | undefined, labels: string[], playGuards: string[]): Guard[] {
  const out: Guard[] = [];
  for (const g of ws.guards.values()) {
    const a = g.front.applies_to;
    const scoped = (a.labels?.length ?? 0) > 0 || (a.plays?.length ?? 0) > 0;
    const hit = !scoped || (a.labels ?? []).some((l) => labels.includes(l)) || (playId !== undefined && (a.plays ?? []).includes(playId));
    if (hit || playGuards.includes(g.id)) out.push(g);
  }
  return out;
}

/** Every go-ahead passes every applicable guard just before it is sent, whatever play or goal it came from. */
export async function runGuards(guards: Guard[], ctx: GuardContext): Promise<GuardResult> {
  for (const g of guards) {
    const mod = await import(pathToFileURL(join(g.dir, "guard.mjs")).href);
    let r: unknown;
    try {
      r = await mod.default(ctx);
    } catch (err: any) {
      return { ok: false, guard: g.id, on_trip: "block", reason: `guard threw: ${err.message}` };
    }
    const ok = typeof r === "boolean" ? r : Boolean((r as any)?.ok);
    if (!ok) return { ok: false, guard: g.id, on_trip: g.front.on_trip, reason: (r as any)?.reason ?? `guard ${g.id} tripped` };
  }
  return { ok: true };
}
