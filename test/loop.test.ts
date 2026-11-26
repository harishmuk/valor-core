import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { actsEarly, asks, badThenGood, byTask, does, silent } from "../src/agents/fixture.js";
import { startPlayRun } from "../src/engine/plays.js";
import { inbox, trace } from "../src/engine/queries.js";
import { replay } from "../src/ledger/state.js";
import { HOUR, MIN, note, setup } from "./helpers.js";

const runNote = (eng: any, topic = "onboarding") => startPlayRun(eng, { play: "write-note", goal: "sample", inputs: { topic } });

describe("execution loop", () => {
  it("assigns, verifies and closes a task, writing a record only after checks pass", async () => {
    const { eng, root, tick, store } = await setup({ alpha: does(note()), beta: does(note()), gamma: does(note()) });
    const pr = await runNote(eng);
    await tick();
    const s = await eng.state();
    const t = [...s.tasks.values()][0];
    expect(t.status).toBe("done");
    expect(s.playRuns.get(pr)!.status).toBe("done");
    expect(t.record).toEqual({ type: "note", id: `N-${t.id}`, version: 1 });
    const file = join(root, "records", "note", `N-${t.id}.md`);
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, "utf8")).toContain("version: 1");
    // The ledger is the log replayed: a fresh replay gives the same state.
    const again = replay(await store.read());
    expect(again.tasks.get(t.id)!.status).toBe("done");
    expect(trace(s, t.id).map((e) => e.kind)).toEqual(expect.arrayContaining(["task.created", "run.invoked", "run.claimed", "run.submitted", "review.recorded", "record.written"]));
  });

  it("prefers the cheaper agent when scorecards tie, and the preferred agent when named", async () => {
    const { eng, tick } = await setup({ alpha: does(note()), beta: does(note()), gamma: does(note()) });
    await runNote(eng);
    await tick();
    const s = await eng.state();
    expect(s.runs.get([...s.tasks.values()][0].runs[0])!.agent).toBe("beta");
  });

  it("chases a silent agent: nudge, re-invoke once, then reassign with a handoff note", async () => {
    const { eng, clock, tick, fixture } = await setup({ beta: silent(), gamma: does(note()), alpha: silent() });
    await runNote(eng);
    await tick();
    clock.advance(31 * MIN);
    await tick();
    expect(fixture.log.filter((l) => l.kind === "nudge").length).toBe(1);
    clock.advance(2 * HOUR);
    await tick();
    expect(fixture.log.filter((l) => l.agent === "beta" && l.kind === "wake").length).toBe(2);
    clock.advance(2 * HOUR + MIN);
    await tick();
    const s = await eng.state();
    const t = [...s.tasks.values()][0];
    expect(t.status).toBe("done");
    expect(t.agents_tried).toEqual(["beta", "gamma"]);
    expect(s.events.some((e) => e.kind === "run.closed" && e.data.outcome === "timed_out" && e.data.handoff_note)).toBe(true);
    expect(fixture.log.some((l) => l.agent === "beta" && l.kind === "moved")).toBe(true);
  });

  it("sends review reasons back for rework, then passes", async () => {
    const { eng, tick, fixture } = await setup({ beta: badThenGood(note("too short"), note()) });
    await runNote(eng);
    await tick();
    const s = await eng.state();
    const t = [...s.tasks.values()][0];
    expect(t.status).toBe("done");
    expect(t.runs.length).toBe(2);
    expect(s.events.find((e) => e.kind === "review.recorded" && e.data.verdict === "rework")!.data.reasons[0]).toContain("at least 20 characters");
    expect(fixture.log.filter((l) => l.kind === "wake").length).toBe(2);
  });

  it("layer checks apply: an override's extra check fails the work", async () => {
    const { eng, tick } = await setup({ beta: does(note("This is loud and long enough!")), gamma: does(note()) , alpha: silent()});
    await runNote(eng);
    await tick();
    const s = await eng.state();
    const t = [...s.tasks.values()][0];
    expect(s.events.some((e) => e.kind === "review.recorded" && e.data.reasons?.some((r: string) => r.includes("exclamation")))).toBe(true);
    expect(t.status).toBe("done");
    expect(t.agents_tried).toEqual(["beta", "gamma"]);
  });

  it("fails and escalates after two agents with two rework rounds each", async () => {
    const bad = does(note("short"));
    const { eng, tick } = await setup({ alpha: bad, beta: bad, gamma: bad });
    await runNote(eng);
    await tick();
    const s = await eng.state();
    const t = [...s.tasks.values()][0];
    expect(t.status).toBe("failed");
    expect(t.runs.length).toBe(6);
    expect(inbox(s, eng.ws, eng.now()).some((i) => i.kind === "failure" && i.task_id === t.id)).toBe(true);
    expect(s.playRuns.get(t.play_run_id!)!.status).toBe("failed");
  });

  it("refuses a submission with only a text claim", async () => {
    const { eng, tick } = await setup({ beta: does(note(), { evidence: [{ kind: "text", value: "trust me" }] }), gamma: does(note()), alpha: silent() });
    await runNote(eng);
    await tick();
    const s = await eng.state();
    expect(s.events.some((e) => e.kind === "review.recorded" && e.data.reasons?.some((r: string) => r.includes("text claim")))).toBe(true);
  });

  it("blocks on a question and resumes when the owner answers", async () => {
    const { eng, tick, correct } = await setup({ beta: asks("Which audience?", does(note())) });
    await runNote(eng);
    await tick();
    let s = await eng.state();
    const t = [...s.tasks.values()][0];
    expect(t.status).toBe("blocked");
    const item = inbox(s, eng.ws, eng.now()).find((i) => i.kind === "question")!;
    await correct(item.id, "answer", { text: "New customers." });
    s = await eng.state();
    expect(s.tasks.get(t.id)!.status).toBe("done");
  });

  it("rejects a late result from an earlier run (fencing)", async () => {
    const { eng, clock, tick } = await setup({ beta: silent(), gamma: silent(), alpha: silent() });
    await runNote(eng);
    await tick();
    const t = [...(await eng.state()).tasks.values()][0];
    clock.advance(5 * HOUR);
    await tick();
    clock.advance(5 * HOUR);
    await tick();
    await expect(eng.submit("beta", t.id, { summary: "late", evidence: [{ kind: "link", value: "x" }], cost_usd: 0 })).rejects.toThrow(/no current run/);
  });

  it("claims are atomic: a second claim by another agent loses", async () => {
    const { eng } = await setup({});
    const id = await eng.createTask({ goal_id: "sample", title: "t", brief: "b", done_when: "d", task_type: "note" });
    await eng.claim("alpha", id);
    await expect(eng.claim("beta", id)).rejects.toThrow(/another agent/);
  });

  it("peer review: a different agent checks the work", async () => {
    const reviewer = does({ verdict: "pass", reasons: [] });
    const { eng, tick } = await setup({ beta: byTask(does(note()), reviewer), gamma: byTask(does(note()), reviewer), alpha: silent() });
    await startPlayRun(eng, { play: "reviewed-note", goal: "sample", inputs: { topic: "x" } });
    await tick();
    const s = await eng.state();
    const [t, rv] = [...s.tasks.values()];
    expect(rv.review_of?.task_id).toBe(t.id);
    expect(s.runs.get(rv.runs[0])!.agent).not.toBe(s.runs.get(t.runs[0])!.agent);
    expect(t.status).toBe("done");
  });

  it("cold start: a new task type waits for the owner to check the result", async () => {
    const { eng, tick, correct } = await setup({ beta: does(note()) });
    (eng.ws.config.loop as any).cold_start_runs = 3;
    await runNote(eng);
    await tick();
    let s = await eng.state();
    const t = [...s.tasks.values()][0];
    expect(t.plan_approval).toBe(true);
    expect(t.status).toBe("in_review");
    await correct(t.id, "approve");
    s = await eng.state();
    expect(s.tasks.get(t.id)!.status).toBe("done");
  });

  it("pointer output: verified by reading back from the owning system, with masked fields", async () => {
    const pointer = async (ev: any, eng: any) => {
      if (ev.kind !== "wake") return;
      await eng.claim(ev.ctx.agent.id, ev.ctx.task.id);
      await eng.submit(ev.ctx.agent.id, ev.ctx.task.id, { summary: "updated", pointer: { system: "records", id: "X-1" }, evidence: [{ kind: "link", value: "records://X-1" }], cost_usd: 0 });
    };
    const { eng, tick } = await setup({ beta: pointer });
    await startPlayRun(eng, { play: "update-record", goal: "sample", inputs: { item: "X-1" } });
    await tick();
    const s = await eng.state();
    expect([...s.tasks.values()][0].status).toBe("done");
    expect(s.events.some((e) => e.kind === "source.queried" && e.data.query === "get_item")).toBe(true);
    const rows = await eng.fetch(null, null, "records", "get_item", { id: "X-1" });
    expect(rows[0].secret_note).toBe("***");
  });

  it("budget: a task that spends its budget is blocked and escalated", async () => {
    const { eng, tick } = await setup({ beta: does(note("short"), { cost: 5 }) });
    await eng.createTask({ goal_id: "sample", title: "t", brief: "b", done_when: "d", task_type: "note", checks: [{ id: "x", kind: "evidence", kinds: ["receipt"] }], budget: { cost_usd: 4 } });
    await tick();
    const s = await eng.state();
    expect([...s.tasks.values()][0].status).toBe("blocked");
    expect([...s.inbox.values()].some((i) => i.ask.includes("budget"))).toBe(true);
  });

  it("acting before the go-ahead is a contract breach", async () => {
    const { eng, tick } = await setup({ alpha: actsEarly({ id: "M1", to: "dana@example.test" }) });
    await startPlayRun(eng, { play: "send-message", goal: "sample", inputs: { recipient: "dana@example.test" } });
    await tick();
    const s = await eng.state();
    expect(s.events.some((e) => e.kind === "contract.breach" && e.data.agent === "alpha")).toBe(true);
  });
});
