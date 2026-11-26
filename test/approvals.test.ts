import { describe, expect, it } from "vitest";
import { does } from "../src/agents/fixture.js";
import { startPlayRun } from "../src/engine/plays.js";
import { inbox } from "../src/engine/queries.js";
import { DAY, HOUR, setup } from "./helpers.js";

const message = (ctx: any) => ({ id: `M-${ctx.task.id}`, to: ctx.task.inputs.recipient, body: "Hello, one short question." });
const send = (eng: any, recipient = "dana@example.test", extra: Record<string, unknown> = {}) =>
  startPlayRun(eng, { play: "send-message", goal: "sample", inputs: { recipient, account: "box-1", tz: "America/New_York", ...extra } });

describe("draft, approve, then go", () => {
  it("drafts, waits for the owner, releases the go-ahead in a pacing slot, and confirms the action", async () => {
    // Tuesday 2026-12-01 10:00 UTC = 05:00 New York: before the 09:00 window
    const { eng, tick, clock, correct, fixture } = await setup({ alpha: does(message) });
    await send(eng);
    await tick();
    let s = await eng.state();
    const t = [...s.tasks.values()][0];
    expect(t.status).toBe("awaiting_approval");
    const item = inbox(s, eng.ws, eng.now()).find((i) => i.kind === "approval")!;
    expect(item.ask).toContain("send message to dana@example.test");
    await correct(item.id, "approve");
    s = await eng.state();
    const run = s.runs.get(s.tasks.get(t.id)!.current_run!)!;
    expect(run.goahead!.valid_from).toBe("2026-12-01T14:00:00.000Z");
    expect(fixture.log.some((l) => l.kind === "go")).toBe(false);
    clock.advance(4 * HOUR);
    await tick();
    s = await eng.state();
    expect(fixture.log.some((l) => l.kind === "go")).toBe(true);
    const done = s.tasks.get(t.id)!;
    expect(done.status).toBe("done");
    expect(done.record?.type).toBe("message");
    expect(done.final!.evidence[0].idempotency_key).toBe("msg-dana@example.test");
  });

  it("only the goal owner's authenticated verdict counts", async () => {
    const { eng, tick, correct } = await setup({ alpha: does(message) });
    await send(eng);
    await tick();
    const s0 = await eng.state();
    const item = inbox(s0, eng.ws, eng.now()).find((i) => i.kind === "approval")!;
    // someone-else is an owner of a different goal, not this one
    const c1 = await correct(item.id, "approve", { author: "someone-else" } as any);
    // an agent is not an owner at all
    const c2 = await correct(item.id, "approve", { author: "alpha" } as any);
    // unauthenticated
    const c3 = await correct(item.id, "approve", { authenticated_by: { method: "none" } } as any);
    const s = await eng.state();
    expect(s.corrections.get(c1)!.valid).toBe(false);
    expect(s.corrections.get(c1)!.reason).toContain("not the owner");
    expect(s.corrections.get(c2)!.valid).toBe(false);
    expect(s.corrections.get(c3)!.valid).toBe(false);
    expect([...s.tasks.values()][0].status).toBe("awaiting_approval");
  });

  it("guards block a go-ahead for a suppressed recipient, fed by a code-only listener", async () => {
    const { eng, tick, correct, clock } = await setup({ alpha: does(message) });
    await eng.ingestEvent("inbox", { message_id: "m-1", from: "dana@example.test", subject: "unsubscribe me" });
    expect((await eng.state()).lists.get("suppression")!.has("dana@example.test")).toBe(true);
    await send(eng);
    await tick();
    const item = inbox(await eng.state(), eng.ws, eng.now()).find((i) => i.kind === "approval")!;
    await correct(item.id, "approve");
    clock.advance(4 * HOUR);
    await tick();
    const s = await eng.state();
    expect([...s.tasks.values()][0].status).toBe("blocked");
    expect(s.events.some((e) => e.kind === "goahead.blocked" && e.data.guard === "suppression")).toBe(true);
  });

  it("pacing: a daily cap per account spreads go-aheads across days", async () => {
    const { eng, tick, correct, clock } = await setup({ alpha: does(message) });
    for (const r of ["a@x.test", "b@x.test", "c@x.test"]) await send(eng, r);
    await tick();
    for (const i of inbox(await eng.state(), eng.ws, eng.now())) if (i.kind === "approval") await correct(i.id, "approve");
    for (const i of inbox(await eng.state(), eng.ws, eng.now())) if (i.kind === "batch") await correct(i.id, "approve");
    const s = await eng.state();
    const froms = [...s.runs.values()].map((r) => r.goahead?.valid_from).filter(Boolean).sort();
    expect(froms).toEqual(["2026-12-01T14:00:00.000Z", "2026-12-01T14:00:00.000Z", "2026-12-02T14:00:00.000Z"]);
    clock.advance(5 * HOUR);
    await tick();
    expect([...(await eng.state()).tasks.values()].filter((t) => t.status === "done").length).toBe(2);
    clock.advance(DAY);
    await tick();
    expect([...(await eng.state()).tasks.values()].map((t) => t.status)).toEqual(["done", "done", "done"]);
  });

  it("a missed slot is rescheduled, still under the cap", async () => {
    const { eng, tick, correct, clock } = await setup({ alpha: does(message) });
    await send(eng, "a@x.test");
    await tick();
    for (const i of inbox(await eng.state(), eng.ws, eng.now())) await correct(i.id, "approve");
    clock.advance(DAY + 5 * HOUR); // VALOR was down through the whole first window
    await tick();
    const s = await eng.state();
    expect(s.events.some((e) => e.kind === "goahead.expired")).toBe(true);
    expect([...s.tasks.values()][0].status).toBe("done");
  });

  it("standing approval: drafts inside its limits need no separate approval; withdrawal stops it", async () => {
    const { eng, tick, correct, clock } = await setup({ alpha: does(message) });
    const sa = await correct("", "approve", { about: { kind: "play", id: "send-message" }, reach: "standing", covers: { play: "send-message", step: "draft", standing_id: "follow-ups", limits: { per_day: 1 } } } as any);
    await send(eng, "a@x.test");
    await send(eng, "b@x.test");
    await tick();
    let s = await eng.state();
    const ts = [...s.tasks.values()];
    expect(ts.filter((t) => t.approved_by?.standing_id === "follow-ups").length).toBe(1);
    expect(inbox(s, eng.ws, eng.now()).filter((i) => i.kind === "approval").length).toBe(1);
    await correct("", "withdraw", { about: { kind: "correction", id: sa } } as any);
    await send(eng, "c@x.test");
    clock.advance(DAY);
    await tick();
    s = await eng.state();
    expect(s.standing.get(sa)!.withdrawn).toBe(true);
    expect(inbox(s, eng.ws, eng.now()).filter((i) => i.kind === "approval").length).toBe(2);
  });

  it("batch: drafts from one step arrive as one inbox item; approve all but one", async () => {
    const { eng, tick, correct, clock } = await setup({ alpha: does(message) });
    await startPlayRun(eng, { play: "campaign", goal: "sample", inputs: { recipients: [{ recipient: "a@x.test" }, { recipient: "b@x.test" }, { recipient: "c@x.test" }], account: "box-9" } });
    await tick();
    let s = await eng.state();
    const entries = inbox(s, eng.ws, eng.now());
    const batch = entries.find((e) => e.kind === "batch")!;
    expect(batch.count).toBe(3);
    const skip = batch.items.find((i) => (s.tasks.get(i.task_id!)!.inputs as any).recipient === "c@x.test")!;
    await correct(batch.id, "approve", { except: [skip.id] } as any);
    s = await eng.state();
    const approved = [...s.tasks.values()].filter((t) => t.approved_by);
    expect(approved.length).toBe(2);
    expect(approved.every((t) => t.approved_by!.correction_id === approved[0].approved_by!.correction_id)).toBe(true);
    expect(inbox(s, eng.ws, eng.now()).filter((i) => i.kind === "approval").length).toBe(1);
    clock.advance(DAY * 2);
    await tick();
  });
});
