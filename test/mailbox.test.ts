import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";
import { MemorySecretStore, FileSecretStore } from "../src/adapters/secrets.js";
import { imapConnector, smtpActuator, testMailbox, type ImapFactory, type MailServer, type SmtpFactory } from "../src/adapters/imap.js";
import { dnsConnector } from "../src/adapters/dns.js";
import { bodyHash, GcpSecretStore } from "../src/adapters/google.js";
import { addMailbox, mailboxResourceId, parseCsv, upsertLane } from "../src/cli/mailbox.js";

/** A fake mail provider: folders of raw messages, an SMTP that delivers to it, and a log of every login. */
function fakeProvider(o: { smtpSavesSent?: boolean; sentFolder?: string; password?: string } = {}) {
  const folders = new Map<string, { uid: number; raw: Buffer; date: Date }[]>([["INBOX", []], [o.sentFolder ?? "Sent", []]]);
  const logins: { server: MailServer; user: string }[] = [];
  const smtpSends: { envelope: { from: string; to: string[] }; raw: string }[] = [];
  let uid = 0;
  const header = (raw: Buffer, name: string) => new RegExp(`^${name}:\\s*(.*(?:\\r?\\n[ \\t].*)*)`, "im").exec(raw.toString("utf8"))?.[1]?.replace(/\r?\n[ \t]+/g, " ").trim() ?? "";
  const check = (login: { pass: string }) => {
    if (o.password && login.pass !== o.password) throw new Error("AUTHENTICATIONFAILED");
  };
  const put = (folder: string, raw: Buffer, date = new Date("2026-12-01T13:00:00Z")) => folders.get(folder)!.push({ uid: ++uid, raw, date });
  const imap: ImapFactory = async (server, login) => {
    check(login);
    logins.push({ server, user: login.user });
    let open = "";
    return {
      async open(f) {
        if (!folders.has(f)) throw new Error(`no folder ${f}`);
        open = f;
      },
      async search(q) {
        return folders
          .get(open)!
          .filter((m) => (!q.to || header(m.raw, "To").toLowerCase().includes(q.to.toLowerCase())) && (!q.from || header(m.raw, "From").toLowerCase().includes(q.from.toLowerCase())) && (!q.since || m.date >= q.since) && Object.entries(q.header ?? {}).every(([k, v]) => header(m.raw, k) === v))
          .map((m) => m.uid);
      },
      async fetch(uids) {
        return folders.get(open)!.filter((m) => uids.includes(m.uid)).map((m) => ({ uid: m.uid, source: m.raw, date: m.date }));
      },
      async append(f, raw) {
        put(f, raw);
      },
      async close() {},
    };
  };
  const smtp: SmtpFactory = (server, login) => ({
    async send(envelope, raw) {
      check(login);
      smtpSends.push({ envelope, raw: raw.toString("utf8") });
      if (o.smtpSavesSent) put(o.sentFolder ?? "Sent", raw);
    },
    async verify() {
      check(login);
      logins.push({ server, user: login.user });
    },
  });
  const inbound = (lines: string[], date = new Date("2026-12-01T13:00:00Z")) => put("INBOX", Buffer.from(lines.join("\r\n")), date);
  return { folders, logins, smtpSends, imap, smtp, inbound, header };
}

const now = new Date("2026-12-01T13:00:00Z");
const resource = (actuator: Record<string, unknown>) => ({ id: "mailbox-alex", kind: "mailbox", actuator: { type: "mailbox", mailbox: "alex@mycintra.test", from_name: "Alex Rivera", ...actuator }, credentials: "secret://mailbox-alex", actions: { send: { params: [], requires: "owner_approval" as const } }, status: "active" as const });
const source = (connector: Record<string, unknown>) => ({
  id: "mailbox",
  connector: { type: "mailbox", ...connector },
  queries: { sent: { params: ["to"], folder: "sent" }, replies: { params: ["from"], folder: "inbox" }, recent: { params: [], folders: ["inbox", "sent"], since: "2d" } },
}) as any;
const secrets = () => new MemorySecretStore({ "mailbox-alex": "pw-alex", "mailbox-sam": JSON.stringify({ user: "sam-login", password: "pw-sam" }) });

describe("mailboxes over IMAP and SMTP, one way for every provider", () => {
  it("sends the approved email once from the mailbox, files it in Sent, and a retry with the same key sends nothing", async () => {
    const p = fakeProvider({ password: "pw-alex" });
    const act = smtpActuator(p.smtp, p.imap);
    const ctx = { secrets: secrets(), root: "/", key: "goal:dana@x.test:1", now };
    const r = await act.act(resource({ provider: "namecheap-private-email" }) as any, "send", { to: "dana@harbor.test", subject: "Columbus DC?", body: "Hi Dana,\n\nOne question.\n\nAlex" }, ctx);
    expect(p.smtpSends).toHaveLength(1);
    expect(p.smtpSends[0].envelope).toEqual({ from: "alex@mycintra.test", to: ["dana@harbor.test"] });
    expect(p.logins[0].server).toEqual({ host: "mail.privateemail.com", port: 993, secure: true });
    expect(p.header(Buffer.from(p.smtpSends[0].raw), "From")).toBe("Alex Rivera <alex@mycintra.test>");
    expect(p.header(Buffer.from(p.smtpSends[0].raw), "X-Valor-Key")).toBe("goal:dana@x.test:1");
    expect(p.folders.get("Sent")).toHaveLength(1);
    expect(r.pointer).toEqual({ system: "mailbox-alex", id: r.evidence[0].value, thread_id: r.evidence[0].value });
    // a crash after sending, then a retry: the Message-ID comes from the key, so Sent already has it
    await act.act(resource({ provider: "namecheap-private-email" }) as any, "send", { to: "dana@harbor.test", subject: "Columbus DC?", body: "Hi Dana,\n\nOne question.\n\nAlex" }, ctx);
    expect(p.smtpSends).toHaveLength(1);
    expect(p.folders.get("Sent")).toHaveLength(1);
  });

  it("Google: the same resource with provider google (app password); Gmail files the send itself, so VALOR does not add a copy", async () => {
    const p = fakeProvider({ smtpSavesSent: true, sentFolder: "[Gmail]/Sent Mail" });
    await smtpActuator(p.smtp, p.imap).act(resource({ provider: "google", mailbox: "alex@buycintra.test" }) as any, "send", { to: "dana@harbor.test", subject: "Hi", body: "Hello" }, { secrets: secrets(), root: "/", key: "k1", now });
    expect(p.logins[0].server.host).toBe("imap.gmail.com");
    expect(p.folders.get("[Gmail]/Sent Mail")).toHaveLength(1);
  });

  it("follow-ups and replies keep the thread: In-Reply-To and References name the first message", async () => {
    const p = fakeProvider();
    const act = smtpActuator(p.smtp, p.imap);
    const ctx = { secrets: secrets(), root: "/", now };
    const first = await act.act(resource({ provider: "zoho" }) as any, "send", { to: "dana@harbor.test", subject: "Hi", body: "One" }, { ...ctx, key: "k:1" });
    await act.act(resource({ provider: "zoho" }) as any, "send", { to: "dana@harbor.test", subject: "Re: Hi", body: "Two", thread_id: first.pointer!.thread_id }, { ...ctx, key: "k:2" });
    const raw = Buffer.from(p.smtpSends[1].raw);
    expect(p.header(raw, "In-Reply-To")).toBe(`<${first.pointer!.id}>`);
    expect(p.header(raw, "References")).toBe(`<${first.pointer!.id}>`);
  });

  it("reads sent folders and inboxes of several mailboxes (any provider each) as one read-only source; kind decided by code", async () => {
    const alex = fakeProvider();
    const sam = fakeProvider({ sentFolder: "[Gmail]/Sent Mail" });
    const byHost: ImapFactory = (server, login) => (server.host === "imap.gmail.com" ? sam.imap : alex.imap)(server, login);
    const act = smtpActuator(alex.smtp, alex.imap);
    const sentR = await act.act(resource({ provider: "namecheap-private-email" }) as any, "send", { to: "dana@harbor.test", subject: "Hi", body: "Hello Dana  \n\nAlex\n" }, { secrets: secrets(), root: "/", key: "k", now });
    alex.inbound(["From: Dana <dana@harbor.test>", "To: alex@mycintra.test", "Subject: Re: Hi", `Message-ID: <r1@harbor.test>`, `In-Reply-To: <${sentR.pointer!.id}>`, `References: <${sentR.pointer!.id}>`, "Date: Tue, 01 Dec 2026 15:00:00 +0000", "", "Sounds good, tell me more."]);
    alex.inbound(["From: Mail Delivery System <MAILER-DAEMON@mx.test>", "To: alex@mycintra.test", "Subject: Undeliverable: Hi", "Message-ID: <b1@mx.test>", "X-Failed-Recipients: gone@nowhere.test", "Date: Tue, 01 Dec 2026 14:00:00 +0000", "", "Delivery has failed."]);
    sam.inbound(["From: lee@bright.test", "To: sam@buycintra.test", "Subject: Out of office", "Auto-Submitted: auto-replied", "Message-ID: <a1@bright.test>", "Date: Tue, 01 Dec 2026 12:00:00 +0000", "", "Away."]);
    const conn = imapConnector(byHost, () => now);
    const src = source({ mailboxes: [{ mailbox: "alex@mycintra.test", credentials: "secret://mailbox-alex", provider: "namecheap-private-email" }, { mailbox: "sam@buycintra.test", credentials: "secret://mailbox-sam", provider: "google" }] });
    const sent = await conn.query(src, "sent", { to: "dana@harbor.test" }, { secrets: secrets(), root: "/" });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ kind: "sent", message_id: sentR.pointer!.id, body_sha256: bodyHash("Hello Dana  \n\nAlex\n"), mailbox: "alex@mycintra.test", folder: "Sent" });
    const recent = await conn.query(src, "recent", {}, { secrets: secrets(), root: "/" });
    const kinds = Object.fromEntries(recent.map((r) => [r.message_id, r.kind]));
    expect(kinds).toMatchObject({ "r1@harbor.test": "reply", "b1@mx.test": "bounce", "a1@bright.test": "auto_reply", [sentR.pointer!.id]: "sent" });
    expect(recent.find((r) => r.message_id === "r1@harbor.test")).toMatchObject({ thread_id: sentR.pointer!.id, from: "dana@harbor.test", text: "Sounds good, tell me more." });
    expect(recent.find((r) => r.message_id === "b1@mx.test")!.recipient).toBe("gone@nowhere.test");
    // sam logs in as its own user from the JSON secret
    expect(sam.logins.map((l) => l.user)).toContain("sam-login");
    // replies matched exactly by address (IMAP search is substring)
    expect(await conn.query(src, "replies", { from: "ana@harbor.test" }, { secrets: secrets(), root: "/" })).toEqual([]);
  });

  it("valor mailbox add: the password goes into the vault, the mailbox becomes a resource and joins the mailbox source", async () => {
    const root = mkdtempSync(join(tmpdir(), "valor-mbox-"));
    mkdirSync(join(root, "sources"));
    writeFileSync(join(root, "sources/mailbox.yaml"), "# replies and sent folders\nid: mailbox\nkind: email\nconnector: { type: mailbox, mailboxes: [] }\nqueries:\n  sent: { params: [to], folder: sent }\n");
    const vault = new MemorySecretStore();
    const r = await addMailbox(root, vault, { address: "Alex@MyCintra.test", provider: "namecheap-private-email", lane: "alex", name: "Alex Rivera" }, "pw-1");
    expect(r.resource.id).toBe("mailbox-alex");
    expect(await vault.get("secret://mailbox-alex")).toBe("pw-1");
    const res = YAML.parse(readFileSync(r.file, "utf8"));
    expect(res).toMatchObject({ id: "mailbox-alex", credentials: "secret://mailbox-alex", actuator: { type: "mailbox", provider: "namecheap-private-email", mailbox: "alex@mycintra.test", from_name: "Alex Rivera" } });
    expect(readFileSync(r.file, "utf8")).not.toContain("pw-1");
    const srcText = readFileSync(join(root, "sources/mailbox.yaml"), "utf8");
    expect(srcText).toContain("# replies and sent folders");
    expect(YAML.parse(srcText).connector.mailboxes).toEqual([{ mailbox: "alex@mycintra.test", credentials: "secret://mailbox-alex", provider: "namecheap-private-email" }]);
    expect(r.notes.join(" ")).toContain("set resource: mailbox-alex on lane alex");
    // adding the same mailbox again replaces its entry
    await addMailbox(root, vault, { address: "alex@mycintra.test", provider: "namecheap-private-email", lane: "alex" }, "pw-2");
    expect(YAML.parse(readFileSync(join(root, "sources/mailbox.yaml"), "utf8")).connector.mailboxes).toHaveLength(1);
    expect(await vault.get("secret://mailbox-alex")).toBe("pw-2");
    // the login check uses the vault's password and sends nothing
    const p = fakeProvider({ password: "pw-2" });
    const t = await testMailbox(YAML.parse(readFileSync(r.file, "utf8")), vault, p.smtp, p.imap);
    expect(t.imap).toContain("mail.privateemail.com:993 ok");
    expect(p.smtpSends).toHaveLength(0);
    await expect(testMailbox(YAML.parse(readFileSync(r.file, "utf8")), new MemorySecretStore({ "mailbox-alex": "wrong" }), p.smtp, p.imap)).rejects.toThrow(/AUTHENTICATIONFAILED/);
    // an env secret store cannot be written, and an unknown provider is refused
    await expect(addMailbox(root, { get: async () => "" }, { address: "a@b.test", provider: "google" }, "x")).rejects.toThrow(/cannot be written/);
    await expect(addMailbox(root, vault, { address: "a@b.test", provider: "aol" }, "x")).rejects.toThrow(/unknown provider/);
    expect(mailboxResourceId("sam@buycintra.com")).toBe("mailbox-sam-at-buycintra-com");
  });

  it("the file secret store keeps secrets in one owner-only file; Secret Manager creates the secret then adds a version", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "valor-sec-")), ".valor/secrets.json");
    const fs = new FileSecretStore(file);
    await fs.set("secret://mailbox-alex", "pw");
    expect(await fs.get("secret://mailbox-alex")).toBe("pw");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const calls: { url: string; body: any }[] = [];
    const f = (async (url: any, init: any) => {
      calls.push({ url: String(url), body: JSON.parse(init.body) });
      return new Response("{}", { status: String(url).includes("secretId") ? 409 : 200 });
    }) as typeof fetch;
    await new GcpSecretStore({ project: "p", prefix: "valor-", token: async () => "tok", fetch: f }).set("secret://mailbox-alex", "pw");
    expect(calls[0].url).toContain("/projects/p/secrets?secretId=valor-mailbox-alex");
    expect(calls[1].url).toContain("/secrets/valor-mailbox-alex:addVersion");
    expect(Buffer.from(calls[1].body.payload.data, "base64").toString()).toBe("pw");
  });
});

describe("connecting many mailboxes at once", () => {
  it("reads the CSV (quoted values, comments), refuses a password column, and keeps each lane in data/senders.json", () => {
    const rows = parseCsv('address,provider,lane,name,daily_cap\r\n# Namecheap\r\nsam@mycintra.com,namecheap-private-email,sam,"Sam Lee, Cintra",30\r\nana@buycintra.com,google,ana,Ana,\r\n');
    expect(rows).toEqual([
      { address: "sam@mycintra.com", provider: "namecheap-private-email", lane: "sam", name: "Sam Lee, Cintra", daily_cap: "30" },
      { address: "ana@buycintra.com", provider: "google", lane: "ana", name: "Ana", daily_cap: "" },
    ]);
    expect(() => parseCsv("address,provider,password\na@b.com,google,x\n")).toThrow(/password column/);
    const root = mkdtempSync(join(tmpdir(), "valor-lanes-"));
    expect(upsertLane(root, { id: "sam", mailbox: "sam@mycintra.com", resource: "mailbox-sam" })).toBeUndefined();
    mkdirSync(join(root, "data"));
    writeFileSync(join(root, "data/senders.json"), JSON.stringify({ get: [{ id: "sam", postal_address: "1 Main St", status: "warming" }] }));
    upsertLane(root, { id: "sam", name: "Sam Lee", mailbox: "sam@mycintra.com", resource: "mailbox-sam", daily_cap: 30 });
    upsertLane(root, { id: "ana", mailbox: "ana@buycintra.com", resource: "mailbox-ana" });
    expect(JSON.parse(readFileSync(join(root, "data/senders.json"), "utf8")).get).toEqual([
      { id: "sam", postal_address: "1 Main St", status: "warming", name: "Sam Lee", mailbox: "sam@mycintra.com", domain: "mycintra.com", resource: "mailbox-sam", daily_cap: 30 },
      { status: "active", id: "ana", mailbox: "ana@buycintra.com", domain: "buycintra.com", resource: "mailbox-ana" },
    ]);
  });
});

describe("DNS: mail authentication read from public DNS", () => {
  it("reports SPF, DKIM (first selector that resolves), DMARC with its policy, and MX", async () => {
    const zone: Record<string, string[]> = {
      "mycintra.test": ["v=spf1 include:spf.privateemail.com ~all", "google-site-verification=x"],
      "_dmarc.mycintra.test": ["v=DMARC1; p=quarantine; rua=mailto:d@mycintra.test"],
      "default._domainkey.mycintra.test": ["v=DKIM1; k=rsa; p=MIIBIjANBg"],
      "bare.test": [],
    };
    const conn = dnsConnector({ txt: async (n) => zone[n] ?? [], mx: async (n) => (n === "mycintra.test" ? ["mx1.privateemail.com", "mx2.privateemail.com"] : []) });
    const src = { id: "dns", connector: { type: "dns" }, queries: { auth: { params: ["domain"] } } } as any;
    const [ok] = await conn.query(src, "auth", { domain: "MyCintra.test" }, { secrets: new MemorySecretStore(), root: "/" });
    expect(ok).toMatchObject({ domain: "mycintra.test", spf: "v=spf1 include:spf.privateemail.com ~all", dkim: true, dkim_selector: "default", dmarc_policy: "quarantine", mx: ["mx1.privateemail.com", "mx2.privateemail.com"] });
    const [none] = await conn.query(src, "auth", { domain: "bare.test" }, { secrets: new MemorySecretStore(), root: "/" });
    expect(none).toMatchObject({ spf: null, dkim: false, dmarc: null, mx: [] });
    await expect(conn.query(src, "auth", { domain: "not a domain" }, { secrets: new MemorySecretStore(), root: "/" })).rejects.toThrow(/not a domain/);
  });
});
