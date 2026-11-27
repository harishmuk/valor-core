import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import YAML from "yaml";
import { does } from "../src/agents/fixture.js";
import { startPlayRun } from "../src/engine/plays.js";
import { inbox, goalStatus } from "../src/engine/queries.js";
import { readiness } from "../src/engine/readiness.js";
import { pollSource } from "../src/engine/poll.js";
import { loadWorkspace } from "../src/workspace/load.js";
import { MemorySecretStore } from "../src/adapters/secrets.js";
import { GcpSecretStore, GcsObjectStore, GmailMailTransport, bodyHash, gmailConnector, gmailRow, rfc822 } from "../src/adapters/google.js";
import { copyWorkspace, HOUR, setup } from "./helpers.js";

const message = (ctx: any) => ({ id: `M-${ctx.task.id}`, to: ctx.task.inputs.recipient, body: "Hello, one short question." });
const send = (eng: any, recipient = "dana@example.test") => startPlayRun(eng, { play: "send-message", goal: "sample", inputs: { recipient, account: "box-1", tz: "America/New_York" } });

function rehearsalWorkspace() {
  const root = copyWorkspace();
  const f = join(root, "valor.yaml");
  writeFileSync(f, YAML.stringify({ ...YAML.parse(readFileSync(f, "utf8")), mode: "rehearsal" }));
  return root;
}

describe("rehearsal mode", () => {
  it("runs the play up to the go-ahead, holds it once, and releases it only when the workspace goes live", async () => {
    const { eng, tick, clock, correct, fixture } = await setup({ alpha: does(message) }, { root: rehearsalWorkspace() });
    expect(eng.ws.config.mode).toBe("rehearsal");
    await send(eng);
    await tick();
    const item = inbox(await eng.state(), eng.ws, eng.now()).find((i) => i.kind === "approval")!;
    await correct(item.id, "approve");
    // past the slot, and on for days: held once, never released, no slot churn
    for (let i = 0; i < 30; i++) {
      clock.advance(4 * HOUR);
      await tick();
    }
    let s = await eng.state();
    expect(fixture.log.some((l) => l.kind === "go")).toBe(false);
    expect(s.events.filter((e) => e.kind === "goahead.held")).toHaveLength(1);
    expect(s.events.filter((e) => e.kind === "goahead.expired")).toHaveLength(0);
    const t = [...s.tasks.values()][0];
    expect(t.status).toBe("awaiting_approval");
    // going live is a change to valor.yaml; the held go-ahead then takes a fresh slot and is released
    (eng.ws.config as any).mode = "live";
    for (let i = 0; i < 24; i++) {
      clock.advance(3 * HOUR);
      await tick();
    }
    s = await eng.state();
    expect(fixture.log.some((l) => l.kind === "go")).toBe(true);
    expect(s.tasks.get(t.id)!.status).toBe("done");
  });

  it("still runs guards in rehearsal, so a blocked send shows up before going live", async () => {
    const { eng, tick, correct, clock } = await setup({ alpha: does(message) }, { root: rehearsalWorkspace() });
    await eng.ingestEvent("inbox", { message_id: "m-1", from: "dana@example.test", subject: "unsubscribe me" });
    await send(eng);
    await tick();
    const item = inbox(await eng.state(), eng.ws, eng.now()).find((i) => i.kind === "approval")!;
    await correct(item.id, "approve");
    clock.advance(5 * HOUR);
    await tick();
    const s = await eng.state();
    expect(s.events.some((e) => e.kind === "goahead.blocked")).toBe(true);
    expect(s.events.some((e) => e.kind === "goahead.held")).toBe(false);
  });
});

describe("valor doctor", () => {
  it("lists what stands between a workspace and going live, without changing anything", async () => {
    const root = rehearsalWorkspace();
    const { ws, issues } = loadWorkspace(root);
    const r = await readiness(ws, issues, new MemorySecretStore({}));
    const todo = r.filter((x) => x.status === "todo").map((x) => x.message);
    expect(r.find((x) => x.area === "mode")!.message).toContain("rehearsal");
    expect(todo).toContain("alpha is a fixture: set reach to email (an address) or mcp");
    expect(todo.some((m) => m.includes("recorded fixture data") && m.includes("records"))).toBe(true);
    expect(todo).toContain("the event store is in memory, so the ledger is lost when the process exits");
    expect(todo.some((m) => m.startsWith("owner owner has no signing key"))).toBe(true);
  });
});

describe("valor poll", () => {
  it("delivers each new source row to listeners exactly once, however often it runs", async () => {
    const root = copyWorkspace();
    mkdirSync(join(root, "sources", "data"), { recursive: true });
    writeFileSync(join(root, "sources", "data", "inbox.json"), JSON.stringify({ recent: [{ message_id: "a1", from: "pat@client.test", subject: "Need a note", sent_at: "2026-12-01T09:00:00Z" }, { message_id: "a2", from: "x@elsewhere.test", subject: "hi", sent_at: "2026-12-01T09:01:00Z" }] }));
    writeFileSync(join(root, "sources", "inbox.yaml"), YAML.stringify({ id: "inbox", kind: "email", connector: { type: "fixture", data: "sources/data/inbox.json" }, queries: { recent: { params: [] } } }));
    const { eng } = await setup({}, { root });
    const first = await pollSource(eng, "inbox", "recent");
    expect(first.delivered).toBe(2);
    const seen = (await eng.state()).events.filter((e) => e.kind === "listener.event").length;
    const second = await pollSource(eng, "inbox", "recent");
    expect(second).toMatchObject({ rows: 2, delivered: 0, skipped: 2 });
    const s = await eng.state();
    expect([...s.playRuns.values()].filter((p) => p.play_id === "write-note")).toHaveLength(1);
    expect(s.events.filter((e) => e.kind === "listener.event")).toHaveLength(seen);
  });
});

describe("deployment profile", () => {
  it("VALOR_PROFILE swaps adapters and mailbox only; mode and owners stay in valor.yaml", () => {
    const root = copyWorkspace();
    writeFileSync(join(root, "valor.gcp.yaml"), YAML.stringify({ adapters: { objects: { kind: "gcs", bucket: "b" } }, mode: "live" }));
    process.env.VALOR_PROFILE = "gcp";
    try {
      const { ws, issues } = loadWorkspace(root);
      expect((ws.config.adapters.objects as any).kind).toBe("gcs");
      expect((ws.config.adapters.events as any).kind).toBe("memory");
      expect(issues.some((i) => i.message.includes("not mode"))).toBe(true);
    } finally {
      delete process.env.VALOR_PROFILE;
    }
  });
});

describe("valor init", () => {
  it("scaffolds a rehearsal workspace with the Google deployment template, and it validates", () => {
    const dir = join(mkdtempSync(join(tmpdir(), "valor-init-")), "acme");
    const cli = resolve(import.meta.dirname, "../src/cli/main.ts");
    const tsx = resolve(import.meta.dirname, "../node_modules/.bin/tsx");
    execFileSync(tsx, [cli, "init", dir, "--owner", "pat", "--email", "pat@acme.test", "--deploy", "gcp"], { encoding: "utf8" });
    const cfg = YAML.parse(readFileSync(join(dir, "valor.yaml"), "utf8"));
    expect(cfg).toMatchObject({ name: "acme", mode: "rehearsal", owners: { pat: { email: "pat@acme.test" } } });
    for (const f of ["deploy/setup.sh", "deploy/tick.sh", "deploy/Dockerfile", "deploy/polls", "valor.gcp.yaml"]) expect(existsSync(join(dir, f))).toBe(true);
    expect(execFileSync(tsx, [cli, "validate", "--root", dir], { encoding: "utf8" }).trim()).toBe("ok");
  });
});

// ------------------------------------------------------------------ Google adapters, against a fake fetch

type Call = { url: string; init?: RequestInit };
function fakeFetch(routes: [RegExp, (c: Call) => { status?: number; json?: unknown; body?: string }][]) {
  const calls: Call[] = [];
  const f = (async (url: string, init?: RequestInit) => {
    const c = { url: String(url), init };
    calls.push(c);
    const r = routes.find(([re]) => re.test(c.url));
    if (!r) return new Response("not found", { status: 404 });
    const out = r[1](c);
    return new Response(out.body ?? JSON.stringify(out.json ?? {}), { status: out.status ?? 200 });
  }) as unknown as typeof fetch;
  return { f, calls };
}
const token = async () => "tok";

describe("Google adapters", () => {
  it("Secret Manager reads the latest version, and caches it", async () => {
    const { f, calls } = fakeFetch([[/secretmanager.*\/secrets\/valor-crm\/versions\/latest:access/, () => ({ json: { payload: { data: Buffer.from("s3cret").toString("base64") } } })]]);
    const s = new GcpSecretStore({ project: "p", prefix: "valor-", token, fetch: f });
    expect(await s.get("secret://crm")).toBe("s3cret");
    await s.get("secret://crm");
    expect(calls).toHaveLength(1);
    expect((calls[0].init!.headers as any).authorization).toBe("Bearer tok");
    await expect(s.get("secret://missing")).rejects.toThrow(/not readable/);
  });

  it("GCS stores content-addressed objects; an existing object is not an error", async () => {
    const stored = new Map<string, Buffer>();
    const { f } = fakeFetch([
      [/upload\/storage.*name=([^&]+)/, (c) => {
        const name = decodeURIComponent(/name=([^&]+)/.exec(c.url)![1]);
        if (stored.has(name)) return { status: 412 };
        stored.set(name, Buffer.from(c.init!.body as Uint8Array));
        return { json: {} };
      }],
      [/storage\/v1\/b\/bkt\/o\/(.+)\?alt=media/, (c) => ({ body: stored.get(decodeURIComponent(/o\/(.+)\?alt/.exec(c.url)![1]))!.toString() })],
    ]);
    const g = new GcsObjectStore({ bucket: "bkt", token, fetch: f });
    const a = await g.put(Buffer.from("evidence"));
    const b = await g.put(Buffer.from("evidence"));
    expect(a).toEqual(b);
    expect(a.ref).toMatch(/^object:\/\/[0-9a-f]{64}$/);
    expect((await g.get(a.ref)).toString()).toBe("evidence");
  });

  it("Gmail transport sends threaded plain text, and only to registered agent addresses", async () => {
    const { f, calls } = fakeFetch([[/gmail.*messages\/send/, () => ({ json: { id: "x" } })]]);
    const t = new GmailMailTransport({ token, fetch: f, allow: (to) => to === "dots@agents.test" });
    const m = { from: "valor@ws.test", to: "dots@agents.test", reply_to: "valor+T-1-abc@ws.test", subject: "[T-1] Research Dana – Harbor Lane", text: "Line one\nLine two", references: "<T-1@valor>" };
    await t.send(m);
    const raw = Buffer.from(JSON.parse(calls[0].init!.body as string).raw, "base64url").toString("utf8");
    expect(raw).toBe(rfc822(m));
    expect(raw).toContain("Reply-To: valor+T-1-abc@ws.test");
    expect(raw).toContain("Subject: =?UTF-8?B?");
    expect(raw).toContain("In-Reply-To: <T-1@valor>");
    await expect(t.send({ ...m, to: "prospect@company.test" })).rejects.toThrow(/not a registered agent/);
    expect(calls).toHaveLength(1);
  });

  const msg = (id: string, headers: Record<string, string>, text: string) => ({
    id,
    threadId: `th-${id}`,
    internalDate: String(Date.parse("2026-12-15T13:12:00Z")),
    payload: { mimeType: "multipart/alternative", headers: Object.entries(headers).map(([name, value]) => ({ name, value })), parts: [{ mimeType: "text/plain", body: { data: Buffer.from(text).toString("base64url") } }, { mimeType: "text/html", body: { data: "" } }] },
  });

  it("a Gmail message becomes a source row whose kind is decided by code", () => {
    const box = "harish@outreach.test";
    expect(gmailRow(msg("1", { From: `Harish <${box}>`, To: "Dana <dana@harbor.test>", Subject: "Second DC?" }, "Hi Dana,  \r\nbody\r\n"), box)).toMatchObject({ kind: "sent", from: box, to: "dana@harbor.test", body_sha256: bodyHash("Hi Dana,\nbody") });
    expect(gmailRow(msg("2", { From: "Dana <dana@harbor.test>", To: box, Subject: "Re: Second DC?" }, "Sounds good"), box)).toMatchObject({ kind: "reply", from: "dana@harbor.test", text: "Sounds good" });
    expect(gmailRow(msg("3", { From: "Mail Delivery Subsystem <mailer-daemon@googlemail.com>", To: box, Subject: "Delivery Status Notification (Failure)", "X-Failed-Recipients": "Gone@Harbor.test" }, "Address not found"), box)).toMatchObject({ kind: "bounce", recipient: "gone@harbor.test" });
    expect(gmailRow(msg("4", { From: "lee@brightfold.test", To: box, Subject: "Out of office", "Auto-Submitted": "auto-replied" }, "Back Monday"), box)).toMatchObject({ kind: "auto_reply" });
  });

  it("the Gmail connector runs the query's search with a read-only grant from the secret store", async () => {
    const { f, calls } = fakeFetch([
      [/oauth2\.googleapis\.com\/token/, () => ({ json: { access_token: "ro-token", expires_in: 3600 } })],
      [/messages\?maxResults=50&q=/, () => ({ json: { messages: [{ id: "m1" }] } })],
      [/messages\/m1\?format=full/, () => ({ json: msg("m1", { From: "harish@outreach.test", To: "dana@harbor.test", Subject: "Hi" }, "Hello") })],
    ]);
    const source: any = { id: "mailbox", connector: { type: "gmail", mailbox: "harish@outreach.test" }, credentials: "secret://mailbox-readonly", queries: { sent: { params: ["to"], q: "in:sent to:{to}" } } };
    const secrets = new MemorySecretStore({ "mailbox-readonly": JSON.stringify({ client_id: "c", client_secret: "s", refresh_token: "r" }) });
    const rows = await gmailConnector(f).query(source, "sent", { to: "dana@harbor.test" }, { secrets, root: "." });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ message_id: "m1", kind: "sent", to: "dana@harbor.test" });
    expect(decodeURIComponent(calls[1].url)).toContain("q=in:sent to:dana@harbor.test");
    expect((calls[1].init!.headers as any).authorization).toBe("Bearer ro-token");
    expect(calls.every((c) => !c.init?.method || c.init.method === "GET" || c.url.includes("oauth2"))).toBe(true);
  });

  it("one mailbox source can read several sending lanes, each with its own read-only grant", async () => {
    const seen: string[] = [];
    const { f } = fakeFetch([
      [/oauth2\.googleapis\.com\/token/, (c) => {
        const rt = new URLSearchParams(String(c.init!.body)).get("refresh_token")!;
        return { json: { access_token: `tok-${rt}`, expires_in: 3600 } };
      }],
      [/messages\?maxResults/, (c) => {
        const who = String((c.init!.headers as any).authorization).endsWith("r1") ? "m1" : "m2";
        seen.push(who);
        return { json: { messages: [{ id: who }] } };
      }],
      [/messages\/m1\?/, () => ({ json: msg("m1", { From: "a@lane1.test", To: "dana@harbor.test", Subject: "Hi" }, "Hello") })],
      [/messages\/m2\?/, () => ({ json: msg("m2", { From: "b@lane2.test", To: "lee@bright.test", Subject: "Hi" }, "Hello") })],
    ]);
    const source: any = { id: "mailbox", connector: { type: "gmail", mailboxes: [{ mailbox: "A@lane1.test", credentials: "secret://a" }, { mailbox: "b@lane2.test", credentials: "secret://b" }] }, queries: { recent: { params: [], q: "newer_than:2d" } } };
    const secrets = new MemorySecretStore({ a: JSON.stringify({ client_id: "c", client_secret: "s", refresh_token: "r1" }), b: JSON.stringify({ client_id: "c", client_secret: "s", refresh_token: "r2" }) });
    const rows = await gmailConnector(f).query(source, "recent", {}, { secrets, root: "." });
    expect(seen).toEqual(["m1", "m2"]);
    expect(rows.map((r) => [r.mailbox, r.kind])).toEqual([["a@lane1.test", "sent"], ["b@lane2.test", "sent"]]);
  });
});
