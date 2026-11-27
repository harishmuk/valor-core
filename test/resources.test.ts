import { describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import YAML from "yaml";
import { does } from "../src/agents/fixture.js";
import { startPlayRun } from "../src/engine/plays.js";
import { inbox } from "../src/engine/queries.js";
import { loadWorkspace } from "../src/workspace/load.js";
import { copyWorkspace, HOUR, setup } from "./helpers.js";

const message = (ctx: any) => ({ id: `M-${ctx.task.id}`, to: ctx.task.inputs.recipient, subject: "Hello", body: "Hello, one short question." });

/** The fixture workspace with a company mailbox in VALOR's vault, and send-message acting through it. */
function vaultWorkspace(o: { mode?: string; grants?: unknown[] } = {}) {
  const root = copyWorkspace();
  mkdirSync(join(root, "resources"), { recursive: true });
  writeFileSync(
    join(root, "resources/box-1.yaml"),
    YAML.stringify({ id: "box-1", kind: "mailbox", actuator: { type: "fixture", data: "sources/data/sent.json", record_as: { send: "sent" }, mailbox: "sales@company.test" }, credentials: "secret://box-1-oauth", actions: { send: { params: ["to", "subject", "body"] }, label: { params: ["id"], requires: "grant" } } }),
  );
  const f = join(root, "playbooks/base/plays/send-message/PLAY.md");
  writeFileSync(f, readFileSync(f, "utf8").replace('paced: true }', 'paced: true, act: { resource: "{{inputs.account}}", action: send, params: { to: "{{draft.to}}", subject: "{{draft.subject}}", body: "{{draft.body}}" } } }'));
  const cfg = join(root, "valor.yaml");
  const c = YAML.parse(readFileSync(cfg, "utf8"));
  if (o.mode) c.mode = o.mode;
  writeFileSync(cfg, YAML.stringify(c));
  if (o.grants) {
    const g = YAML.parse(readFileSync(join(root, "grants.yaml"), "utf8"));
    g.grants.push(...o.grants);
    writeFileSync(join(root, "grants.yaml"), YAML.stringify(g));
  }
  return root;
}
const sent = (root: string) => (existsSync(join(root, "sources/data/sent.json")) ? JSON.parse(readFileSync(join(root, "sources/data/sent.json"), "utf8")).sent ?? [] : []);

async function approvedSend(root: string, clockHours = 5) {
  const t = await setup({ alpha: does(message) }, { root });
  await startPlayRun(t.eng, { play: "send-message", goal: "sample", inputs: { recipient: "dana@example.test", account: "box-1", tz: "America/New_York" } });
  await t.tick();
  const item = inbox(await t.eng.state(), t.eng.ws, t.eng.now()).find((i) => i.kind === "approval")!;
  await t.correct(item.id, "approve");
  t.clock.advance(clockHours * HOUR);
  await t.tick();
  await t.tick();
  return t;
}

describe("company resources in VALOR's vault", () => {
  it("VALOR sends the approved draft itself through the company mailbox; the agent never gets a go-ahead or the credential", async () => {
    const root = vaultWorkspace();
    const t = await approvedSend(root);
    const s = await t.eng.state();
    expect(t.fixture.log.some((l) => l.kind === "go")).toBe(false);
    expect(sent(root)).toHaveLength(1);
    expect(sent(root)[0]).toMatchObject({ to: "dana@example.test", body: "Hello, one short question.", from: "sales@company.test", key: "msg-dana@example.test" });
    const task = [...s.tasks.values()][0];
    expect(task.status).toBe("done");
    expect(task.final!.evidence[0]).toMatchObject({ kind: "message_id", idempotency_key: "msg-dana@example.test" });
    expect(s.events.find((e) => e.kind === "resource.acted")!.actor).toBe("valor");
    // the agent's wake context names no credential
    expect(JSON.stringify(s.events.filter((e) => e.kind === "run.invoked"))).not.toContain("box-1-oauth");
  });

  it("rehearsal never acts", async () => {
    const root = vaultWorkspace({ mode: "rehearsal" });
    const t = await approvedSend(root);
    expect(sent(root)).toHaveLength(0);
    expect((await t.eng.state()).events.some((e) => e.kind === "goahead.held")).toBe(true);
  });

  it("an agent acts only under an act grant, approval-gated actions only after a go-ahead, and each key acts once", async () => {
    const root = vaultWorkspace({ grants: [{ id: "alpha-label", principal: "agent:alpha", resource: "resource:box-1#label", role: "act", granted_by: "owner" }, { id: "alpha-read", principal: "agent:alpha", resource: "source:records", role: "query", granted_by: "owner" }] });
    expect(loadWorkspace(root).issues).toEqual([]);
    const t = await setup({}, { root });
    const id = await t.eng.createTask({ goal_id: "sample", task_type: "message", title: "Tidy", brief: "b", done_when: "d", verify_mode: "owner" });
    await t.eng.claim("alpha", id);
    await expect(t.eng.act("alpha", id, "box-1", "send", { to: "x@y.test", body: "hi" })).rejects.toThrow(/no act grant/);
    const a = await t.eng.act("alpha", id, "box-1", "label", { id: "m1" });
    const b = await t.eng.act("alpha", id, "box-1", "label", { id: "m1" });
    expect(b).toMatchObject({ key: a.key, repeated: true });
    expect(JSON.parse(readFileSync(join(root, "sources/data/sent.json"), "utf8")).label).toHaveLength(1);
    // a read grant never implies act
    const s = await t.eng.state();
    expect(s.events.filter((e) => e.kind === "resource.refused")).toHaveLength(1);
  });

  it("grants and plays must name real resources and actions", () => {
    const root = vaultWorkspace({ grants: [{ id: "bad", principal: "agent:alpha", resource: "resource:nope#send", role: "act", granted_by: "owner" }] });
    expect(loadWorkspace(root).issues.map((i) => i.message)).toContain('grant bad names unknown resource "nope"');
  });
});
