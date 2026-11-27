import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import YAML from "yaml";
import type { SecretStore } from "../adapters/secrets.js";
import { MAIL_PROVIDERS, testMailbox } from "../adapters/imap.js";
import type { ResourceDef } from "../workspace/schema.js";
import { loadWorkspace, WorkspaceError, type Workspace } from "../workspace/load.js";
import { secretStoreFor } from "../open.js";

/**
 * Reads a secret without echoing it: from a hidden prompt on a terminal, or from stdin when piped
 * (`printf %s "$PW" | valor mailbox add ...`). It goes straight into the secret store and is never written elsewhere.
 */
export async function readHidden(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const c of process.stdin) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
  }
  let muted = false;
  const sink = new Writable({
    write(chunk, _enc, cb) {
      if (!muted) process.stdout.write(chunk);
      cb();
    },
  });
  const rl = createInterface({ input: process.stdin, output: sink, terminal: true });
  return new Promise((done) => {
    rl.question(prompt, (v) => {
      rl.close();
      process.stdout.write("\n");
      done(v);
    });
    muted = true;
  });
}

export const mailboxResourceId = (key: string) => `mailbox-${key.toLowerCase().replace(/@/g, "-at-").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}`;

export interface AddMailbox {
  address: string;
  provider?: string;
  lane?: string;
  name?: string;
  user?: string;
  imapHost?: string;
  smtpHost?: string;
}

/**
 * Connects one mailbox to VALOR, the same way for every provider: the password goes into the vault, the mailbox
 * becomes a resource VALOR sends from (resources/<id>.yaml), and the read-only mailbox source reads it too.
 * Returns what it did; the caller tests the login.
 */
export async function addMailbox(root: string, secrets: SecretStore, m: AddMailbox, password: string): Promise<{ resource: ResourceDef; file: string; secret: string; source?: string; notes: string[] }> {
  const address = m.address.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/.test(address)) throw new Error(`not an email address: ${m.address}`);
  if (m.provider && !MAIL_PROVIDERS[m.provider] && m.provider !== "custom") throw new Error(`unknown provider ${m.provider}; use one of ${Object.keys(MAIL_PROVIDERS).join(", ")}, or custom with --imap-host and --smtp-host`);
  if ((!m.provider || m.provider === "custom") && !(m.imapHost && m.smtpHost)) throw new Error("give --provider, or --imap-host and --smtp-host");
  if (!password) throw new Error("no password given");
  if (!secrets.set) throw new Error("this workspace's secret store cannot be written by VALOR (env). Use adapters.secrets kind file (one machine) or gcp-secret-manager, or set the secret yourself.");
  const id = mailboxResourceId(m.lane ?? address);
  const secret = `secret://${id}`;
  await secrets.set(secret, m.user && m.user !== address ? JSON.stringify({ user: m.user, password }) : password);

  const preset = m.provider && m.provider !== "custom" ? { provider: m.provider } : { imap: { host: m.imapHost, port: 993 }, smtp: { host: m.smtpHost, port: 465 } };
  const resource = {
    id,
    name: `${m.name ? `${m.name}, ` : ""}${address}`,
    kind: "mailbox",
    actuator: { type: "mailbox", ...preset, mailbox: address, ...(m.name ? { from_name: m.name } : {}) },
    credentials: secret,
    actions: { send: { description: "Send one approved email from this mailbox: to, subject, body; thread_id and in_reply_to keep the thread.", params: ["to", "subject", "body", "thread_id", "in_reply_to"], requires: "owner_approval" } },
  };
  mkdirSync(join(root, "resources"), { recursive: true });
  const file = join(root, "resources", `${id}.yaml`);
  const head = `# ${address}, connected with \`valor mailbox add\`. VALOR sends approved email from it; agents never get the password.\n`;
  writeFileSync(file, head + YAML.stringify(resource));

  const notes: string[] = [];
  let source: string | undefined;
  const srcFile = join(root, "sources", "mailbox.yaml");
  if (existsSync(srcFile)) {
    const doc = YAML.parseDocument(readFileSync(srcFile, "utf8"));
    const type = doc.getIn(["connector", "type"]);
    if (type === "mailbox") {
      const boxes = ((doc.getIn(["connector", "mailboxes"]) as any)?.toJSON?.() ?? []) as any[];
      const entry = { mailbox: address, credentials: secret, ...preset };
      const next = [...boxes.filter((b) => String(b.mailbox).toLowerCase() !== address), entry];
      doc.setIn(["connector", "mailboxes"], doc.createNode(next));
      writeFileSync(srcFile, doc.toString());
      source = srcFile;
    } else notes.push(`sources/mailbox.yaml reads ${String(type)} data, so it was left as is; when it goes live, set connector.type: mailbox and list this mailbox there.`);
  } else {
    // the first mailbox: create the read-only mailbox source every lane is read through
    mkdirSync(join(root, "sources"), { recursive: true });
    const def = {
      id: "mailbox",
      kind: "email",
      description: "Every outreach mailbox, read-only over IMAP: sent folders (proof of send) and inboxes (replies, bounces). VALOR sends through resources/.",
      connector: { type: "mailbox", mailboxes: [{ mailbox: address, credentials: secret, ...preset }] },
      queries: { sent: { params: ["to"], folder: "sent" }, replies: { params: ["from"], folder: "inbox" }, recent: { params: [], folders: ["inbox", "sent"], since: "2d" } },
    };
    writeFileSync(srcFile, "# Created by `valor mailbox add`; each new mailbox is added to connector.mailboxes.\n" + YAML.stringify(def));
    source = srcFile;
  }
  if (m.lane) notes.push(`set resource: ${id} on lane ${m.lane} in the senders source.`);
  if (m.provider && MAIL_PROVIDERS[m.provider]) notes.push(`${m.provider}: the vault holds ${MAIL_PROVIDERS[m.provider].password_hint}.`);
  return { resource: resource as unknown as ResourceDef, file, secret, source, notes };
}


// ------------------------------------------------------------------ the `valor mailbox` and `valor secret` commands

/** Minimal CSV: a header row, commas, double quotes around values that hold commas or quotes. */
export function parseCsv(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') (cell += '"'), i++;
      else if (ch === '"') q = false;
      else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === ",") row.push(cell), (cell = "");
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell), rows.push(row), (row = []), (cell = "");
    } else cell += ch;
  }
  if (cell || row.length) row.push(cell), rows.push(row);
  const live = rows.filter((r) => r.some((c) => c.trim()) && !r[0].trim().startsWith("#"));
  const [head, ...body] = live;
  if (!head) return [];
  const keys = head.map((h) => h.trim().toLowerCase());
  if (keys.some((k) => /pass/.test(k))) throw new Error("the CSV has a password column: remove it. Passwords are typed at the hidden prompt, never stored in a file.");
  return body.map((r) => Object.fromEntries(keys.map((k, i) => [k, (r[i] ?? "").trim()])));
}

/**
 * Adds or updates the lane in data/senders.json (the senders source), when the workspace keeps lanes there:
 * id, name, mailbox, domain, resource, daily_cap. Footer facts (company, postal address, main domain) stay as they are.
 */
export function upsertLane(root: string, lane: { id: string; name?: string; mailbox: string; resource: string; daily_cap?: number }, create = false): string | undefined {
  const f = join(root, "data", "senders.json");
  if (!existsSync(f)) {
    if (!create) return undefined;
    // the first lane: create the senders source (one row per mailbox) and its data file
    mkdirSync(join(root, "data"), { recursive: true });
    writeFileSync(f, JSON.stringify({ get: [] }, null, 2) + "\n");
    const src = join(root, "sources", "senders.yaml");
    if (!existsSync(src)) {
      mkdirSync(join(root, "sources"), { recursive: true });
      writeFileSync(src, YAML.stringify({ id: "senders", kind: "other", description: "Sending lanes, one per mailbox: identity, footer, daily cap, status, and the vault resource VALOR sends from.", connector: { type: "json-file", data: "data/senders.json" }, queries: { get: { params: ["id"] } } }));
    }
  }
  const d = JSON.parse(readFileSync(f, "utf8"));
  const list: any[] = (d.get ??= []);
  const i = list.findIndex((l) => l.id === lane.id);
  const base = i >= 0 ? list[i] : { status: "active" };
  const row = { ...base, id: lane.id, ...(lane.name ? { name: lane.name } : {}), mailbox: lane.mailbox, domain: lane.mailbox.split("@")[1], resource: lane.resource, ...(lane.daily_cap ? { daily_cap: lane.daily_cap } : {}) };
  if (i >= 0) list[i] = row;
  else list.push(row);
  writeFileSync(f, JSON.stringify(d, null, 2) + "\n");
  return f;
}

function gcloudProject(): string | undefined {
  try {
    return execFileSync("gcloud", ["config", "get-value", "project"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined;
  } catch {
    return undefined;
  }
}

/** The vault the passwords go into: --vault gcp|file, else the workspace's own secret store. */
export function vaultFor(ws: Workspace, o: { vault?: string; project?: string }): { store: SecretStore; label: string } {
  if (o.vault === "gcp" || (!o.vault && (ws.config.adapters.secrets as any).kind === "gcp-secret-manager")) {
    const project = o.project ?? (ws.config.adapters.secrets as any).project ?? process.env.GOOGLE_CLOUD_PROJECT ?? gcloudProject();
    if (!project) throw new Error("which Google project? pass --project, or run gcloud config set project <id>");
    return { store: secretStoreFor({ ...(o.vault ? {} : (ws.config.adapters.secrets as any)), kind: "gcp-secret-manager", project }, ws.root), label: `Google Secret Manager (project ${project})` };
  }
  if (o.vault === "file") return { store: secretStoreFor({ kind: "file" }, ws.root), label: ".valor/secrets.json on this machine" };
  if (o.vault) throw new Error(`unknown vault ${o.vault}: use gcp or file`);
  const cfg = ws.config.adapters.secrets as any;
  return { store: secretStoreFor(cfg, ws.root), label: cfg.kind };
}

type Out = (v: unknown) => void;

export async function mailboxCommand(root: string, p: string[], o: Record<string, any>, out: Out): Promise<void> {
  let ws: Workspace;
  try {
    ws = loadWorkspace(root).ws;
  } catch (e) {
    if (e instanceof WorkspaceError) throw new Error(`${root} is not a working VALOR workspace: ${e.issues.map((i) => i.message).join("; ")}`);
    throw e;
  }
  const { store, label } = vaultFor(ws, o);
  const checkLogin = async (res: ResourceDef) => {
    const t = await testMailbox(res, store);
    out(`  login ok: IMAP ${t.imap}; SMTP ${t.smtp}. Nothing was sent.`);
  };
  const addOne = async (m: AddMailbox & { daily_cap?: number }, pw: string) => {
    const r = await addMailbox(root, store, m, pw);
    out(`${m.address}: password stored as ${r.secret} in ${label}; wrote ${relative(root, r.file)}${r.source ? `; added to ${relative(root, r.source)}` : ""}`);
    const lanes = m.lane ? upsertLane(root, { id: m.lane, name: m.name, mailbox: m.address.toLowerCase(), resource: r.resource.id, daily_cap: m.daily_cap }, true) : undefined;
    if (lanes) out(`  lane ${m.lane} in ${relative(root, lanes)} now sends from ${r.resource.id}`);
    for (const n of r.notes.filter((x) => !(lanes && x.startsWith("set resource")))) out(`  - ${n}`);
    if (!o["skip-test"]) await checkLogin(r.resource);
  };

  if (p[0] === "secret") {
    if (p[1] !== "set" || !p[2]) throw new Error("usage: valor secret set <name> [--vault gcp|file]");
    const ref = `secret://${p[2].replace(/^secret:\/\//, "")}`;
    if (!store.set) throw new Error("this workspace's secret store (env) cannot be written; pass --vault gcp or --vault file");
    await store.set(ref, await readHidden(`Value for ${p[2]} (hidden): `));
    return out(`stored ${ref} in ${label}`);
  }
  switch (p[1]) {
    case "add": {
      if (!p[2]) throw new Error("usage: valor mailbox add <address> --provider P [--lane L] [--name N]");
      const hint = o.provider && MAIL_PROVIDERS[o.provider] ? MAIL_PROVIDERS[o.provider].password_hint : "password";
      const pw = await readHidden(`${p[2]}: ${hint} (hidden): `);
      return addOne({ address: p[2], provider: o.provider, lane: o.lane, name: o.name, user: o.user, imapHost: o["imap-host"], smtpHost: o["smtp-host"] }, pw);
    }
    case "import": {
      if (!p[2]) throw new Error("usage: valor mailbox import <file.csv>  (columns: address,provider,lane,name[,user[,daily_cap]])");
      if (!process.stdin.isTTY) throw new Error("mailbox import asks for each password at a hidden prompt, so run it in a terminal");
      const rows = parseCsv(readFileSync(resolve(p[2]), "utf8"));
      if (!rows.length) throw new Error(`${p[2]} has no rows`);
      const bad = rows.filter((r) => !r.address || !r.provider);
      if (bad.length) throw new Error(`every row needs address and provider; missing on: ${bad.map((r) => r.address || "(blank)").join(", ")}`);
      out(`${rows.length} mailboxes from ${p[2]}; passwords go to ${label}. Press Enter on an empty password to skip one.`);
      const failed: string[] = [];
      for (const r of rows) {
        const pw = await readHidden(`${r.address}: ${MAIL_PROVIDERS[r.provider]?.password_hint ?? "password"} (hidden): `);
        if (!pw) {
          out(`${r.address}: skipped`);
          continue;
        }
        try {
          await addOne({ address: r.address, provider: r.provider, lane: r.lane || undefined, name: r.name || undefined, user: r.user || undefined, daily_cap: r.daily_cap ? Number(r.daily_cap) : undefined }, pw);
        } catch (e: any) {
          failed.push(r.address);
          out(`${r.address}: FAILED ${e?.message ?? e}. Fix it and run: valor mailbox add ${r.address} --provider ${r.provider}${r.lane ? ` --lane ${r.lane}` : ""}`);
        }
      }
      out(failed.length ? `\n${failed.length} failed: ${failed.join(", ")}` : `\nall done. Next: valor play run check-lanes --goal <goal> --inputs '{"campaign":"<id>"}' to check each domain's DNS.`);
      if (failed.length) process.exitCode = 1;
      return;
    }
    case "test": {
      const all = [...ws.resources.values()].filter((r) => (r.actuator as any).type === "mailbox");
      const pick = p[2] ? all.filter((r) => r.id === p[2]) : all;
      if (!pick.length) throw new Error(p[2] ? `no mailbox resource ${p[2]} in resources/` : "no mailbox resources yet: run valor mailbox add");
      let bad = 0;
      for (const r of pick) {
        out(`${r.id} (${(r.actuator as any).mailbox})`);
        await checkLogin(r).catch((e) => {
          bad++;
          out(`  FAILED: ${e?.message ?? e}`);
        });
      }
      if (bad) process.exitCode = 1;
      return;
    }
    default:
      throw new Error("usage: valor mailbox add|import|test");
  }
}
