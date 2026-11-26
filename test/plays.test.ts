import { describe, expect, it } from "vitest";
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { does, silent } from "../src/agents/fixture.js";
import { startPlayRun } from "../src/engine/plays.js";
import { goalStatus, inbox } from "../src/engine/queries.js";
import { loadWorkspace } from "../src/workspace/load.js";
import { copyWorkspace, DAY, HOUR, note, setup } from "./helpers.js";

const message = (ctx: any) => ({ id: `M-${ctx.task.id}`, to: ctx.task.inputs.recipient, body: "Hi." });

describe("play runs", () => {
  it("waits for a named event, then checks the outcome from a source", async () => {
    const { eng, tick, correct, clock } = await setup({ alpha: does(message) });
    const pr = await startPlayRun(eng, { play: "send-message", goal: "sample", inputs: { recipient: "dana@example.test" } });
    await tick();
    for (const i of inbox(await eng.state(), eng.ws, eng.now())) await correct(i.id, "approve");
    clock.advance(5 * HOUR);
    await tick();
    let s = await eng.state();
    expect(s.playRuns.get(pr)!.steps.reply.status).toBe("waiting");
    await eng.ingestEvent("inbox", { to: "someone@else.test" }, { name: "reply" });
    expect((await eng.state()).playRuns.get(pr)!.steps.reply.status).toBe("waiting");
    await eng.ingestEvent("inbox", { to: "dana@example.test", text: "yes" }, { name: "reply" });
    await tick();
    s = await eng.state();
    expect(s.playRuns.get(pr)!.status).toBe("done");
    const o = [...s.outcomes.values()][0];
    expect(o.status).toBe("pending");
    clock.advance(DAY + 1);
    await tick();
    s = await eng.state();
    expect(s.outcomes.get(o.id)!.status).toBe("final");
    expect((s.outcomes.get(o.id)!.result as any).kind).toBe("reply");
    expect(goalStatus(s, eng.ws, "sample").outcomes.final[0].kind).toBe("reply");
  });

  it("a wait_event that times out finishes with timed_out, and no outcome inside the window is itself an outcome", async () => {
    const { eng, tick, correct, clock } = await setup({ alpha: does(message) });
    const pr = await startPlayRun(eng, { play: "send-message", goal: "sample", inputs: { recipient: "nobody@example.test" } });
    await tick();
    for (const i of inbox(await eng.state(), eng.ws, eng.now())) await correct(i.id, "approve");
    clock.advance(5 * HOUR);
    await tick();
    clock.advance(15 * DAY);
    await tick();
    let s = await eng.state();
    expect((s.playRuns.get(pr)!.steps.reply.output as any).timed_out).toBe(true);
    for (let d = 0; d < 15; d++) {
      clock.advance(DAY);
      await tick();
    }
    s = await eng.state();
    expect(([...s.outcomes.values()][0].result as any).kind).toBe("none_in_window");
  });

  it("children: a failed child goes to the parent's handler before the owner", async () => {
    const { eng, tick, correct } = await setup({ alpha: silent() });
    // only alpha can send (acts as mailbox); make it fail fast
    (eng.ws.config.loop as any).agents_before_escalate = 1;
    (eng.ws.config.loop as any).reinvokes = 0;
    const pr = await startPlayRun(eng, { play: "campaign", goal: "sample", inputs: { recipients: [{ recipient: "a@x.test" }] } });
    await tick();
    const { clock } = { clock: (eng as any) };
    void clock;
    let s = await eng.state();
    expect(s.playRuns.get(pr)!.steps.each.children!.length).toBe(1);
    // time out the only agent
    (eng as any).now = () => new Date(Date.parse("2026-12-01T10:00:00Z") + 3 * HOUR);
    await tick();
    s = await eng.state();
    const child = s.playRuns.get(s.playRuns.get(pr)!.steps.each.children![0])!;
    expect(child.status).toBe("failed");
    expect(s.playRuns.get(pr)!.steps["tell-owner"].status).toBe("waiting");
    // the child's failure did not reach the inbox on its own; the handler's question did
    const items = inbox(s, eng.ws, eng.now());
    expect(items.some((i) => i.play_run_id === child.id && i.kind === "failure")).toBe(false);
    const ask = items.find((i) => i.items[0].step_id === "tell-owner")!;
    await correct(ask.id, "approve");
    s = await eng.state();
    expect(s.playRuns.get(pr)!.status).toBe("done");
  });

  it("cancelling a parent cancels its children's pending work", async () => {
    const { eng, tick, correct } = await setup({ alpha: silent() });
    const pr = await startPlayRun(eng, { play: "campaign", goal: "sample", inputs: { recipients: [{ recipient: "a@x.test" }, { recipient: "b@x.test" }] } });
    await tick();
    await correct(pr, "cancel");
    const s = await eng.state();
    expect(s.playRuns.get(pr)!.status).toBe("cancelled");
    expect([...s.tasks.values()].every((t) => t.status === "cancelled")).toBe(true);
  });

  it("refuses to start without required inputs or outside the goal's plays", async () => {
    const { eng } = await setup({});
    await expect(startPlayRun(eng, { play: "write-note", goal: "sample", inputs: {} })).rejects.toThrow(/needs inputs: topic/);
    const root = copyWorkspace();
    writeFileSync(join(root, "goals", "sample", "GOAL.md"), "---\nid: sample\ntitle: s\nowner: owner\ndone_when: d\nplays: [write-note]\n---\n");
    const { eng: e2 } = await setup({}, { root });
    await expect(startPlayRun(e2, { play: "send-message", goal: "sample", inputs: { recipient: "x" } })).rejects.toThrow(/does not use play/);
  });

  it("code steps run with read access through VALOR and record their output", async () => {
    const root = copyWorkspace();
    const dir = join(root, "plays", "lookup");
    mkdirSync(join(dir, "steps"), { recursive: true });
    writeFileSync(join(dir, "PLAY.md"), "---\nid: lookup\nversion: 1\ntitle: Look up\nscope: { sources: [records] }\nsteps:\n  - { id: read, kind: code, run: steps/read.mjs }\n  - { id: pause, kind: wait, for: 2d }\n---\n");
    writeFileSync(join(dir, "steps", "read.mjs"), "export default async (ctx) => { const rows = await ctx.query('records', 'get_item', { id: 'X-1' }); return { status: rows[0].status }; };\n");
    expect(loadWorkspace(root).issues).toEqual([]);
    const { eng, tick, clock } = await setup({}, { root });
    const pr = await startPlayRun(eng, { play: "lookup", goal: "sample" });
    let s = await eng.state();
    expect(s.playRuns.get(pr)!.steps.read.output).toEqual({ status: "updated" });
    expect(s.playRuns.get(pr)!.steps.pause.status).toBe("waiting");
    clock.advance(2 * DAY);
    await tick();
    s = await eng.state();
    expect(s.playRuns.get(pr)!.status).toBe("done");
  });

  it("a listener's run inherits low trust: the brief says so and restricted knowledge is withheld", async () => {
    const { eng, tick, fixture } = await setup({ beta: does(note()) });
    const r = await eng.ingestEvent("inbox", { message_id: "m-9", from: "ann@client.test", subject: "pricing" });
    expect(r.find((x) => x.listener === "inbound")!.outcome).toBe("started");
    await tick();
    const s = await eng.state();
    const t = [...s.tasks.values()][0];
    expect(t.initiator).toEqual({ kind: "listener", ref: "inbound", trust: "low" });
    expect(t.preferred_agent).toBe("beta");
    const wake = fixture.log.find((l) => l.kind === "wake")!;
    expect(wake.agent).toBe("beta");
    // alpha may read finance, but not for work started by outside content
    const pack = (await import("../src/engine/context.js")).buildPack(eng.ws, s, t, "alpha", eng.now());
    expect(pack.sections[0].title).toBe("Trust");
    expect(pack.sections.some((x) => x.ref.includes("finance"))).toBe(false);
  });
});
