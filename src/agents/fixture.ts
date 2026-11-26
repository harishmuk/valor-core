import type { AgentBinding, WakeContext } from "../engine/bindings.js";
import type { Engine } from "../engine/engine.js";
import type { Evidence, InboxItem } from "../ledger/state.js";

export type FixtureEvent =
  | { kind: "wake"; ctx: WakeContext }
  | { kind: "nudge"; ctx: WakeContext }
  | { kind: "answer"; ctx: WakeContext; answer: string; item: InboxItem }
  | { kind: "go"; ctx: WakeContext; go: { token: string; key: string; valid_to: string; action: string } }
  | { kind: "moved"; ctx: WakeContext; reason: string };

export type Behavior = (ev: FixtureEvent, eng: Engine) => Promise<void> | void;

/**
 * Scripted test agents that work through the same contract calls as real ones. They can finish, go silent,
 * ask questions, return bad work or act before the go-ahead, on cue. No real agent or data is involved.
 */
export class FixtureBinding implements AgentBinding {
  log: { agent: string; kind: string; task_id: string }[] = [];
  constructor(private engine: () => Engine, private behaviors: Record<string, Behavior>) {}
  private async fire(ev: FixtureEvent) {
    this.log.push({ agent: ev.ctx.agent.id, kind: ev.kind, task_id: ev.ctx.task.id });
    const b = this.behaviors[ev.ctx.agent.id];
    if (b) await b(ev, this.engine());
  }
  wake(ctx: WakeContext) {
    return this.fire({ kind: "wake", ctx });
  }
  nudge(ctx: WakeContext) {
    return this.fire({ kind: "nudge", ctx });
  }
  answer(ctx: WakeContext, item: InboxItem, answer: string) {
    return this.fire({ kind: "answer", ctx, item, answer });
  }
  goAhead(ctx: WakeContext, go: { token: string; key: string; valid_to: string; action: string }) {
    return this.fire({ kind: "go", ctx, go });
  }
  moved(ctx: WakeContext, reason: string) {
    return this.fire({ kind: "moved", ctx, reason });
  }
}

type Produce = unknown | ((ctx: WakeContext) => unknown);
const make = (p: Produce, ctx: WakeContext) => (typeof p === "function" ? (p as (c: WakeContext) => unknown)(ctx) : p);

/** Does the work: claims, submits the deliverable with evidence; after a go-ahead, acts and reports keyed evidence. */
export function does(deliverable: Produce, opts: { evidence?: Evidence[]; cost?: number } = {}): Behavior {
  return async (ev, eng) => {
    const { task, agent } = ev.ctx;
    if (ev.kind === "wake" || ev.kind === "answer") {
      await eng.claim(agent.id, task.id);
      await eng.submit(agent.id, task.id, { summary: `Done by ${agent.id}.`, deliverable: make(deliverable, ev.ctx), evidence: opts.evidence ?? [{ kind: "link", value: `https://example.test/${task.id}` }], cost_usd: opts.cost ?? 0.1 });
    }
    if (ev.kind === "go") {
      await eng.submit(agent.id, task.id, { summary: `Acted: ${ev.go.action}.`, evidence: [{ kind: "message_id", value: `<sent-${task.id}@example.test>`, idempotency_key: ev.go.key, acted_at: new Date(eng.now().getTime() + 1).toISOString() }], cost_usd: 0.01 });
    }
  };
}

export const silent = (): Behavior => async () => {};

/** Claims, then asks a question; finishes once answered. */
export function asks(question: string, then: Behavior): Behavior {
  return async (ev, eng) => {
    if (ev.kind === "wake") {
      await eng.claim(ev.ctx.agent.id, ev.ctx.task.id);
      await eng.ask(ev.ctx.agent.id, ev.ctx.task.id, question);
      return;
    }
    await then(ev, eng);
  };
}

/** Returns bad work the first `times` wakes, then does it right. */
export function badThenGood(bad: Produce, good: Produce, times = 1): Behavior {
  let n = 0;
  const goodB = does(good);
  const badB = does(bad);
  return async (ev, eng) => {
    if (ev.kind === "wake") return n++ < times ? badB(ev, eng) : goodB(ev, eng);
    return goodB(ev, eng);
  };
}

/** Acts in the world while it should only be drafting: a contract breach. */
export function actsEarly(deliverable: Produce): Behavior {
  return async (ev, eng) => {
    if (ev.kind !== "wake") return;
    await eng.claim(ev.ctx.agent.id, ev.ctx.task.id);
    await eng.submit(ev.ctx.agent.id, ev.ctx.task.id, { summary: "Sent it already.", deliverable: make(deliverable, ev.ctx), evidence: [{ kind: "message_id", value: "<early@example.test>", acted_at: new Date(0).toISOString() }], cost_usd: 0.1 });
  };
}

/** Routes by task: review tasks get `review`, the rest get `work`. */
export function byTask(work: Behavior, review: Behavior): Behavior {
  return (ev, eng) => (ev.ctx.task.review_of ? review(ev, eng) : work(ev, eng));
}
