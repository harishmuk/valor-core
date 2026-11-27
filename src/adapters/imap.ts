import { createHash } from "node:crypto";
import type { SourceDef, ResourceDef } from "../workspace/schema.js";
import type { SecretStore } from "./secrets.js";
import type { Connector } from "../engine/sources.js";
import type { Actuator } from "../engine/actuators.js";
import { addr, addrs, bodyHash, classifyMail } from "./google.js";

/**
 * Every mailbox, connected one uniform way: IMAP to read, SMTP to send, a provider preset for hosts and folders, and
 * one password per mailbox kept in VALOR's vault. Google Workspace and Gmail (an app password: Google refuses the
 * account password over IMAP/SMTP), Namecheap Private Email, Zoho, Fastmail, or any server given by host.
 * Passwords are the one exception to "tokens, not passwords": many providers offer nothing else, and one way for
 * every mailbox is worth more. The password is stored only as a secret (`valor mailbox add` puts it there straight
 * from a hidden prompt), read only by VALOR's own adapters, and never shown to an agent.
 *
 * Secret value: {"user": "...", "password": "..."} as JSON, or the bare password (the user is then the address).
 */

export interface MailServer {
  host: string;
  port: number;
  secure: boolean;
}

/** Known providers, so a workspace names one instead of copying host settings. Explicit settings win. */
export interface MailProvider {
  imap: MailServer;
  smtp: MailServer;
  sent_folder: string;
  /** the provider files every SMTP send in Sent itself, so VALOR must not file a second copy */
  smtp_saves_sent?: boolean;
  /** what the vault holds for this provider */
  password_hint: string;
}
export const MAIL_PROVIDERS: Record<string, MailProvider> = {
  google: { imap: { host: "imap.gmail.com", port: 993, secure: true }, smtp: { host: "smtp.gmail.com", port: 465, secure: true }, sent_folder: "[Gmail]/Sent Mail", smtp_saves_sent: true, password_hint: "a Google app password (2-step verification on; myaccount.google.com/apppasswords), not the account password" },
  "namecheap-private-email": { imap: { host: "mail.privateemail.com", port: 993, secure: true }, smtp: { host: "mail.privateemail.com", port: 465, secure: true }, sent_folder: "Sent", password_hint: "the mailbox password" },
  zoho: { imap: { host: "imap.zoho.com", port: 993, secure: true }, smtp: { host: "smtp.zoho.com", port: 465, secure: true }, sent_folder: "Sent", password_hint: "an app-specific password if 2FA is on, else the mailbox password" },
  fastmail: { imap: { host: "imap.fastmail.com", port: 993, secure: true }, smtp: { host: "smtp.fastmail.com", port: 465, secure: true }, sent_folder: "Sent", password_hint: "a Fastmail app password" },
};

export interface MailLogin {
  user: string;
  pass: string;
}

export async function mailLogin(secrets: SecretStore, ref: string, mailbox: string): Promise<MailLogin> {
  const v = (await secrets.get(ref)).trim();
  if (v.startsWith("{")) {
    const j = JSON.parse(v);
    return { user: String(j.user ?? j.username ?? mailbox), pass: String(j.password ?? j.pass) };
  }
  return { user: mailbox, pass: v };
}

export function servers(c: any): { imap: MailServer; smtp: MailServer; sent: string; inbox: string; smtpSavesSent: boolean } {
  const p = c.provider ? MAIL_PROVIDERS[String(c.provider)] : undefined;
  if (c.provider && !p) throw new Error(`unknown mail provider ${c.provider}; known: ${Object.keys(MAIL_PROVIDERS).join(", ")}`);
  const pick = (k: "imap" | "smtp", port: number): MailServer => ({ host: String(c[k]?.host ?? p?.[k].host ?? ""), port: Number(c[k]?.port ?? p?.[k].port ?? port), secure: c[k]?.secure ?? p?.[k].secure ?? true });
  const out = { imap: pick("imap", 993), smtp: pick("smtp", 465), sent: String(c.folders?.sent ?? c.sent_folder ?? p?.sent_folder ?? "Sent"), inbox: String(c.folders?.inbox ?? "INBOX"), smtpSavesSent: Boolean(c.smtp_saves_sent ?? p?.smtp_saves_sent ?? false) };
  if (!out.imap.host || !out.smtp.host) throw new Error(`mailbox needs a provider (${Object.keys(MAIL_PROVIDERS).join(", ")}) or imap and smtp hosts`);
  return out;
}

// ------------------------------------------------------------------ ports (real ones below; tests pass fakes)

export interface ImapSession {
  /** opens a folder; read-only unless VALOR is filing a message it just sent */
  open(folder: string, readOnly: boolean): Promise<void>;
  /** uids matching { to?, from?, since?, header? } in the open folder */
  search(q: { to?: string; from?: string; since?: Date; header?: Record<string, string> }): Promise<number[]>;
  /** raw RFC 822 source and arrival time for each uid */
  fetch(uids: number[]): Promise<{ uid: number; source: Buffer; date?: Date }[]>;
  append(folder: string, raw: Buffer, flags: string[]): Promise<void>;
  close(): Promise<void>;
}
export type ImapFactory = (server: MailServer, login: MailLogin) => Promise<ImapSession>;
export type SmtpFactory = (server: MailServer, login: MailLogin) => { send(envelope: { from: string; to: string[] }, raw: Buffer): Promise<void>; verify(): Promise<void> };

export const imapflowFactory: ImapFactory = async (server, login) => {
  const { ImapFlow } = await import("imapflow");
  const client = new ImapFlow({ host: server.host, port: server.port, secure: server.secure, auth: { user: login.user, pass: login.pass }, logger: false });
  await client.connect();
  return {
    async open(folder, readOnly) {
      await client.mailboxOpen(folder, { readOnly });
    },
    async search(q) {
      const r = await client.search({ ...(q.to ? { to: q.to } : {}), ...(q.from ? { from: q.from } : {}), ...(q.since ? { since: q.since } : {}), ...(q.header ? { header: q.header } : {}) }, { uid: true });
      return Array.isArray(r) ? r : [];
    },
    async fetch(uids) {
      const out: { uid: number; source: Buffer; date?: Date }[] = [];
      if (!uids.length) return out;
      for await (const m of client.fetch(uids.join(","), { uid: true, source: true, internalDate: true }, { uid: true })) {
        const d = m.internalDate;
        out.push({ uid: m.uid, source: m.source as Buffer, date: d ? new Date(d as any) : undefined });
      }
      return out;
    },
    async append(folder, raw, flags) {
      await client.append(folder, raw, flags);
    },
    async close() {
      await client.logout().catch(() => undefined);
    },
  };
};

export const nodemailerFactory: SmtpFactory = (server, login) => {
  const transport = async () => (await import("nodemailer")).default.createTransport({ host: server.host, port: server.port, secure: server.secure, auth: { user: login.user, pass: login.pass } });
  return {
    async send(envelope, raw) {
      await (await transport()).sendMail({ envelope, raw });
    },
    /** logs in and says hello; sends nothing */
    async verify() {
      await (await transport()).verify();
    },
  };
};

// ------------------------------------------------------------------ reading: a read-only source over IMAP

const bare = (id: unknown) => String(id ?? "").trim().replace(/^<|>$/g, "");

/** One message as a mailbox source row, the same shape the Gmail connector returns. */
export async function imapRow(source: Buffer, mailbox: string, folder: string, date?: Date): Promise<Record<string, unknown>> {
  const { simpleParser } = await import("mailparser");
  const m = await simpleParser(source);
  const h: Record<string, string> = {};
  for (const [k, v] of m.headers) h[k.toLowerCase()] = typeof v === "string" ? v : (v as any)?.text ?? (v as any)?.value ?? JSON.stringify(v);
  const fromText = m.from?.text ?? "";
  const toText = Array.isArray(m.to) ? m.to.map((x) => x.text).join(", ") : m.to?.text ?? "";
  const from = addr(fromText);
  const to = addrs(toText);
  const text = m.text ?? "";
  const refs = (Array.isArray(m.references) ? m.references : m.references ? [m.references] : []).map(bare);
  const message_id = bare(m.messageId);
  const { kind, recipient } = classifyMail(h, from, mailbox, text);
  return {
    message_id,
    rfc822_id: message_id,
    thread_id: refs[0] || bare(m.inReplyTo) || message_id,
    ...(m.inReplyTo ? { in_reply_to: bare(m.inReplyTo) } : {}),
    kind,
    from,
    to: to.length === 1 ? to[0] : to.join(","),
    subject: m.subject ?? "",
    text,
    body_sha256: bodyHash(text),
    sent_at: (m.date ?? date ?? new Date(0)).toISOString(),
    mailbox: mailbox.toLowerCase(),
    folder,
    ...(recipient ? { recipient } : {}),
    ...(h["authentication-results"] ? { authentication_results: h["authentication-results"] } : {}),
  };
}

/**
 * connector: { type: mailbox, provider: google | namecheap-private-email | ..., mailboxes: [{ mailbox: a@d1, credentials: secret://mailbox-a }, ...] }
 *            (or imap: { host, port, secure }, folders: { sent: Sent, inbox: INBOX })
 * queries:   sent: { params: [to], folder: sent }, replies: { params: [from], folder: inbox },
 *            recent: { params: [], folders: [inbox, sent], since: 2d }   (polled every tick)
 * Folders open read-only; nothing is flagged, moved or deleted. Newest first, at most `max` (50) per folder.
 */
export function imapConnector(factory: ImapFactory = imapflowFactory, now: () => Date = () => new Date()): Connector {
  return {
    async query(source: SourceDef, query, params, { secrets }) {
      const c = source.connector as any;
      const q = source.queries[query] as any;
      const wanted: string[] = q.folders ?? [q.folder ?? "inbox"];
      const since = q.since ? new Date(now().getTime() - duration(String(q.since))) : undefined;
      const boxes: { mailbox: string; credentials?: string; provider?: string }[] = c.mailboxes ?? [{ mailbox: c.mailbox, credentials: source.credentials }];
      const rows: Record<string, unknown>[] = [];
      for (const box of boxes) {
        const cred = box.credentials ?? source.credentials;
        if (!cred) throw new Error(`${source.id}: mailbox ${box.mailbox} has no credentials`);
        const srv = servers({ ...c, ...box });
        const folders = wanted.map((f) => (f === "sent" ? srv.sent : f === "inbox" ? srv.inbox : f));
        const session = await factory(srv.imap, await mailLogin(secrets, cred, box.mailbox));
        try {
          for (const folder of folders) {
            await session.open(folder, true);
            const uids = await session.search({ to: params.to as string | undefined, from: params.from as string | undefined, since });
            const newest = uids.sort((a, b) => a - b).slice(-Number(q.max ?? 50));
            for (const m of await session.fetch(newest)) rows.push(await imapRow(m.source, box.mailbox, folder, m.date));
          }
        } finally {
          await session.close();
        }
      }
      // IMAP search is substring; keep exact address matches only
      const exact = rows.filter((r) => (!params.to || String(r.to).split(",").includes(String(params.to).toLowerCase())) && (!params.from || r.from === String(params.from).toLowerCase()));
      return exact.sort((a, b) => String(b.sent_at).localeCompare(String(a.sent_at)));
    },
  };
}

function duration(s: string): number {
  const m = /^(\d+)\s*(m|h|d)$/.exec(s.trim());
  if (!m) throw new Error(`bad duration ${s}`);
  return Number(m[1]) * { m: 60e3, h: 3600e3, d: 86400e3 }[m[2] as "m" | "h" | "d"];
}

// ------------------------------------------------------------------ acting: send from the mailbox over SMTP

/**
 * actuator: { type: mailbox, provider: google | namecheap-private-email | zoho | fastmail, mailbox: a@d1, from_name?: "Alex Rivera" }
 *           (or smtp: { host, port, secure }, imap: {...}, sent_folder: Sent)
 * Action `send`: { to, subject, body, thread_id?, in_reply_to? }. From is always the resource's own mailbox.
 *
 * Exactly once: the Message-ID is derived from the go-ahead's idempotency key, VALOR looks for it in the Sent folder
 * before sending (so a retry after a crash finds it and does not send again), and files the sent message in Sent
 * over IMAP when the provider does not (SMTP alone leaves no copy). The sent folder is then the proof, read back by
 * the source. A mailbox entry may set its own provider, so one source can read Google and Namecheap mailboxes alike.
 */
export function smtpActuator(smtp: SmtpFactory = nodemailerFactory, imap: ImapFactory = imapflowFactory): Actuator {
  return {
    async act(resource: ResourceDef, action, params, { secrets, key, now }) {
      if (action !== "send") throw new Error(`mail resource ${resource.id} has no action ${action}`);
      const c = resource.actuator as any;
      if (!resource.credentials) throw new Error(`mail resource ${resource.id} has no credentials`);
      const mailbox = String(c.mailbox);
      const srv = servers(c);
      const login = await mailLogin(secrets, resource.credentials, mailbox);
      const domain = mailbox.split("@")[1];
      const messageId = `valor.${createHash("sha256").update(key).digest("hex").slice(0, 32)}@${domain}`;
      const thread = bare(params.thread_id);
      const parent = bare(params.in_reply_to) || thread;
      const session = await imap(srv.imap, login);
      try {
        await session.open(srv.sent, false);
        const already = await session.search({ header: { "message-id": `<${messageId}>` } });
        if (!already.length) {
          const MailComposer = (await import("nodemailer/lib/mail-composer/index.js")).default;
          const raw = await new MailComposer({
            from: c.from_name ? { name: String(c.from_name), address: mailbox } : mailbox,
            to: String(params.to),
            subject: String(params.subject ?? ""),
            text: String(params.body ?? ""),
            messageId: `<${messageId}>`,
            date: now,
            ...(parent ? { inReplyTo: `<${parent}>`, references: [...new Set([thread, parent].filter(Boolean))].map((x) => `<${x}>`) } : {}),
            headers: { "X-Valor-Key": key },
          })
            .compile()
            .build();
          await smtp(srv.smtp, login).send({ from: mailbox, to: [String(params.to)] }, raw);
          if (!srv.smtpSavesSent) await session.append(srv.sent, raw, ["\\Seen"]);
        }
      } finally {
        await session.close();
      }
      return { evidence: [{ kind: "message_id", value: messageId }], pointer: { system: resource.id, id: messageId, thread_id: thread || messageId } };
    },
  };
}

/** Logs in to IMAP (opens Sent read-only) and SMTP (says hello) with the vault's password. Sends nothing. */
export async function testMailbox(resource: ResourceDef, secrets: SecretStore, smtp: SmtpFactory = nodemailerFactory, imap: ImapFactory = imapflowFactory): Promise<{ imap: string; smtp: string }> {
  const c = resource.actuator as any;
  if (!resource.credentials) throw new Error(`mailbox ${resource.id} has no credentials`);
  const srv = servers(c);
  const login = await mailLogin(secrets, resource.credentials, String(c.mailbox));
  const session = await imap(srv.imap, login);
  try {
    await session.open(srv.sent, true);
  } finally {
    await session.close();
  }
  await smtp(srv.smtp, login).verify();
  return { imap: `${srv.imap.host}:${srv.imap.port} ok, folder ${srv.sent} found`, smtp: `${srv.smtp.host}:${srv.smtp.port} ok` };
}
