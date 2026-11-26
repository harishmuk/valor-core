import { cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openValor } from "../src/open.js";
import { MemoryEventStore } from "../src/adapters/eventstore-memory.js";
import { TrustingAuthenticator } from "../src/engine/auth.js";
import { FixtureBinding, type Behavior } from "../src/agents/fixture.js";
import type { Engine } from "../src/engine/engine.js";
import type { CorrectionDef } from "../src/workspace/schema.js";
import type { AgentBinding } from "../src/engine/bindings.js";
import { tick } from "../src/engine/loop.js";

export class Clock {
  t: number;
  constructor(iso = "2026-12-01T10:00:00Z") {
    this.t = new Date(iso).getTime();
  }
  now = () => new Date(this.t);
  advance(ms: number) {
    this.t += ms;
  }
}
export const MIN = 60e3;
export const HOUR = 3600e3;
export const DAY = 86400e3;

export function copyWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "valor-ws-"));
  cpSync(join(import.meta.dirname, "fixtures", "ws"), dir, { recursive: true });
  return dir;
}

export async function setup(behaviors: Record<string, Behavior> = {}, opts: { root?: string; clock?: Clock; bindings?: Record<string, AgentBinding>; store?: MemoryEventStore } = {}) {
  const root = opts.root ?? copyWorkspace();
  const clock = opts.clock ?? new Clock();
  let engRef: Engine;
  const fixture = new FixtureBinding(() => engRef, behaviors);
  const store = opts.store ?? new MemoryEventStore(clock.now);
  const { eng, transport } = await openValor(root, { store, now: clock.now, auth: new TrustingAuthenticator(), bindings: { fixture, ...(opts.bindings ?? {}) } });
  engRef = eng;
  const correct = async (id: string, verdict: CorrectionDef["verdict"], extra: Partial<CorrectionDef> = {}) => {
    const s = await eng.state();
    const { aboutFor } = await import("../src/cli/about.js");
    const c = eng.writeCorrection({ about: extra.about ?? aboutFor(s, id), verdict, author: "owner", authenticated_by: { method: "local-cli" }, surface: "cli", reach: "item", reason_tags: [], except: [], ...extra });
    await tick(eng);
    return c.id;
  };
  return { root, clock, eng, fixture, store, transport, correct, tick: () => tick(eng) };
}

export const note = (body = "This note says one plain thing clearly.") => (ctx: any) => ({ id: `N-${ctx.task.id}`, title: "A note", body });
