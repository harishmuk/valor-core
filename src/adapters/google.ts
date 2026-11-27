import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import type { SecretStore } from "./secrets.js";
import type { ObjectStore } from "./objects.js";
import type { MailTransport, OutboundMail } from "../agents/email.js";
import type { Connector } from "../engine/sources.js";
import type { SourceDef } from "../workspace/schema.js";
import { sha256 } from "../util/ids.js";

/**
 * Google reference adapters: Secret Manager (secrets), Cloud Storage (objects), Gmail (VALOR's own mail to agents)
 * and a read-only Gmail connector (a mailbox as a source). They speak the public REST APIs with fetch, so the core
 * takes no Google SDK dependency. Each is one implementation of a core port and can be swapped per deployment.
 */

export type Fetch = typeof fetch;
export type TokenProvider = () => Promise<string>;

/**
 * Application Default Credentials without an SDK: an explicit token in GOOGLE_OAUTH_ACCESS_TOKEN, else the metadata
 * server (Cloud Run, GCE), else the local gcloud login. Tokens are cached until a minute before they expire.
 */
export function adcToken(f: Fetch = fetch): TokenProvider {
  let cached: { token: string; until: number } | undefined;
  return async () => {
    if (process.env.GOOGLE_OAUTH_ACCESS_TOKEN) return process.env.GOOGLE_OAUTH_ACCESS_TOKEN;
    if (cached && Date.now() < cached.until) return cached.token;
    try {
      const res = await f("http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token", { headers: { "Metadata-Flavor": "Google" } });
      if (res.ok) {
        const j: any = await res.json();
        cached = { token: j.access_token, until: Date.now() + (Number(j.expires_in ?? 300) - 60) * 1000 };
        return cached.token;
      }
    } catch {
      // not on Google Cloud: fall through to gcloud
    }
    try {
      return execFileSync("gcloud", ["auth", "print-access-token"], { encoding: "utf8" }).trim();
    } catch {
      throw new Error("no Google credentials: set GOOGLE_OAUTH_ACCESS_TOKEN, run on Google Cloud, or log in with gcloud");
    }
  };
}

/**
 * A user's OAuth grant kept as a secret: JSON {client_id, client_secret, refresh_token}. Used for one mailbox
 * (VALOR's own, or a read-only grant on a mailbox an agent owns). The scope is whatever the grant was made with,
 * so a read-only source gets a gmail.readonly grant and can never send.
 */
export function refreshToken(json: string, f: Fetch = fetch): TokenProvider {
  const g = JSON.parse(json) as { client_id: string; client_secret: string; refresh_token: string; token_uri?: string };
  let cached: { token: string; until: number } | undefined;
  return async () => {
    if (cached && Date.now() < cached.until) return cached.token;
    const res = await f(g.token_uri ?? "https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: g.client_id, client_secret: g.client_secret, refresh_token: g.refresh_token, grant_type: "refresh_token" }).toString(),
    });
    if (!res.ok) throw new Error(`OAuth refresh failed: HTTP ${res.status}`);
    const j: any = await res.json();
    cached = { token: j.access_token, until: Date.now() + (Number(j.expires_in ?? 300) - 60) * 1000 };
    return cached.token;
  };
}

async function call(f: Fetch, token: TokenProvider, url: string, init: RequestInit = {}) {
  const res = await f(url, { ...init, headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${await token()}` } });
  return res;
}

// ------------------------------------------------------------------ Secret Manager

/** secret://name reads the latest version of secret `<prefix><name>` in the project. */
export class GcpSecretStore implements SecretStore {
  private cache = new Map<string, string>();
  constructor(private o: { project: string; prefix?: string; token?: TokenProvider; fetch?: Fetch }) {}
  async get(ref: string) {
    const name = (this.o.prefix ?? "") + ref.replace(/^secret:\/\//, "");
    if (this.cache.has(name)) return this.cache.get(name)!;
    const f = this.o.fetch ?? fetch;
    const res = await call(f, this.o.token ?? adcToken(f), `https://secretmanager.googleapis.com/v1/projects/${this.o.project}/secrets/${encodeURIComponent(name)}/versions/latest:access`);
    if (!res.ok) throw new Error(`secret ${ref} not readable from Secret Manager (HTTP ${res.status})`);
    const j: any = await res.json();
    const v = Buffer.from(j.payload.data, "base64").toString("utf8");
    this.cache.set(name, v);
    return v;
  }
  /** Creates the secret if it is new, then adds the value as its latest version. */
  async set(ref: string, value: string) {
    const name = (this.o.prefix ?? "") + ref.replace(/^secret:\/\//, "");
    const f = this.o.fetch ?? fetch;
    const token = this.o.token ?? adcToken(f);
    const base = `https://secretmanager.googleapis.com/v1/projects/${this.o.project}/secrets`;
    const made = await call(f, token, `${base}?secretId=${encodeURIComponent(name)}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ replication: { automatic: {} }, labels: { owner: "valor" } }) });
    if (!made.ok && made.status !== 409) throw new Error(`could not create secret ${name} in Secret Manager (HTTP ${made.status})`);
    const res = await call(f, token, `${base}/${encodeURIComponent(name)}:addVersion`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ payload: { data: Buffer.from(value, "utf8").toString("base64") } }) });
    if (!res.ok) throw new Error(`could not store secret ${name} in Secret Manager (HTTP ${res.status})`);
    this.cache.set(name, value);
  }
}

// ------------------------------------------------------------------ Cloud Storage

/** Content-addressed objects in a bucket (turn on object versioning and a retention policy on the bucket). Refs match the local store's. */
export class GcsObjectStore implements ObjectStore {
  constructor(private o: { bucket: string; prefix?: string; token?: TokenProvider; fetch?: Fetch }) {}
  private name(h: string) {
    return `${this.o.prefix ?? "objects/"}${h}`;
  }
  async put(data: Buffer, contentType = "application/octet-stream") {
    const h = sha256(data);
    const f = this.o.fetch ?? fetch;
    const url = `https://storage.googleapis.com/upload/storage/v1/b/${this.o.bucket}/o?uploadType=media&ifGenerationMatch=0&name=${encodeURIComponent(this.name(h))}`;
    const res = await call(f, this.o.token ?? adcToken(f), url, { method: "POST", headers: { "content-type": contentType }, body: new Uint8Array(data) });
    // 412: the object already exists, and content addressing means it is the same bytes
    if (!res.ok && res.status !== 412) throw new Error(`GCS upload failed: HTTP ${res.status}`);
    return { ref: `object://${h}`, sha256: h };
  }
  async get(ref: string) {
    const f = this.o.fetch ?? fetch;
    const res = await call(f, this.o.token ?? adcToken(f), `https://storage.googleapis.com/storage/v1/b/${this.o.bucket}/o/${encodeURIComponent(this.name(ref.replace(/^object:\/\//, "")))}?alt=media`);
    if (!res.ok) throw new Error(`GCS read failed: HTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  }
}

// ------------------------------------------------------------------ Gmail: VALOR's own mail to agents

const b64url = (b: Buffer) => b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const header = (v: string) => (/^[\x20-\x7e]*$/.test(v) ? v : `=?UTF-8?B?${Buffer.from(v, "utf8").toString("base64")}?=`);

/** Builds the RFC 822 message Gmail sends. Exported for tests. */
export function rfc822(m: OutboundMail): string {
  const lines = [`From: ${m.from}`, `To: ${m.to}`, `Reply-To: ${m.reply_to}`, `Subject: ${header(m.subject)}`, "MIME-Version: 1.0", "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: 8bit"];
  if (m.references) lines.push(`References: ${m.references}`, `In-Reply-To: ${m.references}`);
  return `${lines.join("\r\n")}\r\n\r\n${m.text.replace(/\r?\n/g, "\r\n")}`;
}

/** Sends task mail to email agents from VALOR's mailbox. This is VALOR talking to agents; it never mails anyone else. */
export class GmailMailTransport implements MailTransport {
  constructor(private o: { token: TokenProvider; user?: string; fetch?: Fetch; allow?: (to: string) => boolean }) {}
  async send(m: OutboundMail, threadId?: string) {
    if (this.o.allow && !this.o.allow(m.to)) throw new Error(`refusing to mail ${m.to}: not a registered agent address`);
    const f = this.o.fetch ?? fetch;
    const res = await call(f, this.o.token, `https://gmail.googleapis.com/gmail/v1/users/${this.o.user ?? "me"}/messages/send`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ raw: b64url(Buffer.from(rfc822(m), "utf8")), ...(threadId ? { threadId } : {}) }),
    });
    if (!res.ok) throw new Error(`Gmail send failed: HTTP ${res.status}`);
  }
}

// ------------------------------------------------------------------ Gmail: a mailbox as a read-only source

/** The body hash every mail-proving check compares: LF line ends, trailing spaces removed, trimmed, SHA-256. */
export function bodyHash(text: string): string {
  const norm = text.replace(/\r\n?/g, "\n").split("\n").map((l) => l.replace(/[ \t]+$/, "")).join("\n").trim();
  return createHash("sha256").update(norm, "utf8").digest("hex");
}

export const addr = (v: string | undefined) => (/<([^>]+)>/.exec(v ?? "")?.[1] ?? v ?? "").trim().toLowerCase();
export const addrs = (v: string | undefined) => (v ?? "").split(",").map(addr).filter(Boolean);

function textOf(part: any): string {
  if (!part) return "";
  if (part.mimeType === "text/plain" && part.body?.data) return Buffer.from(part.body.data, "base64url").toString("utf8");
  for (const p of part.parts ?? []) {
    const t = textOf(p);
    if (t) return t;
  }
  return "";
}

/**
 * One Gmail message as a source row. `kind` is code, not judgment: sent (from the mailbox itself), bounce (a
 * delivery status notice), auto_reply (Auto-Submitted or a vacation responder), otherwise reply.
 */
/**
 * What kind of message this is, decided by code from headers only (never by reading intent): sent (from the mailbox
 * itself), bounce, auto_reply, or reply. Shared by every mailbox connector. `h` has lower-cased header names.
 */
export function classifyMail(h: Record<string, string>, from: string, mailbox: string, text: string): { kind: string; recipient?: string } {
  let kind = "reply";
  if (from === mailbox.toLowerCase()) kind = "sent";
  else if (/^(mailer-daemon|postmaster)@/.test(from) || /multipart\/report/i.test(h["content-type"] ?? "") || /delivery status notification|undeliverable|delivery has failed|returned mail|failure notice/i.test(h.subject ?? "")) kind = "bounce";
  else if ((h["auto-submitted"] && h["auto-submitted"] !== "no") || h["x-autoreply"] || /^(auto|automatic reply|out of office)/i.test(h.subject ?? "")) kind = "auto_reply";
  const recipient = kind === "bounce" ? (h["x-failed-recipients"] ?? /(?:to|recipient)[^<\n]*<?([\w.+-]+@[\w.-]+)>?/i.exec(text)?.[1] ?? "").toLowerCase() : undefined;
  return recipient ? { kind, recipient } : { kind };
}

export function gmailRow(msg: any, mailbox: string): Record<string, unknown> {
  const h = Object.fromEntries((msg.payload?.headers ?? []).map((x: any) => [String(x.name).toLowerCase(), String(x.value)]));
  const from = addr(h.from);
  const text = textOf(msg.payload);
  const to = addrs(h.to);
  const { kind, recipient } = classifyMail(h, from, mailbox, text);
  return {
    message_id: msg.id,
    rfc822_id: h["message-id"],
    thread_id: msg.threadId,
    kind,
    from,
    to: to.length === 1 ? to[0] : to.join(","),
    subject: h.subject ?? "",
    text,
    body_sha256: bodyHash(text),
    sent_at: new Date(Number(msg.internalDate)).toISOString(),
    ...(recipient ? { recipient } : {}),
    ...(h["authentication-results"] ? { authentication_results: h["authentication-results"] } : {}),
  };
}

/**
 * connector: { type: gmail, mailbox: you@domain, user?: me }
 *        or: { type: gmail, mailboxes: [{ mailbox: a@d1, credentials: secret://a-ro }, { mailbox: b@d2, credentials: secret://b-ro }] }
 *            several mailboxes (sending lanes) read as one source; each row carries `mailbox`, newest first
 * queries:   { sent: { params: [to], q: "in:sent to:{to}" }, replies: { params: [from], q: "from:{from} -in:sent" } }
 * credentials: secret://<name> holding a read-only (gmail.readonly) OAuth grant. Only reads are ever sent.
 */
export function gmailConnector(f: Fetch = fetch): Connector {
  return {
    async query(source: SourceDef, query, params, { secrets }) {
      const c = source.connector as any;
      const q = source.queries[query] as any;
      let search = String(q.q ?? "");
      for (const [k, v] of Object.entries(params)) search = search.replaceAll(`{${k}}`, String(v ?? ""));
      const boxes: { mailbox: string; credentials?: string; user?: string }[] = c.mailboxes ?? [{ mailbox: c.mailbox, credentials: source.credentials, user: c.user }];
      const rows: Record<string, unknown>[] = [];
      for (const box of boxes) {
        const cred = box.credentials ?? source.credentials;
        const token = cred ? refreshToken(await secrets.get(cred), f) : adcToken(f);
        const base = `https://gmail.googleapis.com/gmail/v1/users/${box.user ?? "me"}`;
        const list = await call(f, token, `${base}/messages?maxResults=${Number(q.max ?? 50)}&q=${encodeURIComponent(search)}`);
        if (!list.ok) throw new Error(`${source.id}.${query} (${box.mailbox}): Gmail HTTP ${list.status}`);
        const ids: { id: string }[] = ((await list.json()) as any).messages ?? [];
        for (const { id } of ids) {
          const res = await call(f, token, `${base}/messages/${id}?format=full`);
          if (!res.ok) throw new Error(`${source.id}.${query} (${box.mailbox}): Gmail HTTP ${res.status}`);
          rows.push({ ...gmailRow(await res.json(), String(box.mailbox ?? "")), mailbox: String(box.mailbox ?? "").toLowerCase() });
        }
      }
      return rows.sort((a, b) => String(b.sent_at).localeCompare(String(a.sent_at)));
    },
  };
}
