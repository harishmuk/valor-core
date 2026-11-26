import { describe, expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { does } from "../src/agents/fixture.js";
import { startPlayRun } from "../src/engine/plays.js";
import { inbox } from "../src/engine/queries.js";
import { loadWorkspace } from "../src/workspace/load.js";
import { copyWorkspace, HOUR, setup } from "./helpers.js";

function addPlay(root: string, id: string, front: string, files: Record<string, string> = {}) {
  const dir = join(root, "plays", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "PLAY.md"), `---\nid: ${id}\nversion: 1\ntitle: ${id}\n${front}\n---\n`);
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), body);
  }
}

describe("step conditions", () => {
  it("a false condition skips the step, steps after only skipped steps skip too, and the run still finishes", async () => {
    const root = copyWorkspace();
    addPlay(
      root,
      "branchy",
      `steps:
  - { id: decide, kind: code, run: steps/decide.mjs }
  - { id: yes, kind: wait, for: 1h, when: { all: [{ field: steps.decide.output.go, op: eq, value: true }] } }
  - { id: after-yes, kind: wait, for: 1h }
  - { id: no, kind: code, run: steps/decide.mjs, after: [decide], when: { any: [{ field: steps.decide.output.go, op: eq, value: false }, { field: inputs.force, op: exists }] } }`,
      { "steps/decide.mjs": "export default (ctx) => ({ go: ctx.inputs.go === true, listed: ctx.list('suppression').size });\n" },
    );
    expect(loadWorkspace(root).issues).toEqual([]);
    const { eng, tick, clock } = await setup({}, { root });
    const a = await startPlayRun(eng, { play: "branchy", goal: "sample", inputs: { go: false } });
    let s = await eng.state();
    expect(Object.fromEntries(Object.entries(s.playRuns.get(a)!.steps).map(([k, v]) => [k, v.status]))).toEqual({ decide: "done", yes: "skipped", "after-yes": "skipped", no: "done" });
    expect(s.playRuns.get(a)!.status).toBe("done");
    // code steps can read ledger lists
    expect((s.playRuns.get(a)!.steps.decide.output as any).listed).toBe(0);
    const b = await startPlayRun(eng, { play: "branchy", goal: "sample", inputs: { go: true } });
    s = await eng.state();
    expect(s.playRuns.get(b)!.steps.yes.status).toBe("waiting");
    expect(s.playRuns.get(b)!.steps.no.status).toBe("skipped");
    clock.advance(2 * HOUR);
    await tick();
    clock.advance(2 * HOUR);
    await tick();
    expect((await eng.state()).playRuns.get(b)!.status).toBe("done");
  });
});

describe("check phases for draft, approve, then go", () => {
  it("read-back and act-phase checks wait for the action; act checks see the approved draft and the step", async () => {
    const root = copyWorkspace();
    addPlay(
      root,
      "proven-send",
      `inputs: { required: [recipient] }
steps:
  - id: send
    kind: agent
    task_type: message
    brief: "Send to {{inputs.recipient}} after the go-ahead."
    done_when: "Sent, proven by read-back."
    requires_acts_as: [mailbox]
    approval: { action: "send to {{inputs.recipient}}" }
    checks:
      - { id: draft-ok, kind: code, run: checks/draft.mjs }
      - { id: rb, kind: read_back }
      - { id: proof, kind: code, run: checks/proof.mjs, phase: act }
    output: { kind: pointer, system: records, read_back: { source: records, query: get_item, params: { id: "{{pointer.id}}" } } }`,
      {
        "checks/draft.mjs": "export default (d) => ({ pass: typeof d?.body === 'string', reasons: ['draft needs a body'] });\n",
        "checks/proof.mjs": "export default (_d, ctx) => ({ pass: ctx.draft?.body === 'Hi.' && ctx.task.step_id === 'send' && ctx.read_back?.[0]?.status === 'updated', reasons: ['proof failed'] });\n",
      },
    );
    const draft = { body: "Hi." };
    const { eng, tick, correct } = await setup({
      alpha: async (ev, e) => {
        if (ev.kind === "wake") {
          await e.claim(ev.ctx.agent.id, ev.ctx.task.id);
          await e.submit(ev.ctx.agent.id, ev.ctx.task.id, { summary: "draft", deliverable: draft, evidence: [{ kind: "link", value: "x" }], cost_usd: 0 });
        }
        if (ev.kind === "go")
          await e.submit(ev.ctx.agent.id, ev.ctx.task.id, { summary: "sent", pointer: { system: "records", id: "X-1" }, evidence: [{ kind: "message_id", value: "m1", idempotency_key: ev.go.key, acted_at: new Date(e.now().getTime() + 1).toISOString() }], cost_usd: 0 });
      },
    }, { root });
    await startPlayRun(eng, { play: "proven-send", goal: "sample", inputs: { recipient: "a@x.test" } });
    await tick();
    let s = await eng.state();
    const t = [...s.tasks.values()][0];
    // the draft passed without a pointer: read-back waits for the act phase
    expect(t.status).toBe("awaiting_approval");
    await correct(inbox(s, eng.ws, eng.now()).find((i) => i.kind === "approval")!.id, "approve");
    await tick();
    s = await eng.state();
    expect(s.tasks.get(t.id)!.status).toBe("done");
    const last = s.events.filter((e) => e.kind === "review.recorded").at(-1)!;
    expect(last.data.checks.map((c: any) => c.id)).toEqual(["idempotency-key", "rb", "proof"]);
  });

  it("a json-file source reads workspace data like the fixture connector", async () => {
    const root = copyWorkspace();
    writeFileSync(join(root, "sources", "records.yaml"), "id: records\nkind: settings\nconnector: { type: json-file, data: sources/data/records.json }\nqueries:\n  get_item: { params: [id] }\n  replies: { params: [to] }\n");
    const { eng } = await setup({ alpha: does({}) }, { root });
    expect(eng.connectors["json-file"]).toBe(eng.connectors.fixture);
  });
});
