import { describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import YAML from "yaml";
import { startPlayRun } from "../src/engine/plays.js";
import { inbox } from "../src/engine/queries.js";
import { MemorySecretStore } from "../src/adapters/secrets.js";
import { smartleadActuator, smartleadConnector, smartleadRow } from "../src/adapters/smartlead.js";
import { copyWorkspace, setup } from "./helpers.js";
import { clockConnector } from "../src/engine/sources.js";

/** A workspace whose `health` play is one code step that holds a mailbox, clears another and asks VALOR to warm one up. */
function healthWorkspace(o: { mode?: string; grant?: boolean; requires?: string } = {}) {
  const root = copyWorkspace();
  const dir = join(root, "playbooks/base/plays/health");
  mkdirSync(join(dir, "steps"), { recursive: true });
  writeFileSync(join(dir, "PLAY.md"), "---\nid: health\nversion: 1\ntitle: Health\nsteps:\n  - { id: judge, kind: code, run: steps/judge.mjs }\n---\nTest play.\n");
  writeFileSync(
    join(dir, "steps/judge.mjs"),
    `export default (ctx) => ({ lists: { "held-senders": { add: ["cold@x.test"], remove: ["warm@x.test"] } }, acts: [{ resource: "warmup", action: "start_warmup", params: { mailbox: "cold@x.test" }, key: "warmup:cold@x.test:" + ctx.now.toISOString().slice(0, 10) }] });\n`,
  );
  mkdirSync(join(root, "resources"), { recursive: true });
  writeFileSync(join(root, "resources/warmup.yaml"), YAML.stringify({ id: "warmup", kind: "warmup", actuator: { type: "fixture", data: "sources/data/warmup.json" }, credentials: "secret://smartlead", actions: { start_warmup: { params: ["mailbox"], requires: o.requires ?? "grant" } } }));
  const g = YAML.parse(readFileSync(join(root, "grants.yaml"), "utf8"));
  if (o.grant !== false) g.grants.push({ id: "health-warmup", principal: "play:health", resource: "resource:warmup#start_warmup", role: "act", granted_by: "owner", reason: "keep cold mailboxes warming" });
  writeFileSync(join(root, "grants.yaml"), YAML.stringify(g));
  if (o.mode) {
    const f = join(root, "valor.yaml");
    writeFileSync(f, YAML.stringify({ ...YAML.parse(readFileSync(f, "utf8")), mode: o.mode }));
  }
  return root;
}
const warmed = (root: string) => (existsSync(join(root, "sources/data/warmup.json")) ? JSON.parse(readFileSync(join(root, "sources/data/warmup.json"), "utf8")).start_warmup ?? [] : []);

describe("a play's code step changes ledger lists and has VALOR act under a grant to the play", () => {
  it("adds and removes list entries, and VALOR performs the granted action once per key", async () => {
    const root = healthWorkspace();
    const t = await setup({}, { root });
    await t.eng.tx((tx) => t.eng.emit(tx, "list.appended", { list: "held-senders", value: "warm@x.test" }, {}));
    await startPlayRun(t.eng, { play: "health", goal: "sample", inputs: {} });
    await t.tick();
    let s = await t.eng.state();
    expect([...s.lists.get("held-senders")!]).toEqual(["cold@x.test"]);
    expect(warmed(root).map((r: any) => r.mailbox)).toEqual(["cold@x.test"]);
    expect(s.events.find((e) => e.kind === "resource.acted")!.data).toMatchObject({ resource: "warmup", action: "start_warmup", agent: null, play: "health" });
    // the same day's run does not act twice
    await startPlayRun(t.eng, { play: "health", goal: "sample", inputs: {} });
    await t.tick();
    expect(warmed(root)).toHaveLength(1);
  });

  it("without a grant to the play, or for an action that needs the owner's approval, VALOR refuses and tells the owner", async () => {
    for (const o of [{ grant: false }, { requires: "owner_approval" }]) {
      const root = healthWorkspace(o);
      const t = await setup({}, { root });
      await startPlayRun(t.eng, { play: "health", goal: "sample", inputs: {} });
      await t.tick();
      const s = await t.eng.state();
      expect(warmed(root)).toHaveLength(0);
      expect(s.events.some((e) => e.kind === "resource.refused")).toBe(true);
      expect(inbox(s, t.eng.ws, t.eng.now()).some((i) => i.kind === "alert" && i.ask.includes("start_warmup"))).toBe(true);
      // the list change still happens: holding a mailbox back is never blocked
      expect([...s.lists.get("held-senders")!]).toEqual(["cold@x.test"]);
    }
  });

  it("in rehearsal nothing acts, quietly", async () => {
    const root = healthWorkspace({ mode: "rehearsal" });
    const t = await setup({}, { root });
    await startPlayRun(t.eng, { play: "health", goal: "sample", inputs: {} });
    await t.tick();
    const s = await t.eng.state();
    expect(warmed(root)).toHaveLength(0);
    expect(s.events.find((e) => e.kind === "resource.refused")!.data.reason).toContain("rehearsal");
    expect(inbox(s, t.eng.ws, t.eng.now()).some((i) => i.kind === "alert")).toBe(false);
  });
});

describe("Smartlead adapter", () => {
  const account = (id: number, email: string, rep: string, extra: Record<string, unknown> = {}) => ({ id, from_email: email, smtp_password: "secret-pw", imap_password: "secret-pw", message_per_day: 40, is_smtp_success: true, is_imap_success: true, warmup_details: { status: "ACTIVE", warmup_reputation: rep, total_sent_count: 200, total_spam_count: 4, ...extra } });
  const api = () => {
    const calls: { url: string; init: any }[] = [];
    const f = (async (url: any, init: any) => {
      calls.push({ url: String(url), init });
      if (String(url).includes("/warmup")) return new Response(JSON.stringify({ ok: true }));
      const offset = Number(/offset=(\d+)/.exec(String(url))![1]);
      const page = offset === 0 ? Array.from({ length: 100 }, (_, i) => account(i + 1, `m${i + 1}@mycintra.com`, "98%")) : [account(101, "Sam@ToCintra.com", "71%", { is_warmup_blocked: true, blocked_reason: "spam complaints" })];
      return new Response(JSON.stringify(page));
    }) as typeof fetch;
    return { f, calls };
  };
  const secrets = new MemorySecretStore({ smartlead: "sl-key" });

  it("reads one health row per mailbox, pages through accounts, and never returns the mailbox passwords", async () => {
    const { f, calls } = api();
    const src = { id: "deliverability", connector: { type: "smartlead" }, credentials: "secret://smartlead", queries: { health: { params: ["mailbox"] } } } as any;
    const all = await smartleadConnector(f).query(src, "health", {}, { secrets, root: "/" });
    expect(all).toHaveLength(101);
    expect(JSON.stringify(all)).not.toContain("secret-pw");
    expect(calls[0].init.headers["X-API-Key"]).toBe("sl-key");
    const [sam] = await smartleadConnector(f).query(src, "health", { mailbox: "sam@tocintra.com" }, { secrets, root: "/" });
    expect(sam).toMatchObject({ mailbox: "sam@tocintra.com", score: 71, warmup: "active", spam_rate: 0.02, blocked: true, blocked_reason: "spam complaints", daily_limit: 40 });
    expect(smartleadRow({ from_email: "x@y.com" })).toMatchObject({ score: null, warmup: "inactive" });
  });

  it("starts warmup for a mailbox by address; a mailbox Smartlead does not have is an error", async () => {
    const { f, calls } = api();
    const res = { id: "warmup", actuator: { type: "smartlead" }, credentials: "secret://smartlead", actions: {} } as any;
    const r = await smartleadActuator(f).act(res, "start_warmup", { mailbox: "sam@tocintra.com" }, { secrets, root: "/", key: "k", now: new Date() });
    const post = calls.find((c) => c.init?.method === "POST")!;
    expect(post.url).toContain("/email-accounts/101/warmup");
    expect(JSON.parse(post.init.body)).toMatchObject({ warmup_enabled: true, total_warmup_per_day: 20 });
    expect(r.pointer).toEqual({ system: "warmup", id: "101" });
    await expect(smartleadActuator(f).act(res, "start_warmup", { mailbox: "nobody@x.com" }, { secrets, root: "/", key: "k2", now: new Date() })).rejects.toThrow(/not connected in Smartlead/);
  });
});

describe("clock source", () => {
  it("gives one row per period, keyed by the period, so a poll starts recurring work once a day", async () => {
    let t = new Date("2026-12-01T13:05:00Z");
    const c = clockConnector(() => t);
    const src = { id: "clock", connector: { type: "clock" }, queries: { daily: { every: "1d" }, hourly: { every: "1h" } } } as any;
    const ctx = { secrets: new MemorySecretStore(), root: "/" };
    expect(await c.query(src, "daily", {}, ctx)).toEqual([{ key: "daily:2026-12-01T00:00:00.000Z", period_start: "2026-12-01T00:00:00.000Z", every: "1d" }]);
    expect((await c.query(src, "hourly", {}, ctx))[0].key).toBe("hourly:2026-12-01T13:00:00.000Z");
    t = new Date("2026-12-02T00:00:01Z");
    expect((await c.query(src, "daily", {}, ctx))[0].key).toBe("daily:2026-12-02T00:00:00.000Z");
  });
});
