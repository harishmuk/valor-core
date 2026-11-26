import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { does } from "../src/agents/fixture.js";
import { handleInboundEmail, MemoryMailTransport, EmailBinding } from "../src/agents/email.js";
import { FileEventStore } from "../src/adapters/eventstore-file.js";
import { ConcurrencyError } from "../src/ledger/events.js";
import { decide } from "../src/engine/permissions.js";
import { nextSlot } from "../src/engine/pacing.js";
import { startEval, reportEval } from "../src/engine/evals.js";
import { learn } from "../src/engine/learn.js";
import { inbox } from "../src/engine/queries.js";
import { DefaultAuthenticator } from "../src/engine/auth.js";
import { loadWorkspace } from "../src/workspace/load.js";
import { copyWorkspace, MIN, note, setup } from "./helpers.js";

const mail = (i: number, from = "a@client.test", subject = "Pricing question") => ({ message_id: `<m${i}@client.test>`, from, subject });

describe("listeners", () => {
  it("starts one play run per matching event, drops duplicates and misses, and holds events past the rate limit", async () => {
    const { eng } = await setup({ beta: does(note()) });
    expect((await eng.ingestEvent("inbox", mail(1)))[0].outcome).toBe("started");
    expect((await eng.ingestEvent("inbox", mail(1)))[0].outcome).toBe("duplicate");
    expect((await eng.ingestEvent("inbox", mail(2, "x@elsewhere.test")))[0].outcome).toBe("no_match");
    expect((await eng.ingestEvent("inbox", mail(3)))[0].outcome).toBe("started");
    expect((await eng.ingestEvent("inbox", mail(4)))[0].outcome).toBe("rate_limited");
    const s = await eng.state();
    expect(s.playRuns.size).toBe(2);
    const pr = [...s.playRuns.values()][0];
    expect(pr.initiator).toMatchObject({ kind: "listener", ref: "inbound", trust: "low" });
    expect(inbox(s, eng.ws, eng.now()).some((e) => e.kind === "alert")).toBe(true);
  });

  it("appends to a list without any agent involved", async () => {
    const { eng } = await setup();
    const out = await eng.ingestEvent("inbox", { message_id: "<u1@x.test>", from: "gone@x.test", subject: "unsubscribe me" });
    expect(out.find((o) => o.listener === "optout")!.outcome).toBe("appended");
    expect((await eng.state()).lists.get("suppression")!.has("gone@x.test")).toBe(true);
  });
});

describe("permissions", () => {
  const grants = loadWorkspace(join(import.meta.dirname, "fixtures", "ws")).ws.grants;
  const now = new Date("2026-12-01T10:00:00Z");
  it("needs both the agent's grant and the initiator's", () => {
    const owner = { kind: "owner", ref: "owner", trust: "owner" } as const;
    const low = { kind: "listener", ref: "inbound", trust: "low" } as const;
    expect(decide(grants, "alpha", owner, "collection:finance", "reader", "sample", now).allowed).toBe(true);
    expect(decide(grants, "alpha", low, "collection:finance", "reader", "sample", now).allowed).toBe(false);
    expect(decide(grants, "alpha", low, "collection:work", "reader", "sample", now).allowed).toBe(true);
    expect(decide(grants, "gamma", owner, "collection:work", "reader", "sample", now).allowed).toBe(false);
    expect(decide(grants, "alpha", owner, "source:records#by_id", "query", "sample", now).allowed).toBe(true);
    expect(decide(grants, "alpha", owner, "source:records", "proposer", "sample", now).allowed).toBe(false);
  });
});

describe("pacing", () => {
  const p = { key: "default", daily_cap: 2, windows: [{ days: [1, 2, 3, 4, 5], from: "09:00", to: "17:00" }], tz: "America/New_York", freeze: [{ from: "2026-12-08", to: "2026-12-08" }] };
  it("finds the next open slot in the recipient's time zone, skipping full days, weekends and freezes", () => {
    const fri = new Date("2026-12-04T20:00:00Z"); // Friday 15:00 in New York
    const s1 = nextSlot(p, p.tz, fri, () => 0)!;
    expect(s1.from.getTime()).toBe(fri.getTime());
    const full = (d: string) => (d === "2026-12-04" || d === "2026-12-07" ? 2 : 0);
    const s2 = nextSlot(p, p.tz, fri, full)!;
    expect(s2.day).toBe("2026-12-09"); // Monday full, Tuesday frozen
    expect(s2.from.toISOString()).toBe("2026-12-09T14:00:00.000Z");
  });
});

describe("email agents", () => {
  async function mailSetup() {
    const transport = new MemoryMailTransport();
    const env = await setup({}, { bindings: { email: new EmailBinding(transport, "valor@valor.test") } });
    const id = await env.eng.createTask({ goal_id: "sample", title: "Mail a note", brief: "Write a short note.", done_when: "A note is sent back.", task_type: "mail-note", preferred_agent: "mailer" });
    await env.tick();
    return { ...env, transport, id };
  }

  it("wakes the agent by mail and accepts a signed reply on the run's token", async () => {
    const { eng, transport, id, tick } = await mailSetup();
    const wake = transport.sent[0];
    expect(wake.to).toBe("mailer@agent.test");
    expect(wake.reply_to).toMatch(new RegExp(`^valor\\+${id}-[a-z0-9]+@valor\\.test$`));
    const r = await handleInboundEmail(eng, {
      message_id: "<r1@agent.test>",
      from: "Mailer <mailer@agent.test>",
      to: [wake.reply_to],
      subject: `Re: ${wake.subject}`,
      text: "Status: done\nHere is the note.\nCost: $0.02",
      authentication_results: "mx.valor.test; dkim=pass header.d=agent.test",
    });
    expect(r.result).toBe("submitted");
    await tick();
    expect((await eng.state()).tasks.get(id)!.status).toBe("done");
  });

  it("ignores mail that fails DKIM, comes from someone else, or has no token", async () => {
    const { eng, transport, id } = await mailSetup();
    const base = { message_id: "<x@agent.test>", from: "mailer@agent.test", to: [transport.sent[0].reply_to], subject: "Re", text: "Status: done", authentication_results: "dkim=pass header.d=agent.test" };
    expect((await handleInboundEmail(eng, { ...base, authentication_results: "dkim=fail header.d=agent.test" })).result).toMatch(/DKIM/);
    expect((await handleInboundEmail(eng, { ...base, from: "intruder@agent.test" })).result).toMatch(/sender/);
    expect((await handleInboundEmail(eng, { ...base, to: ["valor@valor.test"] })).result).toMatch(/no task token/);
    expect((await eng.state()).tasks.get(id)!.status).not.toBe("done");
  });
});

describe("evals and learning", () => {
  it("scores an agent on a play's eval cases, and only ever as prepare-only work", async () => {
    const onboarding = (ctx: any) => ({ id: `N-${ctx.task.id}`, title: "Onboarding", body: "Onboarding takes two days and one checklist." });
    const { eng, tick } = await setup({ alpha: does(onboarding), beta: does(note()) });
    const { batch, tasks } = await startEval(eng, "write-note", "alpha");
    await tick();
    const s = await eng.state();
    expect(tasks.every((t) => s.tasks.get(t)!.eval)).toBe(true);
    expect(s.runs.get(s.tasks.get(tasks[0])!.runs[0])!.agent).toBe("alpha");
    const rep = await reportEval(eng, batch);
    expect(rep).toMatchObject({ complete: true, score: 1, passed: true });
    expect((await eng.state()).evalStatus.get("alpha")!.get("note")!.score).toBe(1);
  });

  it("turns an owner correction into a proposed eval case, never applied silently", async () => {
    const { eng, tick, correct } = await setup({ beta: does(note()), alpha: does(note()), gamma: does(note()) });
    const { startPlayRun } = await import("../src/engine/plays.js");
    await startPlayRun(eng, { play: "write-note", goal: "sample", inputs: { topic: "billing" } });
    await tick();
    const t = [...(await eng.state()).tasks.values()][0];
    await correct(t.id, "note", { after: { title: "Billing", body: "Invoices go out on the first." }, text: "title should name the topic" });
    const r = await learn(eng);
    expect(r.proposals).toBe(1);
    const s = await eng.state();
    expect(inbox(s, eng.ws, eng.now()).find((e) => e.kind === "proposal")!.ask).toMatch(/eval case/);
    expect((await learn(eng)).proposals).toBe(0);
  });
});

describe("approval identity", () => {
  it("accepts local-cli only for the configured principal, and rejects non-owners", async () => {
    const ws = loadWorkspace(join(import.meta.dirname, "fixtures", "ws")).ws;
    const a = new DefaultAuthenticator();
    const base = { id: "C1", at: "2026-12-01T10:00:00Z", about: { kind: "task", id: "T-1" }, verdict: "approve", surface: "cli", reach: "item", reason_tags: [], except: [] } as any;
    expect((await a.verify({ ...base, author: "owner", authenticated_by: { method: "local-cli" } }, "x", "/", ws.config)).status).toBe("verified");
    expect((await a.verify({ ...base, author: "someone-else", authenticated_by: { method: "local-cli" } }, "x", "/", ws.config)).status).toBe("rejected");
    expect((await a.verify({ ...base, author: "agent-alpha", authenticated_by: { method: "local-cli" } }, "x", "/", ws.config)).status).toBe("rejected");
    expect((await a.verify({ ...base, author: "owner", authenticated_by: { method: "chat" } }, "x", "/", ws.config)).status).toBe("pending");
    const root = copyWorkspace();
    expect((await a.verify({ ...base, author: "owner", authenticated_by: { method: "git-signature" } }, join(root, "corrections", "c.yaml"), root, ws.config)).status).toBe("pending");
  });
});

describe("file event store", () => {
  it("appends in order, survives a reopen, and refuses a stale writer", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "valor-ev-")), "events.jsonl");
    const a = new FileEventStore(path);
    await a.append([{ kind: "x", actor: "t", data: { n: 1 } } as any], 0);
    await a.append([{ kind: "x", actor: "t", data: { n: 2 } } as any], 1);
    const b = new FileEventStore(path);
    expect((await b.read()).map((e) => e.data.n)).toEqual([1, 2]);
    await expect(b.append([{ kind: "x", actor: "t", data: {} } as any], 1)).rejects.toBeInstanceOf(ConcurrencyError);
    void MIN;
  });
});
