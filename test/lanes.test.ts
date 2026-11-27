import { describe, expect, it } from "vitest";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import YAML from "yaml";
import { does } from "../src/agents/fixture.js";
import { startPlayRun } from "../src/engine/plays.js";
import { loadWorkspace } from "../src/workspace/load.js";
import { copyWorkspace, setup } from "./helpers.js";

const message = (ctx: any) => ({ id: `M-${ctx.task.id}`, to: ctx.task.inputs.recipient, body: "Hello, one short question." });

/** The fixture send-message play with its cap taken from each run's inputs and shared across the workspace. */
function laneWorkspace() {
  const root = copyWorkspace();
  const f = join(root, "playbooks/base/plays/send-message/PLAY.md");
  writeFileSync(f, readFileSync(f, "utf8").replace('key: "{{inputs.account}}"\n  daily_cap: 2', 'key: "lane:{{inputs.account}}"\n  scope: workspace\n  daily_cap: "{{inputs.lane_cap}}"'));
  return root;
}

describe("sending lanes", () => {
  it("a templated daily cap is per lane, and a workspace-scoped key is shared by every run on that lane", async () => {
    const { eng, tick, correct } = await setup({ alpha: does(message) }, { root: laneWorkspace() });
    for (const [i, account] of ["box-1", "box-1", "box-1", "box-2"].entries())
      await startPlayRun(eng, { play: "send-message", goal: i % 2 ? "other" : "sample", inputs: { recipient: `p${i}@example.test`, account, lane_cap: account === "box-1" ? 2 : 5, tz: "America/New_York" } });
    await tick();
    for (const item of (await import("../src/engine/queries.js")).inbox(await eng.state(), eng.ws, eng.now())) if (item.kind === "approval" || item.kind === "batch") await correct(item.id, "approve");
    const s = await eng.state();
    const days = [...s.runs.values()].filter((r) => r.goahead).map((r) => [s.tasks.get(r.task_id)!.inputs.account, r.goahead!.valid_from.slice(0, 10)]);
    const box1 = days.filter(([a]) => a === "box-1").map(([, d]) => d);
    // box-1 carries cap 2 across both goals: two on the first day, the third the next working day
    expect(new Set(box1).size).toBe(2);
    expect(box1.filter((d) => d === box1.sort()[0])).toHaveLength(2);
    expect(s.pacing.get("lane:box-1")).toBeDefined();
  });
});

describe("listeners that follow the originating run", () => {
  it("a reply joins the goal of the run it answers, with that run's inputs; an unmatched one starts nothing", async () => {
    const root = copyWorkspace();
    writeFileSync(
      join(root, "listeners/followup.yaml"),
      YAML.stringify({ id: "followup", source: "mail", filter: { all: [{ field: "kind", op: "eq", value: "reply" }] }, dedupe_key: "f:{{event.message_id}}", action: { kind: "start_play", play: "write-note", follows: { play: "send-message", match: { recipient: "{{event.from}}" } }, inputs: { topic: "reply about {{origin.account}}" } }, trust: "low" }),
    );
    expect(loadWorkspace(root).issues).toEqual([]);
    const { eng } = await setup({}, { root });
    await startPlayRun(eng, { play: "send-message", goal: "other", inputs: { recipient: "Dana@Example.test", account: "box-7", tz: "UTC" } });
    const r = await eng.ingestEvent("mail", { kind: "reply", message_id: "m1", from: "dana@example.test" });
    expect(r).toEqual([expect.objectContaining({ listener: "followup", outcome: "started" })]);
    const s = await eng.state();
    const pr = s.playRuns.get(r[0].play_run_id!)!;
    expect(pr.goal_id).toBe("other");
    expect(pr.inputs.topic).toBe("reply about box-7");
    const none = await eng.ingestEvent("mail", { kind: "reply", message_id: "m2", from: "stranger@example.test" });
    expect(none).toEqual([expect.objectContaining({ listener: "followup", outcome: "unrouted" })]);
  });

  it("a start_play listener needs a goal or follows", () => {
    const root = copyWorkspace();
    writeFileSync(join(root, "listeners/bad.yaml"), YAML.stringify({ id: "bad", source: "mail", dedupe_key: "x", action: { kind: "start_play", play: "write-note" } }));
    expect(loadWorkspace(root).issues.map((i) => i.message)).toContain("start_play needs a goal, or follows to join the work the event follows up");
  });
});
